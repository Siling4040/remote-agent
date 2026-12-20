import { randomBytes, randomUUID, timingSafeEqual } from "node:crypto";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { McpHub, McpHubError, ServerNotFoundError } from "./mcp-hub.js";

const SUPPORTED_MCP_PROTOCOL_VERSIONS = new Set([
  "2024-11-05",
  "2025-03-26",
  "2025-06-18",
  "2025-11-25",
]);
const DEFAULT_MCP_PROTOCOL_VERSION = "2025-03-26";

export interface ProxyCallRecord {
  server: string | null;
  method: string;
  params: Record<string, unknown>;
  ok: boolean;
  error?: string;
}

class JsonRpcMethodNotFound extends Error {}
class JsonRpcInvalidParams extends Error {}

export interface McpHttpProxyOptions {
  host?: string;
  port?: number;
  authToken?: string;
  serverName?: string;
  serverVersion?: string;
  log?: (line: string) => void;
}

/**
 * Local Streamable HTTP MCP proxy server running on Host A.
 *
 * Routes:
 *   - GET /healthz                -> local health check
 *   - POST/DELETE /mcp            -> aggregated view of all registered MCP servers
 *   - POST/DELETE /mcp/:server    -> dedicated proxy to a specific MCP server
 *
 * All /mcp* routes require `Authorization: Bearer <authToken>`.
 */
export class McpHttpProxy {
  readonly authToken: string;
  readonly callHistory: ProxyCallRecord[] = [];

  private readonly hub: McpHub;
  private readonly host: string;
  private readonly requestedPort: number;
  private readonly serverName: string;
  private readonly serverVersion: string;
  private readonly log: (line: string) => void;
  private readonly sessions = new Set<string>();

  private server: Server | null = null;
  private boundPort: number | null = null;

  constructor(hub: McpHub, options: McpHttpProxyOptions = {}) {
    this.hub = hub;
    this.host = options.host ?? "127.0.0.1";
    this.requestedPort = options.port ?? 0;
    this.authToken = options.authToken ?? randomBytes(32).toString("base64url");
    this.serverName = options.serverName ?? "mcp-server-proxy";
    this.serverVersion = options.serverVersion ?? "0.1.0";
    this.log = options.log ?? (() => {});
  }

  get localHost(): string {
    return this.host;
  }

  get localPort(): number {
    if (this.boundPort === null) {
      throw new Error("McpHttpProxy is not running");
    }
    return this.boundPort;
  }

  async start(): Promise<number> {
    if (this.server) return this.localPort;

    const srv = createServer((req, res) => {
      void this.handleRequest(req, res).catch((err) => {
        if (!res.headersSent) {
          this.sendJson(res, 500, {
            jsonrpc: "2.0",
            id: null,
            error: { code: -32603, message: `Internal error: ${String(err)}` },
          });
        }
      });
    });

    await new Promise<void>((resolve, reject) => {
      srv.once("error", reject);
      srv.listen(this.requestedPort, this.host, () => {
        srv.off("error", reject);
        resolve();
      });
    });

    const addr = srv.address() as AddressInfo;
    this.server = srv;
    this.boundPort = addr.port;
    this.log(`[MCP] HTTP proxy listening on http://${this.host}:${this.boundPort}/mcp`);
    return this.boundPort;
  }

  async close(): Promise<void> {
    const srv = this.server;
    this.server = null;
    this.boundPort = null;
    this.sessions.clear();
    if (!srv) return;
    await new Promise<void>((resolve) => {
      srv.close(() => resolve());
      srv.closeAllConnections?.();
    });
  }

  private isAuthorized(req: IncomingMessage): boolean {
    const auth = req.headers.authorization;
    if (!auth || !auth.startsWith("Bearer ")) return false;
    const supplied = Buffer.from(auth.slice("Bearer ".length), "utf8");
    const expected = Buffer.from(this.authToken, "utf8");
    if (supplied.length !== expected.length) return false;
    return timingSafeEqual(supplied, expected);
  }

  private async handleRequest(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const url = new URL(req.url ?? "/", `http://${this.host}`);
    const pathname = url.pathname;

    if (pathname === "/healthz" && req.method === "GET") {
      this.sendJson(res, 200, { status: "ok", servers: this.hub.serverNames });
      return;
    }

    let serverName: string | undefined;
    if (pathname === "/mcp") {
      serverName = undefined;
    } else if (pathname.startsWith("/mcp/")) {
      const rawName = pathname.slice("/mcp/".length);
      if (!rawName || rawName.includes("/")) {
        this.sendJson(res, 404, {
          jsonrpc: "2.0",
          id: null,
          error: { code: -32004, message: `Not found: ${pathname}` },
        });
        return;
      }
      serverName = decodeURIComponent(rawName);
    } else {
      this.sendJson(res, 404, {
        jsonrpc: "2.0",
        id: null,
        error: { code: -32004, message: `Not found: ${pathname}` },
      });
      return;
    }

    if (!this.isAuthorized(req)) {
      this.sendJson(res, 401, {
        jsonrpc: "2.0",
        id: null,
        error: { code: -32001, message: "Unauthorized" },
      });
      return;
    }

    if (serverName !== undefined) {
      try {
        this.hub.getServer(serverName);
      } catch (err) {
        if (err instanceof ServerNotFoundError) {
          this.sendJson(res, 404, {
            jsonrpc: "2.0",
            id: null,
            error: { code: -32004, message: err.message },
          });
          return;
        }
        throw err;
      }
    }

    if (req.method === "GET") {
      res.writeHead(405, { Allow: "POST, DELETE" });
      res.end();
      return;
    }

    if (req.method === "DELETE") {
      const sid = req.headers["mcp-session-id"];
      if (typeof sid === "string") this.sessions.delete(sid);
      res.writeHead(204);
      res.end();
      return;
    }

    if (req.method !== "POST") {
      res.writeHead(405, { Allow: "POST, DELETE" });
      res.end();
      return;
    }

    let payload: unknown;
    try {
      const body = await readBody(req);
      payload = JSON.parse(body);
    } catch (err) {
      this.sendJson(res, 400, {
        jsonrpc: "2.0",
        id: null,
        error: {
          code: -32700,
          message: `Parse error: ${err instanceof Error ? err.message : String(err)}`,
        },
      });
      return;
    }

    if (Array.isArray(payload)) {
      const responses: Record<string, unknown>[] = [];
      let sessionId: string | undefined;
      for (const item of payload) {
        const { response, sid } = await this.dispatchMessage(item, serverName);
        if (sid) sessionId = sid;
        if (response) responses.push(response);
      }
      if (responses.length === 0) {
        res.writeHead(202);
        res.end();
        return;
      }
      this.sendJson(
        res,
        200,
        responses,
        sessionId ? { "Mcp-Session-Id": sessionId } : undefined,
      );
      return;
    }

    if (!payload || typeof payload !== "object") {
      this.sendJson(res, 400, {
        jsonrpc: "2.0",
        id: null,
        error: { code: -32600, message: "Invalid Request" },
      });
      return;
    }

    const { response, sid } = await this.dispatchMessage(payload, serverName);
    if (!response) {
      res.writeHead(202);
      res.end();
      return;
    }
    this.sendJson(res, 200, response, sid ? { "Mcp-Session-Id": sid } : undefined);
  }

  private async dispatchMessage(
    raw: unknown,
    serverName?: string,
  ): Promise<{ response: Record<string, unknown> | null; sid?: string }> {
    const msg = (raw && typeof raw === "object" ? raw : {}) as Record<string, unknown>;
    const method = msg.method;
    const params =
      msg.params && typeof msg.params === "object" && !Array.isArray(msg.params)
        ? (msg.params as Record<string, unknown>)
        : {};
    const hasId = msg.id !== undefined && msg.id !== null;
    const reqId = msg.id;

    if (typeof method !== "string") {
      if (!hasId) return { response: null };
      return {
        response: {
          jsonrpc: "2.0",
          id: reqId,
          error: { code: -32600, message: "Invalid Request: missing method" },
        },
      };
    }

    if (!hasId) {
      this.callHistory.push({
        server: serverName ?? null,
        method,
        params,
        ok: true,
      });
      return { response: null };
    }

    try {
      const { result, sid } = await this.handleRpc(method, params, serverName);
      this.callHistory.push({
        server: serverName ?? null,
        method,
        params,
        ok: true,
      });
      return {
        response: { jsonrpc: "2.0", id: reqId, result },
        sid,
      };
    } catch (err) {
      const errMsg = err instanceof Error ? err.message : String(err);
      this.callHistory.push({
        server: serverName ?? null,
        method,
        params,
        ok: false,
        error: errMsg,
      });
      let code = -32603;
      if (err instanceof JsonRpcMethodNotFound) code = -32601;
      else if (err instanceof JsonRpcInvalidParams) code = -32602;
      else if (err instanceof McpHubError) code = -32000;
      return {
        response: {
          jsonrpc: "2.0",
          id: reqId,
          error: { code, message: errMsg },
        },
      };
    }
  }

  private async handleRpc(
    method: string,
    params: Record<string, unknown>,
    serverName?: string,
  ): Promise<{ result: Record<string, unknown>; sid?: string }> {
    if (method === "initialize") {
      const reqVer = params.protocolVersion;
      const protocolVersion =
        typeof reqVer === "string" && SUPPORTED_MCP_PROTOCOL_VERSIONS.has(reqVer)
          ? reqVer
          : DEFAULT_MCP_PROTOCOL_VERSION;
      const sid = randomUUID().replace(/-/g, "");
      this.sessions.add(sid);

      let serverInfo = { name: this.serverName, version: this.serverVersion };
      let instructions: string | undefined;
      if (serverName !== undefined) {
        const conn = this.hub.getServer(serverName);
        serverInfo = conn.serverInfo;
        instructions = conn.instructions;
      }

      const result: Record<string, unknown> = {
        protocolVersion,
        capabilities: this.hub.getCapabilities(serverName),
        serverInfo,
      };
      if (instructions) result.instructions = instructions;
      return { result, sid };
    }

    if (method === "ping") {
      return { result: {} };
    }

    if (method === "tools/list") {
      const res = await this.hub.listTools(serverName);
      return { result: res as unknown as Record<string, unknown> };
    }

    if (method === "tools/call") {
      const toolName = params.name;
      if (typeof toolName !== "string" || !toolName) {
        throw new JsonRpcInvalidParams("tools/call requires string 'name'");
      }
      const args = params.arguments;
      if (args !== undefined && (typeof args !== "object" || args === null || Array.isArray(args))) {
        throw new JsonRpcInvalidParams("tools/call 'arguments' must be an object");
      }
      const res = await this.hub.callTool(
        toolName,
        args as Record<string, unknown> | undefined,
        serverName,
      );
      return { result: res as unknown as Record<string, unknown> };
    }

    if (method === "resources/list") {
      const res = await this.hub.listResources(serverName);
      return { result: res as unknown as Record<string, unknown> };
    }

    if (method === "resources/templates/list") {
      const res = await this.hub.listResourceTemplates(serverName);
      return { result: res as unknown as Record<string, unknown> };
    }

    if (method === "resources/read") {
      const uri = params.uri;
      if (typeof uri !== "string" || !uri) {
        throw new JsonRpcInvalidParams("resources/read requires string 'uri'");
      }
      const res = await this.hub.readResource(uri, serverName);
      return { result: res as unknown as Record<string, unknown> };
    }

    if (method === "prompts/list") {
      const res = await this.hub.listPrompts(serverName);
      return { result: res as unknown as Record<string, unknown> };
    }

    if (method === "prompts/get") {
      const promptName = params.name;
      if (typeof promptName !== "string" || !promptName) {
        throw new JsonRpcInvalidParams("prompts/get requires string 'name'");
      }
      const args = params.arguments as Record<string, string> | undefined;
      const res = await this.hub.getPrompt(promptName, args, serverName);
      return { result: res as unknown as Record<string, unknown> };
    }

    throw new JsonRpcMethodNotFound(`Method not found: ${method}`);
  }

  private sendJson(
    res: ServerResponse,
    status: number,
    body: unknown,
    extraHeaders?: Record<string, string>,
  ): void {
    const data = Buffer.from(JSON.stringify(body), "utf8");
    res.writeHead(status, {
      "Content-Type": "application/json",
      "Content-Length": String(data.length),
      ...extraHeaders,
    });
    res.end(data);
  }
}

function readBody(req: IncomingMessage): Promise<string> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    req.on("data", (chunk: Buffer) => chunks.push(chunk));
    req.on("end", () => resolve(Buffer.concat(chunks).toString("utf8")));
    req.on("error", reject);
  });
}
