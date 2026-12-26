import { spawn, type ChildProcess } from "node:child_process";
import { randomBytes } from "node:crypto";
import { unlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import { createInterface } from "node:readline";
import { posixShellQuote, type AgentConfig, type SshConfig, type TunnelConfig } from "./config.js";

const ALLOCATED_PORT_RE = /Allocated port (\d+) for remote forward/i;
const FORWARD_SUCCESS_RE = /remote forward success for:\s*listen\s+[^:]+:(\d+)/i;
const ALL_FORWARDS_RE = /All remote forwarding requests processed/i;
const REMOTE_HOME_RE = /^__REMOTE_AGENT_HOME__=(.+)$/;
const ENV_ASSIGNMENT_RE = /^([A-Za-z_][A-Za-z0-9_]*)=(.*)$/;

export type LogCallback = (line: string) => void;

export interface RemoteExecResult {
  stdout: string;
  stderr: string;
}

/**
 * Split leading `KEY=val` environment assignment tokens from a command array.
 */
export function splitLeadingEnvAssignments(command: string[]): {
  env: Record<string, string>;
  args: string[];
} {
  const env: Record<string, string> = {};
  let idx = 0;
  while (idx < command.length) {
    const token = command[idx]!;
    const match = ENV_ASSIGNMENT_RE.exec(token);
    if (!match) break;
    env[match[1]!] = match[2]!;
    idx++;
  }
  return { env, args: command.slice(idx) };
}

function formatShellExec(command: string[]): string {
  const { env, args } = splitLeadingEnvAssignments(command);
  if (args.length === 0) {
    throw new SshTransportError("Remote command has no executable after environment assignments");
  }
  const envPrefix = Object.entries(env).map(
    ([key, value]) => `${key}=${posixShellQuote(value)}`,
  );
  const quotedArgs = args.map(posixShellQuote);
  return [...envPrefix, "exec", ...quotedArgs].join(" ");
}

export class SshTransportError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "SshTransportError";
  }
}

export interface SpawnedAcpChannel {
  process: ChildProcess;
  /** True when the ACP process itself IS the shared SSH connection (single-process mode). */
  ownsSharedConnection: boolean;
  /** Shared stderr reader tail when `ownsSharedConnection` is true. */
  getStderrTail?: () => string[];
}

/**
 * Shared SSH TCP connection manager for Host A -> Host B.
 *
 * Ensures the ACP stdio session and the `-R` reverse MCP port forward share
 * ONE single SSH TCP connection:
 *   - `single-process` (default): A single `ssh -T -R ... <host> <agentCmd>` process
 *     carries both the reverse tunnel and ACP stdio on one TCP connection (portable
 *     across Linux, macOS, and Windows OpenSSH).
 *   - `control-master`: Master `ssh -M -S <sock> -N -R ...` owns the single TCP
 *     connection and reverse tunnel; `spawnAcpChannel()` runs
 *     `ssh -S <sock> -o ControlMaster=no -T <host> <agentCmd>` multiplexed over the
 *     exact same TCP socket.
 *   - `localMode`: Bypass SSH completely (local loopback + direct subprocess).
 */
export class SshSharedTransport {
  private readonly sshConfig: SshConfig;
  private readonly tunnelConfig: TunnelConfig;
  private readonly localPort: number;
  private readonly log: LogCallback;

  private masterProc: ChildProcess | null = null;
  private singleProcessAcp: ChildProcess | null = null;
  private controlSocketPath: string | null = null;
  private activeRemotePort: number | null = null;
  private detectedRemoteHome = "";
  private readonly stderrTail: string[] = [];

  constructor(
    sshConfig: SshConfig,
    tunnelConfig: TunnelConfig,
    localPort: number,
    options: { log?: LogCallback } = {},
  ) {
    this.sshConfig = sshConfig;
    this.tunnelConfig = tunnelConfig;
    this.localPort = localPort;
    this.log = options.log ?? (() => {});
  }

  get remoteHost(): string {
    return this.sshConfig.localMode ? this.tunnelConfig.localHost : this.tunnelConfig.remoteHost;
  }

  get remotePort(): number {
    if (this.activeRemotePort === null) {
      throw new SshTransportError("SshSharedTransport has not been started");
    }
    return this.activeRemotePort;
  }

  get remoteHome(): string {
    return this.detectedRemoteHome;
  }

  get controlPath(): string | null {
    return this.controlSocketPath;
  }

  get isAlive(): boolean {
    if (this.sshConfig.localMode) return this.activeRemotePort !== null;
    const proc = this.masterProc ?? this.singleProcessAcp;
    return proc !== null && proc.exitCode === null && !proc.killed;
  }

  getStderrTail(): string[] {
    return [...this.stderrTail];
  }

  private baseSshArgs(): string[] {
    const args: string[] = [];
    if (this.sshConfig.port !== undefined) {
      args.push("-p", String(this.sshConfig.port));
    }
    if (this.sshConfig.identityFile) {
      args.push("-i", this.sshConfig.identityFile);
    }
    args.push(...this.sshConfig.extraArgs);
    return args;
  }

  private buildLocalEnv(envOverrides: Record<string, string>): NodeJS.ProcessEnv {
    const env: NodeJS.ProcessEnv = { ...process.env };
    if (this.sshConfig.ensureLocalBinPath && env.HOME && !("PATH" in envOverrides)) {
      const localBin = join(env.HOME, ".local", "bin");
      const currentPath = env.PATH ?? "";
      if (!currentPath.split(delimiter).includes(localBin)) {
        env.PATH = currentPath ? `${localBin}${delimiter}${currentPath}` : localBin;
      }
    }
    return { ...env, ...envOverrides };
  }

  formatRemoteCommand(agentCommand: string[]): string {
    const parts: string[] = [];
    if (this.sshConfig.detectRemoteHome) {
      parts.push(`printf '__REMOTE_AGENT_HOME__=%s\\n' "$HOME" >&2`);
    }
    if (this.sshConfig.ensureLocalBinPath) {
      parts.push(`export PATH="$HOME/.local/bin:$PATH"`);
    }
    parts.push(formatShellExec(agentCommand));
    return parts.join("; ");
  }

  formatRemoteExecCommand(command: string[]): string {
    const parts: string[] = [];
    if (this.sshConfig.ensureLocalBinPath) {
      parts.push(`export PATH="$HOME/.local/bin:$PATH"`);
    }
    parts.push(formatShellExec(command));
    return parts.join("; ");
  }

  buildExecArgs(command: string[]): string[] {
    if (!this.sshConfig.host) {
      throw new SshTransportError("ssh.host must be set to execute remote command");
    }
    const remoteCmd = this.formatRemoteExecCommand(command);
    if (
      this.sshConfig.multiplexMode === "control-master" &&
      this.controlSocketPath &&
      this.isAlive
    ) {
      return [
        ...this.baseSshArgs(),
        "-S",
        this.controlSocketPath,
        "-o",
        "ControlMaster=no",
        "-o",
        "BatchMode=yes",
        "-T",
        this.sshConfig.host,
        remoteCmd,
      ];
    }
    return [
      ...this.baseSshArgs(),
      "-T",
      "-o",
      "BatchMode=yes",
      this.sshConfig.host,
      remoteCmd,
    ];
  }

  buildMasterArgs(controlPath: string): string[] {
    if (!this.sshConfig.host) {
      throw new SshTransportError("ssh.host must be set to open shared SSH connection");
    }
    const t = this.tunnelConfig;
    const bindSpec = `${t.remoteHost}:${t.remotePort}:${t.localHost}:${this.localPort}`;
    const args = [
      ...this.baseSshArgs(),
      "-M",
      "-S",
      controlPath,
      "-N",
      "-T",
      "-o",
      "ControlPersist=no",
      "-o",
      "BatchMode=yes",
      "-o",
      "ExitOnForwardFailure=yes",
      "-o",
      `ServerAliveInterval=${t.serverAliveInterval}`,
      "-o",
      `ServerAliveCountMax=${t.serverAliveCountMax}`,
    ];
    if (t.remotePort > 0) {
      args.push("-v");
    }
    args.push("-R", bindSpec, this.sshConfig.host);
    return args;
  }

  buildMuxAcpArgs(controlPath: string, agentCommand: string[]): string[] {
    if (!this.sshConfig.host) {
      throw new SshTransportError("ssh.host must be set to open multiplexed ACP channel");
    }
    return [
      ...this.baseSshArgs(),
      "-S",
      controlPath,
      "-o",
      "ControlMaster=no",
      "-o",
      "BatchMode=yes",
      "-T",
      this.sshConfig.host,
      this.formatRemoteCommand(agentCommand),
    ];
  }

  buildSingleProcessArgs(agentCommand: string[]): string[] {
    if (!this.sshConfig.host) {
      throw new SshTransportError("ssh.host must be set to open shared SSH connection");
    }
    const t = this.tunnelConfig;
    const bindSpec = `${t.remoteHost}:${t.remotePort}:${t.localHost}:${this.localPort}`;
    return [
      ...this.baseSshArgs(),
      "-T",
      "-o",
      "BatchMode=yes",
      "-o",
      "ExitOnForwardFailure=yes",
      "-o",
      `ServerAliveInterval=${t.serverAliveInterval}`,
      "-o",
      `ServerAliveCountMax=${t.serverAliveCountMax}`,
      "-R",
      bindSpec,
      this.sshConfig.host,
      this.formatRemoteCommand(agentCommand),
    ];
  }

  /**
   * Establish the shared SSH TCP connection and reverse MCP tunnel.
   *
   * In `single-process` mode (default), `agentConfig` must be provided because
   * the same SSH process also launches the remote ACP agent.
   */
  async start(agentConfig?: AgentConfig): Promise<number> {
    if (this.activeRemotePort !== null) return this.activeRemotePort;

    if (this.sshConfig.localMode) {
      this.activeRemotePort = this.localPort;
      this.log(`[SSH] Local mode enabled (port ${this.activeRemotePort})`);
      return this.activeRemotePort;
    }

    if (this.sshConfig.multiplexMode === "single-process") {
      if (!agentConfig) {
        throw new SshTransportError("single-process mode requires agentConfig in start()");
      }
      const args = this.buildSingleProcessArgs(agentConfig.command);
      this.log(`[SSH] Spawning single-process: ${this.sshConfig.sshBinary} ${args.slice(0, -1).join(" ")} <remote-acp-cmd>`);
      const proc = spawn(this.sshConfig.sshBinary, args, {
        stdio: ["pipe", "pipe", "pipe"],
      });
      this.singleProcessAcp = proc;
      try {
        // When remotePort > 0 in single-process mode, OpenSSH binds -R before
        // starting the remote command (or exits via ExitOnForwardFailure=yes),
        // so we attach stderr reader immediately and resolve the known port.
        if (this.tunnelConfig.remotePort > 0) {
          this.attachStderrReader(proc);
          this.activeRemotePort = this.tunnelConfig.remotePort;
        } else {
          this.activeRemotePort = await this.waitForReverseTunnelReady(proc);
        }
        return this.activeRemotePort;
      } catch (err) {
        await this.close();
        throw err;
      }
    }

    // OpenSSH ControlMaster mode (one shared SSH TCP connection)
    const ctlPath =
      this.sshConfig.controlPath ??
      join(tmpdir(), `ra-${randomBytes(6).toString("hex")}.sock`);
    this.controlSocketPath = ctlPath;

    const args = this.buildMasterArgs(ctlPath);
    this.log(`[SSH] Spawning ControlMaster: ${this.sshConfig.sshBinary} ${args.join(" ")}`);
    const proc = spawn(this.sshConfig.sshBinary, args, {
      stdio: ["ignore", "ignore", "pipe"],
    });
    this.masterProc = proc;

    try {
      this.activeRemotePort = await this.waitForReverseTunnelReady(proc);
      return this.activeRemotePort;
    } catch (err) {
      await this.close();
      throw err;
    }
  }

  /**
   * Open the ACP stdio channel over the already-open shared SSH TCP connection.
   */
  spawnAcpChannel(agentConfig: AgentConfig): SpawnedAcpChannel {
    if (this.sshConfig.localMode) {
      const { env: envOverrides, args } = splitLeadingEnvAssignments(agentConfig.command);
      const [cmd, ...rest] = args;
      if (!cmd) throw new SshTransportError("agent.command is empty");
      const proc = spawn(cmd, rest, {
        stdio: ["pipe", "pipe", "pipe"],
        env: this.buildLocalEnv(envOverrides),
      });
      return { process: proc, ownsSharedConnection: false };
    }

    if (this.sshConfig.multiplexMode === "single-process") {
      if (!this.singleProcessAcp) {
        throw new SshTransportError("SshSharedTransport.start() must be called first");
      }
      return {
        process: this.singleProcessAcp,
        ownsSharedConnection: true,
        getStderrTail: () => this.getStderrTail(),
      };
    }

    if (!this.controlSocketPath || !this.isAlive) {
      throw new SshTransportError("Shared SSH ControlMaster is not running");
    }

    const args = this.buildMuxAcpArgs(this.controlSocketPath, agentConfig.command);
    this.log(`[SSH] Spawning mux ACP channel: ${this.sshConfig.sshBinary} ${args.slice(0, -1).join(" ")} <remote-acp-cmd>`);
    const proc = spawn(this.sshConfig.sshBinary, args, {
      stdio: ["pipe", "pipe", "pipe"],
    });
    return { process: proc, ownsSharedConnection: false };
  }

  /**
   * Execute a short-lived command on the same target host (local subprocess in
   * `localMode`, multiplexed over the ControlMaster socket in `control-master`
   * mode, or a lightweight `ssh -T -o BatchMode=yes` invocation in
   * `single-process` mode).
   */
  execRemoteCommand(
    command: string[],
    options: { timeoutMs?: number } = {},
  ): Promise<RemoteExecResult> {
    if (command.length === 0) {
      return Promise.reject(new SshTransportError("Remote command is empty"));
    }

    const timeoutMs = options.timeoutMs ?? 15_000;
    let proc: ChildProcess;

    if (this.sshConfig.localMode) {
      const { env: envOverrides, args } = splitLeadingEnvAssignments(command);
      const [cmd, ...rest] = args;
      if (!cmd) {
        return Promise.reject(
          new SshTransportError("Remote command has no executable after environment assignments"),
        );
      }
      proc = spawn(cmd, rest, {
        stdio: ["ignore", "pipe", "pipe"],
        env: this.buildLocalEnv(envOverrides),
      });
    } else {
      let sshArgs: string[];
      try {
        sshArgs = this.buildExecArgs(command);
      } catch (err) {
        return Promise.reject(err);
      }
      this.log(
        `[SSH] Executing remote command: ${this.sshConfig.sshBinary} ${sshArgs.slice(0, -1).join(" ")} <remote-cmd>`,
      );
      proc = spawn(this.sshConfig.sshBinary, sshArgs, {
        stdio: ["ignore", "pipe", "pipe"],
      });
    }

    return new Promise<RemoteExecResult>((resolve, reject) => {
      const stdoutChunks: Buffer[] = [];
      const stderrChunks: Buffer[] = [];
      let settled = false;

      const finish = (err: Error | null, result?: RemoteExecResult) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        if (err) reject(err);
        else resolve(result!);
      };

      const timer = setTimeout(() => {
        void terminateProcess(proc, 1000);
        finish(new SshTransportError(`Remote command timed out after ${timeoutMs}ms`));
      }, timeoutMs);

      proc.stdout?.on("data", (chunk: Buffer | string) => {
        stdoutChunks.push(typeof chunk === "string" ? Buffer.from(chunk) : chunk);
      });
      proc.stderr?.on("data", (chunk: Buffer | string) => {
        stderrChunks.push(typeof chunk === "string" ? Buffer.from(chunk) : chunk);
      });

      proc.once("error", (err) => {
        finish(new SshTransportError(`Failed to execute remote command: ${err.message}`));
      });

      proc.once("close", (code, signal) => {
        const stdout = Buffer.concat(stdoutChunks).toString("utf8");
        const stderr = Buffer.concat(stderrChunks).toString("utf8");
        if (code !== 0) {
          const detail = stderr.trim();
          finish(
            new SshTransportError(
              `Remote command exited with code ${code ?? "null"}${signal ? ` (signal ${signal})` : ""}${detail ? `: ${detail}` : ""}`,
            ),
          );
          return;
        }
        finish(null, { stdout, stderr });
      });
    });
  }

  private attachStderrReader(
    proc: ChildProcess,
    onLine?: (line: string) => void,
  ): void {
    this.stderrTail.length = 0;
    if (!proc.stderr) return;
    const rl = createInterface({ input: proc.stderr, crlfDelay: Infinity });
    rl.on("line", (line) => {
      const homeMatch = REMOTE_HOME_RE.exec(line);
      if (homeMatch?.[1]) {
        this.detectedRemoteHome = homeMatch[1].trim();
        this.log(`[SSH] Remote $HOME: ${this.detectedRemoteHome}`);
        return;
      }

      this.stderrTail.push(line);
      if (this.stderrTail.length > 100) this.stderrTail.shift();
      this.log(`[SSH stderr] ${line}`);
      onLine?.(line);
    });
  }

  private waitForReverseTunnelReady(proc: ChildProcess): Promise<number> {
    return new Promise<number>((resolve, reject) => {
      let settled = false;
      const done = (err: Error | null, port?: number) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        if (err) reject(err);
        else resolve(port!);
      };

      const timer = setTimeout(() => {
        done(
          new SshTransportError(
            `Timed out after ${this.tunnelConfig.startupTimeoutMs}ms waiting for shared SSH reverse tunnel to ${this.sshConfig.host}. Stderr:\n${this.formatStderr()}`,
          ),
        );
      }, this.tunnelConfig.startupTimeoutMs);

      proc.once("error", (err) => {
        done(
          new SshTransportError(
            `Failed to spawn SSH '${this.sshConfig.sshBinary}': ${err.message}`,
          ),
        );
      });

      proc.once("exit", (code, signal) => {
        done(
          new SshTransportError(
            `Shared SSH connection exited prematurely (code=${code}, signal=${signal}). Stderr:\n${this.formatStderr()}`,
          ),
        );
      });

      this.attachStderrReader(proc, (line) => {
        if (settled) return;
        const m = ALLOCATED_PORT_RE.exec(line);
        if (m?.[1]) {
          const port = Number.parseInt(m[1], 10);
          this.log(
            `[SSH] Reverse tunnel allocated remote port ${this.remoteHost}:${port} -> ${this.tunnelConfig.localHost}:${this.localPort}`,
          );
          done(null, port);
          return;
        }
        if (this.tunnelConfig.remotePort > 0) {
          const m2 = FORWARD_SUCCESS_RE.exec(line);
          if (m2?.[1]) {
            done(null, Number.parseInt(m2[1], 10));
            return;
          }
          if (ALL_FORWARDS_RE.test(line)) {
            done(null, this.tunnelConfig.remotePort);
          }
        }
      });
    });
  }

  private formatStderr(): string {
    return this.stderrTail.length > 0 ? this.stderrTail.join("\n") : "(no stderr)";
  }

  async close(): Promise<void> {
    const proc = this.masterProc ?? this.singleProcessAcp;
    this.masterProc = null;
    this.singleProcessAcp = null;
    this.activeRemotePort = null;
    this.detectedRemoteHome = "";

    const ctlPath = this.controlSocketPath;
    this.controlSocketPath = null;

    if (proc && proc.exitCode === null) {
      await terminateProcess(proc);
    }

    if (ctlPath) {
      try {
        unlinkSync(ctlPath);
      } catch {
        // Socket already cleaned up by ssh
      }
    }
  }
}

export async function terminateProcess(proc: ChildProcess, graceMs = 3000): Promise<void> {
  if (proc.exitCode !== null) return;
  await new Promise<void>((resolve) => {
    let finished = false;
    const done = () => {
      if (finished) return;
      finished = true;
      clearTimeout(timer);
      resolve();
    };
    proc.once("exit", done);
    try {
      proc.kill("SIGTERM");
    } catch {
      done();
      return;
    }
    const timer = setTimeout(() => {
      try {
        proc.kill("SIGKILL");
      } catch {
        // already dead
      }
      setTimeout(done, 500);
    }, graceMs);
  });
}
