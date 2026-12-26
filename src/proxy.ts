import type {
  McpServer,
  QuotaStatusResponse,
  SessionConfigOption,
  SessionNotification,
} from "@agentclientprotocol/sdk/unstable";
import {
  AcpClient,
  flattenSelectOptions,
  type DisconnectCallback,
  type PermissionCallback,
  type QuotaUpdateCallback,
  type SelectConfigOption,
  type TurnResult,
  type UpdateCallback,
} from "./acp-client.js";
import {
  deriveAgyUsageCommand,
  isAgyAgent,
  parseAgyUsageOutput,
} from "./agy-quota.js";
import {
  parseProxyConfig,
  validateConfigForRun,
  type McpServerConfig,
  type ProxyConfig,
  type ProxyConfigInput,
} from "./config.js";
import { McpHttpProxy } from "./http-proxy.js";
import { McpHub, type InMemoryMcpServer } from "./mcp-hub.js";
import { SshSharedTransport, type LogCallback } from "./ssh-transport.js";

export class SessionLockedError extends Error {
  readonly sessionId: string;

  constructor(sessionId: string, message?: string) {
    super(message ?? `Session "${sessionId}" is currently locked by another client.`);
    this.name = "SessionLockedError";
    this.sessionId = sessionId;
  }
}

export interface SessionHistoryRecord {
  sessionId: string;
  title: string;
  remoteHost: string;
  remoteCwd: string;
  modelId?: string;
  effort?: string;
  createdAt: number;
  updatedAt: number;
}

export interface SessionHistoryListItem extends SessionHistoryRecord {
  isCurrent: boolean;
  locked: boolean;
}

export interface SessionHistoryStorageCallbacks {
  /** Persist or update a session record created or updated on this client. */
  save: (record: SessionHistoryRecord) => void | Promise<void>;
  /** Load all saved session records. */
  loadAll: () => SessionHistoryRecord[] | Promise<SessionHistoryRecord[]>;
  /** Optional: delete a saved session record. */
  remove?: (sessionId: string) => void | Promise<void>;
  /**
   * Optional lock acquisition callback (e.g. cross-process / cross-client lock).
   * Return true if the lock was acquired (or already owned by this caller),
   * or false if another client currently holds the lock.
   */
  acquireLock?: (sessionId: string) => boolean | Promise<boolean>;
  /** Optional: release the lock held by this caller for sessionId. */
  releaseLock?: (sessionId: string) => void | Promise<void>;
  /** Optional: check whether another client currently holds a lock on sessionId. */
  isLocked?: (sessionId: string) => boolean | Promise<boolean>;
}

export interface RemoteAgentProxyOptions {
  permissionCallback?: PermissionCallback;
  updateCallback?: UpdateCallback;
  quotaUpdateCallback?: QuotaUpdateCallback;
  onDisconnect?: DisconnectCallback;
  log?: LogCallback;
  sessionHistory?: SessionHistoryStorageCallbacks;
}

export interface SessionInfo {
  sessionId: string;
  title: string;
  remoteHost: string;
  remoteMcpPort: number;
  localMcpPort: number;
  remoteCwd: string;
  agentName: string;
  agentVersion: string;
  configOptions: SessionConfigOption[];
}

function findEffortOption(configOptions: SessionConfigOption[]): SelectConfigOption | undefined {
  return configOptions.find(
    (opt): opt is SelectConfigOption =>
      opt.type === "select" &&
      (opt.id === "thought_level" ||
        opt.category === "thought_level" ||
        opt.id === "effort" ||
        opt.id === "reasoning_effort"),
  );
}

function findModelOption(configOptions: SessionConfigOption[]): SelectConfigOption | undefined {
  return configOptions.find(
    (opt): opt is SelectConfigOption =>
      opt.type === "select" && (opt.id === "model" || opt.category === "model"),
  );
}

function deriveFallbackTitle(promptText: string): string {
  const singleLine = promptText.replace(/\s+/g, " ").trim();
  if (!singleLine) return "";
  return singleLine.length > 72 ? `${singleLine.slice(0, 71)}…` : singleLine;
}

/**
 * Host A MCP server proxy + shared SSH TCP transport (ACP stdio + reverse tunnel -R).
 *
 * Startup order:
 *   1. Connect `McpHub` as an MCP client to all registered backend MCP servers on Host A
 *      (in-memory via `InMemoryTransport`, `stdio`, Streamable `http`, or `sse`).
 *   2. Start local `McpHttpProxy` (Streamable HTTP + random Bearer token) on Host A.
 *   3. Open `SshSharedTransport` — ONE shared SSH TCP connection to Host B carrying both
 *      the `-R` reverse MCP port forward and the ACP stdio channel (`single-process` by
 *      default, or `control-master`).
 *   4. Perform ACP `initialize`.
 *
 * Turn flow (`sendMessage`):
 *   - Opens `session/new` registering the proxied MCP server URL(s) on Host B's loopback
 *     port + Bearer token (reused across turns unless `sessionPerTurn` or `newSession`).
 *   - Sends `session/prompt`, streams `session/update`, forwards any Host B MCP calls
 *     through the shared SSH reverse tunnel -> `McpHttpProxy` -> `McpHub` -> backend MCP
 *     server, and returns the final `TurnResult`.
 */
export class RemoteAgentProxy {
  readonly config: ProxyConfig;
  readonly hub: McpHub;
  readonly httpProxy: McpHttpProxy;

  sshTransport: SshSharedTransport | null = null;
  acp: AcpClient | null = null;
  sessionId: string | null = null;
  sessionInfo: SessionInfo | null = null;

  private readonly permissionCallback?: PermissionCallback;
  private readonly updateCallback?: UpdateCallback;
  private readonly quotaUpdateCallback?: QuotaUpdateCallback;
  private readonly disconnectCallback?: DisconnectCallback;
  private readonly log: LogCallback;
  private sessionHistory?: SessionHistoryStorageCallbacks;
  private started = false;

  private sessionCreatedAt = 0;
  private sessionHasActivity = false;
  private sessionTitleFromAgent = false;
  private lockedSessionId: string | null = null;
  private loadingSessionId: string | null = null;
  private loadingSessionTitle: string | null = null;

  constructor(config: ProxyConfig | ProxyConfigInput, options: RemoteAgentProxyOptions = {}) {
    this.config = parseProxyConfig(config);
    this.permissionCallback = options.permissionCallback;
    this.updateCallback = options.updateCallback;
    this.quotaUpdateCallback = options.quotaUpdateCallback;
    this.disconnectCallback = options.onDisconnect;
    this.log = options.log ?? (() => {});
    this.sessionHistory = options.sessionHistory;

    this.hub = new McpHub(this.config.mcpServers, {
      prefixTools: this.config.proxy.prefixTools,
    });
    this.httpProxy = new McpHttpProxy(this.hub, {
      host: this.config.tunnel.localHost,
      port: this.config.tunnel.localPort,
      authToken: this.config.proxy.authToken,
      serverName: this.config.proxy.aggregatedServerName,
      log: this.log,
    });
  }

  get isStarted(): boolean {
    return this.started && Boolean(this.acp?.isConnected) && Boolean(this.sshTransport?.isAlive);
  }

  private get isAgyFallback(): boolean {
    if (!this.acp) return false;
    return isAgyAgent(this.config.agent.command, this.acp.agentInfo.name);
  }

  get supportsQuota(): boolean {
    if (!this.started || !this.acp?.isConnected) return false;
    return this.acp.supportsQuota || this.isAgyFallback;
  }

  /**
   * Register callbacks for persisting and locking client-opened sessions (for `/resume`).
   */
  registerSessionHistoryStorage(callbacks: SessionHistoryStorageCallbacks): void {
    this.sessionHistory = callbacks;
  }

  registerMcpServer(name: string, serverConfig: McpServerConfig): void {
    this.hub.register(name, serverConfig);
  }

  /**
   * Register an in-process `@modelcontextprotocol/sdk` MCP server (`McpServer` or `Server`).
   * Connected directly to `McpHub` over `InMemoryTransport.createLinkedPair()`.
   */
  registerInMemoryServer(name: string, server: InMemoryMcpServer): void {
    this.hub.registerInMemory(name, server);
  }

  async start(): Promise<void> {
    if (this.started) return;
    validateConfigForRun(this.config);

    try {
      // 1. Connect Host A MCP client hub (in-memory + external stdio/http/sse)
      await this.hub.start();

      // 2. Start Host A local Streamable HTTP MCP proxy
      const localPort = await this.httpProxy.start();

      // 3. Establish the ONE shared SSH TCP connection + reverse tunnel (-R)
      this.sshTransport = new SshSharedTransport(
        this.config.ssh,
        this.config.tunnel,
        localPort,
        { log: this.log },
      );
      await this.sshTransport.start(this.config.agent);

      // 4. Open ACP stdio channel on the same shared SSH TCP connection & initialize
      const acpChannel = this.sshTransport.spawnAcpChannel(this.config.agent);
      this.acp = new AcpClient(this.config.agent, {
        permissionCallback: this.permissionCallback,
        updateCallback: (params) => this.handleInternalUpdate(params),
        quotaUpdateCallback: this.quotaUpdateCallback,
        onDisconnect: (reason) => {
          this.started = false;
          this.sessionId = null;
          this.sessionInfo = null;
          this.sessionHasActivity = false;
          this.sessionTitleFromAgent = false;
          void this.releaseCurrentLock();
          this.disconnectCallback?.(reason);
        },
        log: this.log,
      });
      await this.acp.attachAndInitialize(acpChannel);

      this.started = true;
    } catch (err) {
      await this.close();
      throw err;
    }
  }

  buildAcpMcpServers(): McpServer[] {
    if (!this.sshTransport) {
      throw new Error("RemoteAgentProxy is not started");
    }
    const names = this.hub.serverNames;
    if (names.length === 0) return [];

    const baseUrl = `http://${this.sshTransport.remoteHost}:${this.sshTransport.remotePort}`;
    const headers = [
      { name: "Authorization", value: `Bearer ${this.httpProxy.authToken}` },
    ];

    if (this.config.proxy.aggregate) {
      return [
        {
          type: "http",
          name: this.config.proxy.aggregatedServerName,
          url: `${baseUrl}/mcp`,
          headers,
        },
      ];
    }

    return names.map((name) => ({
      type: "http",
      name,
      url: `${baseUrl}/mcp/${encodeURIComponent(name)}`,
      headers,
    }));
  }

  async openSession(cwd?: string): Promise<string> {
    const info = await this.openSessionWithInfo({ cwd });
    return info.sessionId;
  }

  async openSessionWithInfo(options: {
    cwd?: string;
    preferredModel?: string;
  } = {}): Promise<SessionInfo> {
    if (!this.started || !this.acp) {
      throw new Error("RemoteAgentProxy is not started");
    }
    if (!this.sshTransport || !this.sshTransport.isAlive) {
      throw new Error("Shared SSH transport is no longer alive");
    }

    const previousSessionId = this.sessionId;
    const previousLocked = this.lockedSessionId;

    const resolvedCwd =
      options.cwd?.trim() ||
      this.config.agent.remoteCwd.trim() ||
      this.sshTransport.remoteHome ||
      this.acp.remoteHome ||
      (this.config.ssh.localMode ? process.cwd() : "/");

    const mcpServers = this.buildAcpMcpServers();
    const res = await this.acp.newSession({
      cwd: resolvedCwd,
      mcpServers,
      preferredModel: options.preferredModel,
    });

    await this.acquireLockFor(res.sessionId);

    if (previousSessionId && previousSessionId !== res.sessionId) {
      await this.closeRemoteSessionQuietly(previousSessionId);
    }
    if (previousLocked && previousLocked !== res.sessionId && this.sessionHistory?.releaseLock) {
      await Promise.resolve(this.sessionHistory.releaseLock(previousLocked)).catch(() => {});
    }

    const now = Date.now();
    this.sessionCreatedAt = now;
    this.sessionHasActivity = false;
    this.sessionTitleFromAgent = false;

    const info: SessionInfo = {
      sessionId: res.sessionId,
      title: "",
      remoteHost: this.getRemoteHostLabel(),
      remoteMcpPort: this.sshTransport.remotePort,
      localMcpPort: this.httpProxy.localPort,
      remoteCwd: resolvedCwd,
      agentName: this.acp.agentInfo.name,
      agentVersion: this.acp.agentInfo.version,
      configOptions: res.configOptions,
    };
    this.sessionId = res.sessionId;
    this.sessionInfo = info;
    return info;
  }

  /**
   * Resume a previously saved session by ID.
   * Acquires the session lock (if `acquireLock` is registered) before opening the session on the remote ACP agent.
   */
  async resumeSession(
    sessionId: string,
    options: {
      cwd?: string;
      replayHistory?: boolean;
      onUpdate?: UpdateCallback;
    } = {},
  ): Promise<SessionInfo> {
    if (!this.started || !this.acp) {
      throw new Error("RemoteAgentProxy is not started");
    }
    if (!this.sshTransport || !this.sshTransport.isAlive) {
      throw new Error("Shared SSH transport is no longer alive");
    }

    const trimmedId = sessionId.trim();
    if (!trimmedId) {
      throw new Error("Session ID must not be empty");
    }

    const wantReplay = options.replayHistory !== false;
    if (
      this.sessionId === trimmedId &&
      this.sessionInfo &&
      !(wantReplay && this.acp.supportsLoadSession)
    ) {
      return this.sessionInfo;
    }

    const alreadyOwned = this.lockedSessionId === trimmedId;
    if (!alreadyOwned && this.sessionHistory?.acquireLock) {
      const ok = await this.sessionHistory.acquireLock(trimmedId);
      if (!ok) {
        throw new SessionLockedError(trimmedId);
      }
    }

    const previousSessionId = this.sessionId;
    const previousLocked = this.lockedSessionId;
    const savedRecord = await this.findSavedRecord(trimmedId);
    const resolvedCwd =
      options.cwd?.trim() ||
      savedRecord?.remoteCwd?.trim() ||
      this.config.agent.remoteCwd.trim() ||
      this.sshTransport.remoteHome ||
      this.acp.remoteHome ||
      (this.config.ssh.localMode ? process.cwd() : "/");

    const mcpServers = this.buildAcpMcpServers();

    this.loadingSessionId = trimmedId;
    this.loadingSessionTitle = null;

    let res;
    try {
      if (wantReplay && this.acp.supportsLoadSession) {
        res = await this.acp.loadSession({
          sessionId: trimmedId,
          cwd: resolvedCwd,
          mcpServers,
          onUpdate: options.onUpdate,
        });
      } else if (this.acp.supportsResumeSession) {
        res = await this.acp.resumeSession({
          sessionId: trimmedId,
          cwd: resolvedCwd,
          mcpServers,
        });
      } else if (this.acp.supportsLoadSession) {
        res = await this.acp.loadSession({
          sessionId: trimmedId,
          cwd: resolvedCwd,
          mcpServers,
          onUpdate: options.onUpdate,
        });
      } else {
        throw new Error("Remote ACP agent does not advertise session/load or session/resume support.");
      }
    } catch (err) {
      this.loadingSessionId = null;
      this.loadingSessionTitle = null;
      if (!alreadyOwned && this.sessionHistory?.releaseLock) {
        await Promise.resolve(this.sessionHistory.releaseLock(trimmedId)).catch(() => {});
      }
      throw err;
    }

    const replayedTitle = this.loadingSessionTitle;
    this.loadingSessionId = null;
    this.loadingSessionTitle = null;

    if (previousSessionId && previousSessionId !== res.sessionId) {
      await this.closeRemoteSessionQuietly(previousSessionId);
    }
    if (previousLocked && previousLocked !== res.sessionId && this.sessionHistory?.releaseLock) {
      await Promise.resolve(this.sessionHistory.releaseLock(previousLocked)).catch(() => {});
    }
    this.lockedSessionId = res.sessionId;

    const title = replayedTitle ?? savedRecord?.title ?? "";
    this.sessionCreatedAt = savedRecord?.createdAt ?? Date.now();
    this.sessionHasActivity = true;
    this.sessionTitleFromAgent = Boolean(replayedTitle || savedRecord?.title);

    const info: SessionInfo = {
      sessionId: res.sessionId,
      title,
      remoteHost: this.getRemoteHostLabel(),
      remoteMcpPort: this.sshTransport.remotePort,
      localMcpPort: this.httpProxy.localPort,
      remoteCwd: resolvedCwd,
      agentName: this.acp.agentInfo.name,
      agentVersion: this.acp.agentInfo.version,
      configOptions: res.configOptions,
    };
    this.sessionId = res.sessionId;
    this.sessionInfo = info;

    await this.persistCurrentSession();
    return info;
  }

  /**
   * List saved sessions from the registered history storage callback, annotated
   * with `isCurrent` and `locked` state, sorted newest first.
   */
  async listSavedSessions(options: { remoteHost?: string } = {}): Promise<SessionHistoryListItem[]> {
    if (!this.sessionHistory) {
      return [];
    }
    const records = await this.sessionHistory.loadAll();
    const filterHost = options.remoteHost?.trim();
    const filtered = filterHost
      ? records.filter((r) => (r.remoteHost?.trim() ?? "") === filterHost)
      : records;

    const items: SessionHistoryListItem[] = [];
    for (const rec of filtered) {
      const isCurrent = Boolean(this.sessionId && rec.sessionId === this.sessionId);
      let locked = false;
      if (!isCurrent && this.sessionHistory.isLocked) {
        try {
          locked = Boolean(await this.sessionHistory.isLocked(rec.sessionId));
        } catch {
          locked = false;
        }
      }
      items.push({
        ...rec,
        isCurrent,
        locked,
      });
    }

    items.sort((a, b) => (b.updatedAt || b.createdAt) - (a.updatedAt || a.createdAt));
    return items;
  }

  async setConfigOption(configId: string, value: string): Promise<SessionConfigOption[]> {
    if (!this.acp || !this.sessionId) {
      throw new Error("No active ACP session");
    }
    const updated = await this.acp.setConfigOption(this.sessionId, configId, value);
    if (this.sessionInfo) {
      const nextConfigOptions = updated.length > 0 ? updated : this.sessionInfo.configOptions;
      this.sessionInfo = {
        ...this.sessionInfo,
        configOptions: nextConfigOptions,
      };
      if (this.sessionHasActivity) {
        await this.persistCurrentSession();
      }
    }
    return this.sessionInfo?.configOptions ?? updated;
  }

  async setModel(modelId: string): Promise<SessionConfigOption[]> {
    if (!this.acp || !this.sessionId || !this.sessionInfo) {
      throw new Error("No active ACP session");
    }
    const modelOpt = findModelOption(this.sessionInfo.configOptions);
    if (!modelOpt) {
      throw new Error("Current session does not expose a configurable model option.");
    }
    const choices = flattenSelectOptions(modelOpt.options);
    const value =
      choices.find((o) => o.value === modelId)?.value ??
      choices.find((o) => o.name === modelId)?.value ??
      modelId;
    return await this.setConfigOption(modelOpt.id, value);
  }

  async setEffort(effortValue: string): Promise<SessionConfigOption[]> {
    if (!this.acp || !this.sessionId || !this.sessionInfo) {
      throw new Error("No active ACP session");
    }
    const effortOpt = findEffortOption(this.sessionInfo.configOptions);
    if (!effortOpt) {
      throw new Error("Current model does not expose a configurable effort / thinking level.");
    }
    return await this.setConfigOption(effortOpt.id, effortValue);
  }

  async sendMessage(
    text: string,
    options: {
      onUpdate?: UpdateCallback;
      newSession?: boolean;
      timeoutMs?: number;
    } = {},
  ): Promise<TurnResult> {
    if (!this.started || !this.acp) {
      throw new Error("RemoteAgentProxy is not started");
    }
    if (!this.sshTransport || !this.sshTransport.isAlive) {
      throw new Error("Shared SSH transport is no longer alive");
    }

    if (options.newSession || this.config.agent.sessionPerTurn || !this.sessionId) {
      await this.openSession();
    }

    this.sessionHasActivity = true;
    if (this.sessionInfo && !this.sessionInfo.title && !this.sessionTitleFromAgent) {
      const fallback = deriveFallbackTitle(text);
      if (fallback) {
        this.sessionInfo = { ...this.sessionInfo, title: fallback };
      }
    }
    await this.persistCurrentSession();

    const result = await this.acp.prompt(this.sessionId!, text, {
      onUpdate: options.onUpdate,
      timeoutMs: options.timeoutMs,
    });

    await this.persistCurrentSession();
    return result;
  }

  async cancelTurn(): Promise<void> {
    if (this.acp && this.sessionId) {
      await this.acp.cancel(this.sessionId);
    }
  }

  /**
   * Fetch the current quota snapshot for the connected agent.
   *
   * - If the agent advertises ACP `agentCapabilities.quota`, calls `quota/status`.
   * - Else if the agent is `agy` (Antigravity CLI), runs `agy usage --json` on
   *   the same host and translates the result into `QuotaStatusResponse`.
   * - Else returns `null`.
   */
  async getQuotaStatus(options: { timeoutMs?: number } = {}): Promise<QuotaStatusResponse | null> {
    if (!this.started || !this.acp) {
      throw new Error("RemoteAgentProxy is not started");
    }
    if (!this.sshTransport || !this.sshTransport.isAlive) {
      throw new Error("Shared SSH transport is no longer alive");
    }

    if (this.acp.supportsQuota) {
      return await this.acp.getQuotaStatus(options.timeoutMs);
    }

    if (this.isAgyFallback) {
      const cmd = deriveAgyUsageCommand(this.config.agent.command);
      this.log(`[Quota] Running agy fallback command: ${cmd.join(" ")}`);
      const { stdout } = await this.sshTransport.execRemoteCommand(cmd, {
        timeoutMs: options.timeoutMs ?? this.config.agent.initTimeoutMs,
      });
      return parseAgyUsageOutput(stdout);
    }

    return null;
  }

  async close(): Promise<void> {
    const prevSessionId = this.sessionId;
    this.started = false;
    this.sessionId = null;
    this.sessionInfo = null;
    this.sessionHasActivity = false;
    this.sessionTitleFromAgent = false;

    if (prevSessionId) {
      await this.closeRemoteSessionQuietly(prevSessionId);
    }
    await this.releaseCurrentLock();

    if (this.acp) {
      await this.acp.close();
      this.acp = null;
    }
    if (this.sshTransport) {
      await this.sshTransport.close();
      this.sshTransport = null;
    }
    await this.httpProxy.close();
    await this.hub.close();
  }

  private async closeRemoteSessionQuietly(sessionId: string): Promise<void> {
    if (!this.acp?.isConnected || !this.acp.supportsCloseSession) {
      return;
    }
    try {
      await this.acp.closeSession(sessionId);
    } catch (err) {
      this.log(
        `[ACP] Ignoring error closing session ${sessionId}: ${err instanceof Error ? err.message : String(err)}`,
      );
    }
  }

  private getRemoteHostLabel(): string {
    return this.config.ssh.localMode ? "localhost" : (this.config.ssh.host ?? "");
  }

  private async handleInternalUpdate(notification: SessionNotification): Promise<void> {
    const { sessionId: updateSid, update } = notification;

    if (update.sessionUpdate === "session_info_update" && typeof update.title === "string") {
      const title = update.title.trim();
      if (title) {
        if (this.loadingSessionId && updateSid === this.loadingSessionId) {
          this.loadingSessionTitle = title;
        }
        if (this.sessionInfo && updateSid === this.sessionInfo.sessionId) {
          this.sessionTitleFromAgent = true;
          this.sessionHasActivity = true;
          this.sessionInfo = { ...this.sessionInfo, title };
          await this.persistCurrentSession();
        }
      }
    } else if (update.sessionUpdate === "config_option_update") {
      if (
        update.configOptions.length > 0 &&
        this.sessionInfo &&
        updateSid === this.sessionInfo.sessionId
      ) {
        this.sessionInfo = {
          ...this.sessionInfo,
          configOptions: update.configOptions,
        };
        if (this.sessionHasActivity) {
          await this.persistCurrentSession();
        }
      }
    }

    if (this.updateCallback) {
      await this.updateCallback(notification);
    }
  }

  private async acquireLockFor(sessionId: string): Promise<void> {
    if (!this.sessionHistory?.acquireLock) {
      this.lockedSessionId = sessionId;
      return;
    }
    const ok = await this.sessionHistory.acquireLock(sessionId);
    if (!ok) {
      throw new SessionLockedError(sessionId);
    }
    this.lockedSessionId = sessionId;
  }

  private async releaseCurrentLock(): Promise<void> {
    const prev = this.lockedSessionId;
    this.lockedSessionId = null;
    if (prev && this.sessionHistory?.releaseLock) {
      await Promise.resolve(this.sessionHistory.releaseLock(prev)).catch(() => {});
    }
  }

  private async findSavedRecord(sessionId: string): Promise<SessionHistoryRecord | undefined> {
    if (!this.sessionHistory) return undefined;
    try {
      const all = await this.sessionHistory.loadAll();
      return all.find((r) => r.sessionId === sessionId);
    } catch {
      return undefined;
    }
  }

  private async persistCurrentSession(): Promise<void> {
    if (!this.sessionHistory || !this.sessionInfo || !this.sessionHasActivity) {
      return;
    }
    const modelOpt = findModelOption(this.sessionInfo.configOptions);
    const effortOpt = findEffortOption(this.sessionInfo.configOptions);
    const record: SessionHistoryRecord = {
      sessionId: this.sessionInfo.sessionId,
      title: this.sessionInfo.title,
      remoteHost: this.sessionInfo.remoteHost,
      remoteCwd: this.sessionInfo.remoteCwd,
      modelId: modelOpt?.currentValue || undefined,
      effort: effortOpt?.currentValue || undefined,
      createdAt: this.sessionCreatedAt || Date.now(),
      updatedAt: Date.now(),
    };
    try {
      await this.sessionHistory.save(record);
    } catch (err) {
      this.log(
        `[SessionHistory] Failed saving session ${record.sessionId}: ${err instanceof Error ? err.message : String(err)}`,
      );
    }
  }
}
