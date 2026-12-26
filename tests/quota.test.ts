import { chmodSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { beforeAll, describe, expect, it } from "vitest";
import {
  RemoteAgentProxy,
  SshSharedTransport,
  SshTransportError,
  deriveAgyUsageCommand,
  isAgyAgent,
  parseAgyUsageOutput,
  parseProxyConfig,
  splitLeadingEnvAssignments,
  type QuotaStatusResponse,
} from "../src/index.js";

const TESTS_DIR = import.meta.dirname;
const QUOTA_ACP_AGENT = resolve(TESTS_DIR, "quota-acp-agent.mjs");
const STRICT_ACP_AGENT = resolve(TESTS_DIR, "strict-acp-agent.mjs");
const FAKE_SSH = resolve(TESTS_DIR, "fake-ssh.mjs");

beforeAll(() => {
  chmodSync(FAKE_SSH, 0o755);
});

describe("agy quota detection, command derivation, and JSON translation", () => {
  it("detects agy by agentInfo.name or command tokens with optional leading env assignments", () => {
    expect(isAgyAgent(["node", "anything.mjs"], "Antigravity ACP Server")).toBe(true);
    expect(isAgyAgent(["node", "anything.mjs"], "antigravity-server")).toBe(true);
    expect(isAgyAgent(["agy", "acp"])).toBe(true);
    expect(isAgyAgent(["/home/user/.local/bin/agy", "acp", "--yolo"])).toBe(true);
    expect(isAgyAgent(["FOO=bar", "AGY_HOME=/tmp/agy", "/opt/bin/agy", "acp", "--debug"])).toBe(true);
    expect(isAgyAgent(["C:\\tools\\agy.exe", "acp"])).toBe(true);

    // Non-agy commands / names
    expect(isAgyAgent(["codex-acp"], "codex-acp")).toBe(false);
    expect(isAgyAgent(["/usr/local/bin/my-agy", "acp"], "Other Agent")).toBe(false);
    expect(isAgyAgent(["agy", "chat"], "Other Agent")).toBe(false);
    expect(isAgyAgent(["FOO=bar", "claude-acp"], "Claude")).toBe(false);
  });

  it("derives agy usage --json preserving leading KEY=val env assignments and executable path", () => {
    expect(deriveAgyUsageCommand(["agy", "acp"])).toEqual(["agy", "usage", "--json"]);
    expect(
      deriveAgyUsageCommand([
        "AGY_PROFILE=work",
        "NOTE=hello world",
        "/home/u/.local/bin/agy",
        "acp",
        "--model",
        "gemini",
        "--yolo",
      ]),
    ).toEqual([
      "AGY_PROFILE=work",
      "NOTE=hello world",
      "/home/u/.local/bin/agy",
      "usage",
      "--json",
    ]);
    // Wrapper executable matched via agentInfo.name falls back to bare `agy`
    expect(deriveAgyUsageCommand(["FOO=1", "/usr/bin/wrapper", "acp"])).toEqual([
      "FOO=1",
      "agy",
      "usage",
      "--json",
    ]);
  });

  it("translates realistic agy usage --json output including missing reset_time", () => {
    const raw = JSON.stringify({
      status: "SUCCESS",
      command: {
        name: "usage",
        data: {
          groups: [
            {
              name: "Gemini Models",
              description: "Models within this group: Gemini Neon, Gemini Carbon",
              buckets: [
                {
                  id: "gemini-weekly",
                  name: "Weekly Limit Remaining",
                  window: "weekly",
                  remaining_fraction: 0.6339,
                  reset_time: "2026-12-26T18:11:34Z",
                },
                {
                  id: "gemini-5h",
                  name: "Five Hour Limit Remaining",
                  window: "5h",
                  remaining_fraction: 0.8596,
                  reset_time: "2026-12-26T18:56:07Z",
                },
              ],
            },
            {
              name: "Claude and GPT models",
              buckets: [
                {
                  id: "3p-weekly",
                  name: "Weekly Limit Remaining",
                  window: "weekly",
                  remaining_fraction: 1,
                },
                {
                  id: "3p-5h",
                  name: "Five Hour Limit Remaining",
                  window: "5h",
                  remaining_fraction: 1,
                  reset_time: "",
                },
              ],
            },
          ],
        },
      },
    });

    const quota = parseAgyUsageOutput(raw);
    expect(quota).toEqual({
      pools: [
        {
          poolId: "gemini-models",
          label: "Gemini Models",
          description: "Models within this group: Gemini Neon, Gemini Carbon",
          state: "available",
          meters: [
            {
              meterId: "gemini-weekly",
              label: "Weekly Limit Remaining",
              usedPercent: 37,
              window: "P7D",
              resetsAt: "2026-12-26T18:11:34Z",
              status: "ok",
            },
            {
              meterId: "gemini-5h",
              label: "Five Hour Limit Remaining",
              usedPercent: 14,
              window: "PT5H",
              resetsAt: "2026-12-26T18:56:07Z",
              status: "ok",
            },
          ],
        },
        {
          poolId: "claude-and-gpt-models",
          label: "Claude and GPT models",
          state: "available",
          meters: [
            {
              meterId: "3p-weekly",
              label: "Weekly Limit Remaining",
              usedPercent: 0,
              window: "P7D",
              status: "ok",
            },
            {
              meterId: "3p-5h",
              label: "Five Hour Limit Remaining",
              usedPercent: 0,
              window: "PT5H",
              status: "ok",
            },
          ],
        },
      ],
    });
    expect("resetsAt" in quota.pools[1]!.meters[0]!).toBe(false);
    expect("resetsAt" in quota.pools[1]!.meters[1]!).toBe(false);
  });

  it("marks pool as exhausted when any bucket has remaining_fraction <= 0 and tolerates leading log lines", () => {
    const stdout = [
      "Warning: using cached profile",
      JSON.stringify({
        status: "SUCCESS",
        command: {
          name: "usage",
          data: {
            groups: [
              {
                name: "Gemini Models",
                buckets: [
                  {
                    id: "gemini-5h",
                    name: "Five Hour Limit Remaining",
                    window: "5h",
                    remaining_fraction: 0,
                    reset_time: "2026-12-26T20:00:00Z",
                  },
                  {
                    id: "gemini-weekly",
                    name: "Weekly Limit Remaining",
                    window: "weekly",
                    remaining_fraction: 0.2,
                  },
                ],
              },
            ],
          },
        },
      }),
    ].join("\n");

    const quota = parseAgyUsageOutput(stdout);
    expect(quota.pools).toHaveLength(1);
    expect(quota.pools[0]?.state).toBe("exhausted");
    expect(quota.pools[0]?.meters[0]).toMatchObject({
      meterId: "gemini-5h",
      usedPercent: 100,
      status: "exceeded",
      window: "PT5H",
      resetsAt: "2026-12-26T20:00:00Z",
    });
    expect(quota.pools[0]?.meters[1]).toMatchObject({
      meterId: "gemini-weekly",
      usedPercent: 80,
      status: "warning",
      window: "P7D",
    });
  });

  it("throws descriptive errors on malformed or non-SUCCESS agy output", () => {
    expect(() => parseAgyUsageOutput("")).toThrow(/empty stdout/i);
    expect(() => parseAgyUsageOutput("not json at all")).toThrow(/parse agy usage/i);
    expect(() =>
      parseAgyUsageOutput(JSON.stringify({ status: "ERROR", error: "not logged in" })),
    ).toThrow(/not logged in/i);
    expect(() => parseAgyUsageOutput(JSON.stringify({ status: "SUCCESS" }))).toThrow(
      /missing command\.data\.groups/i,
    );
  });
});

describe("SshSharedTransport.execRemoteCommand", () => {
  it("splits leading KEY=val env assignments cleanly", () => {
    expect(
      splitLeadingEnvAssignments(["FOO=bar", "EMPTY=", "SPACE=a b", "/bin/agy", "acp", "X=1"]),
    ).toEqual({
      env: { FOO: "bar", EMPTY: "", SPACE: "a b" },
      args: ["/bin/agy", "acp", "X=1"],
    });
  });

  it("executes short-lived commands in localMode with leading KEY=val env vars and errors on failure", async () => {
    const cfg = parseProxyConfig({ ssh: { localMode: true } });
    const transport = new SshSharedTransport(cfg.ssh, cfg.tunnel, 0);
    await transport.start();
    try {
      const { stdout } = await transport.execRemoteCommand([
        "TEST_QUOTA_VAR=hello world",
        process.execPath,
        "-e",
        "process.stdout.write(process.env.TEST_QUOTA_VAR || '')",
      ]);
      expect(stdout).toBe("hello world");

      await expect(
        transport.execRemoteCommand([
          process.execPath,
          "-e",
          "process.stderr.write('boom'); process.exit(3)",
        ]),
      ).rejects.toThrow(/code 3.*boom/);

      await expect(
        transport.execRemoteCommand([process.execPath, "-e", "setTimeout(() => {}, 5000)"], {
          timeoutMs: 100,
        }),
      ).rejects.toThrow(SshTransportError);
    } finally {
      await transport.close();
    }
  });

  it("formats remote exec commands with KEY=val before exec and runs via fake-ssh in both modes", async () => {
    const singleCfg = parseProxyConfig({
      ssh: {
        host: "fake-host-b",
        sshBinary: FAKE_SSH,
        multiplexMode: "single-process",
        ensureLocalBinPath: true,
      },
    });
    const singleTransport = new SshSharedTransport(singleCfg.ssh, singleCfg.tunnel, 0);
    const singleArgs = singleTransport.buildExecArgs(["FOO=a b", "agy", "usage", "--json"]);
    expect(singleArgs).toContain("-T");
    expect(singleArgs).toContain("BatchMode=yes");
    expect(singleArgs.at(-1)).toContain(`export PATH="$HOME/.local/bin:$PATH"`);
    expect(singleArgs.at(-1)).toContain("FOO='a b' exec agy usage --json");

    const singleRes = await singleTransport.execRemoteCommand([
      "QUOTA_TAG=via single",
      process.execPath,
      "-e",
      "process.stdout.write(process.env.QUOTA_TAG || '')",
    ]);
    expect(singleRes.stdout).toBe("via single");

    // ControlMaster mode multiplexes over -S <ctlPath>
    const ctlCfg = parseProxyConfig({
      ssh: {
        host: "fake-host-b",
        sshBinary: FAKE_SSH,
        multiplexMode: "control-master",
        ensureLocalBinPath: false,
      },
      tunnel: { localPort: 0, remotePort: 0, startupTimeoutMs: 5000 },
    });
    const ctlTransport = new SshSharedTransport(ctlCfg.ssh, ctlCfg.tunnel, 51234);
    await ctlTransport.start();
    try {
      const ctlArgs = ctlTransport.buildExecArgs(["FOO=bar", "agy", "usage", "--json"]);
      expect(ctlArgs).toContain("-S");
      expect(ctlArgs).toContain(ctlTransport.controlPath);
      expect(ctlArgs).toContain("ControlMaster=no");
      expect(ctlArgs.at(-1)).toBe("FOO=bar exec agy usage --json");

      const ctlRes = await ctlTransport.execRemoteCommand([
        "QUOTA_TAG=via ctl",
        process.execPath,
        "-e",
        "process.stdout.write(process.env.QUOTA_TAG || '')",
      ]);
      expect(ctlRes.stdout).toBe("via ctl");
    } finally {
      await ctlTransport.close();
    }
  });
});

describe("RemoteAgentProxy quota API", () => {
  it("supports native ACP quota/status and quota/status_update notifications", async () => {
    const updates: QuotaStatusResponse[] = [];
    const cfg = parseProxyConfig({
      ssh: { localMode: true },
      agent: {
        command: [process.execPath, QUOTA_ACP_AGENT],
        remoteCwd: "/tmp",
      },
    });
    const proxy = new RemoteAgentProxy(cfg, {
      quotaUpdateCallback: (q) => {
        updates.push(q);
      },
    });

    expect(proxy.supportsQuota).toBe(false);
    await proxy.start();
    try {
      expect(proxy.acp?.supportsQuota).toBe(true);
      expect(proxy.supportsQuota).toBe(true);

      const initial = await proxy.getQuotaStatus();
      expect(initial).toEqual({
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
      });

      // Turn triggers a quota/status_update notification from the agent
      const turn = await proxy.sendMessage("hello");
      expect(turn.text).toBe("quota-updated");

      // Wait a microtask tick for the serialized quota notification queue
      await new Promise((r) => setTimeout(r, 20));
      expect(updates).toHaveLength(1);
      expect(updates[0]?.pools[0]?.meters[0]?.usedPercent).toBe(35);

      const after = await proxy.getQuotaStatus();
      expect(after?.pools[0]?.meters[0]?.usedPercent).toBe(35);
    } finally {
      await proxy.close();
    }
    expect(proxy.supportsQuota).toBe(false);
  });

  it("uses agy usage --json fallback when connected to agy (preserving env vars and path)", async () => {
    const dir = mkdtempSync(join(tmpdir(), "remote-agent-fake-agy-"));
    const fakeAgyPath = join(dir, "agy");
    const sdkUnstableUrl = new URL(
      "../node_modules/@agentclientprotocol/sdk/dist/v1/unstable/acp.js",
      import.meta.url,
    ).href;

    const fakeAgyScript = `#!${process.execPath}
import {
  agent as createAcpAgentApp,
  methods,
  ndJsonStream,
  PROTOCOL_VERSION,
} from ${JSON.stringify(sdkUnstableUrl)};
import { Readable, Writable } from "node:stream";

const args = process.argv.slice(2);
if (args[0] === "usage" && args.includes("--json")) {
  const profile = process.env.AGY_TEST_PROFILE || "default";
  process.stdout.write(JSON.stringify({
    status: "SUCCESS",
    command: {
      name: "usage",
      data: {
        groups: [
          {
            name: \`Gemini Models (\${profile})\`,
            buckets: [
              {
                id: "gemini-5h",
                name: "Five Hour Limit Remaining",
                window: "5h",
                remaining_fraction: 0.75,
                reset_time: "2026-12-26T21:00:00Z",
              },
            ],
          },
        ],
      },
    },
  }));
  process.exit(0);
}

if (args[0] === "acp") {
  const app = createAcpAgentApp({ name: "fake-agy" })
    .onRequest(methods.agent.initialize, () => ({
      protocolVersion: PROTOCOL_VERSION,
      agentInfo: { name: "Antigravity ACP Server", version: "1.6.4" },
      agentCapabilities: {},
      authMethods: [],
    }));
  const stream = ndJsonStream(
    Writable.toWeb(process.stdout),
    Readable.toWeb(process.stdin),
  );
  app.connect(stream);
} else {
  process.stderr.write("Unexpected args: " + JSON.stringify(args));
  process.exit(2);
}
`;
    writeFileSync(fakeAgyPath, fakeAgyScript, "utf8");
    chmodSync(fakeAgyPath, 0o755);

    try {
      for (const sshOpts of [
        { localMode: true },
        {
          localMode: false,
          host: "fake-host-b",
          sshBinary: FAKE_SSH,
          multiplexMode: "single-process" as const,
          ensureLocalBinPath: false,
        },
        {
          localMode: false,
          host: "fake-host-b",
          sshBinary: FAKE_SSH,
          multiplexMode: "control-master" as const,
          ensureLocalBinPath: false,
        },
      ]) {
        const cfg = parseProxyConfig({
          ssh: sshOpts,
          agent: {
            command: ["AGY_TEST_PROFILE=custom", fakeAgyPath, "acp", "--yolo"],
            remoteCwd: "/tmp",
          },
        });
        const proxy = new RemoteAgentProxy(cfg);
        await proxy.start();
        try {
          expect(proxy.acp?.supportsQuota).toBe(false);
          expect(proxy.supportsQuota).toBe(true);

          const quota = await proxy.getQuotaStatus();
          expect(quota).toEqual({
            pools: [
              {
                poolId: "gemini-models-custom",
                label: "Gemini Models (custom)",
                state: "available",
                meters: [
                  {
                    meterId: "gemini-5h",
                    label: "Five Hour Limit Remaining",
                    usedPercent: 25,
                    window: "PT5H",
                    resetsAt: "2026-12-26T21:00:00Z",
                    status: "ok",
                  },
                ],
              },
            ],
          });
        } finally {
          await proxy.close();
        }
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("returns supportsQuota === false and getQuotaStatus() === null for unknown non-quota agents", async () => {
    const cfg = parseProxyConfig({
      ssh: { localMode: true },
      agent: {
        command: [process.execPath, STRICT_ACP_AGENT],
        remoteCwd: "/tmp",
      },
    });
    const proxy = new RemoteAgentProxy(cfg);
    await proxy.start();
    try {
      expect(proxy.acp?.supportsQuota).toBe(false);
      expect(proxy.supportsQuota).toBe(false);
      expect(await proxy.getQuotaStatus()).toBeNull();
    } finally {
      await proxy.close();
    }
  });
});
