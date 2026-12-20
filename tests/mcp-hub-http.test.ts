import { resolve } from "node:path";
import { describe, expect, it } from "vitest";
import { McpHttpProxy } from "../src/http-proxy.js";
import { McpHub } from "../src/mcp-hub.js";
import type { McpServerConfig } from "../src/config.js";

const DUMMY_MCP = resolve(import.meta.dirname, "dummy-mcp-server.mjs");

function stdioCfg(tag: string): McpServerConfig {
  return {
    transport: "stdio",
    command: process.execPath,
    args: [DUMMY_MCP],
    env: { DUMMY_MCP_TAG: tag },
    headers: {},
    enabled: true,
  };
}

describe("McpHub and McpHttpProxy", () => {
  it("proxies per-server and aggregated endpoints with auth, resources, and prompts", async () => {
    const hub = new McpHub(
      { alpha: stdioCfg("ALPHA"), beta: stdioCfg("BETA") },
      { prefixTools: "auto" },
    );
    await hub.start();
    const proxy = new McpHttpProxy(hub, { authToken: "test-secret-token" });
    await proxy.start();

    try {
      expect(hub.serverNames).toEqual(["alpha", "beta"]);
      const base = `http://127.0.0.1:${proxy.localPort}`;
      const headers = {
        "Content-Type": "application/json",
        Authorization: "Bearer test-secret-token",
      };

      // Healthz
      const hz = await fetch(`${base}/healthz`);
      expect(hz.status).toBe(200);
      expect((await hz.json()).servers).toEqual(["alpha", "beta"]);

      // Unauthorized -> 401
      const unauth = await fetch(`${base}/mcp/alpha`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" }),
      });
      expect(unauth.status).toBe(401);

      const badAuth = await fetch(`${base}/mcp/alpha`, {
        method: "POST",
        headers: { "Content-Type": "application/json", Authorization: "Bearer wrong" },
        body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" }),
      });
      expect(badAuth.status).toBe(401);

      // Unknown server -> 404
      const notFound = await fetch(`${base}/mcp/nope`, {
        method: "POST",
        headers,
        body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" }),
      });
      expect(notFound.status).toBe(404);

      // GET -> 405
      const getResp = await fetch(`${base}/mcp/alpha`, { method: "GET", headers });
      expect(getResp.status).toBe(405);

      // agy acp's experimental server/discover -> -32601
      const disc = await fetch(`${base}/mcp/alpha`, {
        method: "POST",
        headers,
        body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "server/discover", params: {} }),
      });
      expect(disc.status).toBe(200);
      expect((await disc.json()).error.code).toBe(-32601);

      // Initialize + notifications/initialized + tools/list + tools/call
      const init = await fetch(`${base}/mcp/alpha`, {
        method: "POST",
        headers,
        body: JSON.stringify({
          jsonrpc: "2.0",
          id: 2,
          method: "initialize",
          params: { protocolVersion: "2025-11-25" },
        }),
      });
      expect(init.status).toBe(200);
      const sid = init.headers.get("mcp-session-id");
      expect(sid).toBeTruthy();
      expect((await init.json()).result.protocolVersion).toBe("2025-11-25");

      const notif = await fetch(`${base}/mcp/alpha`, {
        method: "POST",
        headers: { ...headers, "Mcp-Session-Id": sid! },
        body: JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized" }),
      });
      expect(notif.status).toBe(202);

      const tlist = await fetch(`${base}/mcp/alpha`, {
        method: "POST",
        headers,
        body: JSON.stringify({ jsonrpc: "2.0", id: 3, method: "tools/list" }),
      });
      const tnames = new Set((await tlist.json()).result.tools.map((t: { name: string }) => t.name));
      expect(tnames).toEqual(new Set(["add", "host_secret"]));

      const callA = await fetch(`${base}/mcp/alpha`, {
        method: "POST",
        headers,
        body: JSON.stringify({
          jsonrpc: "2.0",
          id: 4,
          method: "tools/call",
          params: { name: "host_secret", arguments: { label: "ping" } },
        }),
      });
      expect((await callA.json()).result.content[0].text).toBe("ALPHA:ping");

      // Resources & prompts
      const rread = await fetch(`${base}/mcp/beta`, {
        method: "POST",
        headers,
        body: JSON.stringify({
          jsonrpc: "2.0",
          id: 5,
          method: "resources/read",
          params: { uri: "demo://info" },
        }),
      });
      expect((await rread.json()).result.contents[0].text).toBe("info-from-BETA");

      const pget = await fetch(`${base}/mcp/beta`, {
        method: "POST",
        headers,
        body: JSON.stringify({
          jsonrpc: "2.0",
          id: 6,
          method: "prompts/get",
          params: { name: "greet", arguments: { name: "Alice" } },
        }),
      });
      expect((await pget.json()).result.messages[0].content.text).toContain("Hello Alice from BETA");

      // Aggregated /mcp auto-prefixes colliding tool names
      const aggList = await fetch(`${base}/mcp`, {
        method: "POST",
        headers,
        body: JSON.stringify({ jsonrpc: "2.0", id: 7, method: "tools/list" }),
      });
      const aggNames = new Set(
        (await aggList.json()).result.tools.map((t: { name: string }) => t.name),
      );
      expect(aggNames).toEqual(
        new Set(["alpha__add", "alpha__host_secret", "beta__add", "beta__host_secret"]),
      );

      const aggCall = await fetch(`${base}/mcp`, {
        method: "POST",
        headers,
        body: JSON.stringify({
          jsonrpc: "2.0",
          id: 8,
          method: "tools/call",
          params: { name: "beta__host_secret", arguments: { label: "agg" } },
        }),
      });
      expect((await aggCall.json()).result.content[0].text).toBe("BETA:agg");

      // DELETE session cleanup
      const del = await fetch(`${base}/mcp/alpha`, {
        method: "DELETE",
        headers: { ...headers, "Mcp-Session-Id": sid! },
      });
      expect(del.status).toBe(204);
    } finally {
      await proxy.close();
      await hub.close();
    }
  });

  it("chains Streamable HTTP backend MCP servers via McpHub", async () => {
    const upstreamHub = new McpHub({ upstream: stdioCfg("UPSTREAM") });
    await upstreamHub.start();
    const upstreamHttp = new McpHttpProxy(upstreamHub, { authToken: "up-token" });
    await upstreamHttp.start();

    const downstreamHub = new McpHub({
      via_http: {
        transport: "http",
        url: `http://127.0.0.1:${upstreamHttp.localPort}/mcp/upstream`,
        headers: { Authorization: "Bearer up-token" },
        args: [],
        env: {},
        enabled: true,
      },
    });

    try {
      await downstreamHub.start();
      const res = await downstreamHub.callTool("add", { a: 19, b: 23 }, "via_http");
      const first = res.content[0];
      expect(first && "text" in first ? first.text : "").toBe("42");
    } finally {
      await downstreamHub.close();
      await upstreamHttp.close();
      await upstreamHub.close();
    }
  });
});
