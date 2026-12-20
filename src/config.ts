import { readFileSync } from "node:fs";
import { z } from "zod";

const RawMcpServerSchema = z
  .object({
    transport: z.enum(["stdio", "http", "sse", "streamable-http", "streamable_http"]).optional(),
    type: z.enum(["stdio", "http", "sse", "streamable-http", "streamable_http"]).optional(),
    command: z.string().optional(),
    args: z.array(z.string()).default([]),
    env: z.record(z.string()).default({}),
    cwd: z.string().optional(),
    url: z.string().url().optional(),
    headers: z.record(z.string()).default({}),
    enabled: z.boolean().default(true),
  })
  .transform((raw, ctx) => {
    let transport = raw.transport ?? raw.type;
    if (transport === "streamable-http" || transport === "streamable_http") {
      transport = "http";
    }
    if (!transport) {
      if (raw.command) {
        transport = "stdio";
      } else if (raw.url) {
        transport = "http";
      } else {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          message: "MCP server config must specify either 'command' (stdio) or 'url' (http/sse)",
        });
        return z.NEVER;
      }
    }
    if (transport === "stdio" && !raw.command) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message: "stdio MCP server requires 'command'",
      });
      return z.NEVER;
    }
    if ((transport === "http" || transport === "sse") && !raw.url) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message: `${transport} MCP server requires 'url'`,
      });
      return z.NEVER;
    }
    return {
      transport: transport as "stdio" | "http" | "sse",
      command: raw.command,
      args: raw.args,
      env: raw.env,
      cwd: raw.cwd,
      url: raw.url,
      headers: raw.headers,
      enabled: raw.enabled,
    };
  });

export type McpServerConfig = z.output<typeof RawMcpServerSchema>;

export const SshConfigSchema = z.object({
  host: z.string().optional(),
  port: z.number().int().min(1).max(65535).optional(),
  identityFile: z.string().optional(),
  sshBinary: z.string().default("ssh"),
  extraArgs: z.array(z.string()).default([]),
  /**
   * How to share the single SSH TCP connection between the ACP stdio session
   * and the `-R` reverse MCP tunnel:
   * - `"single-process"` (default): one `ssh -T -R ... <host> <cmd>` process carrying both
   *   channels on a single SSH TCP connection (works on Linux, macOS, and Windows OpenSSH).
   * - `"control-master"`: OpenSSH `ControlMaster` (`-M -S <sock> -N -R ...`)
   *   opens ONE shared SSH TCP connection and binds the reverse tunnel; the ACP stdio
   *   session multiplexes over the exact same TCP connection (`-S <sock> -o ControlMaster=no`).
   */
  multiplexMode: z.enum(["single-process", "control-master"]).default("single-process"),
  controlPath: z.string().optional(),
  /** Prepend `$HOME/.local/bin` to remote PATH so `agy` is found in non-interactive SSH shells. */
  ensureLocalBinPath: z.boolean().default(true),
  /** Detect remote `$HOME` on stderr so empty `agent.remoteCwd` resolves to Host B's `$HOME`. */
  detectRemoteHome: z.boolean().default(true),
  /** Run agent locally without SSH (useful for local development/testing). */
  localMode: z.boolean().default(false),
});

export type SshConfig = z.output<typeof SshConfigSchema>;

export const AgentConfigSchema = z.object({
  command: z
    .union([z.string(), z.array(z.string())])
    .default(["agy", "acp"])
    .transform((v) => (typeof v === "string" ? splitShellWords(v) : v)),
  remoteCwd: z.string().default(""),
  model: z.string().optional(),
  autoApprove: z.boolean().default(false),
  sessionPerTurn: z.boolean().default(false),
  initTimeoutMs: z.number().positive().default(30_000),
  turnTimeoutMs: z.number().positive().default(300_000),
});

export type AgentConfig = z.output<typeof AgentConfigSchema>;

export const TunnelConfigSchema = z.object({
  localHost: z.string().default("127.0.0.1"),
  localPort: z.number().int().min(0).max(65535).default(0),
  remoteHost: z.string().default("127.0.0.1"),
  remotePort: z.number().int().min(0).max(65535).default(0),
  startupTimeoutMs: z.number().positive().default(15_000),
  serverAliveInterval: z.number().int().positive().default(15),
  serverAliveCountMax: z.number().int().positive().default(3),
});

export type TunnelConfig = z.output<typeof TunnelConfigSchema>;

export const ProxyModeConfigSchema = z.object({
  aggregate: z.boolean().default(false),
  aggregatedServerName: z.string().default("mcp-server-proxy"),
  prefixTools: z.enum(["auto", "always", "never"]).default("auto"),
  authToken: z.string().optional(),
});

export type ProxyModeConfig = z.output<typeof ProxyModeConfigSchema>;

export const ProxyConfigSchema = z.object({
  ssh: SshConfigSchema.default({}),
  agent: AgentConfigSchema.default({}),
  tunnel: TunnelConfigSchema.default({}),
  proxy: ProxyModeConfigSchema.default({}),
  mcpServers: z.record(RawMcpServerSchema).default({}),
});

export type ProxyConfig = z.output<typeof ProxyConfigSchema>;
export type ProxyConfigInput = z.input<typeof ProxyConfigSchema>;

export function parseProxyConfig(input: unknown): ProxyConfig {
  return ProxyConfigSchema.parse(input);
}

export function loadProxyConfigFile(filePath: string): ProxyConfig {
  const raw = JSON.parse(readFileSync(filePath, "utf8")) as unknown;
  return parseProxyConfig(raw);
}

export function validateConfigForRun(config: ProxyConfig): void {
  if (!config.ssh.localMode && !config.ssh.host) {
    throw new Error(
      "SSH host for Host B is required (set ssh.host in config or pass --host, or use --local)",
    );
  }
}

/** Minimal POSIX-like word splitter for CLI/config command strings. */
export function splitShellWords(input: string): string[] {
  const tokens: string[] = [];
  let current = "";
  let quote: "'" | '"' | null = null;
  let escape = false;

  for (let i = 0; i < input.length; i++) {
    const ch = input[i]!;
    if (escape) {
      current += ch;
      escape = false;
      continue;
    }
    if (ch === "\\" && quote !== "'") {
      escape = true;
      continue;
    }
    if (quote) {
      if (ch === quote) {
        quote = null;
      } else {
        current += ch;
      }
      continue;
    }
    if (ch === "'" || ch === '"') {
      quote = ch;
      continue;
    }
    if (/\s/.test(ch)) {
      if (current.length > 0) {
        tokens.push(current);
        current = "";
      }
      continue;
    }
    current += ch;
  }
  if (current.length > 0) {
    tokens.push(current);
  }
  return tokens;
}

/** Quote an argument safely for POSIX sh execution on Host B. */
export function posixShellQuote(arg: string): string {
  if (/^[a-zA-Z0-9_./:=+-]+$/.test(arg)) {
    return arg;
  }
  return `'${arg.replace(/'/g, `'\\''`)}'`;
}
