import {
  client as createAcpClientApp,
  methods,
  ndJsonStream,
  PROTOCOL_VERSION,
  RequestError,
  type ClientConnection,
  type ClientContext,
  type InitializeResponse,
  type McpServer,
  type PromptResponse,
  type QuotaStatusResponse,
  type RequestPermissionRequest,
  type RequestPermissionResponse,
  type SendRequestOptions,
  type SessionConfigOption,
  type SessionConfigSelectOption,
  type SessionConfigSelectOptions,
  type SessionNotification,
  type SessionUpdate,
  type StopReason,
} from "@agentclientprotocol/sdk/unstable";
import type { ChildProcess } from "node:child_process";
import { posix as posixPath, win32 as win32Path } from "node:path";
import { createInterface } from "node:readline";
import { Readable, Writable } from "node:stream";
import type { AgentConfig } from "./config.js";
import { terminateProcess, type LogCallback, type SpawnedAcpChannel } from "./ssh-transport.js";

const REMOTE_HOME_RE = /^__REMOTE_AGENT_HOME__=(.+)$/;

export type UpdateCallback = (notification: SessionNotification) => void | Promise<void>;
export type QuotaUpdateCallback = (quota: QuotaStatusResponse) => void | Promise<void>;
export type PermissionCallback = (
  params: RequestPermissionRequest,
) => RequestPermissionResponse | Promise<RequestPermissionResponse>;
export type DisconnectCallback = (reason: string) => void;

export type SelectConfigOption = Extract<SessionConfigOption, { type: "select" }>;

export interface FlattenedConfigOptionChoice extends SessionConfigSelectOption {
  group?: string;
  groupName?: string;
}

export interface AcpSessionResult {
  sessionId: string;
  configOptions: SessionConfigOption[];
}

export interface TurnResult {
  sessionId: string;
  stopReason: StopReason;
  text: string;
  thoughts: string;
  toolCalls: Array<Extract<SessionUpdate, { sessionUpdate: "tool_call" | "tool_call_update" }>>;
  updates: SessionUpdate[];
  rawResult: PromptResponse;
}

function isAbsolutePath(value: string): boolean {
  return posixPath.isAbsolute(value) || win32Path.isAbsolute(value);
}

/** Flatten ungrouped or grouped ACP v1 `SessionConfigSelectOptions` into a uniform list. */
export function flattenSelectOptions(
  options: SessionConfigSelectOptions,
): FlattenedConfigOptionChoice[] {
  const out: FlattenedConfigOptionChoice[] = [];
  for (const item of options) {
    if ("value" in item) {
      out.push(item);
    } else {
      for (const opt of item.options) {
        out.push({ ...opt, group: item.group, groupName: item.name });
      }
    }
  }
  return out;
}

export function extractUpdateText(update: SessionUpdate): string {
  if (
    update.sessionUpdate === "user_message_chunk" ||
    update.sessionUpdate === "agent_message_chunk" ||
    update.sessionUpdate === "agent_thought_chunk"
  ) {
    return update.content.type === "text" ? update.content.text : "";
  }
  return "";
}

export function autoApprovePermission(params: RequestPermissionRequest): RequestPermissionResponse {
  for (const preferredKind of ["allow_once", "allow_always"] as const) {
    const match = params.options.find((opt) => opt.kind === preferredKind);
    if (match) {
      return { outcome: { outcome: "selected", optionId: match.optionId } };
    }
  }
  const nonReject = params.options.find(
    (opt) => opt.kind !== "reject_once" && opt.kind !== "reject_always",
  );
  if (nonReject) {
    return { outcome: { outcome: "selected", optionId: nonReject.optionId } };
  }
  return { outcome: { outcome: "cancelled" } };
}

export function autoDenyPermission(params: RequestPermissionRequest): RequestPermissionResponse {
  for (const preferredKind of ["reject_once", "reject_always"] as const) {
    const match = params.options.find((opt) => opt.kind === preferredKind);
    if (match) {
      return { outcome: { outcome: "selected", optionId: match.optionId } };
    }
  }
  return { outcome: { outcome: "cancelled" } };
}

/**
 * ACP (Agent Client Protocol) v1 client over stdio using `@agentclientprotocol/sdk`
 * (running on the shared SSH TCP connection to Host B).
 */
export class AcpClient {
  initResult: InitializeResponse | null = null;

  private readonly agentConfig: AgentConfig;
  private readonly permissionCallback?: PermissionCallback;
  private readonly globalUpdateCallback?: UpdateCallback;
  private readonly quotaUpdateCallback?: QuotaUpdateCallback;
  private readonly disconnectCallback?: DisconnectCallback;
  private readonly log: LogCallback;

  private proc: ChildProcess | null = null;
  private connection: ClientConnection | null = null;
  private ownsSharedConnection = false;
  private externalStderrTail?: () => string[];
  private detectedRemoteHome = "";
  private closing = false;
  private disconnectNotified = false;
  private readonly stderrTail: string[] = [];
  private turnUpdateCallback: UpdateCallback | null = null;
  private updateQueue: Promise<void> = Promise.resolve();
  private quotaUpdateQueue: Promise<void> = Promise.resolve();

  constructor(
    agentConfig: AgentConfig,
    options: {
      permissionCallback?: PermissionCallback;
      updateCallback?: UpdateCallback;
      quotaUpdateCallback?: QuotaUpdateCallback;
      onDisconnect?: DisconnectCallback;
      log?: LogCallback;
    } = {},
  ) {
    this.agentConfig = agentConfig;
    this.permissionCallback = options.permissionCallback;
    this.globalUpdateCallback = options.updateCallback;
    this.quotaUpdateCallback = options.quotaUpdateCallback;
    this.disconnectCallback = options.onDisconnect;
    this.log = options.log ?? (() => {});
  }

  get isConnected(): boolean {
    return (
      this.proc !== null &&
      this.proc.exitCode === null &&
      !this.proc.killed &&
      this.connection !== null &&
      !this.connection.signal.aborted
    );
  }

  get remoteHome(): string {
    return this.detectedRemoteHome;
  }

  get agentInfo(): { name: string; version: string } {
    return {
      name: this.initResult?.agentInfo?.name ?? "ACP Agent",
      version: this.initResult?.agentInfo?.version ?? "",
    };
  }

  get supportsHttpMcp(): boolean {
    return Boolean(this.initResult?.agentCapabilities?.mcpCapabilities?.http);
  }

  get supportsLoadSession(): boolean {
    return Boolean(this.initResult?.agentCapabilities?.loadSession);
  }

  get supportsResumeSession(): boolean {
    return Boolean(this.initResult?.agentCapabilities?.sessionCapabilities?.resume);
  }

  get supportsCloseSession(): boolean {
    return Boolean(this.initResult?.agentCapabilities?.sessionCapabilities?.close);
  }

  get supportsQuota(): boolean {
    return Boolean(this.initResult?.agentCapabilities?.quota);
  }

  async attachAndInitialize(channel: SpawnedAcpChannel): Promise<InitializeResponse> {
    if (this.proc && this.connection && this.initResult) {
      return this.initResult;
    }
    const proc = channel.process;
    if (!proc.stdin || !proc.stdout) {
      throw new Error("Spawned ACP process must have piped stdin and stdout");
    }

    this.closing = false;
    this.disconnectNotified = false;
    this.proc = proc;
    this.ownsSharedConnection = channel.ownsSharedConnection;
    this.externalStderrTail = channel.getStderrTail;
    this.stderrTail.length = 0;
    this.detectedRemoteHome = "";
    this.updateQueue = Promise.resolve();
    this.quotaUpdateQueue = Promise.resolve();

    proc.stdin.on("error", () => {});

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

    const app = createAcpClientApp({ name: "remote-agent" })
      .onNotification(methods.client.session.update, ({ params }) => {
        this.updateQueue = this.updateQueue
          .then(async () => {
            if (this.turnUpdateCallback) await this.turnUpdateCallback(params);
            if (this.globalUpdateCallback) await this.globalUpdateCallback(params);
          })
          .catch((err) => {
            this.log(
              `[ACP] Update handler error: ${err instanceof Error ? err.message : String(err)}`,
            );
          });
      })
      .onNotification(methods.client.quota.statusUpdate, ({ params }) => {
        if (!this.quotaUpdateCallback) return;
        this.quotaUpdateQueue = this.quotaUpdateQueue
          .then(async () => {
            await this.quotaUpdateCallback?.(params);
          })
          .catch((err) => {
            this.log(
              `[ACP] Quota update handler error: ${err instanceof Error ? err.message : String(err)}`,
            );
          });
      })
      .onRequest(methods.client.session.requestPermission, async ({ params }) => {
        try {
          if (this.permissionCallback) {
            return await this.permissionCallback(params);
          }
          return this.agentConfig.autoApprove
            ? autoApprovePermission(params)
            : autoDenyPermission(params);
        } catch {
          return { outcome: { outcome: "cancelled" } };
        }
      })
      .onRequest("*", ({ method }) => {
        this.log(`[ACP] Unhandled agent request: ${method}`);
        throw RequestError.methodNotFound(method);
      });

    const stream = ndJsonStream(
      Writable.toWeb(proc.stdin) as unknown as WritableStream<Uint8Array>,
      Readable.toWeb(proc.stdout) as unknown as ReadableStream<Uint8Array>,
    );
    const connection = app.connect(stream);
    this.connection = connection;

    const notifyDisconnect = (reason: string) => {
      if (this.closing || this.disconnectNotified) return;
      this.disconnectNotified = true;
      const tail = this.getTail().slice(-6).join(" | ");
      this.disconnectCallback?.(tail ? `${reason}: ${tail}` : reason);
    };

    proc.once("exit", (code, signal) => {
      const reason = `ACP process exited (code=${code ?? "null"}, signal=${signal ?? "null"})`;
      connection.close(new Error(reason));
      notifyDisconnect(reason);
    });
    proc.once("error", (err) => {
      const reason = `ACP process error: ${err.message}`;
      connection.close(err);
      notifyDisconnect(reason);
    });
    void connection.closed.then(() => {
      if (!this.closing) {
        notifyDisconnect("ACP connection closed");
      }
    });

    try {
      this.log("[ACP] Sending initialize...");
      this.initResult = await this.callWithTimeout(
        methods.agent.initialize,
        this.agentConfig.initTimeoutMs,
        (agent, opts) =>
          agent.request(
            methods.agent.initialize,
            {
              protocolVersion: PROTOCOL_VERSION,
              clientCapabilities: {},
              clientInfo: { name: "remote-agent", version: "0.1.0" },
            },
            opts,
          ),
      );
      this.log(`[ACP] Initialized: ${this.agentInfo.name} ${this.agentInfo.version}`.trim());
      return this.initResult;
    } catch (err) {
      await this.close();
      throw err;
    }
  }

  private resolveSessionCwd(cwd?: string): string {
    const candidate = (cwd || this.agentConfig.remoteCwd || this.detectedRemoteHome).trim();
    if (!candidate) {
      throw new Error(
        "ACP session requires an absolute cwd (none provided and remote $HOME was not detected)",
      );
    }
    if (!isAbsolutePath(candidate)) {
      throw new Error(`ACP session cwd must be an absolute path: ${candidate}`);
    }
    return candidate;
  }

  async newSession(options: {
    cwd?: string;
    mcpServers?: McpServer[];
    preferredModel?: string;
  } = {}): Promise<AcpSessionResult> {
    const cwd = this.resolveSessionCwd(options.cwd);
    const mcpServers = options.mcpServers ?? [];
    this.log(`[ACP] Creating session (cwd=${cwd}, mcpServers=${mcpServers.map((s) => s.name).join(",")})`);

    const res = await this.callWithTimeout(
      methods.agent.session.new,
      this.agentConfig.initTimeoutMs,
      (agent, opts) => agent.request(methods.agent.session.new, { cwd, mcpServers }, opts),
    );

    let configOptions = res.configOptions ?? [];
    const targetModel = options.preferredModel ?? this.agentConfig.model;
    if (targetModel) {
      const modelOpt = configOptions.find(
        (c): c is SelectConfigOption =>
          c.type === "select" && (c.id === "model" || c.category === "model"),
      );
      if (modelOpt && targetModel !== modelOpt.currentValue) {
        const choices = flattenSelectOptions(modelOpt.options);
        const match =
          choices.find((o) => o.value === targetModel) ??
          choices.find((o) => o.name === targetModel);
        if (match && match.value !== modelOpt.currentValue) {
          try {
            configOptions = await this.setConfigOption(res.sessionId, modelOpt.id, match.value);
          } catch (err) {
            this.log(
              `[ACP] Could not set model "${targetModel}": ${err instanceof Error ? err.message : String(err)}`,
            );
          }
        }
      }
    }

    this.log(`[ACP] Session ready: ${res.sessionId}`);
    return { sessionId: res.sessionId, configOptions };
  }

  async loadSession(options: {
    sessionId: string;
    cwd?: string;
    mcpServers?: McpServer[];
    onUpdate?: UpdateCallback;
  }): Promise<AcpSessionResult> {
    const cwd = this.resolveSessionCwd(options.cwd);
    const mcpServers = options.mcpServers ?? [];
    this.log(
      `[ACP] Loading session ${options.sessionId} (cwd=${cwd}, mcpServers=${mcpServers.map((s) => s.name).join(",")})`,
    );

    const prevTurnCb = this.turnUpdateCallback;
    if (options.onUpdate) {
      this.turnUpdateCallback = async (notification) => {
        if (notification.sessionId !== options.sessionId) return;
        await options.onUpdate!(notification);
      };
    }

    try {
      const res = await this.callWithTimeout(
        methods.agent.session.load,
        this.agentConfig.initTimeoutMs,
        (agent, opts) =>
          agent.request(
            methods.agent.session.load,
            { sessionId: options.sessionId, cwd, mcpServers },
            opts,
          ),
      );
      await this.updateQueue;
      this.log(`[ACP] Session loaded: ${options.sessionId}`);
      return { sessionId: options.sessionId, configOptions: res.configOptions ?? [] };
    } finally {
      if (options.onUpdate) {
        this.turnUpdateCallback = prevTurnCb;
      }
    }
  }

  async resumeSession(options: {
    sessionId: string;
    cwd?: string;
    mcpServers?: McpServer[];
  }): Promise<AcpSessionResult> {
    const cwd = this.resolveSessionCwd(options.cwd);
    const mcpServers = options.mcpServers ?? [];
    this.log(
      `[ACP] Resuming session ${options.sessionId} (cwd=${cwd}, mcpServers=${mcpServers.map((s) => s.name).join(",")})`,
    );

    const res = await this.callWithTimeout(
      methods.agent.session.resume,
      this.agentConfig.initTimeoutMs,
      (agent, opts) =>
        agent.request(
          methods.agent.session.resume,
          { sessionId: options.sessionId, cwd, mcpServers },
          opts,
        ),
    );
    this.log(`[ACP] Session resumed: ${options.sessionId}`);
    return { sessionId: options.sessionId, configOptions: res.configOptions ?? [] };
  }

  async setConfigOption(
    sessionId: string,
    configId: string,
    value: string,
  ): Promise<SessionConfigOption[]> {
    const res = await this.callWithTimeout(
      methods.agent.session.setConfigOption,
      this.agentConfig.initTimeoutMs,
      (agent, opts) =>
        agent.request(
          methods.agent.session.setConfigOption,
          { sessionId, configId, value },
          opts,
        ),
    );
    this.log(`[ACP] Set config option ${configId}=${value}`);
    return res.configOptions;
  }

  async closeSession(sessionId: string): Promise<void> {
    await this.callWithTimeout(
      methods.agent.session.close,
      this.agentConfig.initTimeoutMs,
      (agent, opts) => agent.request(methods.agent.session.close, { sessionId }, opts),
    );
    this.log(`[ACP] Closed session: ${sessionId}`);
  }

  async prompt(
    sessionId: string,
    text: string,
    options: { onUpdate?: UpdateCallback; timeoutMs?: number } = {},
  ): Promise<TurnResult> {
    const textChunks: string[] = [];
    const thoughtChunks: string[] = [];
    const toolCalls: Array<Extract<SessionUpdate, { sessionUpdate: "tool_call" | "tool_call_update" }>> = [];
    const updates: SessionUpdate[] = [];

    this.turnUpdateCallback = async (notification) => {
      if (notification.sessionId !== sessionId) return;
      const update = notification.update;
      updates.push(update);
      if (update.sessionUpdate === "agent_message_chunk") {
        const chunk = extractUpdateText(update);
        if (chunk) textChunks.push(chunk);
      } else if (update.sessionUpdate === "agent_thought_chunk") {
        const chunk = extractUpdateText(update);
        if (chunk) thoughtChunks.push(chunk);
      } else if (
        update.sessionUpdate === "tool_call" ||
        update.sessionUpdate === "tool_call_update"
      ) {
        toolCalls.push(update);
      }
      if (options.onUpdate) {
        await options.onUpdate(notification);
      }
    };

    try {
      const rawResult = await this.callWithTimeout(
        methods.agent.session.prompt,
        options.timeoutMs ?? this.agentConfig.turnTimeoutMs,
        (agent, opts) =>
          agent.request(
            methods.agent.session.prompt,
            { sessionId, prompt: [{ type: "text", text }] },
            opts,
          ),
      );
      await this.updateQueue;
      return {
        sessionId,
        stopReason: rawResult.stopReason,
        text: textChunks.join(""),
        thoughts: thoughtChunks.join(""),
        toolCalls,
        updates,
        rawResult,
      };
    } finally {
      this.turnUpdateCallback = null;
    }
  }

  async cancel(sessionId: string): Promise<void> {
    if (!this.isConnected || !this.connection) return;
    await this.connection.agent.notify(methods.agent.session.cancel, { sessionId });
  }

  async getQuotaStatus(timeoutMs?: number): Promise<QuotaStatusResponse> {
    return await this.callWithTimeout(
      methods.agent.quota.status,
      timeoutMs ?? this.agentConfig.initTimeoutMs,
      (agent, opts) => agent.request(methods.agent.quota.status, {}, opts),
    );
  }

  private async callWithTimeout<T>(
    method: string,
    timeoutMs: number,
    call: (agent: ClientContext, opts: SendRequestOptions) => Promise<T>,
  ): Promise<T> {
    if (!this.isConnected || !this.connection) {
      throw new Error("ACP client is not connected");
    }
    const controller = new AbortController();
    let timedOut = false;
    const timer = setTimeout(() => {
      timedOut = true;
      controller.abort(new Error(`ACP request '${method}' timed out after ${timeoutMs}ms`));
    }, timeoutMs);

    try {
      return await call(this.connection.agent, {
        cancellationSignal: controller.signal,
        stopWaitingOnCancel: true,
      });
    } catch (err) {
      if (timedOut) {
        throw new Error(`ACP request '${method}' timed out after ${timeoutMs}ms`);
      }
      throw err;
    } finally {
      clearTimeout(timer);
    }
  }

  private getTail(): string[] {
    if (this.stderrTail.length > 0) return this.stderrTail;
    return this.externalStderrTail ? this.externalStderrTail() : [];
  }

  async close(): Promise<void> {
    this.closing = true;
    const conn = this.connection;
    const proc = this.proc;
    this.connection = null;
    this.proc = null;
    this.initResult = null;

    if (conn) {
      try {
        conn.close(new Error("ACP client closed"));
      } catch {
        // ignore
      }
    }

    if (proc) {
      try {
        proc.stdin?.end();
      } catch {
        // ignore
      }
      await terminateProcess(proc);
    }
  }
}
