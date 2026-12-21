// Secrets the user enters for an agent (request_secret). Values live in this
// process's memory only, per chat, until the chat is deleted or Code Penguin
// quits. Agents see names; Penguin's shell sets the values as environment
// variables for one command, and every tool result is scrubbed of them before
// a model, hook, transcript or log sees it. See docs/RUNTIMES.md (Secrets for agents).

export const SECRET_LIMITS = Object.freeze({
  /** Secrets one request may ask for. */
  perRequest: 8,
  /** Secrets one chat may hold. */
  perChat: 32,
  labelChars: 80,
  reasonChars: 300,
  /** Shorter values would be scrubbed from ordinary output too often. */
  minChars: 4,
  valueBytes: 16 * 1024,
});

/** An environment variable name that is not one the sandbox or shell relies on. */
const SECRET_NAME = /^[A-Z][A-Z0-9_]{0,63}$/;
const RESERVED_NAMES = new Set(["PATH", "HOME", "TMPDIR", "LANG", "SHELL", "USER", "PWD", "OLDPWD", "IFS", "BASH_ENV", "ENV",
  "PROMPT_COMMAND", "SHELLOPTS", "BASHOPTS", "PS4", "NODE_OPTIONS", "NODE_PATH", "PYTHONSTARTUP", "PYTHONPATH", "PYTHONHOME",
  "PERL5OPT", "PERL5LIB", "RUBYOPT", "RUBYLIB", "GIT_SSH_COMMAND", "GIT_EXEC_PATH", "GIT_CONFIG_GLOBAL", "LESSOPEN", "EDITOR", "VISUAL", "PAGER"]);

export function isSecretName(name: unknown): name is string {
  return typeof name === "string" && SECRET_NAME.test(name) && !RESERVED_NAMES.has(name) &&
    !name.startsWith("LD_") && !name.startsWith("BASH_FUNC_");
}

/** The forms of a value that can appear in tool output: as is, and escaped inside JSON text. */
function scrubForms(value: string): string[] {
  const escaped = JSON.stringify(value).slice(1, -1);
  return escaped === value ? [value] : [value, escaped];
}

/** Replaces every known form of `values` in `text`, longest first. */
export function scrubSecretText(text: string, values: readonly string[]): string {
  if (!values.length || !text) return text;
  const forms = [...new Set(values.flatMap(scrubForms))].sort((a, b) => b.length - a.length);
  return forms.reduce((current, form) => current.includes(form) ? current.replaceAll(form, "[redacted]") : current, text);
}

/** Scrubs every string in a JSON-like value; other values pass through. */
export function scrubSecretValue(value: unknown, values: readonly string[]): unknown {
  if (!values.length) return value;
  if (typeof value === "string") return scrubSecretText(value, values);
  if (Array.isArray(value)) return value.map((item) => scrubSecretValue(item, values));
  if (value && typeof value === "object" && Object.getPrototypeOf(value) === Object.prototype) {
    return Object.fromEntries(Object.entries(value).map(([key, item]) => [scrubSecretText(key, values), scrubSecretValue(item, values)]));
  }
  return value;
}

/** Validates one entered value; the message never contains it. */
export function secretValueError(value: unknown): string | undefined {
  if (typeof value !== "string" || !value) return "Enter every secret, or decline the request.";
  if (value.length < SECRET_LIMITS.minChars) return `A secret needs at least ${SECRET_LIMITS.minChars} characters.`;
  if (Buffer.byteLength(value) > SECRET_LIMITS.valueBytes) return "A secret can have at most 16 KiB.";
  if (/[\0\r\n]/.test(value)) return "A secret must be one line without control characters.";
  return undefined;
}

export class SecretVault {
  private readonly chats = new Map<string, Map<string, string>>();
  /** Every value a chat ever held, also replaced ones: output may still contain them, so they stay scrubbed. */
  private readonly seen = new Map<string, Set<string>>();

  /** Stores values under `chat`, replacing earlier values with the same name. */
  store(chat: string, values: Readonly<Record<string, string>>): void {
    const stored = this.chats.get(chat) ?? new Map<string, string>();
    const names = new Set([...stored.keys(), ...Object.keys(values)]);
    if (names.size > SECRET_LIMITS.perChat) throw new Error(`A chat can hold at most ${SECRET_LIMITS.perChat} secrets.`);
    for (const [name, value] of Object.entries(values)) {
      if (!isSecretName(name) || secretValueError(value)) throw new Error("Invalid secret.");
    }
    const seen = this.seen.get(chat) ?? new Set<string>();
    for (const [name, value] of Object.entries(values)) {
      stored.set(name, value);
      seen.add(value);
    }
    this.chats.set(chat, stored);
    this.seen.set(chat, seen);
  }

  names(chat: string): string[] {
    return [...this.chats.get(chat)?.keys() ?? []];
  }

  /** The values to scrub for `chat`: current and replaced ones. */
  values(chat: string): string[] {
    return [...this.seen.get(chat) ?? []];
  }

  /** The environment for one command. Unknown names fail; the message names only what is missing. */
  environment(chat: string, names: readonly string[]): Record<string, string> {
    const stored = this.chats.get(chat);
    const missing = names.filter((name) => !stored?.has(name));
    if (missing.length) {
      throw new Error(`No secret named ${missing.join(", ")} in this chat. Ask the user with request_secret first.`);
    }
    return Object.fromEntries(names.map((name) => [name, stored!.get(name)!]));
  }

  /** Moves a run's secrets to its conversation once that has an ID. The run's values are the newer ones. */
  move(from: string, to: string): void {
    const source = this.chats.get(from);
    if (!source || from === to) return;
    this.chats.delete(from);
    const target = this.chats.get(to) ?? new Map<string, string>();
    for (const [name, value] of source) target.set(name, value);
    this.chats.set(to, target);
    const seen = this.seen.get(to) ?? new Set<string>();
    for (const value of this.seen.get(from) ?? []) seen.add(value);
    this.seen.set(to, seen);
    this.seen.delete(from);
  }

  clear(chat: string): void {
    this.chats.delete(chat);
    this.seen.delete(chat);
  }
}
