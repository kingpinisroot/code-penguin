// PENGUIN: permission engine - evaluates tool calls against ordered rules.
import { homedir, userInfo } from "node:os";
import { posix } from "node:path";
import type { PermissionDecision, PermissionRule } from "./index.js";

const DENY_BASH_PATTERNS: RegExp[] = [
  /\bsudo\b/,
  /\b(?:su|doas)\s+(?:-\s*)?(?:root\b)?/,
  /\brm\s+(?:-[a-zA-Z]*[rf][a-zA-Z]*\s+)*(?:\/|~\/?|\$HOME\/?)(?:\s|$)/,
  /\brm\s+[^;&|]*\s\/(?:\s|$|\*)/,
  /\bdd\b[^;&|]*\bof=\/dev\//,
  /\bmkfs(?:\.[a-z0-9]+)?\b/,
  /\b(?:shutdown|reboot|halt|poweroff)\b/,
  /\bchmod\s+(?:-R\s+)?777\s+\//,
  /\bchown\s+(?:-R\s+)?[^ ]+\s+\//,
  />\s*\/dev\/(?:sd|nvme|vd)/,
  /:\(\)\s*\{\s*:\|:&\s*\};:/,
];

const SAFE_BASH_PATTERNS: RegExp[] = [
  /^(?:ls|head|tail|wc|echo|pwd|date|whoami|id|uname|which|type|file|stat|du|df)\b/,
  /^git\s+(?:status|log|diff|show|branch|rev-parse|ls-files)\b/,
  /^(?:node|npm|pnpm|npx|tsc|eslint|prettier)\s+--?version\b/,
  /^rg\b/,
  /^grep\b/,
];

// Lexical analysis is best-effort: it reasons about shell text, not a real
// sandbox. Home expansion is only used for matching and never executed.
const MAX_NESTING_DEPTH = 8;
const HOME_DIR = normalizeAbsoluteHome(process.env.HOME?.trim() || homedir());
const USER_NAME = process.env.USER || process.env.LOGNAME || currentUsername();

const SHELL_NAMES = new Set([
  "ash",
  "bash",
  "dash",
  "fish",
  "ksh",
  "mksh",
  "sh",
  "zsh",
]);

const SHELL_KEYWORDS = new Set([
  "!",
  "{",
  "}",
  "case",
  "coproc",
  "do",
  "done",
  "elif",
  "else",
  "esac",
  "fi",
  "for",
  "function",
  "if",
  "in",
  "select",
  "then",
  "time",
  "until",
  "while",
]);

const COMMAND_WRAPPERS = new Set([
  "builtin",
  "busybox",
  "command",
  "env",
  "exec",
  "ionice",
  "nice",
  "nohup",
  "stdbuf",
]);

export class PermissionEngine {
  private readonly rules: PermissionRule[];
  private readonly fallback: PermissionDecision;

  constructor(rules: PermissionRule[] = [], fallback: PermissionDecision = "ask") {
    this.rules = rules;
    this.fallback = fallback;
  }

  evaluate(
    rule: PermissionRule,
    tool: string,
    context: unknown,
  ): PermissionDecision {
    if (rule.tool !== "*" && rule.tool !== tool) return "ask";
    if (!rule.pattern) return rule.decision;
    const subject = permissionSubject(context);
    if (subject === undefined) return "ask";
    try {
      return new RegExp(rule.pattern).test(subject) ? rule.decision : "ask";
    } catch {
      // An invalid security rule must never silently become an allow.
      return "ask";
    }
  }

  classifyBashCommand(command: string): "safe" | "ask" | "deny" {
    if (isDangerousBash(command)) return "deny";
    const trimmed = command.trim();
    for (const pattern of SAFE_BASH_PATTERNS) {
      if (pattern.test(trimmed)) return "safe";
    }
    return "ask";
  }

  defaultDecision(rules: PermissionRule[], tool: string): PermissionDecision {
    for (const rule of rules) {
      if (rule.tool === tool || rule.tool === "*") return rule.decision;
    }
    return this.fallback;
  }

  checkTool(tool: string, context?: unknown): PermissionDecision {
    if (tool === "bash") {
      const command =
        typeof context === "string"
          ? context
          : typeof context === "object" && context !== null
            ? String((context as Record<string, unknown>).command ?? "")
            : "";
      if (command && this.classifyBashCommand(command) === "deny") return "deny";
    }

    for (const rule of this.rules) {
      if (rule.tool !== "*" && rule.tool !== tool) continue;
      const decision = this.evaluate(rule, tool, context);
      if (!rule.pattern) return decision;
      if (decision !== "ask") return decision;
    }
    return this.fallback;
  }
}

function permissionSubject(context: unknown): string | undefined {
  if (typeof context === "string") return context;
  if (context === null || typeof context !== "object") return undefined;
  const record = context as Record<string, unknown>;
  if (typeof record.command === "string") return record.command;
  if (typeof record.path === "string") return record.path;
  try {
    return JSON.stringify(context);
  } catch {
    return undefined;
  }
}

function currentUsername(): string {
  try {
    return userInfo().username;
  } catch {
    return "";
  }
}

function normalizeAbsoluteHome(value: string): string {
  if (!value) return "";
  const normalized = posix.normalize(value);
  return normalized.length > 1 ? normalized.replace(/\/+$/, "") : normalized;
}

function isDangerousBash(command: string, depth = 0): boolean {
  // A deeply nested command is not something we can justify as safe.
  if (depth > MAX_NESTING_DEPTH) return true;

  for (const pattern of DENY_BASH_PATTERNS) {
    if (pattern.test(command)) return true;
  }
  if (isForkbomb(command)) return true;
  if (hasDeviceRedirection(normalizeLexical(command))) return true;

  // Command substitutions and backticks run their payload as a command, even
  // when the enclosing word is double-quoted.
  for (const substitution of extractCommandSubstitutions(command)) {
    if (isDangerousBash(substitution, depth + 1)) return true;
  }

  for (const segment of splitShellSegments(command)) {
    if (isDangerousSegment(segment, depth)) return true;
  }
  return false;
}

function isDangerousSegment(segment: string, depth: number): boolean {
  const tokens = tokenizeShellSegment(segment);
  if (tokens.length === 0) return false;
  const commandIndex = findCommandIndex(tokens);
  if (commandIndex < 0) return false;

  const command = commandBasename(tokens[commandIndex]!);
  const args = tokens.slice(commandIndex + 1);

  if (command === "rm") return isDangerousRm(args);
  if (command === "find") return isDangerousFind(args, depth);
  if (command === "xargs") return isDangerousXargs(args, depth);
  if (command === "dd") return args.some((arg) => /^of=\/dev\//i.test(arg));
  if (/^mkfs(?:\.|$)/.test(command)) return true;
  if (command === "eval") return isDangerousBash(args.join(" "), depth + 1);
  if (SHELL_NAMES.has(command)) return isDangerousShellScript(args, depth);
  if (
    command === "sudo" ||
    command === "su" ||
    command === "doas" ||
    command === "shutdown" ||
    command === "reboot" ||
    command === "halt" ||
    command === "poweroff"
  ) {
    return true;
  }
  return false;
}

function isDangerousShellScript(args: string[], depth: number): boolean {
  for (let index = 0; index < args.length; index++) {
    const arg = args[index]!;
    if (!/^-[A-Za-z]*c[A-Za-z]*$/.test(arg)) continue;
    const script = args[index + 1];
    if (script !== undefined && isDangerousBash(script, depth + 1)) return true;
  }
  return false;
}

function isDangerousRm(args: string[]): boolean {
  let recursive = false;
  let endOfOptions = false;
  const targets: string[] = [];

  for (const arg of args) {
    if (!endOfOptions && arg === "--") {
      endOfOptions = true;
      continue;
    }
    if (!endOfOptions && arg.length > 1 && arg.startsWith("-")) {
      if (arg.startsWith("--")) {
        if (arg.slice(2).split("=")[0] === "recursive") recursive = true;
      } else if (/[rR]/.test(arg.slice(1))) {
        recursive = true;
      }
      continue;
    }
    targets.push(arg);
  }

  if (targets.length === 0) return false;
  if (recursive) return targets.some(isProtectedPath);
  // Preserve the original behavior for unforced `rm /`, `rm ~`, `rm $HOME`.
  return targets.some(isHomeRootTarget);
}

function isDangerousFind(args: string[], depth: number): boolean {
  let index = 0;
  while (index < args.length) {
    const arg = args[index]!;
    if (arg === "-H" || arg === "-L" || arg === "-P") {
      index++;
      continue;
    }
    if (arg === "-D") {
      index += 2;
      continue;
    }
    if (/^-O\d*$/.test(arg)) {
      index++;
      continue;
    }
    break;
  }

  const startPaths: string[] = [];
  while (index < args.length) {
    const arg = args[index]!;
    if (arg === "--") {
      index++;
      continue;
    }
    if (arg === "-" || arg.startsWith("-") || arg === "!" || arg === "(" || arg === ")" || arg === ",") {
      break;
    }
    startPaths.push(arg);
    index++;
  }

  if (!startPaths.some(isProtectedPath)) return false;
  if (args.includes("-delete")) return true;

  for (let i = 0; i < args.length; i++) {
    const predicate = args[i]!;
    if (
      predicate !== "-exec" &&
      predicate !== "-execdir" &&
      predicate !== "-ok" &&
      predicate !== "-okdir"
    ) {
      continue;
    }
    const execArgs: string[] = [];
    for (let j = i + 1; j < args.length; j++) {
      const token = args[j]!;
      if (token === ";" || token === "+") break;
      execArgs.push(token);
    }
    if (execArgs.length === 0) continue;
    const execCommand = commandBasename(execArgs[0]!);
    if (execCommand === "rm" || execCommand === "unlink" || execCommand === "shred") {
      return true;
    }
    if (SHELL_NAMES.has(execCommand)) {
      if (isDangerousShellScript(execArgs.slice(1), depth)) return true;
    } else if (execCommand === "eval") {
      if (isDangerousBash(execArgs.slice(1).join(" "), depth + 1)) return true;
    }
  }
  return false;
}

function isDangerousXargs(args: string[], depth: number): boolean {
  for (let index = 0; index < args.length; index++) {
    const token = args[index]!;
    if (token.length > 1 && token.startsWith("-")) continue;
    const command = commandBasename(token);
    if (command === "rm") {
      const rmArgs = args.slice(index + 1);
      // With xargs the targets are supplied at runtime, so recursive removal
      // itself is the dangerous part.
      return isDangerousRm(rmArgs) || hasRecursiveFlag(rmArgs);
    }
    if (SHELL_NAMES.has(command)) {
      if (isDangerousShellScript(args.slice(index + 1), depth)) return true;
    } else if (command === "eval") {
      if (isDangerousBash(args.slice(index + 1).join(" "), depth + 1)) return true;
    }
  }
  return false;
}

function hasRecursiveFlag(args: string[]): boolean {
  return args.some((arg) => {
    if (arg === "--recursive") return true;
    return arg.length > 1 && arg.startsWith("-") && !arg.startsWith("--") && /[rR]/.test(arg.slice(1));
  });
}

function isProtectedPath(value: string): boolean {
  const normalized = normalizeTargetPath(value);
  if (!normalized.startsWith("/")) return false;
  if (normalized === "/") return true;

  const firstSegment = normalized.slice(1).split("/")[0] ?? "";
  if (firstSegment === "" || /[?*{}\[\]]/.test(firstSegment)) return true;
  if (firstSegment === "home" || firstSegment === "root") return true;
  if (HOME_DIR && normalized === HOME_DIR) return true;
  if (HOME_DIR && normalized.startsWith(`${HOME_DIR}/`)) return true;
  return false;
}

function isHomeRootTarget(value: string): boolean {
  const normalized = normalizeTargetPath(value);
  if (!normalized.startsWith("/")) return false;
  if (normalized === "/") return true;
  if (HOME_DIR && normalized === HOME_DIR) return true;
  if (normalized === "/home" || normalized === "/root") return true;
  if (/^\/home\/[^/]+$/.test(normalized)) return true;
  const firstSegment = normalized.slice(1).split("/")[0] ?? "";
  return /[?*{}\[\]]/.test(firstSegment);
}

function normalizeTargetPath(value: string): string {
  const expanded = expandHomeReferences(value);
  if (!expanded) return "";
  let normalized = posix.normalize(expanded);
  if (normalized.length > 1) normalized = normalized.replace(/\/+$/, "");
  return normalized;
}

function expandHomeReferences(value: string): string {
  let result = value;
  if (result === "~" || result.startsWith("~/")) {
    result = `${HOME_DIR}${result.slice(1)}`;
  } else if (result.startsWith("~")) {
    const match = /^~([A-Za-z0-9._-]+)(\/.*)?$/.exec(result);
    if (match) {
      const home = match[1] === "root" ? "/root" : `/home/${match[1]}`;
      result = `${home}${match[2] ?? ""}`;
    } else {
      // Unknown tilde form: treat it as the current home.
      result = `${HOME_DIR}${result.slice(1)}`;
    }
  }
  if (HOME_DIR) {
    result = result.replace(/\$\{HOME\}|\$HOME(?![A-Za-z0-9_])/g, HOME_DIR);
  }
  if (USER_NAME) {
    result = result.replace(
      /\$\{USER\}|\$USER(?![A-Za-z0-9_])|\$\{LOGNAME\}|\$LOGNAME(?![A-Za-z0-9_])/g,
      USER_NAME,
    );
  }
  return result;
}

function findCommandIndex(tokens: string[]): number {
  let index = 0;
  while (index < tokens.length) {
    const token = tokens[index]!;
    if (token === "" || isAssignment(token) || SHELL_KEYWORDS.has(token)) {
      index++;
      continue;
    }
    if (COMMAND_WRAPPERS.has(commandBasename(token))) {
      index++;
      while (index < tokens.length) {
        const next = tokens[index]!;
        if (isAssignment(next) || (next.length > 1 && next.startsWith("-"))) {
          index++;
          continue;
        }
        break;
      }
      continue;
    }
    return index;
  }
  return -1;
}

function isAssignment(token: string): boolean {
  return /^[A-Za-z_][A-Za-z0-9_]*=/.test(token);
}

function commandBasename(token: string): string {
  const slash = token.lastIndexOf("/");
  return slash >= 0 ? token.slice(slash + 1) : token;
}

function tokenizeShellSegment(segment: string): string[] {
  const tokens: string[] = [];
  let current = "";
  let started = false;
  let quote: "'" | '"' | null = null;

  for (let index = 0; index < segment.length; index++) {
    const char = segment[index]!;
    if (quote === "'") {
      if (char === "'") quote = null;
      else {
        current += char;
        started = true;
      }
      continue;
    }
    if (quote === '"') {
      if (char === '"') {
        quote = null;
        started = true;
      } else if (char === "\\") {
        if (index + 1 < segment.length) {
          current += segment[++index];
          started = true;
        }
      } else {
        current += char;
        started = true;
      }
      continue;
    }
    if (char === "'" || char === '"') {
      quote = char;
      started = true;
      continue;
    }
    if (char === "\\") {
      if (index + 1 < segment.length) {
        current += segment[++index];
        started = true;
      }
      continue;
    }
    if (/\s/.test(char)) {
      if (started) {
        tokens.push(current);
        current = "";
        started = false;
      }
      continue;
    }
    current += char;
    started = true;
  }
  if (started) tokens.push(current);
  return tokens;
}

function splitShellSegments(command: string): string[] {
  const segments: string[] = [];
  let current = "";
  let quote: "'" | '"' | null = null;

  for (let index = 0; index < command.length; index++) {
    const char = command[index]!;
    if (quote === "'") {
      current += char;
      if (char === "'") quote = null;
      continue;
    }
    if (quote === '"') {
      current += char;
      if (char === "\\" && index + 1 < command.length) {
        current += command[++index];
      } else if (char === '"') {
        quote = null;
      }
      continue;
    }
    if (char === "\\") {
      current += char;
      if (index + 1 < command.length) current += command[++index];
      continue;
    }
    if (char === "'" || char === '"') {
      quote = char;
      current += char;
      continue;
    }
    if (char === "`") {
      current += char;
      while (index + 1 < command.length) {
        const next = command[++index]!;
        current += next;
        if (next === "\\" && index + 1 < command.length) {
          current += command[++index];
          continue;
        }
        if (next === "`") break;
      }
      continue;
    }
    if (
      char === ";" ||
      char === "\n" ||
      char === "|" ||
      char === "&" ||
      char === "(" ||
      char === ")"
    ) {
      if (current.trim()) segments.push(current);
      current = "";
      continue;
    }
    current += char;
  }
  if (current.trim()) segments.push(current);
  return segments;
}

function extractCommandSubstitutions(command: string): string[] {
  const found: string[] = [];
  let quote: "'" | '"' | null = null;

  for (let index = 0; index < command.length; index++) {
    const char = command[index]!;
    if (quote === "'") {
      if (char === "'") quote = null;
      continue;
    }
    if (quote === '"') {
      if (char === "\\") {
        index++;
        continue;
      }
      if (char === '"') {
        quote = null;
        continue;
      }
      if (char === "`") {
        const backtick = readBacktick(command, index);
        if (backtick) {
          found.push(backtick.content);
          index = backtick.end - 1;
        }
        continue;
      }
      if (char === "$" && command[index + 1] === "(") {
        const substitution = readCommandSubstitution(command, index);
        if (substitution) {
          found.push(substitution.content);
          index = substitution.end - 1;
        }
      }
      continue;
    }
    if (char === "\\") {
      index++;
      continue;
    }
    if (char === "'" || char === '"') {
      quote = char;
      continue;
    }
    if (char === "`") {
      const backtick = readBacktick(command, index);
      if (backtick) {
        found.push(backtick.content);
        index = backtick.end - 1;
      }
      continue;
    }
    if (char === "$" && command[index + 1] === "(") {
      const substitution = readCommandSubstitution(command, index);
      if (substitution) {
        found.push(substitution.content);
        index = substitution.end - 1;
      }
    }
  }
  return found;
}

function readCommandSubstitution(
  input: string,
  start: number,
): { content: string; end: number } | undefined {
  if (input[start] !== "$" || input[start + 1] !== "(") return undefined;
  let depth = 0;
  let quote: "'" | '"' | null = null;

  for (let index = start + 1; index < input.length; index++) {
    const char = input[index]!;
    if (quote === "'") {
      if (char === "'") quote = null;
      continue;
    }
    if (quote === '"') {
      if (char === "\\") {
        index++;
        continue;
      }
      if (char === '"') quote = null;
      continue;
    }
    if (char === "\\") {
      index++;
      continue;
    }
    if (char === "'" || char === '"') {
      quote = char;
      continue;
    }
    if (char === "`") {
      const backtick = readBacktick(input, index);
      if (backtick) {
        index = backtick.end - 1;
        continue;
      }
    }
    if (char === "(") {
      depth++;
      continue;
    }
    if (char === ")") {
      depth--;
      if (depth === 0) {
        return { content: input.slice(start + 2, index), end: index + 1 };
      }
    }
  }
  return undefined;
}

function readBacktick(
  input: string,
  start: number,
): { content: string; end: number } | undefined {
  let content = "";
  for (let index = start + 1; index < input.length; index++) {
    const char = input[index]!;
    if (char === "\\" && index + 1 < input.length) {
      content += input[++index];
      continue;
    }
    if (char === "`") return { content, end: index + 1 };
    content += char;
  }
  return undefined;
}

function normalizeLexical(command: string): string {
  let result = "";
  let quote: "'" | '"' | null = null;
  for (let index = 0; index < command.length; index++) {
    const char = command[index]!;
    if (quote === "'") {
      if (char === "'") quote = null;
      else result += char;
      continue;
    }
    if (quote === '"') {
      if (char === '"') quote = null;
      else result += char;
      continue;
    }
    if (char === "\\") {
      if (index + 1 < command.length) result += command[++index];
      continue;
    }
    if (char === "'" || char === '"') {
      quote = char;
      continue;
    }
    result += char;
  }
  return result.replace(/\s+/g, " ").trim();
}

function hasDeviceRedirection(command: string): boolean {
  return />{1,2}\s*\/dev\/(?:sd|hd|vd|nvme|mmcblk|disk|dm-|md|loop|sr|fd|mapper)/.test(command);
}

function isForkbomb(command: string): boolean {
  const compact = command.replace(/["'\\\s]+/g, "");
  if (compact.includes(":(){:|:&};:")) return true;
  const definition = /([A-Za-z0-9_:.-]+)\(\)\{([^{}]*)\}/.exec(compact);
  if (!definition) return false;
  const name = definition[1]!;
  return definition[2]!.includes(`${name}|${name}&`);
}
