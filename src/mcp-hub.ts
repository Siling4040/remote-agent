import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { SSEClientTransport } from "@modelcontextprotocol/sdk/client/sse.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import type { Transport } from "@modelcontextprotocol/sdk/shared/transport.js";
import type {
  CallToolResult,
  GetPromptResult,
  ListPromptsResult,
  ListResourcesResult,
  ListResourceTemplatesResult,
  ListToolsResult,
  Prompt,
  ReadResourceResult,
  Resource,
  ResourceTemplate,
  ServerCapabilities,
  Tool,
} from "@modelcontextprotocol/sdk/types.js";
import type { McpServerConfig } from "./config.js";

export class McpHubError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "McpHubError";
  }
}

export class ServerNotFoundError extends McpHubError {
  constructor(name: string) {
    super(`Unknown MCP server '${name}'`);
    this.name = "ServerNotFoundError";
  }
}

/**
 * Structural interface matching `@modelcontextprotocol/sdk`'s `McpServer` and
 * low-level `Server` so any SDK MCP server can be plugged directly into `McpHub`
 * over `InMemoryTransport.createLinkedPair()` with zero sockets or subprocesses.
 */
export interface InMemoryMcpServer {
  connect(transport: Transport): Promise<void>;
  close(): Promise<void>;
}

export interface ConnectedServer {
  name: string;
  config?: McpServerConfig;
  inMemoryServer?: InMemoryMcpServer;
  client: Client;
  transport: Transport;
  serverInfo: { name: string; version: string };
  capabilities: ServerCapabilities;
  instructions?: string;
}

export type PrefixToolsMode = "auto" | "always" | "never";

/**
 * MCP Client Hub running on Host A.
 *
 * Connects as an MCP client to every registered backend MCP server
 * (in-memory via `InMemoryTransport`, `stdio`, Streamable `http`, or legacy `sse`)
 * and forwards MCP RPCs per-server or in an aggregated view.
 */
export class McpHub {
  private readonly configs = new Map<string, McpServerConfig>();
  private readonly inMemoryServers = new Map<string, InMemoryMcpServer>();
  private readonly connected = new Map<string, ConnectedServer>();
  private readonly prefixTools: PrefixToolsMode;
  private started = false;

  private toolRoutes = new Map<string, [string, string]>();
  private resourceRoutes = new Map<string, string>();
  private promptRoutes = new Map<string, [string, string]>();

  constructor(
    servers: Record<string, McpServerConfig> = {},
    options: { prefixTools?: PrefixToolsMode } = {},
  ) {
    this.prefixTools = options.prefixTools ?? "auto";
    for (const [name, cfg] of Object.entries(servers)) {
      this.configs.set(name, cfg);
    }
  }

  get serverNames(): string[] {
    return Array.from(this.connected.keys());
  }

  register(name: string, config: McpServerConfig): void {
    if (this.started) {
      throw new McpHubError("Use connectServer() to add a server after McpHub has started");
    }
    this.inMemoryServers.delete(name);
    this.configs.set(name, config);
  }

  /**
   * Register an in-process MCP server (`McpServer` or low-level `Server`) before `start()`.
   * Connected entirely in memory via `InMemoryTransport.createLinkedPair()`.
   */
  registerInMemory(name: string, server: InMemoryMcpServer): void {
    if (this.started) {
      throw new McpHubError(
        "Use connectInMemoryServer() to add an in-memory server after McpHub has started",
      );
    }
    this.configs.delete(name);
    this.inMemoryServers.set(name, server);
  }

  async start(): Promise<void> {
    if (this.started) return;
    this.started = true;
    try {
      for (const [name, server] of this.inMemoryServers.entries()) {
        await this.connectInMemoryServer(name, server);
      }
      for (const [name, cfg] of this.configs.entries()) {
        if (!cfg.enabled) continue;
        await this.connectServer(name, cfg);
      }
    } catch (err) {
      await this.close();
      throw err;
    }
  }

  async connectInMemoryServer(name: string, server: InMemoryMcpServer): Promise<ConnectedServer> {
    if (this.connected.has(name)) {
      await this.disconnectServer(name);
    }

    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    const client = new Client(
      { name: "remote-agent-mcp-hub", version: "0.1.0" },
      { capabilities: {} },
    );

    try {
      await server.connect(serverTransport);
      await client.connect(clientTransport);
      const version = client.getServerVersion() ?? { name, version: "0.0.0" };
      const capabilities = client.getServerCapabilities() ?? {};
      const instructions = client.getInstructions();
      const entry: ConnectedServer = {
        name,
        inMemoryServer: server,
        client,
        transport: clientTransport,
        serverInfo: { name: version.name, version: version.version },
        capabilities,
        instructions,
      };
      this.connected.set(name, entry);
      this.inMemoryServers.set(name, server);
      return entry;
    } catch (err) {
      await client.close().catch(() => {});
      await server.close().catch(() => {});
      throw new McpHubError(
        `Failed to connect in-memory MCP server '${name}': ${err instanceof Error ? err.message : String(err)}`,
      );
    }
  }

  async connectServer(name: string, config: McpServerConfig): Promise<ConnectedServer> {
    if (this.connected.has(name)) {
      await this.disconnectServer(name);
    }

    const client = new Client(
      { name: "remote-agent-mcp-hub", version: "0.1.0" },
      { capabilities: {} },
    );
    let transport: Transport;

    if (config.transport === "stdio") {
      if (!config.command) {
        throw new McpHubError(`stdio MCP server '${name}' missing command`);
      }
      const env: Record<string, string> = {};
      for (const [k, v] of Object.entries(process.env)) {
        if (v !== undefined) env[k] = v;
      }
      Object.assign(env, config.env);
      transport = new StdioClientTransport({
        command: config.command,
        args: config.args,
        env,
        cwd: config.cwd,
        stderr: "pipe",
      });
    } else if (config.transport === "http") {
      if (!config.url) {
        throw new McpHubError(`http MCP server '${name}' missing url`);
      }
      transport = new StreamableHTTPClientTransport(new URL(config.url), {
        requestInit: Object.keys(config.headers).length > 0 ? { headers: config.headers } : undefined,
      });
    } else if (config.transport === "sse") {
      if (!config.url) {
        throw new McpHubError(`sse MCP server '${name}' missing url`);
      }
      transport = new SSEClientTransport(new URL(config.url), {
        requestInit: Object.keys(config.headers).length > 0 ? { headers: config.headers } : undefined,
      });
    } else {
      throw new McpHubError(`Unsupported transport '${String(config.transport)}' for '${name}'`);
    }

    try {
      await client.connect(transport);
      const version = client.getServerVersion() ?? { name, version: "0.0.0" };
      const capabilities = client.getServerCapabilities() ?? {};
      const instructions = client.getInstructions();
      const entry: ConnectedServer = {
        name,
        config,
        client,
        transport,
        serverInfo: { name: version.name, version: version.version },
        capabilities,
        instructions,
      };
      this.connected.set(name, entry);
      this.configs.set(name, config);
      return entry;
    } catch (err) {
      await client.close().catch(() => {});
      throw new McpHubError(
        `Failed to connect backend MCP server '${name}': ${err instanceof Error ? err.message : String(err)}`,
      );
    }
  }

  async disconnectServer(name: string): Promise<void> {
    const entry = this.connected.get(name);
    if (!entry) return;
    this.connected.delete(name);
    await entry.client.close().catch(() => {});
    if (entry.inMemoryServer) {
      await entry.inMemoryServer.close().catch(() => {});
    }
  }

  async close(): Promise<void> {
    const names = Array.from(this.connected.keys()).reverse();
    for (const name of names) {
      await this.disconnectServer(name);
    }
    this.toolRoutes.clear();
    this.resourceRoutes.clear();
    this.promptRoutes.clear();
    this.started = false;
  }

  getServer(name: string): ConnectedServer {
    const entry = this.connected.get(name);
    if (!entry) throw new ServerNotFoundError(name);
    return entry;
  }

  getCapabilities(serverName?: string): Record<string, unknown> {
    const targets = serverName ? [this.getServer(serverName)] : Array.from(this.connected.values());
    const hasTools = targets.some((t) => t.capabilities.tools !== undefined);
    const hasResources = targets.some((t) => t.capabilities.resources !== undefined);
    const hasPrompts = targets.some((t) => t.capabilities.prompts !== undefined);

    const caps: Record<string, unknown> = {};
    if (hasTools || targets.length === 0) caps.tools = {};
    if (hasResources) caps.resources = {};
    if (hasPrompts) caps.prompts = {};
    return caps;
  }

  // ------------------------------------------------------------------
  // Tools
  // ------------------------------------------------------------------

  async listTools(serverName?: string): Promise<ListToolsResult> {
    if (serverName !== undefined) {
      return await this.getServer(serverName).client.listTools();
    }

    const perServer: Array<[string, Tool[]]> = [];
    const nameCounts = new Map<string, number>();

    for (const [sname, conn] of this.connected.entries()) {
      if (conn.capabilities.tools === undefined) continue;
      const res = await conn.client.listTools();
      perServer.push([sname, res.tools]);
      for (const tool of res.tools) {
        nameCounts.set(tool.name, (nameCounts.get(tool.name) ?? 0) + 1);
      }
    }

    const aggregated: Tool[] = [];
    const routes = new Map<string, [string, string]>();

    for (const [sname, tools] of perServer) {
      for (const tool of tools) {
        let exposedName = tool.name;
        if (this.prefixTools === "always") {
          exposedName = `${sname}__${tool.name}`;
        } else if (this.prefixTools === "auto" && (nameCounts.get(tool.name) ?? 0) > 1) {
          exposedName = `${sname}__${tool.name}`;
        }
        routes.set(exposedName, [sname, tool.name]);
        if (exposedName !== tool.name) {
          const prefix = `[${sname}] `;
          const desc = tool.description ?? "";
          aggregated.push({
            ...tool,
            name: exposedName,
            description: desc.startsWith(prefix) ? desc : `${prefix}${desc}`,
          });
        } else {
          aggregated.push(tool);
        }
      }
    }

    this.toolRoutes = routes;
    return { tools: aggregated };
  }

  async callTool(
    toolName: string,
    args?: Record<string, unknown>,
    serverName?: string,
  ): Promise<CallToolResult> {
    if (serverName !== undefined) {
      return (await this.getServer(serverName).client.callTool({
        name: toolName,
        arguments: args,
      })) as CallToolResult;
    }

    let route = this.toolRoutes.get(toolName);
    if (!route) {
      await this.listTools(undefined);
      route = this.toolRoutes.get(toolName);
    }
    if (!route && toolName.includes("__")) {
      const idx = toolName.indexOf("__");
      const candServer = toolName.slice(0, idx);
      const candTool = toolName.slice(idx + 2);
      if (this.connected.has(candServer)) {
        route = [candServer, candTool];
      }
    }
    if (!route) {
      throw new McpHubError(`Unknown tool '${toolName}'`);
    }

    const [targetServer, origTool] = route;
    return (await this.getServer(targetServer).client.callTool({
      name: origTool,
      arguments: args,
    })) as CallToolResult;
  }

  // ------------------------------------------------------------------
  // Resources
  // ------------------------------------------------------------------

  async listResources(serverName?: string): Promise<ListResourcesResult> {
    if (serverName !== undefined) {
      return await this.getServer(serverName).client.listResources();
    }
    const resources: Resource[] = [];
    const routes = new Map<string, string>();
    for (const [sname, conn] of this.connected.entries()) {
      if (conn.capabilities.resources === undefined) continue;
      const res = await conn.client.listResources();
      for (const r of res.resources) {
        resources.push(r);
        routes.set(r.uri, sname);
      }
    }
    this.resourceRoutes = routes;
    return { resources };
  }

  async listResourceTemplates(serverName?: string): Promise<ListResourceTemplatesResult> {
    if (serverName !== undefined) {
      return await this.getServer(serverName).client.listResourceTemplates();
    }
    const resourceTemplates: ResourceTemplate[] = [];
    for (const conn of this.connected.values()) {
      if (conn.capabilities.resources === undefined) continue;
      const res = await conn.client.listResourceTemplates();
      resourceTemplates.push(...res.resourceTemplates);
    }
    return { resourceTemplates };
  }

  async readResource(uri: string, serverName?: string): Promise<ReadResourceResult> {
    if (serverName !== undefined) {
      return await this.getServer(serverName).client.readResource({ uri });
    }
    let target = this.resourceRoutes.get(uri);
    if (!target) {
      await this.listResources(undefined);
      target = this.resourceRoutes.get(uri);
    }
    if (target) {
      return await this.getServer(target).client.readResource({ uri });
    }
    for (const conn of this.connected.values()) {
      if (conn.capabilities.resources === undefined) continue;
      try {
        return await conn.client.readResource({ uri });
      } catch {
        // try next server
      }
    }
    throw new McpHubError(`Resource not found: '${uri}'`);
  }

  // ------------------------------------------------------------------
  // Prompts
  // ------------------------------------------------------------------

  async listPrompts(serverName?: string): Promise<ListPromptsResult> {
    if (serverName !== undefined) {
      return await this.getServer(serverName).client.listPrompts();
    }
    const perServer: Array<[string, Prompt[]]> = [];
    const counts = new Map<string, number>();
    for (const [sname, conn] of this.connected.entries()) {
      if (conn.capabilities.prompts === undefined) continue;
      const res = await conn.client.listPrompts();
      perServer.push([sname, res.prompts]);
      for (const p of res.prompts) {
        counts.set(p.name, (counts.get(p.name) ?? 0) + 1);
      }
    }
    const prompts: Prompt[] = [];
    const routes = new Map<string, [string, string]>();
    for (const [sname, plist] of perServer) {
      for (const p of plist) {
        const exposed = (counts.get(p.name) ?? 0) > 1 ? `${sname}__${p.name}` : p.name;
        routes.set(exposed, [sname, p.name]);
        prompts.push(exposed !== p.name ? { ...p, name: exposed } : p);
      }
    }
    this.promptRoutes = routes;
    return { prompts };
  }

  async getPrompt(
    promptName: string,
    args?: Record<string, string>,
    serverName?: string,
  ): Promise<GetPromptResult> {
    if (serverName !== undefined) {
      return await this.getServer(serverName).client.getPrompt({
        name: promptName,
        arguments: args,
      });
    }
    let route = this.promptRoutes.get(promptName);
    if (!route) {
      await this.listPrompts(undefined);
      route = this.promptRoutes.get(promptName);
    }
    if (!route) {
      throw new McpHubError(`Unknown prompt '${promptName}'`);
    }
    const [targetServer, origPrompt] = route;
    return await this.getServer(targetServer).client.getPrompt({
      name: origPrompt,
      arguments: args,
    });
  }
}
