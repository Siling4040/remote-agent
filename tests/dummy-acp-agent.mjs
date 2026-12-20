import { randomUUID } from "node:crypto";
import { createInterface } from "node:readline";

function send(obj) {
  process.stdout.write(`${JSON.stringify(obj)}\n`);
}

const sessions = new Map();
const sessionHistory = new Map();
const sessionConfig = new Map();
let nextReqId = 1000;
const pendingReplies = new Map();

function buildConfigOptions(model = "model-default", effort = "high") {
  const effortChoices =
    model === "model-fast"
      ? [
          { value: "low", name: "Low" },
          { value: "medium", name: "Medium" },
        ]
      : [
          { value: "low", name: "Low" },
          { value: "medium", name: "Medium" },
          { value: "high", name: "High" },
          { value: "xhigh", name: "Extra" },
        ];
  const validEffort = effortChoices.some((c) => c.value === effort) ? effort : effortChoices[0].value;
  return [
    {
      id: "model",
      name: "Model",
      category: "model",
      type: "select",
      currentValue: model,
      options: [
        { value: "model-default", name: "Default Model" },
        { value: "model-fast", name: "Fast Model" },
      ],
    },
    {
      id: "thought_level",
      name: "Thinking Level",
      category: "thought_level",
      type: "select",
      currentValue: validEffort,
      options: effortChoices,
    },
  ];
}

function requestPermission(sessionId, title) {
  nextReqId += 1;
  const reqId = nextReqId;
  return new Promise((resolve) => {
    pendingReplies.set(reqId, resolve);
    send({
      jsonrpc: "2.0",
      id: reqId,
      method: "session/request_permission",
      params: {
        sessionId,
        toolCall: { toolCallId: `tc_${reqId}`, title, kind: "mcp" },
        options: [
          { optionId: "allow_once", name: "Allow once", kind: "allow_once" },
          { optionId: "reject_once", name: "Reject", kind: "reject_once" },
        ],
      },
    });
  });
}

async function callMcpServer(mcpCfg, toolName, args) {
  const url = mcpCfg.url;
  const headers = { "Content-Type": "application/json" };
  for (const h of mcpCfg.headers ?? []) {
    headers[h.name] = h.value;
  }

  // Mimic agy acp's initial experimental server/discover probe
  const disc = await fetch(url, {
    method: "POST",
    headers,
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "server/discover", params: {} }),
  });
  if (!disc.ok) throw new Error(`discover HTTP ${disc.status}`);

  const init = await fetch(url, {
    method: "POST",
    headers,
    body: JSON.stringify({
      jsonrpc: "2.0",
      id: 2,
      method: "initialize",
      params: {
        protocolVersion: "2025-11-25",
        capabilities: {},
        clientInfo: { name: "dummy-acp-agent", version: "0.1.0" },
      },
    }),
  });
  if (!init.ok) throw new Error(`initialize HTTP ${init.status}`);
  const sid = init.headers.get("mcp-session-id");
  if (sid) headers["Mcp-Session-Id"] = sid;

  const notif = await fetch(url, {
    method: "POST",
    headers,
    body: JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized", params: {} }),
  });
  if (notif.status !== 200 && notif.status !== 202) {
    throw new Error(`initialized HTTP ${notif.status}`);
  }

  const listed = await fetch(url, {
    method: "POST",
    headers,
    body: JSON.stringify({ jsonrpc: "2.0", id: 3, method: "tools/list", params: {} }),
  });
  if (!listed.ok) throw new Error(`tools/list HTTP ${listed.status}`);
  const listedJson = await listed.json();
  const tools = listedJson.result.tools.map((t) => t.name);

  const called = await fetch(url, {
    method: "POST",
    headers,
    body: JSON.stringify({
      jsonrpc: "2.0",
      id: 4,
      method: "tools/call",
      params: { name: toolName, arguments: args },
    }),
  });
  if (!called.ok) throw new Error(`tools/call HTTP ${called.status}`);
  const callJson = await called.json();
  return { tools, call: callJson };
}

async function handle(msg) {
  // Incoming response to our session/request_permission
  if (!msg.method && msg.id !== undefined) {
    const resolver = pendingReplies.get(msg.id);
    if (resolver) {
      pendingReplies.delete(msg.id);
      resolver(msg.result ?? {});
    }
    return;
  }

  const { method, id: reqId, params = {} } = msg;

  if (method === "initialize") {
    send({
      jsonrpc: "2.0",
      id: reqId,
      result: {
        protocolVersion: 1,
        agentCapabilities: {
          loadSession: true,
          sessionCapabilities: { load: {}, resume: {} },
          mcpCapabilities: { http: true },
        },
        agentInfo: { name: "dummy-acp-agent", version: "0.1.0" },
      },
    });
    return;
  }

  if (method === "session/new") {
    const sid = `sess_${randomUUID().slice(0, 8)}`;
    sessions.set(sid, [...(params.mcpServers ?? [])]);
    sessionHistory.set(sid, { title: "", turns: [] });
    sessionConfig.set(sid, { model: "model-default", effort: "high" });
    send({
      jsonrpc: "2.0",
      id: reqId,
      result: {
        sessionId: sid,
        cwd: params.cwd,
        models: {
          currentModelId: "model-default",
          availableModels: [
            { modelId: "model-default", name: "Default Model" },
            { modelId: "model-fast", name: "Fast Model" },
          ],
        },
        configOptions: buildConfigOptions("model-default", "high"),
      },
    });
    return;
  }

  if (method === "session/load" || method === "session/resume") {
    const sid = params.sessionId;
    sessions.set(sid, [...(params.mcpServers ?? [])]);
    const cfg = sessionConfig.get(sid) ?? { model: "model-default", effort: "high" };
    const hist = sessionHistory.get(sid);
    if (method === "session/load" && hist) {
      for (const turn of hist.turns) {
        send({
          jsonrpc: "2.0",
          method: "session/update",
          params: {
            sessionId: sid,
            update: {
              sessionUpdate: "user_message_chunk",
              content: { type: "text", text: turn.user },
            },
          },
        });
        send({
          jsonrpc: "2.0",
          method: "session/update",
          params: {
            sessionId: sid,
            update: {
              sessionUpdate: "agent_message_chunk",
              content: { type: "text", text: turn.assistant },
            },
          },
        });
      }
      if (hist.title) {
        send({
          jsonrpc: "2.0",
          method: "session/update",
          params: {
            sessionId: sid,
            update: {
              sessionUpdate: "session_info_update",
              title: hist.title,
            },
          },
        });
      }
    }
    send({
      jsonrpc: "2.0",
      id: reqId,
      result: {
        sessionId: sid,
        cwd: params.cwd,
        models: {
          currentModelId: cfg.model,
          availableModels: [
            { modelId: "model-default", name: "Default Model" },
            { modelId: "model-fast", name: "Fast Model" },
          ],
        },
        configOptions: buildConfigOptions(cfg.model, cfg.effort),
      },
    });
    return;
  }

  if (method === "session/set_config_option") {
    const sid = params.sessionId;
    const cfg = sessionConfig.get(sid) ?? { model: "model-default", effort: "high" };
    if (params.configId === "model") cfg.model = params.value;
    if (params.configId === "thought_level") cfg.effort = params.value;
    sessionConfig.set(sid, cfg);
    const configOptions = buildConfigOptions(cfg.model, cfg.effort);
    send({
      jsonrpc: "2.0",
      method: "session/update",
      params: {
        sessionId: sid,
        update: {
          sessionUpdate: "config_option_update",
          configOptions,
        },
      },
    });
    send({ jsonrpc: "2.0", id: reqId, result: { configOptions } });
    return;
  }

  if (method === "session/set_model") {
    const sid = params.sessionId;
    const cfg = sessionConfig.get(sid) ?? { model: "model-default", effort: "high" };
    cfg.model = params.modelId;
    sessionConfig.set(sid, cfg);
    send({ jsonrpc: "2.0", id: reqId, result: { modelId: params.modelId } });
    return;
  }

  if (method === "session/prompt") {
    const sid = params.sessionId;
    const userText = (params.prompt ?? [])
      .filter((b) => b.type === "text")
      .map((b) => b.text)
      .join("");
    const cmd = JSON.parse(userText);

    if (cmd.askPermission) {
      const perm = await requestPermission(sid, `Run ${cmd.tool}`);
      const optId = perm?.outcome?.optionId;
      if (optId !== "allow_once") {
        send({
          jsonrpc: "2.0",
          method: "session/update",
          params: {
            sessionId: sid,
            update: {
              sessionUpdate: "agent_message_chunk",
              content: { type: "text", text: "PERMISSION_DENIED" },
            },
          },
        });
        send({ jsonrpc: "2.0", id: reqId, result: { stopReason: "end_turn" } });
        return;
      }
    }

    const servers = sessions.get(sid) ?? [];
    const target = servers.find((s) => s.name === cmd.server) ?? servers[0];
    if (!target) throw new Error(`No MCP server registered for session ${sid}`);

    send({
      jsonrpc: "2.0",
      method: "session/update",
      params: {
        sessionId: sid,
        update: {
          sessionUpdate: "tool_call",
          toolCallId: "call_1",
          title: `${target.name}.${cmd.tool}`,
        },
      },
    });

    const mcpRes = await callMcpServer(target, cmd.tool, cmd.args ?? {});

    send({
      jsonrpc: "2.0",
      method: "session/update",
      params: {
        sessionId: sid,
        update: {
          sessionUpdate: "tool_call_update",
          toolCallId: "call_1",
          status: "completed",
        },
      },
    });

    const assistantText = JSON.stringify(mcpRes);
    send({
      jsonrpc: "2.0",
      method: "session/update",
      params: {
        sessionId: sid,
        update: {
          sessionUpdate: "agent_message_chunk",
          content: { type: "text", text: assistantText },
        },
      },
    });

    const hist = sessionHistory.get(sid);
    if (hist) {
      hist.turns.push({ user: userText, assistant: assistantText });
      if (cmd.emitTitle) {
        hist.title = cmd.emitTitle;
        send({
          jsonrpc: "2.0",
          method: "session/update",
          params: {
            sessionId: sid,
            update: {
              sessionUpdate: "session_info_update",
              title: cmd.emitTitle,
            },
          },
        });
      }
    }

    send({ jsonrpc: "2.0", id: reqId, result: { stopReason: "end_turn" } });
    return;
  }

  if (reqId !== undefined) {
    send({
      jsonrpc: "2.0",
      id: reqId,
      error: { code: -32601, message: `Unknown method ${method}` },
    });
  }
}

const rl = createInterface({ input: process.stdin, crlfDelay: Infinity });
rl.on("line", (line) => {
  const trimmed = line.trim();
  if (!trimmed) return;
  void handle(JSON.parse(trimmed));
});
