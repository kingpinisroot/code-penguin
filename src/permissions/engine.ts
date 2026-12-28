// PENGUIN: permission engine - evaluates tool calls against ordered rules.
import { homedir, userInfo } from "node:os";
import { posix } from "node:path";
import type { PermissionDecision, PermissionRule } from "./index.js";

// Commands that only inspect state run without a prompt when no explicit rule
// matches. Each entry vets the parsed words, so options that run programs
// (`rg --pre`, `git diff --ext-diff`) or change state (`git branch -D`) ask.
const SAFE_COMMANDS: Record<string, (args: string[]) => boolean> = {
  ls: () => true,
  head: () => true,
  tail: () => true,
  wc: () => true,
  echo: () => true,
  pwd: () => true,
  whoami: () => true,
  id: () => true,
  uname: () => true,
  which: () => true,
  type: () => true,
  du: () => true,
  df: () => true,
  stat: () => true,
  grep: () => true,
  // `date -s` sets the clock; `file -C` compiles a magic database to disk.
  date: (args) => !optionsInclude(args, "s", ["--set"]),
  file: (args) => !optionsInclude(args, "C", ["--compile"]),
  rg: isSafeRipgrep,
  git: isSafeGit,
  node: isVersionQuery,
  npm: isVersionQuery,
  pnpm: isVersionQuery,
  npx: isVersionQuery,
  tsc: isVersionQuery,
  eslint: isVersionQuery,
  prettier: isVersionQuery,
};

function isVersionQuery(args: string[]): boolean {
  return args.length === 1 && args[0] === "--version";
}

/** Whether any option before `--` is one of the short letters or long names. Long names also match unambiguous abbreviations. */
function optionsInclude(args: string[], short: string, long: string[]): boolean {
  for (const arg of args) {
    if (arg === "--") return false;
    if (arg.startsWith("--")) {
      const name = arg.split("=", 1)[0]!;
      if (name.length > 2 && long.some((option) => option.startsWith(name))) return true;
    } else if (arg.length > 1 && arg.startsWith("-") && [...short].some((letter) => arg.includes(letter))) {
      return true;
    }
  }
  return false;
}

// `--pre` runs a preprocessor for every file, `-z` runs decompression helpers
// and `--hostname-bin` runs a program to name the host.
function isSafeRipgrep(args: string[]): boolean {
  return !optionsInclude(args, "z", ["--pre", "--pre-glob", "--search-zip", "--hostname-bin"]);
}

const GIT_READ_SUBCOMMANDS = new Set(["status", "log", "diff", "show", "branch", "rev-parse", "ls-files"]);
// Options that run external diff/textconv helpers or write files.
// Repository configuration can still name helpers (`core.fsmonitor`,
// `diff.external`, textconv drivers); that residual risk is bounded by the
// shell sandbox, which runs every command including these.
const GIT_UNSAFE_OPTIONS = ["--ext-diff", "--output", "--output-directory"];
const GIT_BRANCH_LIST_OPTIONS = new Set([
  "-a", "--all", "-r", "--remotes", "-v", "-vv", "--verbose", "-l", "--list", "--show-current",
  "--no-color", "--color", "--no-column", "--column", "-i", "--ignore-case", "--omit-empty",
]);
const GIT_BRANCH_FILTER_OPTIONS = new Set(["--contains", "--no-contains", "--merged", "--no-merged", "--points-at", "--sort", "--format"]);

function isSafeGit(args: string[]): boolean {
  // Global options such as `-c` or `--git-dir` come before the subcommand and
  // can point Git at helpers, so only a bare subcommand qualifies.
  const [subcommand, ...rest] = args;
  if (!subcommand || !GIT_READ_SUBCOMMANDS.has(subcommand)) return false;
  if (optionsInclude(rest, "o", GIT_UNSAFE_OPTIONS)) return false;
  return subcommand !== "branch" || isGitBranchListing(rest);
}

/** `git branch` lists branches only with listing flags; names alone create, `-d`/`-m` change refs. */
function isGitBranchListing(args: string[]): boolean {
  let listing = false;
  let positional = false;
  for (let index = 0; index < args.length; index++) {
    const arg = args[index]!;
    const name = arg.split("=", 1)[0]!;
    if (GIT_BRANCH_LIST_OPTIONS.has(name) || /^--(?:no-)?abbrev(?:=\d+)?$/.test(arg)) {
      if (name === "-l" || name === "--list") listing = true;
      continue;
    }
    if (GIT_BRANCH_FILTER_OPTIONS.has(name)) {
      listing = true;
      if (!arg.includes("=") && name !== "--merged" && name !== "--no-merged" && name !== "--contains" &&
        name !== "--no-contains" && name !== "--points-at") index++;
      continue;
    }
    if (arg.startsWith("-")) return false;
    positional = true;
  }
  return !positional || listing;
}

function isSafeSegment(segment: string): boolean {
  const { tokens, redirects } = tokenizeShellSegment(segment);
  if (redirects.length > 0 || tokens.length === 0) return false;
  const [command, ...args] = tokens;
  const check = Object.hasOwn(SAFE_COMMANDS, command!) ? SAFE_COMMANDS[command!] : undefined;
  return check !== undefined && check(args);
}

// Lexical analysis is best-effort: it reasons about shell text, not a real
// sandbox. Home expansion is only used for matching and never executed.
const MAX_NESTING_DEPTH = 8;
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

// Wrappers run the command that follows their own options. Each entry lists
// the options a wrapper accepts so their values are not mistaken for the
// wrapped command (`nice -n 10 rm`). Unknown options make the parse ambiguous.
type WrapperSpec = {
  /** Short options without a value. */
  flags?: string;
  /** Short options that take a value, attached or as the next word. */
  valued?: string;
  /** Short options after which no command follows (`command -v`). */
  noCommand?: string;
  long?: string[];
  longValued?: string[];
  /** Long options whose value must be attached with `=`. */
  longOptional?: string[];
  longNoCommand?: string[];
  /** Positional words before the command, such as the timeout duration. */
  operands?: number;
  /** `NAME=value` words and a lone `-` before the command (env). */
  assignments?: boolean;
  /** Accepts `-N` as a numeric option (nice). */
  numeric?: boolean;
  /** Option whose value is split into words that start the command (env -S). */
  split?: { short: string; long: string };
};

const COMMAND_WRAPPERS = new Map<string, WrapperSpec>([
  ["builtin", {}],
  ["busybox", {}],
  ["command", { flags: "p", noCommand: "vV" }],
  ["env", {
    flags: "i0v",
    valued: "uCS",
    long: ["--ignore-environment", "--null", "--debug"],
    longValued: ["--unset", "--chdir", "--split-string"],
    longOptional: ["--ignore-signal", "--default-signal", "--block-signal"],
    longNoCommand: ["--help", "--version", "--list-signal-handling"],
    assignments: true,
    split: { short: "S", long: "--split-string" },
  }],
  ["exec", { flags: "cl", valued: "a" }],
  ["ionice", {
    flags: "t",
    valued: "cn",
    noCommand: "pPu",
    long: ["--ignore"],
    longValued: ["--class", "--classdata"],
    longNoCommand: ["--pid", "--pgid", "--uid", "--help", "--version"],
  }],
  ["nice", { valued: "n", longValued: ["--adjustment"], longNoCommand: ["--help", "--version"], numeric: true }],
  ["nohup", { longNoCommand: ["--help", "--version"] }],
  ["setsid", { flags: "cfw", long: ["--ctty", "--fork", "--wait"], longNoCommand: ["--help", "--version"] }],
  ["stdbuf", { valued: "ioe", longValued: ["--input", "--output", "--error"], longNoCommand: ["--help", "--version"] }],
  ["taskset", {
    flags: "ac",
    noCommand: "p",
    long: ["--all-tasks", "--cpu-list"],
    longNoCommand: ["--pid", "--help", "--version"],
    operands: 1,
  }],
  ["time", {
    flags: "apqv",
    valued: "fo",
    long: ["--append", "--portability", "--quiet", "--verbose"],
    longValued: ["--format", "--output"],
    longNoCommand: ["--help", "--version"],
  }],
  ["timeout", {
    flags: "v",
    valued: "sk",
    long: ["--preserve-status", "--foreground", "--verbose"],
    longValued: ["--signal", "--kill-after"],
    longNoCommand: ["--help", "--version"],
    operands: 1,
  }],
  ["watch", {
    flags: "bcCdegrtwx",
    valued: "nq",
    long: ["--beep", "--color", "--no-color", "--errexit", "--chgexit", "--no-title", "--no-wrap", "--exec", "--precise", "--no-rerun"],
    longValued: ["--interval", "--equexit"],
    longOptional: ["--differences"],
    longNoCommand: ["--help", "--version"],
  }],
]);

// Ambiguous wrapper options are analyzed by trying every later word as the
// command start; past this many candidates the command counts as dangerous.
const MAX_COMMAND_CANDIDATES = 64;

export class PermissionEngine {
  private readonly rules: PermissionRule[];
  private readonly fallback: PermissionDecision;
  private readonly env: NodeJS.ProcessEnv;

  constructor(rules: PermissionRule[] = [], fallback: PermissionDecision = "ask", env: NodeJS.ProcessEnv = process.env) {
    this.rules = rules;
    this.fallback = fallback;
    this.env = env;
  }

  evaluate(
    rule: PermissionRule,
    tool: string,
    context: unknown,
  ): PermissionDecision {
    return this.matchRule(rule, tool, context) ?? "ask";
  }

  private matchRule(rule: PermissionRule, tool: string, context: unknown): PermissionDecision | undefined {
    if (rule.tool !== "*" && rule.tool !== tool) return undefined;
    if (!rule.pattern) return rule.decision;
    const subject = permissionSubject(context);
    if (subject === undefined) return undefined;
    try {
      const pattern = new RegExp(rule.pattern);
      const matcher = tool === "bash" ? new RegExp(`^(?:${pattern.source})(?![\\s\\S])`) : pattern;
      return matcher.test(subject) ? rule.decision : undefined;
    } catch {
      return "ask";
    }
  }

  classifyBashCommand(command: string): "safe" | "ask" | "deny" {
    if (isDangerousBash(command, 0, this.env)) return "deny";
    const segments = simpleBashSegments(command);
    return segments?.every(isSafeSegment) ? "safe" : "ask";
  }

  defaultDecision(rules: PermissionRule[], tool: string): PermissionDecision {
    for (const rule of rules) {
      if (!rule.pattern && (rule.tool === tool || rule.tool === "*")) return rule.decision;
    }
    return this.fallback;
  }

  /** First matching rule for this tool, without the configured fallback. */
  private ruleDecision(tool: string, context: unknown): PermissionDecision | undefined {
    for (const rule of this.rules) {
      const decision = this.matchRule(rule, tool, context);
      if (decision !== undefined) return decision;
    }
    return undefined;
  }

  /**
   * Whether some call of this tool could need approval. False only when an unconditional allow or deny certainly answers every
   * call. A pattern can fail while it matches, and a rule without a known decision answers nothing: both can end in a question.
   */
  mayAsk(tool: string, allowByDefault = false): boolean {
    if (tool === "bash") return true;
    const rule = this.rules.find((item) => item.tool === "*" || item.tool === tool);
    const answer = rule ? !rule.pattern && rule.decision : allowByDefault && this.fallback === "ask" ? "allow" : this.fallback;
    return answer !== "allow" && answer !== "deny";
  }

  checkTool(tool: string, context?: unknown, allowByDefault = false): PermissionDecision {
    const fallback = allowByDefault && this.fallback === "ask" ? "allow" : this.fallback;
    if (tool !== "bash") return this.ruleDecision(tool, context) ?? fallback;

    const command = typeof context === "string" ? context :
      (context as { command?: unknown } | undefined)?.command;
    if (typeof command !== "string" || !command.trim()) return "ask";
    if (isDangerousBash(command, 0, this.env)) return "deny";

    const simple = simpleBashSegments(command);
    if (!simple) {
      // Redirects, substitutions, grouping and other complex syntax can write
      // or execute outside the visible words, so they always need approval.
      // A deny fallback still applies to segments that no rule covers.
      const decisions = splitShellSegments(command).map((segment) => this.ruleDecision("bash", segment.trim()));
      if (decisions.includes("deny")) return "deny";
      return this.fallback === "deny" && decisions.includes(undefined) ? "deny" : "ask";
    }

    let ask = false;
    for (const segment of simple) {
      const decision = this.ruleDecision("bash", segment);
      if (decision === "deny") return "deny";
      if (decision === "ask") { ask = true; continue; }
      if (decision === "allow") continue;
      // No explicit rule: the configured fallback decides. A deny fallback
      // is never relaxed by the classifier; otherwise harmless inspection
      // commands run without a prompt.
      if (fallback === "deny") return "deny";
      if (fallback === "allow" || isSafeSegment(segment)) continue;
      ask = true;
    }
    return ask ? "ask" : "allow";
  }
}

// Allow rules only authorize a list of simple commands. Expansions, redirects,
// comments, grouping and background jobs require approval.
function simpleBashSegments(command: string): string[] | undefined {
  const word = /(?:'[^']*'|"[^"`$\\]*(?:\\[^\n][^"`$\\]*)*"|\\[^\n]|[^\s'"`$\\;|&()<>{}#!*?\[\]~])+/y;
  const separator = /(?:&&|\|\||[;|\n])/y;
  const segments: string[] = [];
  let start = 0;
  let index = 0;
  let first = true;
  while (index < command.length) {
    if (command[index] === " " || command[index] === "\t") {
      index++;
      continue;
    }
    word.lastIndex = index;
    const token = word.exec(command);
    if (token) {
      if (first && (SHELL_KEYWORDS.has(token[0]) || isAssignment(token[0]))) return undefined;
      first = false;
      index = word.lastIndex;
      continue;
    }
    separator.lastIndex = index;
    if (first || !separator.test(command)) return undefined;
    segments.push(command.slice(start, index).trim());
    first = true;
    start = index = separator.lastIndex;
  }
  if (first) return undefined;
  segments.push(command.slice(start).trim());
  return segments;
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

function isDangerousBash(command: string, depth = 0, env: NodeJS.ProcessEnv = process.env): boolean {
  // A deeply nested command is not something we can justify as safe.
  if (depth > MAX_NESTING_DEPTH) return true;

  if (isForkbomb(command)) return true;

  // Command substitutions and backticks run their payload as a command, even
  // when the enclosing word is double-quoted.
  const substitutions: string[] = [];
  const segments = splitShellSegments(command, substitutions);
  for (const substitution of substitutions) {
    if (isDangerousBash(substitution, depth + 1, env)) return true;
  }

  for (const segment of segments) {
    if (isDangerousSegment(segment, depth, env)) return true;
  }
  return false;
}

function isDangerousSegment(segment: string, depth: number, env: NodeJS.ProcessEnv): boolean {
  const { tokens, redirects } = tokenizeShellSegment(segment);
  if (redirects.some((target) => DEVICE_TARGET.test(normalizeTargetPath(target, env)))) return true;
  return isDangerousInvocation(tokens, depth, env);
}

function isDangerousInvocation(tokens: string[], depth: number, env: NodeJS.ProcessEnv): boolean {
  if (depth > MAX_NESTING_DEPTH) return true;
  const candidates = resolveCommands(tokens);
  if (!candidates) return true;
  return candidates.some((candidate) => isDangerousCommand(candidate, depth, env));
}

function isDangerousCommand({ tokens, index }: CommandCandidate, depth: number, env: NodeJS.ProcessEnv): boolean {
  const command = commandBasename(tokens[index]!);
  const args = tokens.slice(index + 1);

  if (command === "chmod" || command === "chown") {
    const operands = args.filter((arg) => !arg.startsWith("-") || arg === "-");
    const broadChange = command === "chown" || /^(?:0?777|a[+=]rwx)$/.test(operands[0] ?? "") ||
      args.some((arg) => arg === "--recursive" || /^-[^-]*R/.test(arg));
    return broadChange && operands.slice(1).some((item) => isProtectedPath(item, env));
  }
  if (command === "rm") return isDangerousRm(args, env);
  if (command === "find") return isDangerousFind(args, depth, env);
  if (command === "xargs") return isDangerousXargs(args, depth, env);
  if (command === "dd") return args.some((arg) => arg.startsWith("of=") && normalizeTargetPath(arg.slice(3), env).startsWith("/dev/"));
  if (/^mkfs(?:\.|$)/.test(command)) return true;
  if (command === "eval") return isDangerousBash(args.join(" "), depth + 1, env);
  if (SHELL_NAMES.has(command)) return isDangerousShellScript(args, depth, env);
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

function isDangerousShellScript(args: string[], depth: number, env: NodeJS.ProcessEnv): boolean {
  for (let index = 0; index < args.length; index++) {
    const arg = args[index]!;
    if (!/^-[A-Za-z]*c[A-Za-z]*$/.test(arg)) continue;
    // The script is the first operand after -c: later options and "--" come before it.
    let next = index + 1;
    while (next < args.length && args[next]!.startsWith("-") && args[next] !== "-") {
      if (args[next++] === "--") break;
    }
    const script = args[next];
    if (script !== undefined && isDangerousBash(script, depth + 1, env)) return true;
  }
  return false;
}

function isDangerousRm(args: string[], env: NodeJS.ProcessEnv): boolean {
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
        if (arg.startsWith("--rec") && "--recursive".startsWith(arg)) recursive = true;
      } else if (/[rR]/.test(arg.slice(1))) {
        recursive = true;
      }
      continue;
    }
    targets.push(arg);
  }

  if (targets.length === 0) return false;
  if (recursive) return targets.some((target) => isProtectedPath(target, env));
  return targets.some((target) => normalizeTargetPath(target, env).startsWith("/") && isProtectedPath(target, env));
}

function isDangerousFind(args: string[], depth: number, env: NodeJS.ProcessEnv): boolean {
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

  const protectedSearch = startPaths.length === 0 || startPaths.some((target) =>
    target === "." || isProtectedPath(target, env),
  );

  for (let i = index; i < args.length; i++) {
    const predicate = args[i]!;
    if (protectedSearch && predicate === "-delete") return true;
    if (/^-(?:i?(?:name|path|wholename|regex|lname)|type|xtype|user|group|perm|size|printf|fprint|newer)$/.test(predicate)) {
      i++;
      continue;
    }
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
    i += execArgs.length + 1;
    const candidates = resolveCommands(execArgs);
    if (!candidates) return true;
    if (protectedSearch && candidates.some(({ tokens, index: start }) =>
      ["rm", "unlink", "shred"].includes(commandBasename(tokens[start]!)))) return true;
    if (isDangerousInvocation(execArgs, depth + 1, env)) return true;
  }
  return false;
}

function isDangerousXargs(args: string[], depth: number, env: NodeJS.ProcessEnv): boolean {
  let index = 0;
  for (; index < args.length; index++) {
    const option = args[index]!;
    if (option === "--") {
      index++;
      break;
    }
    if (!option.startsWith("-") || option === "-") break;
    if (/^(?:-[aEdILnPs]|--(?:arg-file|max-lines|max-args|max-procs|max-chars|delimiter|process-slot-var))$/.test(option)) {
      index++;
    }
  }
  const invocation = args.slice(index);
  const candidates = resolveCommands(invocation);
  if (!candidates) return true;
  for (const { tokens, index: start } of candidates) {
    if (commandBasename(tokens[start]!) !== "rm") continue;
    // xargs supplies targets at runtime, so recursive removal itself is risky.
    if (tokens.slice(start + 1).some((arg) => arg.startsWith("--rec") && "--recursive".startsWith(arg) ||
        /^-[^-]*[rR]/.test(arg))) return true;
  }
  return isDangerousInvocation(invocation, depth + 1, env);
}

function isProtectedPath(value: string, env: NodeJS.ProcessEnv = process.env): boolean {
  // shortcut: lexical checks cannot determine runtime paths, aliases or symlinks.
  const expanded = expandHomeReferences(value, env);
  if (/[$`*?{}\[\]]/.test(expanded) || expanded.startsWith("~")) return true;
  if (expanded.split("/").includes("..")) return true;
  const normalized = normalizeTargetPath(expanded, env);
  return normalized.startsWith("/") && !normalized.startsWith("/tmp/");
}

function normalizeTargetPath(value: string, env: NodeJS.ProcessEnv = process.env): string {
  const expanded = expandHomeReferences(value, env);
  if (!expanded) return "";
  let normalized = posix.normalize(expanded);
  if (normalized.length > 1) normalized = normalized.replace(/\/+$/, "");
  return normalized;
}

function expandHomeReferences(value: string, env: NodeJS.ProcessEnv = process.env): string {
  let result = value;
  const homeDir = normalizeAbsoluteHome(env.HOME?.trim() || homedir());
  const userName = env.USER || env.LOGNAME || currentUsername();
  if (result === "~" || result.startsWith("~/")) {
    result = homeDir + result.slice(1);
  } else if (result.startsWith("~")) {
    const match = /^~([A-Za-z0-9._-]+)(\/.*)?$/.exec(result);
    if (match) {
      const home = match[1] === "root" ? "/root" : `/home/${match[1]}`;
      result = home + (match[2] ?? "");
    } else {
      // Unknown tilde form: treat it as the current home.
      result = homeDir + result.slice(1);
    }
  }
  if (homeDir) {
    result = result.replace(/\x24\{HOME\}|\$HOME(?![A-Za-z0-9_])/g, homeDir);
  }
  if (userName) {
    result = result.replace(
      /\x24\{USER\}|\$USER(?![A-Za-z0-9_])|\x24\{LOGNAME\}|\$LOGNAME(?![A-Za-z0-9_])/g,
      userName,
    );
  }
  return result;
}

type CommandCandidate = { tokens: string[]; index: number };
type WrapperParse =
  | { kind: "command"; next: number }
  | { kind: "none" }
  | { kind: "ambiguous"; next: number }
  | { kind: "split"; words: string[]; next: number };

/**
 * Commands a token list can execute after assignments, keywords and wrappers.
 * Usually one candidate; ambiguous wrapper options yield every later start.
 * Returns undefined when the possibilities exceed the analysis budget.
 */
function resolveCommands(tokens: string[], budget = { left: MAX_COMMAND_CANDIDATES }): CommandCandidate[] | undefined {
  let words = tokens;
  let index = 0;
  while (index < words.length) {
    const token = words[index]!;
    const spec = COMMAND_WRAPPERS.get(commandBasename(token));
    if (spec) {
      const parsed = parseWrapper(words, index + 1, spec);
      if (parsed.kind === "none") return [];
      if (parsed.kind === "command") {
        index = parsed.next;
        continue;
      }
      if (--budget.left < 0) return undefined;
      if (parsed.kind === "split") {
        words = [...parsed.words, ...words.slice(parsed.next)];
        index = 0;
        continue;
      }
      const candidates: CommandCandidate[] = [];
      for (let start = parsed.next; start < words.length; start++) {
        if (--budget.left < 0) return undefined;
        const nested = resolveCommands(words.slice(start), budget);
        if (!nested) return undefined;
        candidates.push(...nested);
      }
      return candidates;
    }
    if (token === "" || isAssignment(token) || SHELL_KEYWORDS.has(token)) {
      index++;
      continue;
    }
    return [{ tokens: words, index }];
  }
  return [];
}

function parseWrapper(tokens: string[], start: number, spec: WrapperSpec): WrapperParse {
  let index = start;
  let operands = spec.operands ?? 0;
  let options = true;
  while (index < tokens.length) {
    const arg = tokens[index]!;
    if (options && arg === "--") {
      options = false;
      index++;
      continue;
    }
    if (options && arg.startsWith("--")) {
      const equals = arg.indexOf("=");
      const name = longOption(equals < 0 ? arg : arg.slice(0, equals), spec);
      if (!name) return { kind: "ambiguous", next: index + 1 };
      if (spec.longNoCommand?.includes(name)) return { kind: "none" };
      const valued = spec.longValued?.includes(name) ?? false;
      if (spec.split?.long === name) {
        const value = equals < 0 ? tokens[index + 1] : arg.slice(equals + 1);
        if (value === undefined) return { kind: "none" };
        return { kind: "split", words: tokenizeShellSegment(value).tokens, next: index + (equals < 0 ? 2 : 1) };
      }
      index += valued && equals < 0 ? 2 : 1;
      continue;
    }
    if (options && arg.length > 1 && arg.startsWith("-")) {
      if (spec.numeric && /^-\d+$/.test(arg)) {
        index++;
        continue;
      }
      let consumed = 1;
      for (let position = 1; position < arg.length; position++) {
        const letter = arg[position]!;
        if (spec.noCommand?.includes(letter)) return { kind: "none" };
        if (spec.flags?.includes(letter)) continue;
        if (!spec.valued?.includes(letter)) return { kind: "ambiguous", next: index + 1 };
        const attached = arg.slice(position + 1);
        if (spec.split?.short === letter) {
          const value = attached || tokens[index + 1];
          if (value === undefined) return { kind: "none" };
          return { kind: "split", words: tokenizeShellSegment(value).tokens, next: index + (attached ? 1 : 2) };
        }
        if (!attached) consumed = 2;
        break;
      }
      index += consumed;
      continue;
    }
    if (spec.assignments && (arg === "-" || isAssignment(arg))) {
      index++;
      continue;
    }
    if (operands > 0) {
      operands--;
      index++;
      continue;
    }
    return { kind: "command", next: index };
  }
  return { kind: "none" };
}

/** Resolves a long option, including unambiguous abbreviations as getopt does. */
function longOption(name: string, spec: WrapperSpec): string | undefined {
  const known = [
    ...(spec.long ?? []),
    ...(spec.longValued ?? []),
    ...(spec.longOptional ?? []),
    ...(spec.longNoCommand ?? []),
  ];
  if (known.includes(name)) return name;
  const matches = known.filter((option) => option.startsWith(name));
  return name.length > 2 && matches.length === 1 ? matches[0] : undefined;
}

function isAssignment(token: string): boolean {
  return /^[A-Za-z_][A-Za-z0-9_]*=/.test(token);
}

function commandBasename(token: string): string {
  const slash = token.lastIndexOf("/");
  return slash >= 0 ? token.slice(slash + 1) : token;
}

const DEVICE_TARGET = /^\/dev\/(?:sd|hd|vd|nvme|mmcblk|disk|dm-|md|loop|sr|fd|mapper)/;

function tokenizeShellSegment(segment: string): { tokens: string[]; redirects: string[] } {
  const tokens: string[] = [];
  const redirects: string[] = [];
  let redirect: ">" | "<" | undefined;
  let current = "";
  let started = false;
  let quote: "'" | '"' | null = null;
  const finishWord = (): void => {
    if (!started) return;
    if (redirect === ">") redirects.push(current);
    if (!redirect) tokens.push(current);
    redirect = undefined;
    current = "";
    started = false;
  };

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
          const next = segment[++index]!;
          if (next === "\n") continue;
          if (!['"', "\\", "$", "`"].includes(next)) current += "\\";
          current += next;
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
        const next = segment[++index]!;
        if (next === "\n") continue;
        current += next;
        started = true;
      }
      continue;
    }
    if (char === "#" && !started) break;
    if (char === "&" && segment[index + 1] === ">") {
      if (started) finishWord();
      continue;
    }
    if (char === ">" || char === "<") {
      if (/^[0-9]+$/.test(current) && !redirect) {
        current = "";
        started = false;
      }
      finishWord();
      redirect = char;
      if (segment[index + 1] === char || segment[index + 1] === "|" || segment[index + 1] === "&") index++;
      continue;
    }
    if (/[ \t]/.test(char)) {
      finishWord();
      continue;
    }
    current += char;
    started = true;
  }
  finishWord();
  return { tokens, redirects };
}

function splitShellSegments(command: string, substitutions: string[] = []): string[] {
  const segments: string[] = [];
  let current = "";
  let quote: "'" | '"' | null = null;
  let wordStart = true;

  for (let index = 0; index < command.length; index++) {
    const char = command[index]!;
    const next = command[index + 1];
    if (quote === "'") {
      current += char;
      if (char === "'") quote = null;
      continue;
    }
    if (char === "\\") {
      if (next !== "\n") current += command.slice(index, index + 2);
      if (next !== undefined) index++;
      if (next !== "\n") wordStart = false;
      continue;
    }
    if (char === "`" || (next === "(" && (char === "$" || (!quote && (char === "<" || char === ">"))))) {
      const substitution = char === "`" ? readBacktick(command, index) : readCommandSubstitution(command, index);
      if (substitution) {
        substitutions.push(substitution.content);
        current += command.slice(index, substitution.end);
        index = substitution.end - 1;
        wordStart = false;
        continue;
      }
    }
    if (quote === '"') {
      current += char;
      if (char === '"') quote = null;
      continue;
    }
    if (char === "'" || char === '"') {
      quote = char;
      current += char;
      wordStart = false;
      continue;
    }
    if (char === "#" && wordStart) {
      const end = command.indexOf("\n", index);
      if (end === -1) break;
      index = end - 1;
      continue;
    }
    if ((char === "&" && next === ">") || ((char === "|" || char === "&") && /[<>]$/.test(current))) {
      current += char;
      wordStart = true;
      continue;
    }
    if (";\n|&()".includes(char)) {
      if (current.trim()) segments.push(current);
      current = "";
      wordStart = true;
      continue;
    }
    current += char;
    wordStart = " \t<>".includes(char);
  }
  if (current.trim()) segments.push(current);
  return segments;
}

function readCommandSubstitution(
  input: string,
  start: number,
): { content: string; end: number } | undefined {
  // $(…) and the process substitutions <(…) and >(…).
  if (!["$", "<", ">"].includes(input[start] ?? "") || input[start + 1] !== "(") return undefined;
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

function isForkbomb(command: string): boolean {
  const unquoted = command.replace(/'[^']*'|"(?:\\.|[^"\\])*"|\\./g, " ");
  return /(?:^|[;\n&|])\s*([A-Za-z0-9_:.-]+)\s*\(\s*\)\s*\{\s*\1\s*\|\s*\1\s*&/.test(unquoted);
}
