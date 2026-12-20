import { execFileSync } from "node:child_process";
import { resolve } from "node:path";
import { describe, expect, it } from "vitest";
import { parseProxyConfig } from "../src/config.js";
import { RemoteAgentProxy } from "../src/proxy.js";

const DUMMY_MCP = resolve(import.meta.dirname, "dummy-mcp-server.mjs");

function hasAgy(): boolean {
  try {
    execFileSync("which", ["agy"], { stdio: "ignore" });
    return true;
  } catch {
    return false;
  }
}

describe.skipIf(!hasAgy())("Live agy acp compatibility", () => {
  it("real agy acp connects to Host A HTTP proxy with Bearer auth and lists MCP tools", async () => {
    const cfg = parseProxyConfig({
      ssh: { localMode: true },
      agent: {
        command: ["agy", "acp", "--dangerously-skip-permissions"],
        remoteCwd: "/tmp",
        autoApprove: true,
      },
      mcpServers: {
        host_a_demo: {
          transport: "stdio",
          command: process.execPath,
          args: [DUMMY_MCP],
          env: { DUMMY_MCP_TAG: "LIVE_AGY_TS" },
        },
      },
    });

    const proxy = new RemoteAgentProxy(cfg);
    await proxy.start();
    try {
      expect(proxy.acp?.supportsHttpMcp).toBe(true);
      const sid = await proxy.openSession();
      expect(sid).toBeTruthy();

      const deadline = Date.now() + 10_000;
      while (Date.now() < deadline) {
        if (proxy.httpProxy.callHistory.some((r) => r.method === "tools/list")) {
          break;
        }
        await new Promise((r) => setTimeout(r, 100));
      }

      const methods = proxy.httpProxy.callHistory.map((r) => r.method);
      expect(methods).toContain("initialize");
      expect(methods).toContain("tools/list");
      expect(proxy.httpProxy.callHistory.some((r) => r.method === "tools/list" && r.ok)).toBe(true);
    } finally {
      await proxy.close();
    }
  });
});
