// Subscription limits read from fake CLIs. HOME and PATH point to a temporary
// directory, so no test reaches an installed CLI or a real account.
import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";

import { resetSubscriptionLimitsCache, SUBSCRIPTION_PROBE, subscriptionLimits } from "../../src/desktop/subscription-limits.ts";
import { nodeLauncher } from "../fixtures/childProcess.mjs";

const SECRET = "private@example.test";

/** Logs its launch and every request, then answers from `replies` (by method or subtype) or prints `stdout`. */
const peer = `import { appendFileSync, readFileSync } from "node:fs";
import { createInterface } from "node:readline";
const [name, ...args] = process.argv.slice(2);
const spec = JSON.parse(readFileSync(new URL("./" + name + ".json", import.meta.url), "utf8"));
const record = (entry) => appendFileSync(new URL("./log.jsonl", import.meta.url), JSON.stringify({ name, ...entry }) + "\\n");
if (spec.hang) process.on("SIGTERM", () => {});
record({ args, pid: process.pid, update: process.env.MUSE_NO_AUTO_UPDATE, login: process.env.MUSE_LOGIN });
if (spec.hang) { setInterval(() => {}, 1000); }
else if (!spec.replies) {
  if (spec.stderr) process.stderr.write(spec.stderr);
  if (spec.stdout) process.stdout.write(spec.stdout);
  process.exitCode = spec.code ?? 0;
} else for await (const line of createInterface({ input: process.stdin })) {
  const message = JSON.parse(line);
  const method = message.method ?? message.request?.subtype ?? message.type;
  record({ method, params: message.params ?? message.request });
  const reply = spec.replies[method];
  if (message.type === "control_request") console.log(JSON.stringify({ type: "control_response", response: reply
    ? { subtype: "success", request_id: message.request_id, response: reply }
    : { subtype: "error", request_id: message.request_id, error: "Unsupported ${SECRET}" } }));
  else if (message.id !== undefined) console.log(JSON.stringify(reply ? { id: message.id, result: reply }
    : { id: message.id, error: { code: -32600, message: "Unsupported ${SECRET}" } }));
}
`;

async function setup(t, clis) {
  const root = await mkdtemp(join(tmpdir(), "penguin-limits-"));
  const bin = join(root, "bin");
  const previous = { PATH: process.env.PATH, HOME: process.env.HOME, probe: { ...SUBSCRIPTION_PROBE } };
  await mkdir(bin);
  await writeFile(join(root, "peer.mjs"), peer);
  await writeFile(join(root, "log.jsonl"), "");
  const install = async (name, spec) => {
    await writeFile(join(root, `${name}.json`), JSON.stringify(spec));
    await writeFile(join(bin, name), nodeLauncher(join(root, "peer.mjs"), name), { mode: 0o700 });
  };
  for (const [name, spec] of Object.entries(clis)) await install(name, spec);
  process.env.PATH = bin;
  process.env.HOME = root;
  resetSubscriptionLimitsCache();
  t.after(async () => {
    process.env.PATH = previous.PATH;
    process.env.HOME = previous.HOME;
    Object.assign(SUBSCRIPTION_PROBE, previous.probe);
    resetSubscriptionLimitsCache();
    await rm(root, { recursive: true, force: true });
  });
  return {
    install,
    log: async () => (await readFile(join(root, "log.jsonl"), "utf8")).trim().split("\n").filter(Boolean).map((line) => JSON.parse(line)),
    async read() {
      const result = await subscriptionLimits();
      assert.deepEqual(result.providers.map(({ id }) => id), ["codex", "claude", "antigravity", "opencode", "muse"]);
      assert.equal(JSON.stringify(result).includes(SECRET), false, "CLI output must not leak");
      for (const { windows, unavailable } of result.providers) assert.equal(Boolean(unavailable), windows.length === 0);
      return Object.fromEntries(result.providers.map((provider) => [provider.id, provider]));
    },
  };
}

const codex = (rateLimits, account = { type: "chatgpt", email: SECRET, planType: "plus" }) =>
  ({ replies: { initialize: {}, "account/read": { account, requiresOpenaiAuth: true }, ...(rateLimits ? { "account/rateLimits/read": rateLimits } : {}) } });
const claude = (usage, account = { email: SECRET, subscriptionType: "Claude Pro" }) =>
  ({ replies: { initialize: { account }, ...(usage ? { get_usage: usage } : {}) } });
const agy = (groups) => ({ stdout: JSON.stringify({ status: "SUCCESS", command: { name: "usage", data: { groups } } }) });
const opencode = (data) => ({ stdout: JSON.stringify({ location: { directory: "/" }, data }) });

const CODEX_PLAN = { limitId: "codex", primary: { usedPercent: 21, windowDurationMins: 300, resetsAt: 1797800985 },
  secondary: { usedPercent: 35, windowDurationMins: 10080, resetsAt: null } };

test("limits of every CLI are mapped without sending a prompt", async (t) => {
  const { read, log } = await setup(t, {
    codex: codex({ accountId: SECRET, rateLimits: CODEX_PLAN, rateLimitsByLimitId: { codex: CODEX_PLAN,
      extra: { limitId: "extra", limitName: "Fixture Model", primary: { usedPercent: 130, windowDurationMins: 43200, resetsAt: 1797800985 }, secondary: null } } }),
    claude: claude({ rate_limits_available: true, rate_limits: {
      five_hour: { utilization: 11, resets_at: "2026-12-20T20:50:00+01:00" }, seven_day: { utilization: 31.26, resets_at: null },
      seven_day_opus: null, seven_day_sonnet: { utilization: null, resets_at: null },
      model_scoped: [{ display_name: "Fixture", utilization: 4, resets_at: "not a date" }] } }),
    agy: agy([{ name: "Gemini Models", buckets: [
      { name: "Weekly Limit Remaining", window: "weekly", remaining_fraction: 0.005632, reset_time: "2026-12-21T23:51:33Z" },
      { name: "Five Hour Limit Remaining", window: "5h", remaining_fraction: 1, disabled: true },
      { name: "Daily Limit Remaining", window: "daily", remaining_fraction: 0.5 },
      { name: "Unknown Limit Remaining", window: "weekly" }] }]),
    opencode: opencode({ workspace: { id: "w", name: SECRET }, budgets: [], go: {
      rolling: { percent: 12, limited: false, resetsAt: 1797800985000 }, weekly: { percent: 0, limited: false, resetsAt: 1797800985000 },
      monthly: { percent: 100, limited: true, resetsAt: 1797800985000 } } }),
    muse: { stdout: JSON.stringify({ allowance: { tier: SECRET, window: { usedPercent: 0, resetsAtMs: 1797800985000 },
      weekly: { usedPercent: 16, resetsAtMs: 1797800985000 } } }) },
  });
  const result = await read();
  const resetAt = "2026-12-20T21:09:45.000Z";
  assert.deepEqual(result.codex, { id: "codex", name: "Codex", windows: [
    { label: "5-hour limit", usedPercent: 21, resetAt }, { label: "Weekly limit", usedPercent: 35 },
    { label: "Fixture Model: 30-day limit", usedPercent: 100, resetAt }] });
  assert.deepEqual(result.claude, { id: "claude", name: "Claude Code", windows: [
    { label: "5-hour limit", usedPercent: 11, resetAt: "2026-12-20T19:50:00.000Z" }, { label: "Weekly limit", usedPercent: 31.3 },
    { label: "Fixture: Weekly limit", usedPercent: 4 }] });
  assert.deepEqual(result.antigravity, { id: "antigravity", name: "Antigravity", windows: [
    { label: "Gemini Models: Weekly limit", usedPercent: 99.4, resetAt: "2026-12-21T23:51:33.000Z" },
    { label: "Gemini Models: Daily Limit", usedPercent: 50 }] });
  assert.deepEqual(result.opencode, { id: "opencode", name: "OpenCode", windows: [
    { label: "Rolling limit", usedPercent: 12, resetAt }, { label: "Weekly limit", usedPercent: 0, resetAt },
    { label: "Monthly limit", usedPercent: 100, resetAt }] });
  assert.deepEqual(result.muse, { id: "muse", name: "Muse Code", windows: [
    { label: "Rolling limit", usedPercent: 0, resetAt }, { label: "Weekly limit", usedPercent: 16, resetAt }] });

  // Only these read-only calls reach the CLIs: no thread, turn, session or user message.
  const entries = await log();
  const methods = (name) => entries.filter((entry) => entry.name === name && entry.method).map(({ method }) => method);
  const launches = (name) => entries.filter((entry) => entry.name === name && entry.args).map(({ args }) => args);
  assert.deepEqual(methods("codex"), ["initialize", "initialized", "account/read", "account/rateLimits/read"]);
  assert.deepEqual(methods("claude"), ["initialize", "get_usage"]);
  assert.deepEqual(launches("codex"), [["app-server", "--listen", "stdio://"]]);
  assert.ok(launches("claude")[0].includes("--no-session-persistence"));
  assert.deepEqual(launches("agy"), [["usage", "--json"]]);
  assert.deepEqual(launches("opencode"), [["api", "--standalone", "experimental.usage.limits"]]);
  assert.deepEqual(launches("muse"), [["usage", "--json"]]);
  const { update, login } = entries.find(({ name }) => name === "muse");
  assert.deepEqual([update, login], ["1", "0"]);
});

test("missing CLIs and signed-out accounts say why there are no limits", async (t) => {
  const { read, install } = await setup(t, {});
  let result = await read();
  for (const { name, unavailable } of Object.values(result)) assert.equal(unavailable, `${name} is not installed.`);

  await install("codex", codex(undefined, null));
  await install("claude", claude({ rate_limits_available: false, rate_limits: null }, { tokenSource: "none" }));
  await install("agy", { code: 1, stderr: `Error: Please sign in to view account usage. ${SECRET}` });
  await install("opencode", opencode(null));
  await install("muse", { code: 1, stderr: `muse usage: not logged in ${SECRET}` });
  resetSubscriptionLimitsCache();
  result = await read();
  assert.equal(result.codex.unavailable, "Not signed in. Run codex login.");
  assert.equal(result.claude.unavailable, "Not signed in. Run claude auth login.");
  assert.match(result.antigravity.unavailable, /^Not signed in\. Run agy /);
  assert.match(result.opencode.unavailable, /^Not signed in to OpenCode Console\./);
  assert.equal(result.muse.unavailable, "Not signed in. Run muse login.");

  await install("codex", codex(undefined, { type: "apiKey" }));
  await install("claude", claude({ rate_limits_available: false, rate_limits: null }));
  await install("opencode", opencode({ workspace: { id: "w" }, budgets: [] }));
  await install("muse", { stdout: JSON.stringify({ allowance: null, reason: SECRET, hint: SECRET }) });
  resetSubscriptionLimitsCache();
  result = await read();
  assert.match(result.codex.unavailable, /no subscription limits/);
  assert.match(result.claude.unavailable, /no plan limits/);
  assert.match(result.opencode.unavailable, /no OpenCode Go plan/);
  assert.equal(result.muse.unavailable, "Muse Code reports no plan limits for this sign-in.");
});

test("Muse distinguishes an unsupported plan from a signed-out account", async (t) => {
  const { install, read } = await setup(t, {});
  for (const stderr of ["already logged in; plan unsupported", "not logged in", "run `muse login` first"]) {
    await install("muse", { code: 1, stderr });
    resetSubscriptionLimitsCache();
    assert.equal((await read()).muse.unavailable, stderr.startsWith("already")
      ? "Muse Code could not report its limits. Update its CLI if this continues."
      : "Not signed in. Run muse login.");
  }
});

test("vendor errors, invalid output and empty answers never become limits or leak", async (t) => {
  const { read } = await setup(t, {
    codex: codex(undefined),
    claude: claude(undefined),
    agy: { stdout: `not json ${SECRET}` },
    opencode: { code: 1, stderr: `Operation not found ${SECRET}` },
    muse: { code: 1, stderr: SECRET },
  });
  for (const { name, unavailable } of Object.values(await read())) {
    assert.equal(unavailable, `${name} could not report its limits. Update its CLI if this continues.`);
  }
  const empty = await setup(t, { codex: codex({ rateLimits: { primary: null, secondary: null } }),
    claude: claude({ rate_limits_available: true, rate_limits: null }), agy: agy([]), opencode: opencode({}),
    muse: { stdout: '{"allowance":{}}' } });
  for (const { name, unavailable } of Object.values(await empty.read())) assert.equal(unavailable, `${name} reported no limits.`);
});

test("a CLI that hangs and ignores SIGTERM times out and is killed", async (t) => {
  const { read, log } = await setup(t, { codex: { hang: true }, claude: { hang: true }, agy: { hang: true }, opencode: { hang: true },
    muse: { hang: true } });
  SUBSCRIPTION_PROBE.timeoutMs = 1500;
  const started = Date.now();
  for (const { name, unavailable } of Object.values(await read())) assert.equal(unavailable, `${name} did not answer in time.`);
  assert.ok(Date.now() - started < 4000);
  const pids = (await log()).map(({ pid }) => pid);
  assert.equal(pids.length, 5);
  const running = () => pids.filter((pid) => { try { return process.kill(pid, 0); } catch { return false; } });
  for (const end = Date.now() + 5000; running().length && Date.now() < end;) await new Promise((resolve) => setTimeout(resolve, 50));
  assert.deepEqual(running(), []);
});

test("concurrent reads share one probe, and failures expire before limits do", async (t) => {
  const { read, log } = await setup(t, { codex: codex({ rateLimits: CODEX_PLAN }), agy: { code: 1 } });
  const launches = async (name) => (await log()).filter((entry) => entry.name === name && entry.args).length;
  await Promise.all([read(), read()]);
  await read();
  assert.deepEqual([await launches("codex"), await launches("agy")], [1, 1]);

  resetSubscriptionLimitsCache();
  SUBSCRIPTION_PROBE.failureCacheMs = 0;
  await read();
  await read();
  assert.deepEqual([await launches("codex"), await launches("agy")], [2, 3]);
});
