import type { SessionEvent } from "./index.js";

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

/** Lower-cased key without separators: `x-api-key`, `X_API_KEY` and `xApiKey` all read `xapikey`. */
function normalizedKey(key: string): string {
  return key.toLowerCase().replace(/[-_.\s]/g, "");
}

const SECRET_KEY_PARTS = ["apikey", "secret", "token", "authorization", "credential", "password", "passwd", "privatekey",
  "cookie", "accesskey", "sessionkey", "signingkey", "clientkey"];

function isSecretKey(key: string): boolean {
  const nk = normalizedKey(key);
  return SECRET_KEY_PARTS.some((part) => nk.includes(part)) || nk === "auth" || nk === "pwd" || nk === "passphrase"
    // `pass`, `DB_PASS`, `smtp-pass`, `dbPass`; not `bypass` or `compass`.
    || /(?:^|[_-])pass$/i.test(key) || /[a-z0-9]Pass$/.test(key);
}

/**
 * A command-line item whose NEXT item is a credential: `--password`, `--api-key`,
 * `--github-token`. `--max-tokens` and `--bypass` are not.
 */
const CREDENTIAL_FLAG_ITEM_RE = /^--?(?:[A-Za-z0-9]+[-_])*(?:password|passwd|pass|pwd|token|secret|api-?key|access-?key|credentials?)$/i;
/** `-u` / `--user` (curl and friends): the next item is a credential only in its `user:password` shape. */
const USER_FLAG_ITEM_RE = /^(?:-u|--user|--proxy-user)$/;

/**
 * The redacted form of a split command-line item, given the item before it:
 * `["--password", "x"]` and `["curl", "-u", "bob:x"]`. Undefined when it is no credential.
 */
function redactedArgument(previous: unknown, item: unknown): string | undefined {
  if (typeof previous !== "string" || item === null || item === undefined || typeof item === "object") return undefined;
  const flag = previous.trim();
  if (CREDENTIAL_FLAG_ITEM_RE.test(flag)) return "[redacted]";
  if (USER_FLAG_ITEM_RE.test(flag) && typeof item === "string") {
    const colon = item.indexOf(":");
    if (colon >= 0) return `${item.slice(0, colon)}:[redacted]`;
  }
  return undefined;
}

/** Redact each list item, replacing the credential that follows a credential flag. */
function redactArgumentList<T>(items: readonly T[], each: (item: T) => unknown): unknown[] {
  return items.map((item, index) => {
    const replaced = index > 0 ? redactedArgument(items[index - 1], item) : undefined;
    return replaced === undefined ? each(item) : redactSecretsInString(replaced);
  });
}

/** The name of a `{ name, value }` pair, whatever the case of its name key (`Name`, `KEY`). */
function pairNameOf(record: Record<string, unknown>): string | undefined {
  for (const [k, v] of Object.entries(record)) {
    if (typeof v === "string" && PAIR_NAME_KEYS.includes(k.toLowerCase())) return v;
  }
  return undefined;
}

export function redactUnknown(value: unknown, key?: string): unknown {
  if (typeof value === "string") {
    if (key && isSecretKey(key)) return "[redacted]";
    return redactSecretsInString(value);
  }
  if (Array.isArray(value)) return redactArgumentList(value, (item) => redactUnknown(item));
  if (value && typeof value === "object") {
    const record = value as Record<string, unknown>;
    // { name: "Authorization", value: "Basic …" }: a secret-looking name hides its value.
    const pairName = pairNameOf(record);
    const secretPair = pairName !== undefined && isSecretKey(pairName);
    return Object.fromEntries(
      Object.entries(record).map(([k, v]) => [
        k,
        secretPair && PAIR_VALUE_KEYS.has(k.toLowerCase()) && v !== undefined && v !== null
          ? "[redacted]" : redactUnknown(v, k),
      ]),
    );
  }
  return value;
}

/** Keys whose object or list values are environment variables or headers: names stay, values never do. */
const VALUE_MAP_KEYS = new Set(["env", "environment", "envvars", "environmentvariables", "envvariables", "variables",
  "headers", "httpheaders", "requestheaders", "responseheaders", "extraheaders", "customheaders", "defaultheaders",
  "cookies", "secrets", "credentials"]);

function isValueMapKey(key: string | undefined): boolean {
  return key !== undefined && VALUE_MAP_KEYS.has(normalizedKey(key));
}

/** Keys that name a token count rather than a token; their numeric values stay. */
function isTokenCountKey(key: string): boolean {
  const nk = normalizedKey(key);
  if (/secret|password|passwd|apikey|accesskey|privatekey/.test(nk)) return false;
  return /tokens|tokencount|tokenlimit|tokenbudget/.test(nk);
}

/** Sibling keys that hold the value of a `{ name, value }` pair. */
const PAIR_VALUE_KEYS = new Set(["value", "values", "val"]);
/** Sibling keys that name a `{ name, value }` pair. */
const PAIR_NAME_KEYS = ["name", "key", "header", "field"];

export const REDACTED_PAYLOAD_LIMITS = Object.freeze({
  /** Longest string kept in a redacted payload. */
  stringChars: 4096,
  /** Most array items or object keys kept per level, the omission marker included. */
  entries: 200,
  /** Deepest level kept. */
  depth: 8,
  /** Largest serialized payload; larger ones are replaced by a preview. */
  bytes: 64 * 1024,
});

/** Marks a string cut to REDACTED_PAYLOAD_LIMITS.stringChars. */
export const PAYLOAD_TRUNCATED_MARKER = "…[truncated]";
/** Object key that reports how many keys a level dropped. */
export const PAYLOAD_OMITTED_KEY = "…";

const PEM_PRIVATE_KEY_RE = /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----[\s\S]*?(?:-----END [A-Z0-9 ]*PRIVATE KEY-----|$)/g;

export interface RedactedPayload {
  value: unknown;
  /** True when a string, list, object level or the whole payload was cut; each cut is marked in `value`. */
  truncated: boolean;
}

/**
 * Redact a structured payload for in-memory storage and re-delivery (pending
 * approvals, replayed run events). Beyond redactUnknown it replaces the whole
 * value under a secret-looking key whatever its type, every value of
 * environment and header maps, the value of `{ name, value }` pairs whose name
 * looks secret, scrubs the exact `secrets` given (for example a run's MCP
 * tokens) and credentials inside strings, and bounds depth, entries and size.
 * Every cut is marked: strings end in `…[truncated]`, lists end in
 * `[n more entries omitted]`, objects gain a `…` key and an oversized payload
 * becomes `{ truncated: true, preview, bytes }`.
 */
export function redactPayloadDetailed(value: unknown, secrets: readonly string[] = []): RedactedPayload {
  const known = [...new Set(secrets.filter((item) => typeof item === "string" && item.length >= 4))]
    .sort((a, b) => b.length - a.length);
  let truncated = false;
  const limit = REDACTED_PAYLOAD_LIMITS.entries;
  const text = (input: string) => {
    let out = input;
    for (const secret of known) if (out.includes(secret)) out = out.split(secret).join("[redacted]");
    out = redactSecretsInString(out);
    if (out.length <= REDACTED_PAYLOAD_LIMITS.stringChars) return out;
    truncated = true;
    return `${out.slice(0, REDACTED_PAYLOAD_LIMITS.stringChars)}${PAYLOAD_TRUNCATED_MARKER}`;
  };
  /** At most `limit` entries; the last slot reports what was dropped. */
  const boundEntries = <T>(entries: T[]): { kept: T[]; omitted: number } => {
    if (entries.length <= limit) return { kept: entries, omitted: 0 };
    truncated = true;
    return { kept: entries.slice(0, limit - 1), omitted: entries.length - (limit - 1) };
  };
  const boundObject = (entries: [string, unknown][], map: (entry: [string, unknown]) => [string, unknown]) => {
    const { kept, omitted } = boundEntries(entries);
    const out = Object.fromEntries(kept.map(map));
    if (omitted) out[PAYLOAD_OMITTED_KEY] = `[${omitted} more keys omitted]`;
    return out;
  };
  const walk = (item: unknown, key: string | undefined, depth: number, valuesOnly: boolean): unknown => {
    const valueMap = isValueMapKey(key);
    // A secret-looking key that is not a name-keeping map (env, headers, secrets) loses its whole
    // value, whatever its type; numeric token counts (maxTokens, input_tokens) are not secrets.
    if (key && item !== null && item !== undefined && isSecretKey(key) && !valueMap
      && !(typeof item === "number" && isTokenCountKey(key))) {
      return "[redacted]";
    }
    if (typeof item === "string") return valuesOnly || valueMap ? "[redacted]" : text(item);
    if (item === null || item === undefined) return item;
    if (typeof item === "number" || typeof item === "boolean" || typeof item === "bigint") {
      return valuesOnly || valueMap ? "[redacted]" : typeof item === "bigint" ? item.toString() : item;
    }
    if (typeof item !== "object") return undefined;
    if (depth >= REDACTED_PAYLOAD_LIMITS.depth) { truncated = true; return "[nested value omitted]"; }
    const mapLike = valuesOnly || valueMap;
    if (Array.isArray(item)) {
      const { kept, omitted } = boundEntries(item);
      const out: unknown[] = kept.map((entry) => {
        // Header lists: [{ name, value }] keep the name only.
        if (mapLike && entry && typeof entry === "object" && !Array.isArray(entry)) {
          return boundObject(Object.entries(entry as Record<string, unknown>),
            ([k, v]) => [k, k.toLowerCase() === "name" || k.toLowerCase() === "key" ? walk(v, k, depth + 2, false) : "[redacted]"]);
        }
        return walk(entry, undefined, depth + 1, mapLike);
      });
      if (!mapLike) {
        // `["--password", "x"]`, `["curl", "-u", "bob:x"]`: the item after a credential flag goes.
        for (let index = 1; index < kept.length; index += 1) {
          const replaced = redactedArgument(kept[index - 1], kept[index]);
          if (replaced !== undefined) out[index] = redactSecretsInString(replaced);
        }
      }
      if (omitted) out.push(`[${omitted} more entries omitted]`);
      return out;
    }
    const record = item as Record<string, unknown>;
    // { name: "Authorization", value: "Basic …" } anywhere: a secret-looking name hides its value.
    const pairName = pairNameOf(record);
    const secretPair = !mapLike && pairName !== undefined && isSecretKey(pairName);
    return boundObject(Object.entries(record), ([k, v]) => [k, mapLike ? (v === undefined ? undefined : "[redacted]")
      : secretPair && PAIR_VALUE_KEYS.has(k.toLowerCase()) && v !== undefined && v !== null ? "[redacted]"
        : walk(v, k, depth + 1, false)]);
  };
  const out = walk(value, undefined, 0, false);
  const serialized = JSON.stringify(out) ?? "";
  const bytes = Buffer.byteLength(serialized);
  if (bytes <= REDACTED_PAYLOAD_LIMITS.bytes) return { value: out, truncated };
  const room = REDACTED_PAYLOAD_LIMITS.stringChars - PAYLOAD_TRUNCATED_MARKER.length;
  return { value: { truncated: true, preview: `${serialized.slice(0, room)}${PAYLOAD_TRUNCATED_MARKER}`, bytes }, truncated: true };
}

/** redactPayloadDetailed without the truncation flag. */
export function redactPayload(value: unknown, secrets: readonly string[] = []): unknown {
  return redactPayloadDetailed(value, secrets).value;
}

export function redactEvent(event: SessionEvent): SessionEvent {
  const out: SessionEvent = { ...event, type: event.type };
  if (event.content && typeof event.content === "string") {
    out.content = redactSecretsInString(event.content);
  }
  for (const [k, v] of Object.entries(event)) {
    if (k === "content") continue;
    // This metadata records how a count was measured and can only retain these two values.
    if (event.type === "meta" && k === "contextTokensSource" && (v === "reported" || v === "estimated")) continue;
    (out as Record<string, unknown>)[k] = redactUnknown(v, k);
  }
  if (out.tool_calls) {
    out.tool_calls = out.tool_calls.map((tc) => ({
      ...(tc.id ? { id: redactSecretsInString(tc.id) } : {}),
      name: tc.name,
      args: redactUnknown(tc.args) as Record<string, unknown>,
    }));
  }
  return out;
}

const AUTH_SECRET_RE = /(bearer\s{1,32})[A-Za-z0-9._~+/=-]{8,}/gi;
const PROVIDER_KEY_RE = /\bsk-[A-Za-z0-9_-]{8,}\b/g;
const ASSIGNED_SECRET_RE =
  /((?:api[_-]?key|access[_-]?token|token|secret|password|passwd)["']?\s{0,32}[=:]\s{0,32})(["']?)([^\s"',;}]{6,})/gi;
/**
 * `Authorization: <scheme> <credential>` and `Proxy-Authorization` headers, whatever the scheme.
 * Without a known scheme only a token-like value is redacted (see isBareAuthorizationToken), so
 * code such as `authorization = req.headers.authorization` survives.
 */
const AUTH_HEADER_RE =
  /((?:proxy-)?authorization["']?\s{0,32}[:=]\s{0,32}["']?)(?:(basic|bearer|digest|token|negotiate|ntlm|aws4-hmac-sha256)\s{1,32})?([^\s"',;]{1,4096})/gi;
/**
 * `Cookie:` / `Set-Cookie:` header values up to the end of the line or quote, only in the
 * `name=value` shape cookies have, so `cookie: req.headers.cookie` and prose stay.
 */
const COOKIE_HEADER_RE = /((?:set-)?cookie["']?\s{0,32}:\s{0,32}["']?)([!#$%&*+\-.^_`|~0-9A-Za-z]{1,256}=[^"'\r\n]{0,4096})/gi;
/** `Basic <base64 of user:password>` outside a header name. */
const BASIC_AUTH_RE = /(\bBasic\s{1,32})([A-Za-z0-9+/]{6,4096}={0,2})/g;
/** `scheme://user:password@host` URL user information. */
const URL_USERINFO_RE = /(\b[a-z][a-z0-9+.-]{0,31}:\/\/)([^\s/?#@:"'<>]{1,256}):([^\s/?#@"'<>]{1,1024})@/gi;
/** Environment assignments such as `AWS_SECRET_ACCESS_KEY=…`, `GITHUB_TOKEN=…`, `DB_PASSWORD=…` (upper case, as variables are named). */
const ENV_SECRET_RE =
  /(\b[A-Z][A-Z0-9]{0,63}(?:_[A-Z0-9]{1,63}){0,8}_(?:KEY|SECRET|TOKEN|PASSWORD|PASSWD|PASS|PWD|CREDENTIALS?|AUTH)(?:_[A-Z0-9]{1,63}){0,8}\s{0,8}=\s{0,8})(["']?)([^\s"']{1,4096})/g;
/** Compound setting names such as `aws_secret_access_key = …` or `client_secret: …` (plain `secret:` prose is left to ASSIGNED_SECRET_RE). */
const SETTING_SECRET_RE =
  /(\b(?:[A-Za-z0-9]{1,32}_){0,4}(?:secret_access_key|access_key|private_key|api_key|secret_key|auth_token|access_token|refresh_token|client_secret|[A-Za-z0-9]{1,32}_(?:secret|password|passwd))(?:_[A-Za-z0-9]{1,32}){0,4}\s{0,8}[=:]\s{0,8})(["']?)([^\s"',;}]{1,4096})/gi;
/** Command-line flags that take a credential: `--password x`, `--token=x`, `--client-secret x`. */
const FLAG_SECRET_RE =
  /((?:^|[\s"'])--(?:[a-z0-9]{1,32}-){0,4}(?:password|passwd|pass|pwd|token|secret|api-?key|access-?key|auth|credentials?)(?:\s{1,32}|=))(["']?)([^\s"']{1,4096})/gi;
/** `-u user:password` / `--user user:password` (curl and friends). */
const USER_FLAG_RE = /((?:^|\s)(?:-u|--user|--proxy-user)(?:\s{1,32}|=)["']?[^\s:"']{1,256}:)([^\s"']{1,4096})/g;
/** Well-known credential formats: GitHub, AWS access key ids, Slack, Google API keys, npm, GitLab, Stripe, xAI, Groq and Hugging Face. */
const KNOWN_TOKEN_RE =
  /\b(?:(?:xai-|gsk_)[A-Za-z0-9]{40,255}|hf_[A-Za-z0-9]{30,255}|gh[pousr]_[A-Za-z0-9]{20,255}|github_pat_[A-Za-z0-9_]{20,255}|(?:AKIA|ASIA)[A-Z0-9]{16}|xox[abposr]-[A-Za-z0-9-]{10,255}|AIza[0-9A-Za-z_-]{35}|npm_[A-Za-z0-9]{36,255}|glpat-[A-Za-z0-9_-]{20,255}|[sr]k_(?:live|test)_[A-Za-z0-9]{16,255})\b/g;
/** JSON Web Tokens: `eyJ…` header, payload and (possibly empty) signature. */
const JWT_RE = /\beyJ[A-Za-z0-9_-]{8,4096}\.[A-Za-z0-9_-]{8,8192}\.[A-Za-z0-9_-]{0,4096}/g;

/**
 * Whether a schemeless `Authorization` value looks like a credential rather than code or prose:
 * at least 8 characters, a digit, and no `.`, `(` or `[` (property access, calls, indexing).
 */
function isBareAuthorizationToken(value: string): boolean {
  return value.length >= 8 && /\d/.test(value) && !/[.([]/.test(value);
}

/** Whether a `Basic` credential decodes to `user:password`. */
function isBasicCredential(value: string): boolean {
  if (value.length % 4 === 1) return false;
  const decoded = Buffer.from(value, "base64").toString("utf8");
  return decoded.includes(":") && !/[\u0000-\u001f\ufffd]/.test(decoded);
}

export function redactSecretsInString(s: string): string {
  return s
    .replace(PEM_PRIVATE_KEY_RE, "[redacted private key]")
    .replace(JWT_RE, "[redacted]")
    .replace(AUTH_HEADER_RE, (match, prefix: string, scheme: string | undefined, value: string) =>
      scheme || isBareAuthorizationToken(value) ? `${prefix}${scheme ? `${scheme} ` : ""}[redacted]` : match)
    .replace(COOKIE_HEADER_RE, "$1[redacted]")
    .replace(AUTH_SECRET_RE, "$1[redacted]")
    .replace(BASIC_AUTH_RE, (match, prefix: string, credential: string) => isBasicCredential(credential) ? `${prefix}[redacted]` : match)
    .replace(URL_USERINFO_RE, "$1$2:[redacted]@")
    .replace(PROVIDER_KEY_RE, "[redacted]")
    .replace(KNOWN_TOKEN_RE, "[redacted]")
    .replace(ENV_SECRET_RE, "$1$2[redacted]")
    .replace(SETTING_SECRET_RE, (match, prefix: string, quote: string, value: string) => value === "[redacted]" ? match : `${prefix}${quote}[redacted]`)
    .replace(FLAG_SECRET_RE, "$1$2[redacted]")
    .replace(USER_FLAG_RE, "$1[redacted]")
    .replace(ASSIGNED_SECRET_RE, '$1$2[redacted]');
}

// A partial provider snapshot can end before a sensitive value reaches its normal redaction threshold.
export function redactStreamingReasoning(text: string): string {
  return redactSecretsInString(text)
    .replace(/\bsk-[A-Za-z0-9_-]*$/i, "[redacted]")
    // Names such as hf_transformers start the same way, so these wait until the tail is longer than a word.
    .replace(/\b(?:xai-|gsk_|hf_)[A-Za-z0-9]{16,}$/, "[redacted]")
    .replace(/(bearer\s{1,32})[A-Za-z0-9._~+/=-]*$/i, "$1[redacted]")
    .replace(/((?:api[_-]?key|access[_-]?token|token|secret|password|passwd)\s{0,32}[=:]\s{0,32}["']?)[^\s"',;]*$/i, "$1[redacted]");
}
