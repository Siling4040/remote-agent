import type { ChildProcess } from "node:child_process";
import { createInterface } from "node:readline";
import type { AgentConfig } from "./config.js";
import { terminateProcess, type LogCallback, type SpawnedAcpChannel } from "./ssh-transport.js";

const REMOTE_HOME_RE = /^__REMOTE_AGENT_HOME__=(.+)$/;

export type UpdateCallback = (params: Record<string, unknown>) => void | Promise<void>;
export type PermissionCallback = (
  params: Record<string, unknown>,
) => Record<string, unknown> | Promise<Record<string, unknown>>;
export type DisconnectCallback = (reason: string) => void;

export class AcpError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "AcpError";
  }
}

export class AcpRpcError extends AcpError {
  readonly code: number;
  readonly rpcMessage: string;
  readonly data: unknown;

  constructor(code: number, message: string, data?: unknown) {
    super(`ACP JSON-RPC error ${code}: ${message}`);
    this.name = "AcpRpcError";
    this.code = code;
    this.rpcMessage = message;
    this.data = data;
  }
}

export class AcpConnectionError extends AcpError {
  constructor(message: string) {
    super(message);
    this.name = "AcpConnectionError";
  }
}

export interface AcpMcpServerHttp {
  type: "http";
  name: string;
  url: string;
  headers: Array<{ name: string; value: string }>;
}

export interface AcpModelInfo {
  modelId: string;
  name: string;
}

export interface AcpNewSessionResult {
  sessionId: string;
  availableModels: AcpModelInfo[];
  currentModelId: string;
  raw: Record<string, unknown>;
}

export interface TurnResult {
  sessionId: string;
  stopReason: string;
  text: string;
  thoughts: string;
  toolCalls: Array<Record<string, unknown>>;
  updates: Array<Record<string, unknown>>;
  rawResult: Record<string, unknown>;
}

export function extractUpdateText(update: Record<string, unknown>): {
  kind: string | undefined;
  text: string;
} {
  const kind =
    typeof update.sessionUpdate === "string"
      ? update.sessionUpdate
      : typeof update.type === "string"
        ? update.type
        : undefined;

  const content = update.content;
  let text = "";
  if (typeof content === "string") {
    text = content;
  } else if (content && typeof content === "object" && !Array.isArray(content)) {
    const obj = content as Record<string, unknown>;
    if (obj.type === "text" && typeof obj.text === "string") {
      text = obj.text;
    }
  } else if (Array.isArray(content)) {
    const parts: string[] = [];
    for (const item of content) {
      if (item && typeof item === "object") {
        const obj = item as Record<string, unknown>;
        if (obj.type === "text" && typeof obj.text === "string") {
          parts.push(obj.text);
        }
      }
    }
    text = parts.join("");
  }
  return { kind, text };
}

export function autoApprovePermission(params: Record<string, unknown>): Record<string, unknown> {
  const options = Array.isArray(params.options)
    ? (params.options as Array<Record<string, unknown>>)
    : [];
  for (const preferredKind of ["allow_once", "allow_always"]) {
    for (const opt of options) {
      if (opt.kind === preferredKind) {
        const optId = opt.optionId ?? opt.id;
        if (typeof optId === "string" && optId) {
          return { outcome: { outcome: "selected", optionId: optId } };
        }
      }
    }
  }
  for (const opt of options) {
    const optId = opt.optionId ?? opt.id;
    if (typeof optId === "string" && optId && !String(opt.kind ?? "").toLowerCase().includes("reject")) {
      return { outcome: { outcome: "selected", optionId: optId } };
    }
  }
  return { outcome: { outcome: "cancelled" } };
}

export function autoDenyPermission(params: Record<string, unknown>): Record<string, unknown> {
  const options = Array.isArray(params.options)
    ? (params.options as Array<Record<string, unknown>>)
    : [];
  for (const preferredKind of ["reject_once", "reject_always"]) {
    for (const opt of options) {
      if (opt.kind === preferredKind) {
        const optId = opt.optionId ?? opt.id;
        if (typeof optId === "string" && optId) {
          return { outcome: { outcome: "selected", optionId: optId } };
        }
      }
    }
  }
  return { outcome: { outcome: "cancelled" } };
}

interface PendingRequest {
  resolve: (value: Record<string, unknown>) => void;
  reject: (err: Error) => void;
  timer: NodeJS.Timeout;
}

/**
 * ACP (Agent Client Protocol) JSON-RPC 2.0 client over stdio
 * (running on the shared SSH TCP connection to Host B).
 */
export class AcpClient {
  initResult: Record<string, unknown> | null = null;

  private readonly agentConfig: AgentConfig;
  private readonly permissionCallback?: PermissionCallback;
  private readonly globalUpdateCallback?: UpdateCallback;
  private readonly disconnectCallback?: DisconnectCallback;
  private readonly log: LogCallback;

  private proc: ChildProcess | null = null;
  private ownsSharedConnection = false;
  private externalStderrTail?: () => string[];
  private detectedRemoteHome = "";
  private closing = false;
  private nextId = 0;
  private readonly pending = new Map<number, PendingRequest>();
  private readonly stderrTail: string[] = [];
  private turnUpdateCallback: UpdateCallback | null = null;

  constructor(
    agentConfig: AgentConfig,
    options: {
      permissionCallback?: PermissionCallback;
      updateCallback?: UpdateCallback;
      onDisconnect?: DisconnectCallback;
      log?: LogCallback;
    } = {},
  ) {
    this.agentConfig = agentConfig;
    this.permissionCallback = options.permissionCallback;
    this.globalUpdateCallback = options.updateCallback;
    this.disconnectCallback = options.onDisconnect;
    this.log = options.log ?? (() => {});
  }

  get isConnected(): boolean {
    return this.proc !== null && this.proc.exitCode === null && !this.proc.killed;
  }

  get remoteHome(): string {
    return this.detectedRemoteHome;
  }

  get agentInfo(): { name: string; version: string } {
    const raw = (this.initResult?.agentInfo ?? {}) as Record<string, unknown>;
    return {
      name: typeof raw.name === "string" ? raw.name : "ACP Agent",
      version: typeof raw.version === "string" ? raw.version : "",
    };
  }

  get supportsHttpMcp(): boolean {
    if (!this.initResult) return false;
    const caps = (this.initResult.agentCapabilities ?? {}) as Record<string, unknown>;
    const mcpCaps = (caps.mcpCapabilities ?? caps.mcp_capabilities ?? {}) as Record<string, unknown>;
    return Boolean(mcpCaps.http);
  }

  async attachAndInitialize(channel: SpawnedAcpChannel): Promise<Record<string, unknown>> {
    if (this.proc) {
      return this.initResult!;
    }
    const proc = channel.process;
    if (!proc.stdin || !proc.stdout) {
      throw new AcpConnectionError("Spawned ACP process must have piped stdin and stdout");
    }

    this.closing = false;
    this.proc = proc;
    this.ownsSharedConnection = channel.ownsSharedConnection;
    this.externalStderrTail = channel.getStderrTail;
    this.stderrTail.length = 0;
    this.detectedRemoteHome = "";

    if (proc.stderr && !this.ownsSharedConnection) {
      const errRl = createInterface({ input: proc.stderr, crlfDelay: Infinity });
      errRl.on("line", (line) => {
        const homeMatch = REMOTE_HOME_RE.exec(line);
        if (homeMatch?.[1]) {
          this.detectedRemoteHome = homeMatch[1].trim();
          this.log(`[ACP] Remote $HOME: ${this.detectedRemoteHome}`);
          return;
        }
        this.stderrTail.push(line);
        if (this.stderrTail.length > 100) this.stderrTail.shift();
        this.log(`[ACP stderr] ${line}`);
      });
    }

    const outRl = createInterface({ input: proc.stdout, crlfDelay: Infinity });
    outRl.on("line", (line) => {
      const trimmed = line.trim();
      if (!trimmed) return;
      let parsed: unknown;
      try {
        parsed = JSON.parse(trimmed);
      } catch {
        this.log(`[ACP stdout non-JSON] ${trimmed.slice(0, 200)}`);
        return;
      }
      if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
        void this.handleIncoming(parsed as Record<string, unknown>);
      }
    });

    proc.once("exit", (code, signal) => {
      const reason = `ACP process exited (code=${code ?? "null"}, signal=${signal ?? "null"})`;
      this.failPending(reason);
      if (!this.closing) {
        const tail = this.getTail().slice(-6).join(" | ");
        this.disconnectCallback?.(tail ? `${reason}: ${tail}` : reason);
      }
    });
    proc.once("error", (err) => {
      const reason = `ACP process error: ${err.message}`;
      this.failPending(reason);
      if (!this.closing) {
        this.disconnectCallback?.(reason);
      }
    });

    try {
      this.log("[ACP] Sending initialize...");
      this.initResult = await this.request(
        "initialize",
        {
          protocolVersion: 1,
          clientCapabilities: {},
          clientInfo: { name: "remote-agent", version: "0.1.0" },
        },
        this.agentConfig.initTimeoutMs,
      );
      this.log(`[ACP] Initialized: ${this.agentInfo.name} ${this.agentInfo.version}`.trim());
      return this.initResult;
    } catch (err) {
      await this.close();
      throw err;
    }
  }

  async newSession(options: {
    cwd?: string;
    mcpServers?: AcpMcpServerHttp[];
    preferredModel?: string;
  } = {}): Promise<AcpNewSessionResult> {
    const cwd = options.cwd || this.agentConfig.remoteCwd || this.detectedRemoteHome || ".";
    const mcpServers = options.mcpServers ?? [];
    this.log(`[ACP] Creating session (cwd=${cwd}, mcpServers=${mcpServers.map((s) => s.name).join(",")})`);

    const res = await this.request(
      "session/new",
      { cwd, mcpServers },
      this.agentConfig.initTimeoutMs,
    );

    const sessionId = typeof res.sessionId === "string" ? res.sessionId : "";
    if (!sessionId) {
      throw new AcpError(`ACP session/new did not return a valid sessionId: ${JSON.stringify(res)}`);
    }

    const modelsObj = (res.models ?? {}) as Record<string, unknown>;
    const rawModels = Array.isArray(modelsObj.availableModels) ? modelsObj.availableModels : [];
    const availableModels: AcpModelInfo[] = rawModels
      .filter((m): m is Record<string, unknown> => Boolean(m && typeof m === "object"))
      .filter((m) => typeof m.modelId === "string")
      .map((m) => ({
        modelId: String(m.modelId),
        name: typeof m.name === "string" ? m.name : String(m.modelId),
      }));

    let currentModelId =
      typeof modelsObj.currentModelId === "string"
        ? modelsObj.currentModelId
        : (availableModels[0]?.modelId ?? "");

    const targetModel = options.preferredModel ?? this.agentConfig.model;
    if (targetModel && targetModel !== currentModelId) {
      try {
        await this.setModel(sessionId, targetModel);
        currentModelId = targetModel;
      } catch (err) {
        this.log(
          `[ACP] Could not set model "${targetModel}": ${err instanceof Error ? err.message : String(err)}`,
        );
      }
    }

    this.log(`[ACP] Session ready: ${sessionId}`);
    return {
      sessionId,
      availableModels,
      currentModelId,
      raw: res,
    };
  }

  async setModel(sessionId: string, modelId: string): Promise<void> {
    await this.request(
      "session/set_model",
      { sessionId, modelId },
      this.agentConfig.initTimeoutMs,
    );
    this.log(`[ACP] Selected model: ${modelId}`);
  }

  async prompt(
    sessionId: string,
    text: string,
    options: { onUpdate?: UpdateCallback; timeoutMs?: number } = {},
  ): Promise<TurnResult> {
    const textChunks: string[] = [];
    const thoughtChunks: string[] = [];
    const toolCalls: Array<Record<string, unknown>> = [];
    const updates: Array<Record<string, unknown>> = [];

    this.turnUpdateCallback = async (params) => {
      if (params.sessionId && params.sessionId !== sessionId) return;
      const update = params.update;
      if (!update || typeof update !== "object" || Array.isArray(update)) return;
      const u = update as Record<string, unknown>;
      updates.push(u);
      const { kind, text: chunk } = extractUpdateText(u);
      if (kind === "agent_message_chunk" && chunk) {
        textChunks.push(chunk);
      } else if (kind === "agent_thought_chunk" && chunk) {
        thoughtChunks.push(chunk);
      } else if (kind === "tool_call" || kind === "tool_call_update") {
        toolCalls.push(u);
      }
      if (options.onUpdate) {
        await options.onUpdate(params);
      }
    };

    let rawResult: Record<string, unknown>;
    try {
      rawResult = await this.request(
        "session/prompt",
        {
          sessionId,
          prompt: [{ type: "text", text }],
        },
        options.timeoutMs ?? this.agentConfig.turnTimeoutMs,
      );
    } finally {
      this.turnUpdateCallback = null;
    }

    return {
      sessionId,
      stopReason: typeof rawResult.stopReason === "string" ? rawResult.stopReason : "end_turn",
      text: textChunks.join(""),
      thoughts: thoughtChunks.join(""),
      toolCalls,
      updates,
      rawResult,
    };
  }

  async cancel(sessionId: string): Promise<void> {
    await this.notify("session/cancel", { sessionId });
  }

  request(
    method: string,
    params?: Record<string, unknown>,
    timeoutMs = 60_000,
  ): Promise<Record<string, unknown>> {
    if (!this.isConnected) {
      return Promise.reject(new AcpConnectionError("ACP client is not connected"));
    }

    this.nextId += 1;
    const reqId = this.nextId;

    return new Promise<Record<string, unknown>>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(reqId);
        reject(new AcpError(`ACP request '${method}' timed out after ${timeoutMs}ms`));
      }, timeoutMs);

      this.pending.set(reqId, { resolve, reject, timer });

      const payload: Record<string, unknown> = {
        jsonrpc: "2.0",
        id: reqId,
        method,
      };
      if (params !== undefined) payload.params = params;

      this.sendJson(payload).catch((err) => {
        const entry = this.pending.get(reqId);
        if (entry) {
          clearTimeout(entry.timer);
          this.pending.delete(reqId);
          reject(err instanceof Error ? err : new Error(String(err)));
        }
      });
    });
  }

  async notify(method: string, params?: Record<string, unknown>): Promise<void> {
    if (!this.isConnected) return;
    const payload: Record<string, unknown> = { jsonrpc: "2.0", method };
    if (params !== undefined) payload.params = params;
    await this.sendJson(payload);
  }

  private sendJson(obj: Record<string, unknown>): Promise<void> {
    const proc = this.proc;
    if (!proc || !proc.stdin || proc.stdin.destroyed) {
      return Promise.reject(new AcpConnectionError("ACP stdin is closed"));
    }
    const line = `${JSON.stringify(obj)}\n`;
    return new Promise<void>((resolve, reject) => {
      proc.stdin!.write(line, "utf8", (err) => {
        if (err) reject(new AcpConnectionError(`Failed writing ACP stdin: ${err.message}`));
        else resolve();
      });
    });
  }

  private async handleIncoming(msg: Record<string, unknown>): Promise<void> {
    const hasMethod = typeof msg.method === "string";
    const hasId = msg.id !== undefined && msg.id !== null;

    if (!hasMethod && hasId) {
      const reqId = Number(msg.id);
      const entry = this.pending.get(reqId);
      if (!entry) return;
      clearTimeout(entry.timer);
      this.pending.delete(reqId);

      if (msg.error && typeof msg.error === "object") {
        const errObj = msg.error as Record<string, unknown>;
        entry.reject(
          new AcpRpcError(
            Number(errObj.code ?? -32000),
            String(errObj.message ?? "Unknown ACP error"),
            errObj.data,
          ),
        );
      } else {
        entry.resolve((msg.result as Record<string, unknown>) ?? {});
      }
      return;
    }

    if (hasMethod && !hasId) {
      if (msg.method === "session/update") {
        const params = (msg.params as Record<string, unknown>) ?? {};
        if (this.turnUpdateCallback) await this.turnUpdateCallback(params);
        if (this.globalUpdateCallback) await this.globalUpdateCallback(params);
      }
      return;
    }

    if (hasMethod && hasId) {
      void this.handleAgentRequest(msg);
    }
  }

  private async handleAgentRequest(msg: Record<string, unknown>): Promise<void> {
    const reqId = msg.id;
    const method = String(msg.method);
    const params = (msg.params as Record<string, unknown>) ?? {};

    if (method === "session/request_permission") {
      try {
        let result: Record<string, unknown>;
        if (this.permissionCallback) {
          result = await this.permissionCallback(params);
        } else if (this.agentConfig.autoApprove) {
          result = autoApprovePermission(params);
        } else {
          result = autoDenyPermission(params);
        }
        await this.sendJson({ jsonrpc: "2.0", id: reqId, result });
      } catch {
        await this.sendJson({
          jsonrpc: "2.0",
          id: reqId,
          result: { outcome: { outcome: "cancelled" } },
        });
      }
      return;
    }

    this.log(`[ACP] Unhandled agent request: ${method}`);
    await this.sendJson({
      jsonrpc: "2.0",
      id: reqId,
      error: { code: -32601, message: `Method not supported by client: ${method}` },
    });
  }

  private getTail(): string[] {
    if (this.stderrTail.length > 0) return this.stderrTail;
    return this.externalStderrTail ? this.externalStderrTail() : [];
  }

  private failPending(reason: string): void {
    if (this.pending.size === 0) return;
    const tail = this.getTail();
    const stderrTxt = tail.length > 0 ? tail.join("\n") : "(no stderr)";
    const err = new AcpConnectionError(`${reason}. Stderr:\n${stderrTxt}`);
    for (const entry of this.pending.values()) {
      clearTimeout(entry.timer);
      entry.reject(err);
    }
    this.pending.clear();
  }

  async close(): Promise<void> {
    this.closing = true;
    const proc = this.proc;
    this.proc = null;
    this.initResult = null;

    if (proc) {
      try {
        proc.stdin?.end();
      } catch {
        // ignore
      }
      await terminateProcess(proc);
    }
    this.failPending("ACP client closed");
  }
}
