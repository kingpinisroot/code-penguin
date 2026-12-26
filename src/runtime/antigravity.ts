import { acpCapabilitiesFor } from "./capabilities.js";
import { defineRuntime, type RuntimeConfiguration, type RuntimeModel } from "./agent.js";
import { acpAuthError, acpCatalog, acpModels, runAcpTurn, type AcpProfile } from "./acp.js";

/** Model catalog probe: bounded, cached briefly per workspace, never caching failures. */
export const ANTIGRAVITY_MODEL_PROBE = Object.freeze({ timeoutMs: 15_000, cacheMs: 60_000, maxEntries: 32 });

export const antigravityProfile: AcpProfile = {
  id: "antigravity",
  label: "Antigravity",
  command: "agy",
  environment: "antigravity",
  missing: "Install agy and restart Code Penguin.",
  signIn: "Sign in with the official Antigravity CLI using agy acp --login.",
  // The terminal sandbox is kept for Read Only and Workspace Write. Full
  // Access removes it and lets the vendor skip permission prompts.
  args: (policy) => ["acp", ...(policy !== "full-access" ? ["--sandbox"] : []),
    ...(policy === "full-access" ? ["--dangerously-skip-permissions"] : [])],
  probeArgs: ["acp", "--sandbox"],
  // Every permitted operation in a restricted session is confirmed by the user.
  autoAllow: () => false,
  authError: acpAuthError,
  probe: ANTIGRAVITY_MODEL_PROBE,
};

const catalog = acpCatalog(antigravityProfile);

/** Test hook: forget cached catalogs. */
export function resetAntigravityModelCache() {
  catalog.reset();
}

/**
 * Runtime models from the catalog and, for an open chat, its saved session
 * configuration (see acpModels).
 */
export function antigravityModels(catalogConfiguration: RuntimeConfiguration | undefined, session?: RuntimeConfiguration): RuntimeModel[] {
  return acpModels(catalogConfiguration, session);
}

export const antigravityRuntime = defineRuntime({
  features: { requiresWorkspace: true, localTools: false, commands: false, regenerate: false },
  session: "vendor", modelSource: "catalog", mcp: "shared-https", steering: false, steeringMode: null,
  capabilities: acpCapabilitiesFor("antigravity"),
  id: "antigravity",
  label: "Antigravity",
  command: "agy",
  loginCommand: "agy acp --login",
  // The ACP probe opens a project session. Delegate catalogs must respect the same trust gate as the desktop.
  models: (cwd, context) => context?.trusted === false ? Promise.resolve([]) : catalog.models(cwd, context?.configuration),
  run: (turn) => runAcpTurn(antigravityProfile, turn),
});
