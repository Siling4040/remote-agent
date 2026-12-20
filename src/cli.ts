#!/usr/bin/env node
import { createInterface } from "node:readline/promises";
import { parseArgs } from "node:util";
import {
  autoApprovePermission,
  autoDenyPermission,
  extractUpdateText,
  type UpdateCallback,
} from "./acp-client.js";
import {
  loadProxyConfigFile,
  parseProxyConfig,
  splitShellWords,
  type ProxyConfig,
} from "./config.js";
import { McpHub } from "./mcp-hub.js";
import { RemoteAgentProxy } from "./proxy.js";

const HELP = `Usage: remote-agent [options] <command> [args]

Commands:
  chat                    Interactive multi-turn chat through Host B ACP agent
  prompt [message]        Send a single prompt turn (reads stdin if message omitted)
  list-tools              List tools from registered MCP servers on Host A

Options:
  -c, --config <path>     Path to JSON config file
  --host <dest>           SSH destination for Host B (e.g. user@host-b)
  --ssh-port <port>       SSH port on Host B
  -i, --identity <file>   SSH identity file
  --ssh-opt <arg>         Extra SSH arg (repeatable)
  --multiplex <mode>      Shared SSH TCP mode: single-process (default) | control-master
  --local                 Bypass SSH and run agent locally
  --agent-cmd <cmd>       Remote ACP agent command (default: "agy acp")
  --remote-cwd <dir>      Working directory on Host B for ACP session/new
  --model <id>            Optional ACP model ID
  --local-port <port>     Host A HTTP proxy port (default: 0 = ephemeral)
  --remote-port <port>    Host B reverse tunnel port (default: 0 = dynamic)
  --aggregate             Merge all registered MCP servers into one /mcp endpoint
  --session-per-turn      Open a fresh ACP session/new on every turn
  --auto-approve          Auto-approve ACP session/request_permission requests
  --json                  Emit structured JSON output (for 'prompt')
  -h, --help              Show this help
`;

function parseCli(argv: string[]) {
  const parsed = parseArgs({
    args: argv,
    allowPositionals: true,
    options: {
      config: { type: "string", short: "c" },
      host: { type: "string" },
      "ssh-port": { type: "string" },
      identity: { type: "string", short: "i" },
      "ssh-opt": { type: "string", multiple: true },
      multiplex: { type: "string" },
      local: { type: "boolean", default: false },
      "agent-cmd": { type: "string" },
      "remote-cwd": { type: "string" },
      model: { type: "string" },
      "local-port": { type: "string" },
      "remote-port": { type: "string" },
      aggregate: { type: "boolean", default: false },
      "session-per-turn": { type: "boolean", default: false },
      "auto-approve": { type: "boolean", default: false },
      json: { type: "boolean", default: false },
      help: { type: "boolean", short: "h", default: false },
    },
  });

  if (parsed.values.help) {
    process.stdout.write(HELP);
    process.exit(0);
  }

  const cfg: ProxyConfig = parsed.values.config
    ? loadProxyConfigFile(parsed.values.config)
    : parseProxyConfig({});

  if (parsed.values.host) cfg.ssh.host = parsed.values.host;
  if (parsed.values["ssh-port"]) cfg.ssh.port = Number.parseInt(parsed.values["ssh-port"], 10);
  if (parsed.values.identity) cfg.ssh.identityFile = parsed.values.identity;
  if (parsed.values["ssh-opt"]) cfg.ssh.extraArgs.push(...parsed.values["ssh-opt"]);
  if (parsed.values.multiplex) {
    if (parsed.values.multiplex !== "control-master" && parsed.values.multiplex !== "single-process") {
      throw new Error(`Invalid --multiplex value '${parsed.values.multiplex}'`);
    }
    cfg.ssh.multiplexMode = parsed.values.multiplex;
  }
  if (parsed.values.local) cfg.ssh.localMode = true;
  if (parsed.values["agent-cmd"]) cfg.agent.command = splitShellWords(parsed.values["agent-cmd"]);
  if (parsed.values["remote-cwd"]) cfg.agent.remoteCwd = parsed.values["remote-cwd"];
  if (parsed.values.model) cfg.agent.model = parsed.values.model;
  if (parsed.values["local-port"]) cfg.tunnel.localPort = Number.parseInt(parsed.values["local-port"], 10);
  if (parsed.values["remote-port"]) cfg.tunnel.remotePort = Number.parseInt(parsed.values["remote-port"], 10);
  if (parsed.values.aggregate) cfg.proxy.aggregate = true;
  if (parsed.values["session-per-turn"]) cfg.agent.sessionPerTurn = true;
  if (parsed.values["auto-approve"]) cfg.agent.autoApprove = true;

  const [subcommand = "chat", ...rest] = parsed.positionals;
  return { cfg, subcommand, rest, asJson: parsed.values.json };
}

function makeStreamPrinter(): UpdateCallback {
  return (params) => {
    const update = params.update;
    if (!update || typeof update !== "object" || Array.isArray(update)) return;
    const u = update as Record<string, unknown>;
    const { kind, text } = extractUpdateText(u);
    if (kind === "agent_message_chunk" && text) {
      process.stdout.write(text);
    } else if (kind === "tool_call") {
      const title = String(u.title ?? u.toolCallId ?? "tool");
      process.stderr.write(`\n[tool_call] ${title}\n`);
    } else if (kind === "tool_call_update") {
      const status = String(u.status ?? "");
      if (status === "completed" || status === "failed") {
        const title = String(u.title ?? u.toolCallId ?? "tool");
        process.stderr.write(`[tool_call ${status}] ${title}\n`);
      }
    }
  };
}

async function interactivePermissionHandler(
  params: Record<string, unknown>,
): Promise<Record<string, unknown>> {
  if (!process.stdin.isTTY) {
    return autoDenyPermission(params);
  }
  const toolCall = (params.toolCall ?? {}) as Record<string, unknown>;
  const title = String(toolCall.title ?? toolCall.kind ?? "Tool call");
  const options = Array.isArray(params.options)
    ? (params.options as Array<Record<string, unknown>>)
    : [];

  process.stderr.write(`\n[permission requested] ${title}\n`);
  options.forEach((opt, i) => {
    const name = String(opt.name ?? opt.optionId ?? opt.id ?? `option ${i + 1}`);
    const kind = String(opt.kind ?? "");
    process.stderr.write(`  ${i + 1}. ${name} (${kind})\n`);
  });

  const rl = createInterface({ input: process.stdin, output: process.stderr });
  try {
    const answer = (await rl.question("Select option [1]: ")).trim();
    const idx = answer === "" ? 0 : Number.parseInt(answer, 10) - 1;
    const chosen = options[idx];
    const optId = chosen?.optionId ?? chosen?.id;
    if (typeof optId === "string" && optId) {
      return { outcome: { outcome: "selected", optionId: optId } };
    }
    return { outcome: { outcome: "cancelled" } };
  } finally {
    rl.close();
  }
}

async function readAllStdin(): Promise<string> {
  const chunks: Buffer[] = [];
  for await (const chunk of process.stdin) {
    chunks.push(typeof chunk === "string" ? Buffer.from(chunk) : chunk);
  }
  return Buffer.concat(chunks).toString("utf8").trim();
}

async function cmdListTools(cfg: ProxyConfig): Promise<number> {
  const hub = new McpHub(cfg.mcpServers, { prefixTools: cfg.proxy.prefixTools });
  await hub.start();
  try {
    if (hub.serverNames.length === 0) {
      console.log("No enabled MCP servers configured.");
      return 0;
    }
    for (const sname of hub.serverNames) {
      const res = await hub.listTools(sname);
      console.log(`Server: ${sname} (${res.tools.length} tools)`);
      for (const tool of res.tools) {
        const desc = (tool.description ?? "").split("\n")[0] ?? "";
        console.log(`  - ${tool.name}: ${desc}`);
      }
    }
    return 0;
  } finally {
    await hub.close();
  }
}

async function cmdPrompt(
  cfg: ProxyConfig,
  messageArg: string | undefined,
  asJson: boolean,
): Promise<number> {
  const text = messageArg ?? (await readAllStdin());
  if (!text) {
    process.stderr.write("Error: empty prompt message.\n");
    return 2;
  }

  const proxy = new RemoteAgentProxy(cfg, {
    permissionCallback: cfg.agent.autoApprove
      ? autoApprovePermission
      : interactivePermissionHandler,
  });

  await proxy.start();
  try {
    const result = await proxy.sendMessage(text, {
      onUpdate: asJson ? undefined : makeStreamPrinter(),
    });
    if (asJson) {
      console.log(
        JSON.stringify(
          {
            sessionId: result.sessionId,
            stopReason: result.stopReason,
            text: result.text,
            toolCalls: result.toolCalls,
          },
          null,
          2,
        ),
      );
    } else if (result.text && !result.text.endsWith("\n")) {
      process.stdout.write("\n");
    }
    return 0;
  } finally {
    await proxy.close();
  }
}

async function cmdChat(cfg: ProxyConfig): Promise<number> {
  const proxy = new RemoteAgentProxy(cfg, {
    permissionCallback: cfg.agent.autoApprove
      ? autoApprovePermission
      : interactivePermissionHandler,
  });

  await proxy.start();
  const rl = createInterface({ input: process.stdin, output: process.stderr });
  try {
    const t = proxy.sshTransport!;
    process.stderr.write(
      `Connected (shared SSH mode=${cfg.ssh.localMode ? "local" : cfg.ssh.multiplexMode}). ` +
        `Host A 127.0.0.1:${proxy.httpProxy.localPort} -> Host B ${t.remoteHost}:${t.remotePort} | ` +
        `MCP servers: [${proxy.hub.serverNames.join(", ")}]\n`,
    );
    process.stderr.write("Commands: /new (fresh session), /tools, /quit\n");

    while (true) {
      let line: string;
      try {
        line = (await rl.question("\n> ")).trim();
      } catch {
        break;
      }
      if (!line) continue;
      if (line === "/quit" || line === "/exit") break;
      if (line === "/new") {
        const sid = await proxy.openSession();
        process.stderr.write(`[opened new session ${sid}]\n`);
        continue;
      }
      if (line === "/tools") {
        const res = await proxy.hub.listTools();
        for (const tool of res.tools) {
          process.stderr.write(`  - ${tool.name}\n`);
        }
        continue;
      }

      try {
        const result = await proxy.sendMessage(line, { onUpdate: makeStreamPrinter() });
        if (result.text && !result.text.endsWith("\n")) {
          process.stdout.write("\n");
        }
      } catch (err) {
        process.stderr.write(`\n[error] ${err instanceof Error ? err.message : String(err)}\n`);
      }
    }
    return 0;
  } finally {
    rl.close();
    await proxy.close();
  }
}

async function main(): Promise<void> {
  try {
    const { cfg, subcommand, rest, asJson } = parseCli(process.argv.slice(2));
    let code = 0;
    if (subcommand === "list-tools") {
      code = await cmdListTools(cfg);
    } else if (subcommand === "prompt") {
      code = await cmdPrompt(cfg, rest.length > 0 ? rest.join(" ") : undefined, asJson);
    } else if (subcommand === "chat") {
      code = await cmdChat(cfg);
    } else {
      process.stderr.write(`Unknown command: ${subcommand}\n\n${HELP}`);
      code = 2;
    }
    process.exit(code);
  } catch (err) {
    process.stderr.write(`Error: ${err instanceof Error ? err.message : String(err)}\n`);
    process.exit(1);
  }
}

void main();
