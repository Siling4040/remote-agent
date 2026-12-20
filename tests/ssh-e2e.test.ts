import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { execFile } from "node:child_process";
import { chmodSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { promisify } from "node:util";
import { beforeAll, describe, expect, it } from "vitest";
import { z } from "zod";
import { parseProxyConfig, type ProxyConfig } from "../src/config.js";
import { RemoteAgentProxy } from "../src/proxy.js";
import { SshSharedTransport, SshTransportError } from "../src/ssh-transport.js";

const execFileAsync = promisify(execFile);

const TESTS_DIR = import.meta.dirname;
const DUMMY_MCP = resolve(TESTS_DIR, "dummy-mcp-server.mjs");
const DUMMY_ACP = resolve(TESTS_DIR, "dummy-acp-agent.mjs");
const FAKE_SSH = resolve(TESTS_DIR, "fake-ssh.mjs");
const DIST_CLI = resolve(TESTS_DIR, "..", "dist", "cli.js");

beforeAll(() => {
  chmodSync(FAKE_SSH, 0o755);
});

function makeConfig(opts: {
  multiplexMode?: "control-master" | "single-process";
  aggregate?: boolean;
  autoApprove?: boolean;
} = {}): ProxyConfig {
  return parseProxyConfig({
    ssh: {
      host: "fake-host-b",
      sshBinary: FAKE_SSH,
      ...(opts.multiplexMode ? { multiplexMode: opts.multiplexMode } : {}),
      ensureLocalBinPath: false,
      localMode: false,
    },
    agent: {
      command: [process.execPath, DUMMY_ACP],
      remoteCwd: "/remote/workspace",
      autoApprove: opts.autoApprove ?? true,
    },
    tunnel: {
      localHost: "127.0.0.1",
      localPort: 0,
      remoteHost: "127.0.0.1",
      remotePort: 0,
      startupTimeoutMs: 10_000,
    },
    proxy: {
      aggregate: opts.aggregate ?? false,
    },
    mcpServers: {
      host_a_tools: {
        transport: "stdio",
        command: process.execPath,
        args: [DUMMY_MCP],
        env: { DUMMY_MCP_TAG: "HOST_A_REAL" },
      },
    },
  });
}

describe("Shared SSH TCP transport & End-to-End turns", () => {
  it("builds ControlMaster and single-process shared SSH args and fails fast on error", async () => {
    const cfg = parseProxyConfig({
      ssh: {
        host: "user@host-b",
        port: 2222,
        identityFile: "/tmp/id_test",
        multiplexMode: "control-master",
      },
    });
    const transport = new SshSharedTransport(cfg.ssh, cfg.tunnel, 51234);

    const masterArgs = transport.buildMasterArgs("/tmp/ra-test.sock");
    expect(masterArgs).toContain("-M");
    expect(masterArgs).toContain("-S");
    expect(masterArgs).toContain("/tmp/ra-test.sock");
    expect(masterArgs).toContain("-R");
    expect(masterArgs).toContain("127.0.0.1:0:127.0.0.1:51234");
    expect(masterArgs.at(-1)).toBe("user@host-b");

    const muxArgs = transport.buildMuxAcpArgs("/tmp/ra-test.sock", ["agy", "acp"]);
    expect(muxArgs).toContain("-S");
    expect(muxArgs).toContain("/tmp/ra-test.sock");
    expect(muxArgs).toContain("ControlMaster=no");
    expect(muxArgs.at(-1)).toContain("agy acp");

    const singleArgs = transport.buildSingleProcessArgs(["agy", "acp"]);
    expect(singleArgs).toContain("-R");
    expect(singleArgs).toContain("127.0.0.1:0:127.0.0.1:51234");
    expect(singleArgs.at(-1)).toContain("agy acp");

    // Failing ssh binary throws SshTransportError
    const badCfg = parseProxyConfig({
      ssh: { host: "host-b", sshBinary: "/bin/false" },
      tunnel: { startupTimeoutMs: 5000 },
    });
    const badTransport = new SshSharedTransport(badCfg.ssh, badCfg.tunnel, 51234);
    await expect(badTransport.start()).rejects.toThrow(SshTransportError);
  });

  it("runs full multi-turn E2E over shared SSH TCP (ControlMaster mode)", async () => {
    const cfg = makeConfig({ multiplexMode: "control-master", aggregate: false, autoApprove: true });
    const proxy = new RemoteAgentProxy(cfg);
    const seenUpdates: Array<Record<string, unknown>> = [];

    await proxy.start();
    try {
      expect(proxy.sshTransport?.isAlive).toBe(true);
      expect(proxy.sshTransport?.controlPath).toBeTruthy();
      expect(proxy.sshTransport?.remotePort).not.toBe(proxy.httpProxy.localPort);

      const turn1 = await proxy.sendMessage(
        JSON.stringify({
          server: "host_a_tools",
          tool: "host_secret",
          args: { label: "via-shared-ctl" },
          askPermission: true,
        }),
        { onUpdate: (u) => void seenUpdates.push(u) },
      );

      expect(turn1.stopReason).toBe("end_turn");
      const payload = JSON.parse(turn1.text);
      expect(new Set(payload.tools)).toEqual(new Set(["add", "host_secret"]));
      expect(payload.call.result.content[0].text).toBe("HOST_A_REAL:via-shared-ctl");
      expect(turn1.toolCalls.length).toBe(2);
      expect(seenUpdates.length).toBeGreaterThanOrEqual(3);

      const methods = proxy.httpProxy.callHistory.map((r) => r.method);
      expect(methods).toContain("initialize");
      expect(methods).toContain("tools/list");
      expect(methods).toContain("tools/call");

      // Second turn reuses open ACP session over same ControlMaster TCP connection
      const sidBefore = proxy.sessionId;
      const turn2 = await proxy.sendMessage(
        JSON.stringify({
          server: "host_a_tools",
          tool: "add",
          args: { a: 13, b: 29 },
        }),
      );
      expect(proxy.sessionId).toBe(sidBefore);
      expect(JSON.parse(turn2.text).call.result.content[0].text).toBe("42");
    } finally {
      await proxy.close();
    }
  });

  it("runs full E2E over shared SSH TCP (single-process mode) with aggregation and permission denial", async () => {
    const cfg = makeConfig({ multiplexMode: "single-process", aggregate: true, autoApprove: false });
    const proxy = new RemoteAgentProxy(cfg);

    await proxy.start();
    try {
      expect(proxy.sshTransport?.controlPath).toBeNull();
      expect(proxy.sshTransport?.remotePort).not.toBe(proxy.httpProxy.localPort);

      const denied = await proxy.sendMessage(
        JSON.stringify({
          server: "mcp-server-proxy",
          tool: "add",
          args: { a: 1, b: 2 },
          askPermission: true,
        }),
      );
      expect(denied.text).toBe("PERMISSION_DENIED");

      const ok = await proxy.sendMessage(
        JSON.stringify({
          server: "mcp-server-proxy",
          tool: "add",
          args: { a: 7, b: 8 },
          askPermission: false,
        }),
      );
      expect(JSON.parse(ok.text).call.result.content[0].text).toBe("15");
    } finally {
      await proxy.close();
    }
  });

  it("defaults multiplexMode to single-process and connects an in-memory MCP server end-to-end", async () => {
    const defaultCfg = parseProxyConfig({
      ssh: {
        host: "fake-host-b",
        sshBinary: FAKE_SSH,
        ensureLocalBinPath: false,
      },
      agent: {
        command: [process.execPath, DUMMY_ACP],
        remoteCwd: "",
        autoApprove: true,
      },
    });
    expect(defaultCfg.ssh.multiplexMode).toBe("single-process");

    const inMemServer = new McpServer({ name: "in-mem-browser", version: "0.1.0" });
    inMemServer.tool(
      "ping_in_memory",
      "Tool running in-process inside Host A",
      { msg: z.string() },
      async ({ msg }) => ({
        content: [{ type: "text", text: `IN_MEMORY:${msg}` }],
      }),
    );

    const logs: string[] = [];
    const proxy = new RemoteAgentProxy(defaultCfg, { log: (l) => logs.push(l) });
    proxy.registerInMemoryServer("vscode-browser", inMemServer);

    await proxy.start();
    try {
      const info = await proxy.openSessionWithInfo();
      expect(info.availableModels.map((m) => m.modelId)).toEqual(["model-default", "model-fast"]);
      expect(info.currentModelId).toBe("model-default");
      expect(info.remoteCwd).toBe(process.env.HOME);

      await proxy.setModel("model-fast");
      expect(proxy.sessionInfo?.currentModelId).toBe("model-fast");

      const turn = await proxy.sendMessage(
        JSON.stringify({
          server: "vscode-browser",
          tool: "ping_in_memory",
          args: { msg: "zero-socket" },
        }),
      );
      const parsed = JSON.parse(turn.text);
      expect(parsed.tools).toEqual(["ping_in_memory"]);
      expect(parsed.call.result.content[0].text).toBe("IN_MEMORY:zero-socket");
      expect(logs.some((l) => l.includes("HTTP proxy listening"))).toBe(true);
    } finally {
      await proxy.close();
    }
  });

  it("runs compiled CLI list-tools and prompt --json end-to-end", async () => {
    const dir = mkdtempSync(join(tmpdir(), "remote-agent-cli-"));
    const cfgPath = join(dir, "config.json");
    const cfg = makeConfig({ multiplexMode: "control-master", aggregate: false, autoApprove: true });
    writeFileSync(cfgPath, JSON.stringify(cfg), "utf8");

    try {
      const { stdout: listOut } = await execFileAsync(process.execPath, [
        DIST_CLI,
        "-c",
        cfgPath,
        "list-tools",
      ]);
      expect(listOut).toContain("host_a_tools");
      expect(listOut).toContain("host_secret");

      const msg = JSON.stringify({
        server: "host_a_tools",
        tool: "host_secret",
        args: { label: "from-ts-cli" },
      });
      const { stdout: promptOut } = await execFileAsync(process.execPath, [
        DIST_CLI,
        "-c",
        cfgPath,
        "--auto-approve",
        "prompt",
        msg,
        "--json",
      ]);
      const parsed = JSON.parse(promptOut);
      expect(parsed.stopReason).toBe("end_turn");
      expect(JSON.parse(parsed.text).call.result.content[0].text).toBe("HOST_A_REAL:from-ts-cli");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
