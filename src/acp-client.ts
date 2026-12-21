import {
  client as createAcpClientApp,
  methods,
  ndJsonStream,
  PROTOCOL_VERSION,
  RequestError,
  type ClientConnection,
  type InitializeResponse,
  type McpServer,
  type RequestPermissionResponse,
  type SendRequestOptions,
} from "@agentclientprotocol/sdk";
import type { ChildProcess } from "node:child_process";
import { posix as posixPath, win32 as win32Path } from "node:path";
import { createInterface } from "node:readline";
import { Readable, Writable } from "node:stream";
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

export interface AcpConfigOptionChoice {
  value: string;
  name: string;
  description?: string;
  group?: string;
  groupName?: string;
}

export interface AcpConfigOption {
  id: string;
  name: string;
  category?: string;
  type: string;
  currentValue: string;
  options: AcpConfigOptionChoice[];
}

export interface AcpNewSessionResult {
  sessionId: string;
  availableModels: AcpModelInfo[];
  currentModelId: string;
  configOptions: AcpConfigOption[];
  raw: Record<string, unknown>;
}

export type AcpSessionResult = AcpNewSessionResult;

function isAbsolutePath(value: string): boolean {
  return posixPath.isAbsolute(value) || win32Path.isAbsolute(value);
}

function parseSelectOption(
  item: unknown,
  groupMeta?: { group?: string; groupName?: string },
): AcpConfigOptionChoice | null {
  if (!item || typeof item !== "object" || Array.isArray(item)) return null;
  const o = item as Record<string, unknown>;
  if (typeof o.value !== "string") return null;
  return {
    value: o.value,
    name: typeof o.name === "string" ? o.name : o.value,
    ...(typeof o.description === "string" ? { description: o.description } : {}),
    ...(groupMeta?.group ? { group: groupMeta.group } : {}),
    ...(groupMeta?.groupName ? { groupName: groupMeta.groupName } : {}),
  };
}

/**
 * Parse ACP v1 `configOptions` into flat choice lists, supporting both
 * ungrouped (`SessionConfigSelectOption[]`) and grouped (`SessionConfigSelectGroup[]`)
 * select options.
 */
export function parseAcpConfigOptions(raw: unknown): AcpConfigOption[] {
  if (!Array.isArray(raw)) return [];
  const out: AcpConfigOption[] = [];
  for (const item of raw) {
    if (!item || typeof item !== "object" || Array.isArray(item)) continue;
    const obj = item as Record<string, unknown>;
    if (typeof obj.id !== "string" || !obj.id) continue;
    const rawOpts = Array.isArray(obj.options) ? obj.options : [];
    const options: AcpConfigOptionChoice[] = [];
    for (const opt of rawOpts) {
      if (!opt || typeof opt !== "object" || Array.isArray(opt)) continue;
      const o = opt as Record<string, unknown>;
      if (typeof o.value === "string") {
        const parsed = parseSelectOption(o);
        if (parsed) options.push(parsed);
      } else if (Array.isArray(o.options)) {
        const group =
          typeof o.group === "string"
            ? o.group
            : typeof o.groupId === "string"
              ? o.groupId
              : undefined;
        const groupName = typeof o.name === "string" ? o.name : group;
        for (const sub of o.options) {
          const parsed = parseSelectOption(sub, { group, groupName });
          if (parsed) options.push(parsed);
        }
      }
    }
    const currentValue =
      typeof obj.currentValue === "string"
        ? obj.currentValue
        : typeof obj.currentValue === "boolean"
          ? String(obj.currentValue)
          : "";
    out.push({
      id: obj.id,
      name: typeof obj.name === "string" ? obj.name : obj.id,
      ...(typeof obj.category === "string" ? { category: obj.category } : {}),
      type: typeof obj.type === "string" ? obj.type : "select",
      currentValue,
      options,
    });
  }
  return out;
}

/**
 * Resolve a user-supplied model identifier against a `model` config option's choices.
 * Matches exact option `value` first, then unique matches by option `name`,
 * or by opaque JSON `[provider, model]` tuple element.
 */
export function resolveModelConfigValue(
  modelConfig: AcpConfigOption,
  targetModel: string,
): string | undefined {
  const exact = modelConfig.options.find((o) => o.value === targetModel);
  if (exact) return exact.value;

  const byName = modelConfig.options.filter((o) => o.name === targetModel);
  if (byName.length === 1) return byName[0]!.value;

  const byTuple = modelConfig.options.filter((o) => {
    if (!o.value.startsWith("[")) return false;
    try {
      const parsed: unknown = JSON.parse(o.value);
      if (
        Array.isArray(parsed) &&
        parsed.length === 2 &&
        typeof parsed[0] === "string" &&
        typeof parsed[1] === "string"
      ) {
        return parsed[1] === targetModel || `${parsed[0]}/${parsed[1]}` === targetModel;
      }
    } catch {
      // ignore non-JSON opaque values
    }
    return false;
  });
  if (byTuple.length === 1) return byTuple[0]!.value;

  return undefined;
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

export function autoApprovePermission(params: Record<string, unknown>): RequestPermissionResponse {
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

export function autoDenyPermission(params: Record<string, unknown>): RequestPermissionResponse {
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

function normalizePermissionResponse(raw: Record<string, unknown>): RequestPermissionResponse {
  const outcome = raw.outcome;
  if (outcome && typeof outcome === "object" && !Array.isArray(outcome)) {
    const o = outcome as Record<string, unknown>;
    if (o.outcome === "selected" && typeof o.optionId === "string" && o.optionId) {
      return { outcome: { outcome: "selected", optionId: o.optionId } };
    }
  }
  return { outcome: { outcome: "cancelled" } };
}

/**
 * ACP (Agent Client Protocol) v1 client over stdio using `@agentclientprotocol/sdk`
 * (running on the shared SSH TCP connection to Host B).
 */
export class AcpClient {
  initResult: (InitializeResponse & Record<string, unknown>) | null = null;

  private readonly agentConfig: AgentConfig;
  private readonly permissionCallback?: PermissionCallback;
  private readonly globalUpdateCallback?: UpdateCallback;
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

  get supportsLoadSession(): boolean {
    if (!this.initResult) return false;
    const caps = (this.initResult.agentCapabilities ?? {}) as Record<string, unknown>;
    const sessionCaps = (caps.sessionCapabilities ?? caps.session_capabilities ?? {}) as Record<string, unknown>;
    return Boolean(caps.loadSession || caps.load_session || sessionCaps.load);
  }

  get supportsResumeSession(): boolean {
    if (!this.initResult) return false;
    const caps = (this.initResult.agentCapabilities ?? {}) as Record<string, unknown>;
    const sessionCaps = (caps.sessionCapabilities ?? caps.session_capabilities ?? {}) as Record<string, unknown>;
    return Boolean(sessionCaps.resume);
  }

  get supportsCloseSession(): boolean {
    if (!this.initResult) return false;
    const caps = (this.initResult.agentCapabilities ?? {}) as Record<string, unknown>;
    const sessionCaps = (caps.sessionCapabilities ?? caps.session_capabilities ?? {}) as Record<string, unknown>;
    return Boolean(sessionCaps.close);
  }

  async attachAndInitialize(channel: SpawnedAcpChannel): Promise<Record<string, unknown>> {
    if (this.proc && this.connection && this.initResult) {
      return this.initResult;
    }
    const proc = channel.process;
    if (!proc.stdin || !proc.stdout) {
      throw new AcpConnectionError("Spawned ACP process must have piped stdin and stdout");
    }

    this.closing = false;
    this.disconnectNotified = false;
    this.proc = proc;
    this.ownsSharedConnection = channel.ownsSharedConnection;
    this.externalStderrTail = channel.getStderrTail;
    this.stderrTail.length = 0;
    this.detectedRemoteHome = "";
    this.updateQueue = Promise.resolve();

    // Prevent unhandled 'error' events (e.g. EPIPE) if the subprocess exits mid-write.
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
        const rawParams = params as unknown as Record<string, unknown>;
        this.updateQueue = this.updateQueue
          .then(async () => {
            if (this.turnUpdateCallback) await this.turnUpdateCallback(rawParams);
            if (this.globalUpdateCallback) await this.globalUpdateCallback(rawParams);
          })
          .catch((err) => {
            this.log(
              `[ACP] Update handler error: ${err instanceof Error ? err.message : String(err)}`,
            );
          });
      })
      .onRequest(methods.client.session.requestPermission, async ({ params }) => {
        const rawParams = params as unknown as Record<string, unknown>;
        try {
          if (this.permissionCallback) {
            return normalizePermissionResponse(await this.permissionCallback(rawParams));
          }
          return this.agentConfig.autoApprove
            ? autoApprovePermission(rawParams)
            : autoDenyPermission(rawParams);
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
      connection.close(new AcpConnectionError(reason));
      notifyDisconnect(reason);
    });
    proc.once("error", (err) => {
      const reason = `ACP process error: ${err.message}`;
      connection.close(new AcpConnectionError(reason));
      notifyDisconnect(reason);
    });
    void connection.closed.then(() => {
      if (!this.closing) {
        notifyDisconnect("ACP connection closed");
      }
    });

    try {
      this.log("[ACP] Sending initialize...");
      const initRes = await this.sendSdkRequest(
        methods.agent.initialize,
        (opts) =>
          connection.agent.request(
            methods.agent.initialize,
            {
              protocolVersion: PROTOCOL_VERSION,
              clientCapabilities: {},
              clientInfo: { name: "remote-agent", version: "0.1.0" },
            },
            opts,
          ),
        this.agentConfig.initTimeoutMs,
      );
      this.initResult = initRes as InitializeResponse & Record<string, unknown>;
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
      throw new AcpError(
        "ACP session requires an absolute cwd (none provided and remote $HOME was not detected)",
      );
    }
    if (!isAbsolutePath(candidate)) {
      throw new AcpError(`ACP session cwd must be an absolute path: ${candidate}`);
    }
    return candidate;
  }

  async newSession(options: {
    cwd?: string;
    mcpServers?: AcpMcpServerHttp[];
    preferredModel?: string;
  } = {}): Promise<AcpNewSessionResult> {
    const cwd = this.resolveSessionCwd(options.cwd);
    const mcpServers: McpServer[] = options.mcpServers ?? [];
    this.log(`[ACP] Creating session (cwd=${cwd}, mcpServers=${mcpServers.map((s) => s.name).join(",")})`);

    const res = (await this.sendSdkRequest(
      methods.agent.session.new,
      (opts) =>
        this.connection!.agent.request(
          methods.agent.session.new,
          { cwd, mcpServers },
          opts,
        ),
      this.agentConfig.initTimeoutMs,
    )) as unknown as Record<string, unknown>;

    const parsed = this.parseSessionResponse(res, undefined);
    let currentModelId = parsed.currentModelId;
    let configOptions = parsed.configOptions;

    const targetModel = options.preferredModel ?? this.agentConfig.model;
    if (targetModel && targetModel !== currentModelId) {
      const modelConfig = configOptions.find((c) => c.id === "model" || c.category === "model");
      const resolvedValue = modelConfig
        ? resolveModelConfigValue(modelConfig, targetModel)
        : undefined;
      try {
        if (modelConfig && resolvedValue !== undefined) {
          if (resolvedValue !== currentModelId) {
            const updated = await this.setConfigOption(parsed.sessionId, modelConfig.id, resolvedValue);
            if (updated.length > 0) configOptions = updated;
          }
          currentModelId = resolvedValue;
        } else if (!modelConfig) {
          await this.setModel(parsed.sessionId, targetModel);
          currentModelId = targetModel;
        } else {
          this.log(`[ACP] Model "${targetModel}" not found in advertised configOptions`);
        }
      } catch (err) {
        this.log(
          `[ACP] Could not set model "${targetModel}": ${err instanceof Error ? err.message : String(err)}`,
        );
      }
    }

    this.log(`[ACP] Session ready: ${parsed.sessionId}`);
    return {
      sessionId: parsed.sessionId,
      availableModels: parsed.availableModels,
      currentModelId,
      configOptions,
      raw: res,
    };
  }

  async loadSession(options: {
    sessionId: string;
    cwd?: string;
    mcpServers?: AcpMcpServerHttp[];
    onUpdate?: UpdateCallback;
  }): Promise<AcpNewSessionResult> {
    const cwd = this.resolveSessionCwd(options.cwd);
    const mcpServers: McpServer[] = options.mcpServers ?? [];
    this.log(
      `[ACP] Loading session ${options.sessionId} (cwd=${cwd}, mcpServers=${mcpServers.map((s) => s.name).join(",")})`,
    );

    const prevTurnCb = this.turnUpdateCallback;
    if (options.onUpdate) {
      this.turnUpdateCallback = async (params) => {
        if (params.sessionId && params.sessionId !== options.sessionId) return;
        await options.onUpdate!(params);
      };
    }

    let res: Record<string, unknown>;
    try {
      res = (await this.sendSdkRequest(
        methods.agent.session.load,
        (opts) =>
          this.connection!.agent.request(
            methods.agent.session.load,
            { sessionId: options.sessionId, cwd, mcpServers },
            opts,
          ),
        this.agentConfig.initTimeoutMs,
      )) as unknown as Record<string, unknown>;
      await this.updateQueue;
    } finally {
      if (options.onUpdate) {
        this.turnUpdateCallback = prevTurnCb;
      }
    }

    const parsed = this.parseSessionResponse(res, options.sessionId);
    this.log(`[ACP] Session loaded: ${parsed.sessionId}`);
    return parsed;
  }

  async resumeSession(options: {
    sessionId: string;
    cwd?: string;
    mcpServers?: AcpMcpServerHttp[];
  }): Promise<AcpNewSessionResult> {
    const cwd = this.resolveSessionCwd(options.cwd);
    const mcpServers: McpServer[] = options.mcpServers ?? [];
    this.log(
      `[ACP] Resuming session ${options.sessionId} (cwd=${cwd}, mcpServers=${mcpServers.map((s) => s.name).join(",")})`,
    );

    const res = (await this.sendSdkRequest(
      methods.agent.session.resume,
      (opts) =>
        this.connection!.agent.request(
          methods.agent.session.resume,
          { sessionId: options.sessionId, cwd, mcpServers },
          opts,
        ),
      this.agentConfig.initTimeoutMs,
    )) as unknown as Record<string, unknown>;

    const parsed = this.parseSessionResponse(res, options.sessionId);
    this.log(`[ACP] Session resumed: ${parsed.sessionId}`);
    return parsed;
  }

  async setConfigOption(
    sessionId: string,
    configId: string,
    value: string,
  ): Promise<AcpConfigOption[]> {
    const res = await this.sendSdkRequest(
      methods.agent.session.setConfigOption,
      (opts) =>
        this.connection!.agent.request(
          methods.agent.session.setConfigOption,
          { sessionId, configId, value },
          opts,
        ),
      this.agentConfig.initTimeoutMs,
    );
    const configOptions = parseAcpConfigOptions(res.configOptions);
    this.log(`[ACP] Set config option ${configId}=${value}`);
    return configOptions;
  }

  async closeSession(sessionId: string): Promise<void> {
    await this.sendSdkRequest(
      methods.agent.session.close,
      (opts) =>
        this.connection!.agent.request(
          methods.agent.session.close,
          { sessionId },
          opts,
        ),
      this.agentConfig.initTimeoutMs,
    );
    this.log(`[ACP] Closed session: ${sessionId}`);
  }

  private parseSessionResponse(
    res: Record<string, unknown>,
    fallbackSessionId: string | undefined,
  ): AcpNewSessionResult {
    const sessionId =
      typeof res.sessionId === "string" && res.sessionId
        ? res.sessionId
        : (fallbackSessionId ?? "");
    if (!sessionId) {
      throw new AcpError(`ACP session response did not return a valid sessionId: ${JSON.stringify(res)}`);
    }

    const configOptions = parseAcpConfigOptions(res.configOptions);
    const modelConfig = configOptions.find((c) => c.id === "model" || c.category === "model");

    const modelsObj = (res.models ?? {}) as Record<string, unknown>;
    const rawModels = Array.isArray(modelsObj.availableModels) ? modelsObj.availableModels : [];
    let availableModels: AcpModelInfo[] = rawModels
      .filter((m): m is Record<string, unknown> => Boolean(m && typeof m === "object"))
      .filter((m) => typeof m.modelId === "string")
      .map((m) => ({
        modelId: String(m.modelId),
        name: typeof m.name === "string" ? m.name : String(m.modelId),
      }));

    if (availableModels.length === 0 && modelConfig && modelConfig.options.length > 0) {
      availableModels = modelConfig.options.map((o) => ({
        modelId: o.value,
        name: o.name,
      }));
    }

    const currentModelId =
      typeof modelsObj.currentModelId === "string" && modelsObj.currentModelId
        ? modelsObj.currentModelId
        : (modelConfig?.currentValue || availableModels[0]?.modelId || "");

    return {
      sessionId,
      availableModels,
      currentModelId,
      configOptions,
      raw: res,
    };
  }

  /** Legacy/unstable fallback for older ACP servers that do not expose a `model` config option. */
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
      rawResult = (await this.sendSdkRequest(
        methods.agent.session.prompt,
        (opts) =>
          this.connection!.agent.request(
            methods.agent.session.prompt,
            {
              sessionId,
              prompt: [{ type: "text", text }],
            },
            opts,
          ),
        options.timeoutMs ?? this.agentConfig.turnTimeoutMs,
      )) as unknown as Record<string, unknown>;
      await this.updateQueue;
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
    if (!this.isConnected || !this.connection) return;
    await this.connection.agent.notify(methods.agent.session.cancel, { sessionId });
  }

  async request(
    method: string,
    params?: Record<string, unknown>,
    timeoutMs = 60_000,
  ): Promise<Record<string, unknown>> {
    const res = await this.sendSdkRequest(
      method,
      (opts) =>
        this.connection!.agent.request<Record<string, unknown>, Record<string, unknown>>(
          method,
          params,
          opts,
        ),
      timeoutMs,
    );
    return (res && typeof res === "object" ? res : {}) as Record<string, unknown>;
  }

  async notify(method: string, params?: Record<string, unknown>): Promise<void> {
    if (!this.isConnected || !this.connection) return;
    await this.connection.agent.notify(method, params);
  }

  private async sendSdkRequest<T>(
    method: string,
    call: (options: SendRequestOptions) => Promise<T>,
    timeoutMs: number,
  ): Promise<T> {
    if (!this.isConnected || !this.connection) {
      throw new AcpConnectionError("ACP client is not connected");
    }
    const controller = new AbortController();
    let timedOut = false;
    const timer = setTimeout(() => {
      timedOut = true;
      controller.abort(new AcpError(`ACP request '${method}' timed out after ${timeoutMs}ms`));
    }, timeoutMs);

    try {
      return await call({
        cancellationSignal: controller.signal,
        stopWaitingOnCancel: true,
      });
    } catch (err) {
      if (timedOut) {
        throw new AcpError(`ACP request '${method}' timed out after ${timeoutMs}ms`);
      }
      if (err instanceof AcpError) {
        throw err;
      }
      if (err instanceof RequestError) {
        throw new AcpRpcError(err.code, err.message, err.data);
      }
      if (
        err &&
        typeof err === "object" &&
        "code" in err &&
        typeof (err as { code: unknown }).code === "number" &&
        "message" in err &&
        typeof (err as { message: unknown }).message === "string"
      ) {
        const rpc = err as { code: number; message: string; data?: unknown };
        throw new AcpRpcError(rpc.code, rpc.message, rpc.data);
      }
      const tail = this.getTail();
      const stderrTxt = tail.length > 0 ? `\nStderr:\n${tail.join("\n")}` : "";
      const message = err instanceof Error ? err.message : String(err);
      throw new AcpConnectionError(`ACP request '${method}' failed: ${message}${stderrTxt}`);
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
        conn.close(new AcpConnectionError("ACP client closed"));
      } catch {
        // ignore
      }
    }

    if (proc) {
      try {
        proc.stdin?.end();
      } catch {
        // ignore (stdin may already be locked/closed by Web WritableStream)
      }
      await terminateProcess(proc);
    }
  }
}
