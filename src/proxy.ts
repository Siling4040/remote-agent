import {
  AcpClient,
  type AcpMcpServerHttp,
  type AcpModelInfo,
  type DisconnectCallback,
  type PermissionCallback,
  type TurnResult,
  type UpdateCallback,
} from "./acp-client.js";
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

export interface RemoteAgentProxyOptions {
  permissionCallback?: PermissionCallback;
  updateCallback?: UpdateCallback;
  onDisconnect?: DisconnectCallback;
  log?: LogCallback;
}

export interface SessionInfo {
  sessionId: string;
  remoteHost: string;
  remoteMcpPort: number;
  localMcpPort: number;
  remoteCwd: string;
  agentName: string;
  agentVersion: string;
  availableModels: AcpModelInfo[];
  currentModelId: string;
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
  private readonly disconnectCallback?: DisconnectCallback;
  private readonly log: LogCallback;
  private started = false;

  constructor(config: ProxyConfig | ProxyConfigInput, options: RemoteAgentProxyOptions = {}) {
    this.config = parseProxyConfig(config);
    this.permissionCallback = options.permissionCallback;
    this.updateCallback = options.updateCallback;
    this.disconnectCallback = options.onDisconnect;
    this.log = options.log ?? (() => {});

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
        updateCallback: this.updateCallback,
        onDisconnect: (reason) => {
          this.started = false;
          this.sessionId = null;
          this.sessionInfo = null;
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

  buildAcpMcpServers(): AcpMcpServerHttp[] {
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

    const info: SessionInfo = {
      sessionId: res.sessionId,
      remoteHost: this.config.ssh.localMode ? "localhost" : (this.config.ssh.host ?? ""),
      remoteMcpPort: this.sshTransport.remotePort,
      localMcpPort: this.httpProxy.localPort,
      remoteCwd: resolvedCwd,
      agentName: this.acp.agentInfo.name,
      agentVersion: this.acp.agentInfo.version,
      availableModels: res.availableModels,
      currentModelId: res.currentModelId,
    };
    this.sessionId = res.sessionId;
    this.sessionInfo = info;
    return info;
  }

  async setModel(modelId: string): Promise<void> {
    if (!this.acp || !this.sessionId) {
      throw new Error("No active ACP session");
    }
    await this.acp.setModel(this.sessionId, modelId);
    if (this.sessionInfo) {
      this.sessionInfo = { ...this.sessionInfo, currentModelId: modelId };
    }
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

    return await this.acp.prompt(this.sessionId!, text, {
      onUpdate: options.onUpdate,
      timeoutMs: options.timeoutMs,
    });
  }

  async cancelTurn(): Promise<void> {
    if (this.acp && this.sessionId) {
      await this.acp.cancel(this.sessionId);
    }
  }

  async close(): Promise<void> {
    this.started = false;
    this.sessionId = null;
    this.sessionInfo = null;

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
}
