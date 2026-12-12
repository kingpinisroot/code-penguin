import path from "node:path";
import type { RuntimeTurn } from "./agent.js";
import { array, object, string, type RpcObject } from "./rpc.js";

async function scopedPermissions(turn: RuntimeTurn, params: RpcObject) {
  const requested = object(params.permissions);
  const fs = object(requested.fileSystem);
  const restricted = turn.policy !== "full-access";
  const permissions: RpcObject = {};
  if (params.environmentId || params.grantRoot != null || (params.cwd && string(params.cwd) !== turn.cwd)) return;
  if (object(requested.network).enabled === true) {
    if (restricted) return;
    permissions.network = { enabled: true };
  }
  const paths: { read: string[]; write: string[] } = { read: [], write: [] };
  const entries = [];
  for (const access of ["read", "write"] as const) {
    if (fs[access] != null && !Array.isArray(fs[access])) return;
    for (const file of array(fs[access])) paths[access].push(string(file));
  }
  for (const raw of array(fs.entries)) {
    const { access, path: target } = object(raw);
    if ((access !== "read" && access !== "write") || object(target).type !== "path") return;
    const file = string(object(target).path);
    paths[access].push(file);
    entries.push({ access, path: { type: "path", path: file } });
  }
  if (turn.policy === "read-only" && paths.write.length) return;
  const targets = [...paths.read, ...paths.write];
  if (targets.length > 64) return;
  for (const file of targets) {
    if (!path.isAbsolute(file) || path.normalize(file) !== file) return;
    const relative = path.relative(turn.cwd, file);
    if (restricted && (relative === ".." || relative.startsWith("../") || path.isAbsolute(relative) || !await turn.canEdit(file))) return;
  }
  if (targets.length) permissions.fileSystem = {
    read: fs.read ?? null, write: fs.write ?? null, ...(entries.length ? { entries } : {}),
  };
  return Object.keys(permissions).length ? permissions : undefined;
}

export async function codexRequest(turn: RuntimeTurn, method: string, params: RpcObject, current: boolean,
  files: Map<string, string[]>): Promise<RpcObject | undefined> {
  const active = current && !turn.signal.aborted;
  const approve = async (tool: string, args: RpcObject, reason: string) =>
    active && await turn.approve({ tool, args, reason, turn: 1 }) && !turn.signal.aborted;
  const decision = (allowed: boolean) => ({ decision: allowed ? "accept" : "decline" });
  switch (method) {
    case "item/commandExecution/requestApproval": {
      if (!active || !string(params.command).trim() || params.environmentId || params.grantRoot != null ||
          (params.cwd != null && !path.isAbsolute(string(params.cwd)))) return decision(false);
      // Codex command approval may bypass the thread sandbox. A cwd alone cannot confine a shell.
      if (turn.policy !== "full-access") {
        turn.onEvent({ type: "activity", id: string(params.itemId) || "command", name: "Codex command approval",
          status: "declined", output: "This command requires execution outside the selected sandbox." });
        return decision(false);
      }
      return decision(await approve("Codex command", { command: params.command, cwd: params.cwd, kind: params.kind,
        network: params.networkApprovalContext }, string(params.reason) || "Allow this command outside the sandbox?"));
    }
    case "item/fileChange/requestApproval": {
      const targets = files.get(string(params.itemId));
      if (!active || params.grantRoot != null || turn.policy === "read-only" || !targets?.length) return decision(false);
      if (turn.policy !== "full-access") {
        for (const target of targets) {
          const relative = path.relative(turn.cwd, path.resolve(turn.cwd, target));
          if (relative === ".." || relative.startsWith("../") || path.isAbsolute(relative) || !await turn.canEdit(target)) {
            return decision(false);
          }
        }
      }
      return decision(await approve("Codex file changes", { paths: targets }, "Codex requested approval for file changes."));
    }
    case "item/permissions/requestApproval": {
      const permissions = active && await scopedPermissions(turn, params);
      const allowed = permissions && await approve("Codex permissions", permissions, string(params.reason) || "Grant for this turn only?");
      return { permissions: allowed ? permissions : {}, scope: "turn" };
    }
    case "item/tool/requestUserInput": {
      const questions = array(params.questions).map(object);
      const response = active && turn.interact && await turn.interact({ kind: "input", tool: "Codex question",
        args: { questions }, reason: "Codex needs your input.", turn: 1 });
      const answers = response && response.allow && !turn.signal.aborted ? response.answers : undefined;
      return { answers: Object.fromEntries(questions.flatMap(({ id }) =>
        typeof id === "string" && answers && Object.hasOwn(answers, id) ? [[id, { answers: answers[id] }]] : [])) };
    }
    case "mcpServer/elicitation/request": {
      const reply = active && turn.interact && await turn.interact({ kind: "elicitation", tool: "Codex MCP elicitation",
        args: { serverName: params.serverName, mode: params.mode, requestedSchema: params.requestedSchema, url: params.url },
        reason: string(params.message), turn: 1 });
      const accepted = reply && reply.allow && !turn.signal.aborted && (params.mode === "url" || reply.content !== undefined);
      return { action: accepted ? "accept" : turn.signal.aborted ? "cancel" : "decline",
        content: accepted && params.mode !== "url" ? reply.content : null, _meta: null };
    }
    case "item/tool/call": return { success: false, contentItems: [] };
    case "applyPatchApproval":
    case "execCommandApproval": return { decision: "denied" };
    default:
      turn.onEvent({ type: "notice", name: "log", data: "Codex requested an unsupported client operation. No access was granted." });
      throw new Error("Unsupported server request");
  }
}
