import { createHash, randomUUID } from "node:crypto";
import path from "node:path";
import {
  PENGUIN_CONFIG_FILE_NAME, readUserSettings, saveUserConfig,
  type ModelConfig, type PenguinConfig, type ProviderKind,
} from "../config/index.js";
import { sanitizeSnippet } from "../llm/errors.js";
import { defaultModelFor, resolveProvider, type ProviderSpec } from "../llm/provider.js";
import { PROVIDER_ALIASES, configuredTarget } from "../llm/registry.js";
import type { ProviderTarget } from "../llm/routing.js";
import { withFileLock } from "../util/fileLock.js";

type ModelSelection = { provider: ProviderKind; model: string; connection?: string };
type ModelOption = ModelSelection & { baseUrl?: string; available: boolean; diagnostic?: string };
type Connection = { spec: ProviderSpec; models: string[]; persistent: boolean };

function inputObject(input: unknown): Record<string, unknown> {
  if (!input || typeof input !== "object" || Array.isArray(input)) throw new Error("Choose a provider and model.");
  return input as Record<string, unknown>;
}

function providerKind(value: unknown): ProviderKind {
  if (typeof value !== "string") throw new Error("Choose a provider.");
  const provider = value.trim().toLowerCase();
  if (provider.startsWith("profile-")) throw new Error("This session uses a Desktop keyring profile. Use /models or /connect to choose a TUI connection.");
  if (!PROVIDER_ALIASES.some((alias) => alias === provider)) {
    throw new Error("Choose a supported provider: " + PROVIDER_ALIASES.join(", ") + ".");
  }
  return provider as ProviderKind;
}

function field(value: unknown, label: string, limit: number): string | undefined {
  if (value === undefined) return;
  if (typeof value !== "string" || value.length > limit || /[\x00-\x1f\x7f]/.test(value)) {
    throw new Error(label + " is invalid or too long.");
  }
  return value.trim() || undefined;
}

function endpoint(value: string): string {
  let url: URL;
  try { url = new URL(value); }
  catch { throw new Error("Enter a complete HTTP or HTTPS provider URL."); }
  if (!["http:", "https:"].includes(url.protocol) || url.username || url.password || url.search || url.hash) {
    throw new Error("Use an HTTP or HTTPS provider URL without credentials, query, or fragment.");
  }
  return url.href.replace(/\/+$/, "");
}

function publicEndpoint(value: string | undefined): string | undefined {
  try { return value ? endpoint(value) : undefined; }
  catch { return undefined; }
}

export function parseModelSelection(input: unknown): ModelSelection {
  const { provider, model, connection } = inputObject(input);
  const name = field(model, "Model ID", 200);
  if (!name) throw new Error("Enter a model ID.");
  if (connection !== undefined && (typeof connection !== "string" ||
      !/^code-penguin-connect-[a-f0-9-]{20,36}$/.test(connection))) throw new Error("Choose a valid provider connection.");
  return { provider: providerKind(provider), model: name, ...(connection ? { connection } : {}) };
}

function configuredModels(config: PenguinConfig): ModelConfig[] {
  return [
    config.model,
    ...(config.model?.fallbacks ?? []),
    ...Object.entries(config.profiles ?? {}).filter(([name]) => !name.startsWith("code-penguin-connect-"))
      .map(([, { model }]) => model),
  ].filter((model): model is ModelConfig => Boolean(model?.provider));
}

export class ApplicationProviders {
  private readonly connections = new Map<string, Connection>();

  constructor(private readonly home: string, private readonly env: NodeJS.ProcessEnv) {}

  redactDiagnostic(message: string): string {
    for (const { spec } of this.connections.values()) {
      const secret = spec.apiKey || (spec.apiKeyEnv && this.env[spec.apiKeyEnv]);
      if (secret) message = message.split(secret).join("[REDACTED]");
    }
    for (const [name, value] of Object.entries(this.env)) {
      if (value && value.length >= 4 && /(?:api.?key|token|secret|password)/i.test(name)) message = message.split(value).join("[REDACTED]");
    }
    return message.split("\n").map((line) => sanitizeSnippet(line)).join("\n");
  }

  private spec(config: PenguinConfig, { provider, model, connection }: ModelSelection): ProviderSpec {
    if (connection) {
      const connected = this.connections.get(connection)?.spec ?? config.profiles?.[connection]?.model;
      if (connected?.provider !== provider) throw new Error("This provider connection is unavailable. Reconnect it with /connect.");
      if (connected.apiKeyEnv && !(this.env[connected.apiKeyEnv]?.trim())) {
        throw new Error("Set " + connected.apiKeyEnv + " before opening the TUI, or reconnect with a temporary key.");
      }
      return { ...connected, provider, model };
    }
    const configured = configuredModels(config).filter((entry) => entry.provider === provider);
    const setting = configured.find((entry) => entry.name === model) ?? configured[0];
    return { ...setting, provider, model };
  }

  target(config: PenguinConfig, input: unknown): ProviderTarget {
    return configuredTarget(this.spec(config, parseModelSelection(input)), this.env);
  }

  isTemporary({ connection }: ModelSelection): boolean {
    return !!connection && this.connections.get(connection)?.persistent === false;
  }

  async catalog(config: PenguinConfig): Promise<ModelOption[]> {
    const candidates: ModelSelection[] = PROVIDER_ALIASES.flatMap((provider) => {
      const entries = configuredModels(config).filter((entry) => entry.provider === provider);
      return (entries.length ? entries : [{ name: defaultModelFor(provider) }])
        .map(({ name }) => ({ provider, model: name ?? defaultModelFor(provider) }));
    });
    for (const [connection, profile] of Object.entries(config.profiles ?? {})) {
      if (!connection.startsWith("code-penguin-connect-") || !profile.model?.provider || !profile.model.name) continue;
      candidates.push({ connection, provider: profile.model.provider, model: profile.model.name });
    }
    for (const [connection, entry] of this.connections) {
      for (const model of entry.models) candidates.push({ connection, provider: providerKind(entry.spec.provider), model });
    }
    const options = new Map<string, ModelOption>();
    for (const candidate of candidates) {
      const option: ModelOption = { ...candidate, available: false };
      try {
        const spec = this.spec(config, candidate);
        option.baseUrl = publicEndpoint(spec.baseUrl);
        const resolved = await resolveProvider(spec, this.env);
        option.baseUrl = publicEndpoint(resolved.baseUrl);
        option.available = true;
      } catch (error) {
        option.diagnostic = this.redactDiagnostic(error instanceof Error ? error.message : String(error));
      }
      options.set(JSON.stringify(candidate), option);
    }
    return [...options.values()];
  }

  async connect(config: PenguinConfig, input: unknown) {
    const data = inputObject(input);
    const provider = providerKind(data.provider);
    const model = field(data.model, "Model ID", 200);
    const rawUrl = field(data.baseUrl, "Provider URL", 2000);
    const apiKeyEnv = field(data.apiKeyEnv, "Credential variable name", 128);
    const apiKey = field(data.apiKey, "API key", 8192);
    if (apiKeyEnv && !/^[a-zA-Z_][a-zA-Z0-9_]*$/.test(apiKeyEnv)) throw new Error("Enter an environment variable name for the API key.");
    if (apiKeyEnv && apiKey) throw new Error("Use either an environment variable or an API key for this run.");
    const candidate = apiKeyEnv ? this.env[apiKeyEnv] : undefined;
    const envKey = typeof candidate === "string" ? candidate.trim() : undefined;
    if (apiKeyEnv && !envKey) throw new Error("Set " + apiKeyEnv + " before opening the TUI, or enter a temporary API key.");
    const suppliedKey = apiKey ?? envKey;
    const current = this.spec(config, { provider, model: model ?? defaultModelFor(provider) });
    const baseUrl = rawUrl ? endpoint(rawUrl) : current.baseUrl;
    const previousUrl = current.baseUrl ?? (rawUrl ? await resolveProvider(current, this.env).then((value) => value.baseUrl).catch(() => undefined) : undefined);
    const custom = Boolean(rawUrl && baseUrl !== publicEndpoint(previousUrl));
    if (suppliedKey && (model?.includes(suppliedKey) || baseUrl?.includes(suppliedKey))) {
      throw new Error("Keep the API key out of the model ID and provider URL.");
    }
    // Never send a default provider credential to a newly entered endpoint.
    const spec: ProviderSpec = {
      ...current, provider, model, baseUrl,
      apiKeyEnv: apiKeyEnv ?? (!custom && current.apiKeyEnv && this.env[current.apiKeyEnv]?.trim() ? current.apiKeyEnv : undefined),
      apiKey: apiKey ?? (custom ? envKey ?? "" : apiKeyEnv ? envKey : current.apiKey),
    };
    try {
      const resolved = await resolveProvider(spec, this.env);
      const discovered = model ? [model] : provider === "mock" ? [resolved.model] : await resolved.provider.listModels?.();
      const secrets = [suppliedKey, current.apiKey, spec.apiKeyEnv && this.env[spec.apiKeyEnv],
        ...Object.entries(this.env).filter(([key]) => /(?:api.?key|token|secret|password)/i.test(key)).map(([, value]) => value)]
        .filter((secret): secret is string => !!secret && secret.length >= 4);
      const models = [...new Set((discovered ?? []).filter((id) => typeof id === "string" && id.length <= 200 &&
        id.trim() === id && !!id && !/[\x00-\x1f\x7f]/.test(id) && !secrets.some((secret) => id.includes(secret))))];
      if (!models.length) throw new Error("No valid models were listed. Enter a model ID manually.");
      const preferred = model ?? (models.includes(resolved.model) ? resolved.model : models[0]);
      const persistent = !apiKey && !(custom && !apiKeyEnv) && (apiKeyEnv !== undefined || current.apiKey === undefined);
      const connection = "code-penguin-connect-" + (persistent
        ? createHash("sha256").update(JSON.stringify([provider, resolved.baseUrl, spec.apiKeyEnv])).digest("hex").slice(0, 20)
        : randomUUID());
      if (persistent) {
        await withFileLock(path.join(this.home, PENGUIN_CONFIG_FILE_NAME) + ".lock", async () => {
          const existing = await readUserSettings(this.home);
          const profiles = existing.profiles ??= {};
          profiles[connection] = { ...profiles[connection], model: {
            provider, name: preferred, baseUrl: resolved.baseUrl, apiKeyEnv: spec.apiKeyEnv,
          } };
          await saveUserConfig(this.home, existing);
        });
      }
      this.connections.set(connection, {
        spec: { ...spec, baseUrl: resolved.baseUrl, name: preferred, model: undefined,
          apiKey: apiKeyEnv ? undefined : spec.apiKey },
        models, persistent,
      });
      return { provider, model: preferred, connection, models, persistent };
    } catch (error) {
      const message = sanitizeSnippet(error instanceof Error ? error.message : String(error), suppliedKey ?? current.apiKey);
      throw new Error("Could not connect " + provider + ": " + message);
    }
  }
}
