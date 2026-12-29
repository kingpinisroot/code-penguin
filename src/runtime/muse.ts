import { acpAuthError, acpCatalog, acpModels, runAcpTurn, type AcpProfile } from "./acp.js";
import { defineRuntime, type RuntimeConfiguration, type RuntimeModel, type RuntimePolicy } from "./agent.js";
import { acpCapabilitiesFor } from "./capabilities.js";

export const MUSE_MODEL_PROBE = Object.freeze({ timeoutMs: 15_000, cacheMs: 60_000, maxEntries: 32 });
export const MUSE_SIGN_IN = "Sign in with the official Muse Code CLI using muse login.";
export const MUSE_EFFORTS = Object.freeze(["minimal", "low", "medium", "high", "xhigh", "max"] as const);

// Muse 1.5.5 exposes these through model-profile but omits thought_level from ACP.
function effortsFor(model?: string): readonly string[] {
  return model === "muse-spark-1.2" ? MUSE_EFFORTS.filter((tier) => tier !== "max") : MUSE_EFFORTS;
}

const AUTO_ALLOW: Record<RuntimePolicy, ReadonlySet<string>> = {
  "read-only": new Set(["read", "search", "think"]),
  "workspace-write": new Set(["read", "search", "think", "edit", "delete", "move"]),
  "full-access": new Set(),
};

export const museProfile: AcpProfile = {
  id: "muse",
  label: "Muse Code",
  command: "muse",
  environment: "muse",
  missing: "Install Muse Code (muse) and restart Code Penguin.",
  signIn: MUSE_SIGN_IN,
  probeArgs: ["acp", "--no-session-log", "--disable-write", "--disable-shell"],
  args(policy, options) {
    const args = ["acp"];
    if (policy === "read-only") args.push("--disable-write", "--disable-shell", "--sandbox-network", "restricted");
    else if (policy === "full-access") args.push("--disable-sandbox");
    else if (options?.penguinShell) args.push("--disable-shell");
    if (options?.trusted === true) args.push("--trust-workspace");
    const effort = options?.selection?.effort;
    if (effort && effort !== "default") {
      if (!effortsFor(options?.selection?.model).includes(effort)) {
        throw new Error("Muse Code does not advertise that reasoning level in this session.");
      }
      args.push("-c", `reasoning_effort=${JSON.stringify(effort)}`);
    }
    return args;
  },
  env: () => ({ MUSE_NO_AUTO_UPDATE: "1", MUSE_LOGIN: "0" }),
  mode: (policy) => policy === "full-access" ? "allowAll" : "promptUnmatched",
  requireMode: true,
  autoAllow: (policy, kind) => AUTO_ALLOW[policy].has(kind),
  effortViaArgs: true,
  validateEffort: (model, effort) => effortsFor(model).includes(effort),
  authError: acpAuthError,
  probe: MUSE_MODEL_PROBE,
};

const catalog = acpCatalog(museProfile);

export function resetMuseModelCache() {
  catalog.reset();
}

function withMuseEfforts(models: RuntimeModel[]): RuntimeModel[] {
  return models.map((model) => model.efforts.length ? model : { ...model, efforts: [...effortsFor(model.id)] });
}

export function museModels(catalogConfiguration: RuntimeConfiguration | undefined, session?: RuntimeConfiguration): RuntimeModel[] {
  return withMuseEfforts(acpModels(catalogConfiguration, session));
}

export const museRuntime = defineRuntime({
  features: { requiresWorkspace: true, localTools: false, commands: false, regenerate: false },
  session: "vendor", modelSource: "catalog", mcp: "shared-https", steering: false, steeringMode: null,
  capabilities: acpCapabilitiesFor("muse"),
  id: "muse",
  label: "Muse Code",
  command: "muse",
  loginCommand: "muse login",
  // Even a memory-only probe can load project settings through Muse's own trust.json.
  models: (cwd, context) => context?.trusted !== true ? Promise.resolve([])
    : catalog.models(cwd, context.configuration).then(withMuseEfforts),
  run(turn) {
    // A follow-up can reuse a run's endpoint after trust was revoked.
    if (turn.trusted !== true && turn.orchestratorMcp) {
      return runAcpTurn(museProfile, { ...turn, orchestratorMcp: undefined });
    }
    return runAcpTurn(museProfile, turn);
  },
});
