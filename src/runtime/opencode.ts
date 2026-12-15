// OpenCode (`opencode acp`) on the shared ACP client.
//
// `opencode acp` has no OS sandbox flag, and with its default configuration it
// runs most tools without ever asking the client. For Read Only and Workspace
// Write, Penguin therefore sets every OpenCode permission to "ask" through
// OPENCODE_CONFIG_CONTENT, so each tool call reaches the ACP permission
// callback, which is the boundary (src/runtime/acp.ts acpPermission).
import { acpCapabilitiesFor } from "./capabilities.js";
import { defineRuntime, type RuntimePolicy } from "./agent.js";
import { ACP_READ_KINDS, acpCatalog, runAcpTurn, type AcpProfile } from "./acp.js";
import { RuntimeRpcError } from "./rpc.js";

export const OPENCODE_MODEL_PROBE = Object.freeze({ timeoutMs: 20_000, cacheMs: 60_000, maxEntries: 32 });
export const OPENCODE_SIGN_IN = "Sign in with opencode auth login.";

/** Permission keys OpenCode checks; `*` covers tools added later. */
const PERMISSION_KEYS = ["*", "read", "edit", "write", "patch", "apply_patch", "multiedit", "glob", "grep", "list",
  "bash", "shell", "task", "subagent", "webfetch", "websearch", "codesearch", "external_directory", "todowrite",
  "todoread", "skill", "lsp", "doom_loop", "question"];
const OPENCODE_ASK_PERMISSION = Object.freeze(Object.fromEntries(PERMISSION_KEYS.map((key) => [key, "ask"])));
/** Built-in agents whose own permission blocks could otherwise relax the global setting. */
const AGENTS = ["build", "plan", "general", "explore"];

/**
 * The OPENCODE_CONFIG_CONTENT a restricted session runs with: the user's own
 * inline configuration, if any, with every permission forced to "ask".
 */
export function opencodeConfigContent(policy: RuntimePolicy, existing = process.env.OPENCODE_CONFIG_CONTENT): string | undefined {
  if (policy === "full-access") return undefined;
  let base: Record<string, unknown> = {};
  try {
    const parsed: unknown = existing ? JSON.parse(existing) : {};
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) base = parsed as Record<string, unknown>;
  } catch { /* An unreadable inline configuration is replaced. */ }
  const agents = base.agent && typeof base.agent === "object" && !Array.isArray(base.agent) ? base.agent as Record<string, unknown> : {};
  const agent = { ...agents };
  for (const name of AGENTS) {
    const current = agents[name] && typeof agents[name] === "object" && !Array.isArray(agents[name]) ? agents[name] as Record<string, unknown> : {};
    agent[name] = { ...current, permission: OPENCODE_ASK_PERMISSION };
  }
  for (const [name, value] of Object.entries(agents)) {
    if (AGENTS.includes(name) || !value || typeof value !== "object" || Array.isArray(value)) continue;
    agent[name] = { ...value, permission: OPENCODE_ASK_PERMISSION };
  }
  return JSON.stringify({ ...base, permission: OPENCODE_ASK_PERMISSION, agent });
}

const AUTO_ALLOW: Record<RuntimePolicy, ReadonlySet<string>> = {
  "read-only": new Set([...ACP_READ_KINDS].filter((kind) => kind !== "fetch")),
  "workspace-write": new Set(["read", "search", "think", "edit", "delete", "move"]),
  "full-access": new Set(),
};

export const opencodeProfile: AcpProfile = {
  id: "opencode",
  label: "OpenCode",
  command: "opencode",
  searchDirectories: [".opencode/bin"],
  environment: "opencode",
  missing: "Install OpenCode and restart Code Penguin.",
  signIn: OPENCODE_SIGN_IN,
  args: () => ["acp"],
  probeArgs: ["acp"],
  env(policy) {
    const content = opencodeConfigContent(policy);
    return content ? {
      OPENCODE_CONFIG_CONTENT: content,
      OPENCODE_PERMISSION: JSON.stringify(OPENCODE_ASK_PERMISSION),
      OPENCODE_DISABLE_PROJECT_CONFIG: "true",
      OPENCODE_CONFIG: undefined,
      OPENCODE_CONFIG_DIR: undefined,
    } : undefined;
  },
  clientMeta: { "opencode/child-session-updates": true },
  mode: (policy) => policy === "read-only" ? "plan" : "build",
  // In-scope reads and workspace edits run directly; shell commands, network
  // fetches and anything else cannot be confined by a path check and need an
  // explicit decision.
  autoAllow: (policy, kind) => AUTO_ALLOW[policy].has(kind),
  authError: (error) => error instanceof RuntimeRpcError &&
    (error.code === -32000 || /provider\.auth|ProviderAuthError|auth login|unauthori[sz]ed|api key/i.test(error.detail)),
  childUpdates: "opencode/session/child_update",
  deleteProbeSession: true,
  probe: OPENCODE_MODEL_PROBE,
};

const catalog = acpCatalog(opencodeProfile);

/** Test hook: forget cached catalogs. */
export function resetOpencodeModelCache() {
  catalog.reset();
}

export const opencodeRuntime = defineRuntime({
  features: { requiresWorkspace: true, localTools: false, commands: false, regenerate: false },
  session: "vendor", modelSource: "catalog", mcp: "shared-https", steering: false, steeringMode: null,
  capabilities: acpCapabilitiesFor("opencode"),
  id: "opencode",
  label: "OpenCode",
  command: "opencode",
  searchDirectories: opencodeProfile.searchDirectories,
  loginCommand: "opencode auth login",
  models: (cwd, context) => catalog.models(cwd, context?.configuration),
  run: (turn) => runAcpTurn(opencodeProfile, turn),
});
