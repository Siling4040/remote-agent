import { resolve } from "node:path";
import { describe, expect, it } from "vitest";
import {
  AcpClient,
  flattenSelectOptions,
  type SelectConfigOption,
} from "../src/acp-client.js";
import { parseProxyConfig } from "../src/config.js";
import { RemoteAgentProxy, type SessionHistoryRecord } from "../src/proxy.js";
import { SshSharedTransport } from "../src/ssh-transport.js";

const TESTS_DIR = import.meta.dirname;
const DUMMY_MCP = resolve(TESTS_DIR, "dummy-mcp-server.mjs");
const STRICT_ACP_AGENT = resolve(TESTS_DIR, "strict-acp-agent.mjs");

describe("ACP v1 spec compatibility", () => {
  it("flattens both grouped and ungrouped SessionConfigSelectOptions", () => {
    const grouped = flattenSelectOptions([
      {
        group: "provider-a",
        name: "Provider A",
        options: [
          {
            value: '["provider-a","model-pro"]',
            name: "Model Pro",
            description: "Flagship reasoning model",
          },
          {
            value: '["provider-a","model-mini"]',
            name: "Model Mini",
          },
        ],
      },
    ]);
    expect(grouped).toEqual([
      {
        value: '["provider-a","model-pro"]',
        name: "Model Pro",
        description: "Flagship reasoning model",
        group: "provider-a",
        groupName: "Provider A",
      },
      {
        value: '["provider-a","model-mini"]',
        name: "Model Mini",
        group: "provider-a",
        groupName: "Provider A",
      },
    ]);

    const flat = flattenSelectOptions([
      { value: "", name: "Provider default" },
      { value: "medium", name: "Medium" },
      { value: "high", name: "High" },
    ]);
    expect(flat.map((o) => o.value)).toEqual(["", "medium", "high"]);
  });

  it("rejects missing or relative cwd in AcpClient without falling back to '.'", async () => {
    const cfg = parseProxyConfig({
      ssh: { localMode: true },
      agent: {
        command: [process.execPath, STRICT_ACP_AGENT],
        remoteCwd: "",
      },
    });
    const transport = new SshSharedTransport(cfg.ssh, cfg.tunnel, 0);
    await transport.start(cfg.agent);
    const channel = transport.spawnAcpChannel(cfg.agent);
    const client = new AcpClient(cfg.agent);
    await client.attachAndInitialize(channel);
    try {
      await expect(client.newSession()).rejects.toThrow(/absolute cwd/i);
      await expect(client.newSession({ cwd: "." })).rejects.toThrow(/absolute path/i);
      await expect(client.newSession({ cwd: "relative/dir" })).rejects.toThrow(/absolute path/i);
    } finally {
      await client.close();
      await transport.close();
    }
  });

  it("drives a strict ACP v1 agent: grouped models, empty-string effort, toolCallId-only permission, and session/close + session/resume", async () => {
    const cfg = parseProxyConfig({
      ssh: { localMode: true },
      agent: {
        command: [process.execPath, STRICT_ACP_AGENT],
        remoteCwd: "/tmp",
        autoApprove: true,
      },
      mcpServers: {
        host_a_tools: {
          transport: "stdio",
          command: process.execPath,
          args: [DUMMY_MCP],
          env: { DUMMY_MCP_TAG: "ACP_V1_STRICT" },
        },
      },
    });

    const store = new Map<string, SessionHistoryRecord>();
    const proxy = new RemoteAgentProxy(cfg, {
      sessionHistory: {
        save: (rec) => {
          store.set(rec.sessionId, { ...rec });
        },
        loadAll: () => Array.from(store.values()),
      },
    });

    const getModelOpt = () =>
      proxy.sessionInfo?.configOptions.find(
        (c): c is SelectConfigOption => c.type === "select" && c.id === "model",
      );
    const getEffortOpt = () =>
      proxy.sessionInfo?.configOptions.find(
        (c): c is SelectConfigOption => c.type === "select" && c.id === "reasoning_effort",
      );

    await proxy.start();
    try {
      expect(proxy.acp?.supportsHttpMcp).toBe(true);
      expect(proxy.acp?.supportsLoadSession).toBe(false);
      expect(proxy.acp?.supportsResumeSession).toBe(true);
      expect(proxy.acp?.supportsCloseSession).toBe(true);

      const info1 = await proxy.openSessionWithInfo();
      const modelOpt = getModelOpt();
      expect(modelOpt?.currentValue).toBe('["provider-a","model-pro"]');
      expect(flattenSelectOptions(modelOpt!.options).map((m) => m.name)).toEqual([
        "Model Pro",
        "Model Mini",
      ]);

      // Model switching via standard session/set_config_option
      await proxy.setModel("Model Mini");
      expect(getModelOpt()?.currentValue).toBe('["provider-a","model-mini"]');

      await proxy.setModel('["provider-a","model-pro"]');
      expect(getModelOpt()?.currentValue).toBe('["provider-a","model-pro"]');

      // Effort switching to "high" and back to "" ("Provider default")
      await proxy.setEffort("high");
      expect(getEffortOpt()?.currentValue).toBe("high");

      await proxy.setEffort("");
      expect(getEffortOpt()?.currentValue).toBe("");

      // Run a turn that asks for permission (with toolCallId only) and calls Host A MCP tool
      const turn = await proxy.sendMessage(
        JSON.stringify({ server: "host_a_tools", tool: "add", args: { a: 20, b: 22 } }),
      );
      expect(turn.stopReason).toBe("end_turn");
      expect(JSON.parse(turn.text).result.content[0].text).toBe("42");

      // Open a second session -> must close session 1 so session 1 can be resumed in the same process
      const info2 = await proxy.openSessionWithInfo();
      expect(info2.sessionId).not.toBe(info1.sessionId);

      // Resume session 1 in the same process -> succeeds only because session 1 was closed
      const resumed1 = await proxy.resumeSession(info1.sessionId);
      expect(resumed1.sessionId).toBe(info1.sessionId);
      expect(getModelOpt()?.currentValue).toBe('["provider-a","model-pro"]');

      // Resuming the already-active session returns cleanly instead of failing with "already active"
      const resumedSame = await proxy.resumeSession(info1.sessionId);
      expect(resumedSame.sessionId).toBe(info1.sessionId);

      // Resume session 2 -> succeeds only because session 2 was closed when switching back to session 1
      const resumed2 = await proxy.resumeSession(info2.sessionId);
      expect(resumed2.sessionId).toBe(info2.sessionId);
    } finally {
      await proxy.close();
    }
  });
});
