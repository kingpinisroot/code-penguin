// PENGUIN: Lists and takes back the "Allow for this run" approvals of active runs. There is deliberately no route that adds
// one: only the user's answer to a request does (POST /api/approval with `remember`).
import type { IncomingMessage, ServerResponse } from "node:http";
import { bodyOf, json } from "./http-core.js";
import { RequestError } from "./request.js";
import type { ApprovalCacheScope } from "./run-registry.js";
import type { RunRouteContext } from "./runs-api-types.js";

const SCOPES: readonly unknown[] = ["entry", "run", "session", "project", "all"] satisfies ApprovalCacheScope[];
const isScope = (value: unknown): value is ApprovalCacheScope => SCOPES.includes(value);

/** Handles GET /api/approvals/cache and POST /api/approvals/cache/clear. False for every other request. */
export async function handleApprovalCacheRoute(request: IncomingMessage, response: ServerResponse, { pathname, searchParams }: URL,
  { runs }: Pick<RunRouteContext, "runs">): Promise<boolean> {
  if (request.method === "GET" && pathname === "/api/approvals/cache") {
    json(response, { entries: runs.rememberedApprovals({ runId: searchParams.get("runId"), sessionId: searchParams.get("sessionId"),
      projectId: searchParams.get("projectId") }), now: Date.now() });
    return true;
  }
  if (request.method === "POST" && pathname === "/api/approvals/cache/clear") {
    const { scope, id } = await bodyOf(request);
    if (!isScope(scope)) {
      throw new RequestError(400, "Choose what to clear: entry, run, session, project or all.", "invalid_scope");
    }
    if (scope !== "all" && (typeof id !== "string" || !id)) {
      throw new RequestError(400, `Name the ${scope} to clear.`, "invalid_scope_id", { scope });
    }
    // A run that ended has already forgotten everything, so naming it clears nothing and is no error.
    const cleared = runs.forgetApprovals(scope, typeof id === "string" ? id : undefined);
    json(response, { cleared, entries: runs.rememberedApprovals() });
    return true;
  }
  return false;
}
