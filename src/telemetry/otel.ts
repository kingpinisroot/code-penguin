// PENGUIN: optional OpenTelemetry spans.
// Spans are emitted through `@opentelemetry/api` only when telemetry is
// enabled AND the package is installed; the harness ships no exporter or SDK,
// so the embedding application decides where spans go. Attributes pass an
// allowlist: identifiers, counts, durations and outcomes only. Prompts, tool
// arguments, tool results, file paths, error messages and credentials are
// never recorded.

export type SpanName = "penguin.run" | "penguin.llm.request" | "penguin.tool" | "penguin.compaction";

export type AttributeValue = string | number | boolean;
export type SafeAttributes = Partial<Record<TelemetryAttribute, AttributeValue | undefined>>;

export const TELEMETRY_ATTRIBUTES = [
  "penguin.runtime", "penguin.provider", "penguin.turn", "penguin.turns", "penguin.stop_reason", "penguin.truncated",
  "penguin.tool.name", "penguin.tool.source", "penguin.tool.outcome", "penguin.duration_ms", "penguin.usage.source",
  "penguin.compaction.dropped", "penguin.compaction.kept", "penguin.compaction.reloaded", "penguin.cost.status",
  "gen_ai.system", "gen_ai.operation.name", "gen_ai.request.model", "gen_ai.response.model", "gen_ai.response.finish_reasons",
  "gen_ai.usage.input_tokens", "gen_ai.usage.output_tokens", "gen_ai.usage.cache_read_input_tokens",
  "gen_ai.usage.cache_creation_input_tokens", "error.type",
] as const;
export type TelemetryAttribute = typeof TELEMETRY_ATTRIBUTES[number];

const ALLOWED = new Set<string>(TELEMETRY_ATTRIBUTES);
/** Identifier-shaped strings only: no spaces, no path separators beyond model-style slashes. */
const SAFE_STRING = /^[A-Za-z0-9][A-Za-z0-9._:@+\-/]{0,127}$/;

export function sanitizeAttributes(attributes: Record<string, unknown> | undefined): Record<string, AttributeValue> {
  const safe: Record<string, AttributeValue> = {};
  for (const [key, value] of Object.entries(attributes ?? {})) {
    if (!ALLOWED.has(key) || value === undefined) continue;
    if (typeof value === "number" && Number.isFinite(value)) safe[key] = value;
    else if (typeof value === "boolean") safe[key] = value;
    // Absolute or relative paths ("/home/...", "./x", "a/../b") are rejected outright.
    else if (typeof value === "string" && SAFE_STRING.test(value) && !value.includes("..") && !value.startsWith("/")) safe[key] = value;
  }
  return safe;
}

export interface TelemetrySpan {
  setAttributes(attributes: SafeAttributes): void;
  /** Records only the error class name, never its message. */
  fail(error?: unknown): void;
  end(): void;
}

export interface Telemetry {
  readonly enabled: boolean;
  startSpan(name: SpanName, attributes?: SafeAttributes, parent?: TelemetrySpan): TelemetrySpan;
}

const NOOP_SPAN: TelemetrySpan = { setAttributes() {}, fail() {}, end() {} };
export const noopTelemetry: Telemetry = { enabled: false, startSpan: () => NOOP_SPAN };

/** The subset of @opentelemetry/api this module uses. */
export interface OtelApi {
  trace: {
    getTracer(name: string, version?: string): {
      startSpan(name: string, options?: { attributes?: Record<string, AttributeValue> }, context?: unknown): OtelSpan;
    };
    setSpan(context: unknown, span: OtelSpan): unknown;
  };
  context: { active(): unknown };
  SpanStatusCode?: { ERROR: number };
}

interface OtelSpan {
  setAttributes(attributes: Record<string, AttributeValue>): unknown;
  setStatus(status: { code: number }): unknown;
  end(): void;
}

const ERROR_TYPE = /^[A-Za-z][A-Za-z0-9_]{0,63}$/;

export function otelTelemetry(api: OtelApi, version: string): Telemetry {
  const tracer = api.trace.getTracer("code-penguin", version);
  const wrap = (span: OtelSpan): TelemetrySpan & { raw: OtelSpan } => ({
    raw: span,
    setAttributes(attributes) { span.setAttributes(sanitizeAttributes(attributes)); },
    fail(error) {
      const type = error instanceof Error && ERROR_TYPE.test(error.name) ? error.name : "Error";
      span.setAttributes({ "error.type": type });
      span.setStatus({ code: api.SpanStatusCode?.ERROR ?? 2 });
    },
    end() { span.end(); },
  });
  return {
    enabled: true,
    startSpan(name, attributes, parent) {
      const raw = (parent as { raw?: OtelSpan } | undefined)?.raw;
      const context = raw ? api.trace.setSpan(api.context.active(), raw) : undefined;
      return wrap(tracer.startSpan(name, { attributes: sanitizeAttributes(attributes) }, context));
    },
  };
}

export interface TelemetryStatus { enabled: boolean; status: "disabled" | "active" | "unavailable" }

let cached: Promise<{ telemetry: Telemetry; status: TelemetryStatus }> | undefined;

export function telemetryRequested(env: Record<string, string | undefined>, configured?: boolean): boolean {
  const flag = env.PENGUIN_OTEL?.trim().toLowerCase();
  if (flag === "0" || flag === "false" || flag === "off") return false;
  return configured === true || flag === "1" || flag === "true" || flag === "on";
}

/**
 * Resolve telemetry once per process. `importer` exists for tests; the default
 * dynamically imports @opentelemetry/api, which is an optional peer.
 */
export async function resolveTelemetry(options: {
  enabled: boolean;
  version: string;
  importer?: () => Promise<unknown>;
}): Promise<{ telemetry: Telemetry; status: TelemetryStatus }> {
  if (!options.enabled) return { telemetry: noopTelemetry, status: { enabled: false, status: "disabled" } };
  const load = async () => {
    try {
      const specifier = "@opentelemetry/api";
      const module = await (options.importer ? options.importer() : import(/* @vite-ignore */ specifier)) as Partial<OtelApi> & { default?: OtelApi };
      const api = (module.trace ? module : module.default) as OtelApi | undefined;
      if (!api?.trace?.getTracer) throw new Error("missing tracer API");
      return { telemetry: otelTelemetry(api, options.version), status: { enabled: true, status: "active" } as TelemetryStatus };
    } catch {
      return { telemetry: noopTelemetry, status: { enabled: true, status: "unavailable" } as TelemetryStatus };
    }
  };
  if (options.importer) return load();
  cached ??= load();
  return cached;
}
