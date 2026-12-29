import { appendFileSync, existsSync, readFileSync } from "node:fs";
import { createInterface } from "node:readline";
import { join } from "node:path";

const record = (entry) => appendFileSync(".muse-peer.jsonl", JSON.stringify(entry) + "\n");
record({ args: process.argv.slice(2), update: process.env.MUSE_NO_AUTO_UPDATE, login: process.env.MUSE_LOGIN });
const send = (payload) => console.log(JSON.stringify({ jsonrpc: "2.0", ...payload }));
const option = (category, currentValue, values) => ({ id: category, category, type: "select", currentValue,
  options: values.map((value) => ({ value, name: value })) });
const peer = existsSync(".muse-peer.json") ? JSON.parse(readFileSync(".muse-peer.json", "utf8")) : {};
const modeIds = ["allowAll", "promptUnmatched", "onRequest", "denyUnmatched"];
const modes = peer.modes ?? (peer.legacyReply ? { currentModeId: "onRequest", availableModes: modeIds.map((id) => ({ id })) } : undefined);
const configOptions = [option("model", peer.model ?? "muse-wonder-1.0", ["muse-wonder-1.0", "muse-spark-1.2", "muse-ember-1.1"])];
if (peer.modeOption) configOptions.unshift(peer.modeOption);
else if (!modes && !peer.omitMode) configOptions.unshift(option("mode", "onRequest", modeIds));
const sessionId = "muse-session";
const locations = [{ path: join(process.cwd(), "a.txt") }];
const permissions = [
  { kind: "read", locations }, { kind: "edit", locations }, { kind: "edit", locations: [{ path: "/outside" }] },
  { kind: "fetch" }, { kind: "execute" }, { kind: "other", title: "mcp__penguin_orchestrator__shell" },
  { kind: "other", title: "mcp__penguin_orchestrator__shell_extra" },
];
let prompting;
let pending = 0;
for await (const line of createInterface({ input: process.stdin })) {
  const { id, method, params, result } = JSON.parse(line);
  const reply = (result) => send({ id, result });
  record({ id, method, params, result });
  if (method === "initialize") {
    reply({ protocolVersion: 1, agentCapabilities: { sessionCapabilities: { resume: {}, close: {} }, mcpCapabilities: { http: true } } });
  } else if (method === "session/new" || method === "session/resume") {
    if (existsSync("signed-out")) send({ id, error: { code: -32000, message: "log in to Muse before opening a session" } });
    else reply({ sessionId, configOptions, modes });
  } else if (method === "session/set_mode") {
    reply(peer.legacyReply);
  } else if (method === "session/set_config_option") {
    if (params.configId !== "mode" || !peer.ignoreMode) {
      configOptions.find(({ id }) => id === params.configId).currentValue = params.value;
    }
    if (params.configId === "model" && existsSync("dynamic")) {
      configOptions.push(option("thought_level", "default", peer.dynamicEfforts ?? ["default", "low", "high"]));
    }
    reply(params.configId === "mode" && peer.modeConfigReply ? { ...peer.modeConfigReply, configOptions } : { configOptions });
  } else if (method === "session/prompt" && params.prompt[0].text === "permissions") {
    prompting = id;
    pending = permissions.length;
    for (const [index, call] of permissions.entries()) {
      const toolCall = { toolCallId: String(index), ...call };
      send({ method: "session/update", params: { sessionId, update: { sessionUpdate: "tool_call", ...toolCall } } });
      send({ id: `permission:${index}`, method: "session/request_permission", params: { sessionId, toolCall,
        options: [{ kind: "allow_once", optionId: "allow" }, { kind: "reject_once", optionId: "deny" }] } });
    }
  } else if (result?.outcome) {
    if (--pending === 0) send({ id: prompting, result: { stopReason: "end_turn" } });
  } else if (method === "session/prompt") reply({ stopReason: "end_turn" });
  else if (method === "session/close") reply({});
}
