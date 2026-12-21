import {
  agent as createAcpAgentApp,
  methods,
  ndJsonStream,
  PROTOCOL_VERSION,
  RequestError,
} from "@agentclientprotocol/sdk";
import { randomUUID } from "node:crypto";
import { isAbsolute } from "node:path";
import { Readable, Writable } from "node:stream";

const activeSessions = new Map();
const persistedSessions = new Map();

function buildConfigOptions(modelValue, effortValue) {
  return [
    {
      id: "model",
      name: "Model",
      category: "model",
      type: "select",
      currentValue: modelValue,
      options: [
        {
          group: "provider-a",
          name: "Provider A",
          options: [
            {
              value: '["provider-a","model-pro"]',
              name: "Model Pro",
            },
            {
              value: '["provider-a","model-mini"]',
              name: "Model Mini",
            },
          ],
        },
      ],
    },
    {
      id: "reasoning_effort",
      name: "Reasoning effort",
      category: "thought_level",
      type: "select",
      currentValue: effortValue,
      options: [
        { value: "", name: "Provider default" },
        { value: "medium", name: "Medium" },
        { value: "high", name: "High" },
      ],
    },
  ];
}

const VALID_MODELS = new Set([
  '["provider-a","model-pro"]',
  '["provider-a","model-mini"]',
]);
const VALID_EFFORTS = new Set(["", "medium", "high"]);

async function callMcpTool(mcpCfg, toolName, args) {
  const headers = { "Content-Type": "application/json" };
  for (const h of mcpCfg.headers ?? []) {
    headers[h.name] = h.value;
  }
  const init = await fetch(mcpCfg.url, {
    method: "POST",
    headers,
    body: JSON.stringify({
      jsonrpc: "2.0",
      id: 1,
      method: "initialize",
      params: {
        protocolVersion: "2025-11-25",
        capabilities: {},
        clientInfo: { name: "strict-acp-agent", version: "0.0.1" },
      },
    }),
  });
  if (!init.ok) throw new Error(`MCP initialize HTTP ${init.status}`);
  const sid = init.headers.get("mcp-session-id");
  if (sid) headers["Mcp-Session-Id"] = sid;

  const call = await fetch(mcpCfg.url, {
    method: "POST",
    headers,
    body: JSON.stringify({
      jsonrpc: "2.0",
      id: 2,
      method: "tools/call",
      params: { name: toolName, arguments: args },
    }),
  });
  if (!call.ok) throw new Error(`MCP tools/call HTTP ${call.status}`);
  return await call.json();
}

const app = createAcpAgentApp({ name: "strict-acp-agent" })
  .onRequest(methods.agent.initialize, () => ({
    protocolVersion: PROTOCOL_VERSION,
    agentInfo: { name: "strict-acp-agent", version: "0.0.1" },
    agentCapabilities: {
      mcpCapabilities: { http: true },
      promptCapabilities: { image: false, audio: false, embeddedContext: false },
      sessionCapabilities: { close: {}, list: {}, resume: {} },
    },
    authMethods: [],
  }))
  .onRequest(methods.agent.session.new, ({ params }) => {
    if (!isAbsolute(params.cwd)) {
      throw RequestError.invalidParams(undefined, `cwd must be an absolute path: ${params.cwd}`);
    }
    const sessionId = randomUUID();
    const state = {
      sessionId,
      cwd: params.cwd,
      mcpServers: params.mcpServers ?? [],
      model: '["provider-a","model-pro"]',
      effort: "",
    };
    activeSessions.set(sessionId, state);
    persistedSessions.set(sessionId, {
      sessionId,
      cwd: state.cwd,
      model: state.model,
      effort: state.effort,
    });
    return {
      sessionId,
      configOptions: buildConfigOptions(state.model, state.effort),
    };
  })
  .onRequest(methods.agent.session.resume, ({ params }) => {
    if (!isAbsolute(params.cwd)) {
      throw RequestError.invalidParams(undefined, `cwd must be an absolute path: ${params.cwd}`);
    }
    if (activeSessions.has(params.sessionId)) {
      throw RequestError.invalidParams(undefined, `session is already active: ${params.sessionId}`);
    }
    const saved = persistedSessions.get(params.sessionId);
    if (!saved) {
      throw RequestError.invalidParams(undefined, `session is not resumable: ${params.sessionId}`);
    }
    if (saved.cwd !== params.cwd) {
      throw RequestError.invalidParams(undefined, `session cwd does not match: ${params.cwd}`);
    }
    const state = {
      ...saved,
      mcpServers: params.mcpServers ?? [],
    };
    activeSessions.set(params.sessionId, state);
    return {
      configOptions: buildConfigOptions(state.model, state.effort),
    };
  })
  .onRequest(methods.agent.session.close, ({ params }) => {
    const state = activeSessions.get(params.sessionId);
    if (!state) {
      throw RequestError.invalidParams(undefined, `unknown session: ${params.sessionId}`);
    }
    persistedSessions.set(params.sessionId, {
      sessionId: state.sessionId,
      cwd: state.cwd,
      model: state.model,
      effort: state.effort,
    });
    activeSessions.delete(params.sessionId);
    return {};
  })
  .onRequest(methods.agent.session.setConfigOption, ({ params }) => {
    const state = activeSessions.get(params.sessionId);
    if (!state) {
      throw RequestError.invalidParams(undefined, `unknown session: ${params.sessionId}`);
    }
    if (params.configId === "model") {
      if (!VALID_MODELS.has(params.value)) {
        throw RequestError.invalidParams(undefined, `unknown model option: ${params.value}`);
      }
      state.model = params.value;
    } else if (params.configId === "reasoning_effort") {
      if (!VALID_EFFORTS.has(params.value)) {
        throw RequestError.invalidParams(undefined, `unknown reasoning effort: ${params.value}`);
      }
      state.effort = params.value;
    } else {
      throw RequestError.invalidParams(undefined, `unknown session config option: ${params.configId}`);
    }
    persistedSessions.set(state.sessionId, {
      sessionId: state.sessionId,
      cwd: state.cwd,
      model: state.model,
      effort: state.effort,
    });
    return {
      configOptions: buildConfigOptions(state.model, state.effort),
    };
  })
  .onRequest(methods.agent.session.prompt, async ({ params, client }) => {
    const state = activeSessions.get(params.sessionId);
    if (!state) {
      throw RequestError.invalidParams(undefined, `unknown session: ${params.sessionId}`);
    }
    const text = params.prompt
      .filter((b) => b.type === "text")
      .map((b) => b.text)
      .join("");
    const cmd = JSON.parse(text);
    const callId = `call_${randomUUID().slice(0, 8)}`;

    await client.notify(methods.client.session.update, {
      sessionId: state.sessionId,
      update: {
        sessionUpdate: "tool_call",
        toolCallId: callId,
        title: `mcp__${cmd.server}__${cmd.tool}`,
        kind: "other",
        status: "in_progress",
        rawInput: cmd.args ?? {},
      },
    });

    const perm = await client.request(methods.client.session.requestPermission, {
      sessionId: state.sessionId,
      toolCall: { toolCallId: callId },
      options: [
        { optionId: "allow-once", name: "Allow once", kind: "allow_once" },
        { optionId: "reject-once", name: "Reject", kind: "reject_once" },
      ],
    });

    if (perm.outcome.outcome !== "selected" || perm.outcome.optionId !== "allow-once") {
      await client.notify(methods.client.session.update, {
        sessionId: state.sessionId,
        update: {
          sessionUpdate: "tool_call_update",
          toolCallId: callId,
          status: "failed",
        },
      });
      await client.notify(methods.client.session.update, {
        sessionId: state.sessionId,
        update: {
          sessionUpdate: "agent_message_chunk",
          content: { type: "text", text: "PERMISSION_DENIED" },
        },
      });
      return { stopReason: "end_turn" };
    }

    const target = state.mcpServers.find((s) => s.name === cmd.server) ?? state.mcpServers[0];
    const mcpRes = await callMcpTool(target, cmd.tool, cmd.args ?? {});

    await client.notify(methods.client.session.update, {
      sessionId: state.sessionId,
      update: {
        sessionUpdate: "tool_call_update",
        toolCallId: callId,
        status: "completed",
        content: [{ type: "content", content: { type: "text", text: JSON.stringify(mcpRes) } }],
      },
    });

    await client.notify(methods.client.session.update, {
      sessionId: state.sessionId,
      update: {
        sessionUpdate: "agent_message_chunk",
        content: { type: "text", text: JSON.stringify(mcpRes) },
      },
    });

    return { stopReason: "end_turn" };
  })
  .onNotification(methods.agent.session.cancel, () => {});

const stream = ndJsonStream(
  Writable.toWeb(process.stdout),
  Readable.toWeb(process.stdin),
);
app.connect(stream);
