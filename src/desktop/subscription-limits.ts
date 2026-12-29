// Subscription limits as the installed CLIs report them for their own sign-in.
//
// Each probe uses a read-only interface of the official CLI and never sends a
// prompt. Penguin reads no credential files and passes on no CLI output except
// limit names, percentages and reset times. A value the CLI does not report is
// left out, never estimated.
import { execFile } from "node:child_process";
import os from "node:os";
import { claudeTransport } from "../runtime/claude-protocol.js";
import { runtimes } from "../runtime/registry.js";
import { array, object, runtimeEnvironment, runtimeExecutable, runtimeRpc, string, type RpcObject,
  type RuntimeEnvironment } from "../runtime/rpc.js";
import { redactSecretsInString } from "../sessions/index.js";
import { VERSION } from "../version.js";

export interface SubscriptionWindow {
  label: string;
  /** 0 to 100, rounded to one decimal place. */
  usedPercent: number;
  /** ISO 8601 in UTC. */
  resetAt?: string;
}

export interface SubscriptionProvider {
  id: string;
  name: string;
  windows: SubscriptionWindow[];
  /** Why there are no windows. Set only when `windows` is empty. */
  unavailable?: string;
}

/** Results are cached per provider. A failure is kept only briefly, so a new sign-in shows up soon. */
export const SUBSCRIPTION_PROBE = { timeoutMs: 15_000, cacheMs: 60_000, failureCacheMs: 10_000 };

/** A reason that is safe to show. Every other error gets a generic message. */
class Unavailable extends Error {}

type Probe = (command: string, signal: AbortSignal) => Promise<SubscriptionWindow[]>;

/** One window, or nothing when the CLI reported no usable percentage. `reset` is an ISO string or epoch milliseconds. */
function limitWindow(label: string, usedPercent: unknown, reset: unknown): SubscriptionWindow[] {
  if (typeof usedPercent !== "number" || !Number.isFinite(usedPercent)) return [];
  const date = typeof reset === "string" || typeof reset === "number" ? new Date(reset) : undefined;
  return [{
    label: redactSecretsInString(label).trim().slice(0, 100),
    usedPercent: Math.round(Math.min(100, Math.max(0, usedPercent)) * 10) / 10,
    ...(date && Number.isFinite(date.getTime()) ? { resetAt: date.toISOString() } : {}),
  }];
}

function durationLabel(minutes: unknown) {
  if (typeof minutes !== "number" || !Number.isInteger(minutes) || minutes <= 0) return "Usage limit";
  if (minutes === 10_080) return "Weekly limit";
  if (minutes % 1440 === 0) return `${minutes / 1440}-day limit`;
  return minutes % 60 === 0 ? `${minutes / 60}-hour limit` : `${minutes}-minute limit`;
}

const signIn = (id: "codex" | "claude" | "antigravity" | "opencode" | "muse") =>
  new Unavailable(`Not signed in. Run ${runtimes[id].loginCommand}.`);

/** Codex app-server: `account/rateLimits/read`. */
async function codexLimits(command: string, signal: AbortSignal) {
  const rpc = runtimeRpc({ command, args: ["app-server", "--listen", "stdio://"], cwd: os.homedir(), environment: "codex" });
  signal.addEventListener("abort", rpc.stop, { once: true });
  try {
    await rpc.request("initialize", { clientInfo: { name: "code_penguin", title: "Code Penguin", version: VERSION } });
    rpc.notify("initialized");
    const account = object((await rpc.request("account/read", { refreshToken: false })).account);
    if (!account.type) throw signIn("codex");
    if (account.type !== "chatgpt") throw new Unavailable("Codex is not signed in with a ChatGPT plan, so it has no subscription limits.");
    const result = await rpc.request("account/rateLimits/read", { excludeResetCreditDetails: true });
    const buckets = Object.values(object(result.rateLimitsByLimitId)).map(object);
    return (buckets.length ? buckets : [object(result.rateLimits)]).flatMap((bucket) => {
      // The plan's own bucket is "codex"; others meter one model or feature.
      const name = string(bucket.limitName) || (bucket.limitId === "codex" ? "" : string(bucket.limitId));
      return [bucket.primary, bucket.secondary].map(object).flatMap((row) =>
        limitWindow((name ? `${name}: ` : "") + durationLabel(row.windowDurationMins), row.usedPercent,
          typeof row.resetsAt === "number" ? row.resetsAt * 1000 : undefined));
    });
  } finally {
    rpc.stop();
  }
}

/** Claude Code: the `get_usage` control request behind /usage. No user message is sent and no session is saved. */
async function claudeLimits(command: string, signal: AbortSignal) {
  const transport = claudeTransport({ command, cwd: os.homedir(), args: ["-p", "--input-format", "stream-json",
    "--output-format", "stream-json", "--verbose", "--no-session-persistence", "--strict-mcp-config",
    "--settings", JSON.stringify({ disableAllHooks: true })] });
  signal.addEventListener("abort", transport.stop, { once: true });
  try {
    const account = object((await transport.request("initialize")).account);
    if (account.tokenSource === "none") throw signIn("claude");
    // Without skip_behaviors the CLI also scans local transcripts.
    const usage = await transport.request("get_usage", { skip_behaviors: true });
    if (usage.rate_limits_available === false) {
      throw new Unavailable("Claude Code reports no plan limits for this sign-in, for example with an API key.");
    }
    const limits = object(usage.rate_limits);
    const read = (label: string, row: RpcObject) => limitWindow(label, row.utilization, row.resets_at);
    return [
      ...read("5-hour limit", object(limits.five_hour)),
      ...read("Weekly limit", object(limits.seven_day)),
      ...read("Opus: Weekly limit", object(limits.seven_day_opus)),
      ...read("Sonnet: Weekly limit", object(limits.seven_day_sonnet)),
      ...array(limits.model_scoped).map(object).flatMap((row) =>
        string(row.display_name) ? read(`${string(row.display_name)}: Weekly limit`, row) : []),
    ];
  } finally {
    transport.stop();
  }
}

/** Run a CLI command that prints one JSON object. Its error output is only tested for a sign-in hint. */
function jsonCommand(command: string, args: string[], environment: RuntimeEnvironment, signal: AbortSignal,
  env?: Record<string, string>): Promise<{ data: RpcObject; signedOut: boolean }> {
  return new Promise((resolve, reject) => {
    const child = execFile(command, args, { cwd: os.homedir(), env: runtimeEnvironment(environment, env), signal,
      maxBuffer: 1024 * 1024, windowsHide: true }, (error, stdout, stderr) => {
      if (error && /sign in|log ?in|not logged in|not authenticated/i.test(stderr)) return resolve({ data: {}, signedOut: true });
      if (error) return reject(error);
      try { resolve({ data: object(JSON.parse(stdout)), signedOut: false }); } catch (invalid) { reject(invalid); }
    });
    // The signal only sends SIGTERM, which lets OpenCode end its private server. Follow up if the CLI ignores it.
    signal.addEventListener("abort", () => setTimeout(() => child.kill("SIGKILL"), 1500).unref(), { once: true });
    child.stdin?.on("error", () => undefined);
    child.stdin?.end();
  });
}

const ANTIGRAVITY_WINDOWS: Record<string, number> = { "5h": 300, weekly: 10_080 };

/** Antigravity: `agy usage --json`. */
async function antigravityLimits(command: string, signal: AbortSignal) {
  const { data, signedOut } = await jsonCommand(command, ["usage", "--json"], "antigravity", signal);
  if (signedOut) throw signIn("antigravity");
  return array(object(object(data.command).data).groups).map(object).flatMap((group) =>
    array(group.buckets).map(object).flatMap((bucket) => {
      // A disabled window does not currently apply; its fraction is a placeholder.
      if (bucket.disabled === true || typeof bucket.remaining_fraction !== "number") return [];
      const minutes = ANTIGRAVITY_WINDOWS[string(bucket.window)];
      const label = minutes ? durationLabel(minutes) : string(bucket.name).replace(/\s*remaining$/i, "") || "Usage limit";
      return limitWindow((string(group.name) ? `${string(group.name)}: ` : "") + label,
        (1 - bucket.remaining_fraction) * 100, bucket.reset_time);
    }));
}

/** OpenCode: the `experimental.usage.limits` operation on a private server that ends with the command. */
async function opencodeLimits(command: string, signal: AbortSignal) {
  const { data, signedOut } = await jsonCommand(command, ["api", "--standalone", "experimental.usage.limits"], "opencode", signal,
    { OPENCODE_DISABLE_PROJECT_CONFIG: "true" });
  if (signedOut || data.data === null) {
    throw new Unavailable(`Not signed in to OpenCode Console. Run ${runtimes.opencode.loginCommand}. Other providers connected to OpenCode report no limits.`);
  }
  const usage = object(data.data);
  if (usage.workspace && !usage.go) throw new Unavailable("This OpenCode workspace has no OpenCode Go plan.");
  return ([["rolling", "Rolling limit"], ["weekly", "Weekly limit"], ["monthly", "Monthly limit"]] as const).flatMap(([key, label]) => {
    const meter = object(object(usage.go)[key]);
    return limitWindow(label, meter.percent, meter.resetsAt);
  });
}

async function museLimits(command: string, signal: AbortSignal) {
  const { data, signedOut } = await jsonCommand(command, ["usage", "--json"], "muse", signal,
    { MUSE_NO_AUTO_UPDATE: "1", MUSE_LOGIN: "0" });
  if (signedOut) throw signIn("muse");
  if (!data.allowance) throw new Unavailable("Muse Code reports no plan limits for this sign-in.");
  const allowance = object(data.allowance);
  const window = object(allowance.window);
  const weekly = object(allowance.weekly);
  return [
    ...limitWindow("Rolling limit", window.usedPercent, window.resetsAtMs),
    ...limitWindow("Weekly limit", weekly.usedPercent, weekly.resetsAtMs),
  ];
}

const PROBES = { codex: codexLimits, claude: claudeLimits, antigravity: antigravityLimits, opencode: opencodeLimits,
  muse: museLimits } satisfies Record<string, Probe>;

async function readProvider(id: keyof typeof PROBES): Promise<SubscriptionProvider> {
  const { label: name, command, searchDirectories } = runtimes[id];
  const signal = AbortSignal.timeout(SUBSCRIPTION_PROBE.timeoutMs);
  try {
    const executable = await runtimeExecutable(command!, searchDirectories);
    if (!executable) throw new Unavailable(`${name} is not installed.`);
    signal.throwIfAborted();
    const windows = await PROBES[id](executable, signal);
    if (!windows.length) throw new Unavailable(`${name} reported no limits.`);
    return { id, name, windows };
  } catch (error) {
    return { id, name, windows: [], unavailable: error instanceof Unavailable ? error.message
      : signal.aborted ? `${name} did not answer in time.`
      : `${name} could not report its limits. Update its CLI if this continues.` };
  }
}

const cache = new Map<string, { until: number; provider: SubscriptionProvider }>();
const pending = new Map<string, Promise<SubscriptionProvider>>();

/** Test hook: forget cached limits. */
export function resetSubscriptionLimitsCache() {
  cache.clear();
  pending.clear();
}

function cachedProvider(id: keyof typeof PROBES): Promise<SubscriptionProvider> {
  const cached = cache.get(id);
  if (cached && Date.now() < cached.until) return Promise.resolve(cached.provider);
  let probe = pending.get(id);
  if (!probe) {
    probe = readProvider(id).then((provider) => {
      const { cacheMs, failureCacheMs } = SUBSCRIPTION_PROBE;
      cache.set(id, { until: Date.now() + (provider.unavailable ? failureCacheMs : cacheMs), provider });
      return provider;
    }).finally(() => pending.delete(id));
    pending.set(id, probe);
  }
  return probe;
}

/** Limits of every supported subscription, in a fixed order. Never rejects; a failed provider says why. */
export async function subscriptionLimits(): Promise<{ providers: SubscriptionProvider[] }> {
  return { providers: await Promise.all((Object.keys(PROBES) as (keyof typeof PROBES)[]).map(cachedProvider)) };
}
