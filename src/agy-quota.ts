import type {
  QuotaMeter,
  QuotaMeterStatus,
  QuotaPool,
  QuotaPoolState,
  QuotaStatusResponse,
} from "@agentclientprotocol/sdk/unstable";
import { splitLeadingEnvAssignments } from "./ssh-transport.js";

export interface AgyUsageBucket {
  id?: string;
  name?: string;
  description?: string;
  window?: string;
  remaining_fraction?: number;
  reset_time?: string | null;
}

export interface AgyUsageGroup {
  name?: string;
  description?: string;
  buckets?: AgyUsageBucket[];
}

export interface AgyUsagePayload {
  status?: string;
  error?: string;
  message?: string;
  command?: {
    name?: string;
    data?: {
      description?: string;
      groups?: AgyUsageGroup[];
    };
  };
  groups?: AgyUsageGroup[];
}

const ANTIGRAVITY_NAME_RE = /antigravity/i;

function isAgyExecutable(token: string | undefined): boolean {
  if (!token) return false;
  const base = token.split(/[\\/]/).pop() ?? "";
  return base === "agy" || base.toLowerCase() === "agy.exe";
}

/**
 * Detect whether the configured/connected ACP agent is `agy` (Antigravity CLI).
 *
 * Matches either:
 *   1. `agentInfo.name` containing "Antigravity" (case-insensitive), or
 *   2. Command tokens where the executable (after any leading `KEY=val` env
 *      assignments) is `agy` (or ends with `/agy` / `\agy`) and includes the
 *      `acp` subcommand.
 */
export function isAgyAgent(agentCommand: string[], agentInfoName?: string): boolean {
  if (typeof agentInfoName === "string" && ANTIGRAVITY_NAME_RE.test(agentInfoName)) {
    return true;
  }
  const { args } = splitLeadingEnvAssignments(agentCommand);
  const [exe, ...rest] = args;
  return isAgyExecutable(exe) && rest.includes("acp");
}

/**
 * Derive the `agy usage --json` command from an `agy acp ...` command.
 *
 * Preserves leading `KEY=val` environment assignments and the exact `agy`
 * executable path, while stripping `acp` and all `acp` flags.
 */
export function deriveAgyUsageCommand(agentCommand: string[]): string[] {
  const { env, args } = splitLeadingEnvAssignments(agentCommand);
  const envTokens = Object.entries(env).map(([k, v]) => `${k}=${v}`);
  const exe = args[0];
  const agyBin = isAgyExecutable(exe) ? exe! : "agy";
  return [...envTokens, agyBin, "usage", "--json"];
}

function slugifyId(raw: string, fallback: string): string {
  const slug = raw
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "");
  return slug || fallback;
}

function mapAgyWindowToIsoDuration(window: string | undefined): string | undefined {
  if (typeof window !== "string") return undefined;
  const trimmed = window.trim();
  if (!trimmed) return undefined;
  const lower = trimmed.toLowerCase();

  if (lower === "5h") return "PT5H";
  if (lower === "weekly") return "P7D";
  if (lower === "daily") return "P1D";
  if (lower === "monthly") return "P1M";

  const hoursMatch = /^(\d+)h$/.exec(lower);
  if (hoursMatch?.[1]) return `PT${hoursMatch[1]}H`;
  const daysMatch = /^(\d+)d$/.exec(lower);
  if (daysMatch?.[1]) return `P${daysMatch[1]}D`;
  const minsMatch = /^(\d+)m$/.exec(lower);
  if (minsMatch?.[1]) return `PT${minsMatch[1]}M`;

  if (/^p(?:\d|[t])/i.test(trimmed)) return trimmed.toUpperCase();
  return trimmed;
}

function deriveMeterStatus(remainingFraction: number): QuotaMeterStatus {
  if (remainingFraction <= 0) return "exceeded";
  if (remainingFraction <= 0.3) return "warning";
  return "ok";
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

/**
 * Translate a parsed `agy usage --json` payload into a standard ACP `QuotaStatusResponse`.
 */
export function translateAgyUsageData(payload: AgyUsagePayload): QuotaStatusResponse {
  if (typeof payload.status === "string" && payload.status.toUpperCase() !== "SUCCESS") {
    const detail = payload.error || payload.message || payload.status;
    throw new Error(`agy usage --json reported non-success status: ${detail}`);
  }

  const rawGroups = payload.command?.data?.groups ?? payload.groups;
  if (!Array.isArray(rawGroups)) {
    throw new Error("agy usage --json output is missing command.data.groups array");
  }

  const usedPoolIds = new Set<string>();
  const pools: QuotaPool[] = [];

  for (let gi = 0; gi < rawGroups.length; gi++) {
    const group = rawGroups[gi];
    if (!isRecord(group)) continue;

    const groupName = typeof group.name === "string" ? group.name.trim() : "";
    let poolId = slugifyId(groupName, `pool-${gi + 1}`);
    if (usedPoolIds.has(poolId)) {
      let suffix = 2;
      while (usedPoolIds.has(`${poolId}-${suffix}`)) suffix++;
      poolId = `${poolId}-${suffix}`;
    }
    usedPoolIds.add(poolId);

    const rawBuckets = Array.isArray(group.buckets) ? group.buckets : [];
    const usedMeterIds = new Set<string>();
    const meters: QuotaMeter[] = [];
    let exhausted = false;

    for (let bi = 0; bi < rawBuckets.length; bi++) {
      const bucket = rawBuckets[bi];
      if (!isRecord(bucket)) continue;

      const rawId = typeof bucket.id === "string" ? bucket.id.trim() : "";
      const rawLabel = typeof bucket.name === "string" ? bucket.name.trim() : "";
      let meterId = rawId || slugifyId(rawLabel, `meter-${bi + 1}`);
      if (usedMeterIds.has(meterId)) {
        let suffix = 2;
        while (usedMeterIds.has(`${meterId}-${suffix}`)) suffix++;
        meterId = `${meterId}-${suffix}`;
      }
      usedMeterIds.add(meterId);

      const meter: QuotaMeter = {
        meterId,
        label: rawLabel || meterId,
      };

      if (
        typeof bucket.remaining_fraction === "number" &&
        Number.isFinite(bucket.remaining_fraction)
      ) {
        const rem = bucket.remaining_fraction;
        if (rem <= 0) {
          exhausted = true;
        }
        const clampedRem = Math.min(1, Math.max(0, rem));
        const usedPercent = Math.round((1 - clampedRem) * 100);
        meter.usedPercent = usedPercent === 0 ? 0 : usedPercent;
        meter.status = deriveMeterStatus(rem);
      }

      const isoWindow = mapAgyWindowToIsoDuration(
        typeof bucket.window === "string" ? bucket.window : undefined,
      );
      if (isoWindow) {
        meter.window = isoWindow;
      }

      if (typeof bucket.reset_time === "string" && bucket.reset_time.trim().length > 0) {
        meter.resetsAt = bucket.reset_time.trim();
      }

      meters.push(meter);
    }

    const state: QuotaPoolState = exhausted ? "exhausted" : "available";
    const pool: QuotaPool = {
      poolId,
      ...(groupName ? { label: groupName } : {}),
      ...(typeof group.description === "string" && group.description.trim()
        ? { description: group.description.trim() }
        : {}),
      state,
      meters,
    };
    pools.push(pool);
  }

  return { pools };
}

function extractJsonObject(stdout: string): unknown {
  const trimmed = stdout.trim();
  if (!trimmed) {
    throw new Error("agy usage --json produced empty stdout");
  }

  try {
    return JSON.parse(trimmed);
  } catch {
    // Fall through to tolerate leading/trailing non-JSON log lines
  }

  const lines = trimmed.split(/\r?\n/);
  for (let i = lines.length - 1; i >= 0; i--) {
    const line = lines[i]!.trim();
    if (!line.startsWith("{")) continue;
    try {
      return JSON.parse(line);
    } catch {
      // keep scanning
    }
  }

  const firstBrace = trimmed.indexOf("{");
  const lastBrace = trimmed.lastIndexOf("}");
  if (firstBrace !== -1 && lastBrace > firstBrace) {
    try {
      return JSON.parse(trimmed.slice(firstBrace, lastBrace + 1));
    } catch {
      // fall through
    }
  }

  throw new Error(`Failed to parse agy usage --json output as JSON: ${trimmed.slice(0, 200)}`);
}

/**
 * Parse raw stdout from `agy usage --json` and translate it to ACP `QuotaStatusResponse`.
 */
export function parseAgyUsageOutput(stdout: string): QuotaStatusResponse {
  const parsed = extractJsonObject(stdout);
  if (!isRecord(parsed)) {
    throw new Error("agy usage --json output is not a JSON object");
  }
  return translateAgyUsageData(parsed as AgyUsagePayload);
}
