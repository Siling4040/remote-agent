import {
  agent as createAcpAgentApp,
  methods,
  ndJsonStream,
  PROTOCOL_VERSION,
} from "@agentclientprotocol/sdk/unstable";
import { randomUUID } from "node:crypto";
import { Readable, Writable } from "node:stream";

let currentSnapshot = {
  pools: [
    {
      poolId: "codex-plan",
      label: "Codex Plan",
      state: "available",
      meters: [
        {
          meterId: "primary",
          label: "5-hour window",
          usedPercent: 22,
          window: "PT5H",
          resetsAt: "2026-12-26T22:00:00Z",
          status: "ok",
        },
        {
          meterId: "weekly",
          label: "Weekly window",
          usedPercent: 45,
          window: "P7D",
          resetsAt: "2027-01-01T00:00:00Z",
          status: "ok",
        },
      ],
    },
  ],
};

const app = createAcpAgentApp({ name: "quota-acp-agent" })
  .onRequest(methods.agent.initialize, () => ({
    protocolVersion: PROTOCOL_VERSION,
    agentInfo: { name: "quota-acp-agent", version: "1.0.0" },
    agentCapabilities: {
      quota: {},
    },
    authMethods: [],
  }))
  .onRequest(methods.agent.quota.status, () => currentSnapshot)
  .onRequest(methods.agent.session.new, () => ({
    sessionId: randomUUID(),
    configOptions: [],
  }))
  .onRequest(methods.agent.session.prompt, async ({ params, client }) => {
    currentSnapshot = {
      pools: [
        {
          poolId: "codex-plan",
          label: "Codex Plan",
          state: "available",
          meters: [
            {
              meterId: "primary",
              label: "5-hour window",
              usedPercent: 35,
              window: "PT5H",
              resetsAt: "2026-12-26T22:00:00Z",
              status: "ok",
            },
            {
              meterId: "weekly",
              label: "Weekly window",
              usedPercent: 48,
              window: "P7D",
              resetsAt: "2027-01-01T00:00:00Z",
              status: "ok",
            },
          ],
        },
      ],
    };

    await client.notify(methods.client.quota.statusUpdate, currentSnapshot);
    await client.notify(methods.client.session.update, {
      sessionId: params.sessionId,
      update: {
        sessionUpdate: "agent_message_chunk",
        content: { type: "text", text: "quota-updated" },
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
