// Plugin installation from sources beyond a local folder: curated catalog
// entries, GitHub repositories and https Git URLs (cloned shallowly with a
// locked-down git), Claude Code marketplaces (`marketplace.json`), and plugins
// Claude Code already installed under `~/.claude/plugins`.
//
// Security invariants:
// - Remote sources are https only, without credentials, and never name
//   loopback, private, link-local or local-network hosts.
// - git runs without a shell, with hooks, symlinks, submodules, credential
//   helpers, prompts and non-https protocols disabled, and a hard timeout.
// - Marketplace and plugin paths stay inside their directory with no symbolic
//   links; every install still goes through PluginRegistry.install, which
//   validates the manifest and copies only regular files (no grants, disabled).
import { execFile } from "node:child_process";
import dns from "node:dns/promises";
import fs from "node:fs/promises";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { gitSettings } from "../sandbox/host-git.js";
import { readTextFile } from "../util/fsx.js";
import { findCatalogPlugin } from "./catalog.js";
import {
  PLUGIN_MANIFEST, PluginRegistryError, readPluginManifest, type InstalledPlugin, type PluginInstallOrigin, type PluginManifest, type PluginRegistry,
} from "./index.js";
import { CODEX_MANIFEST, isPortableManifest, PORTABLE_MANIFEST } from "./openai.js";

const MAX_MARKETPLACE_BYTES = 256 * 1024;
const MAX_CLAUDE_INDEX_BYTES = 1024 * 1024;
const MAX_CLAUDE_DISCOVERED = 256;
const MAX_MARKETPLACE_PLUGINS = 256;
const CLONE_TIMEOUT_MS = 60_000;
export const MARKETPLACE_FILES = Object.freeze([".claude-plugin/marketplace.json", ".agents/plugins/marketplace.json"]);
const CONTROL = /[\u0000-\u001f\u007f]/;
const GITHUB_OWNER = /^[A-Za-z0-9](?:[A-Za-z0-9-]{0,38})$/;
const GITHUB_REPO = /^[A-Za-z0-9._-]{1,100}$/;
const PLUGIN_NAME = /^[A-Za-z0-9][A-Za-z0-9._-]{0,99}$/;
const CATALOG_ID = /^[a-z0-9][a-z0-9-]{0,62}$/;

/** Where a plugin comes from, as parsed from user input or a catalog entry. */
export type PluginSource =
  | { kind: "catalog"; catalogId: string; ref?: string }
  | { kind: "github"; repo: string; ref?: string; sha?: string; pluginName?: string; path?: string }
  | { kind: "git"; url: string; ref?: string; sha?: string; pluginName?: string; path?: string }
  | { kind: "local"; path: string; pluginName?: string };

function bad(message: string): never { throw new PluginRegistryError(400, message); }
function notFound(message: string): never { throw new PluginRegistryError(404, message); }

function record(value: unknown): value is Record<string, unknown> {
  return Boolean(value && typeof value === "object" && !Array.isArray(value));
}

function text(value: unknown, max: number): string | undefined {
  if (typeof value !== "string") return undefined;
  const trimmed = value.trim();
  return trimmed && trimmed.length <= max && !CONTROL.test(trimmed) ? trimmed : undefined;
}

// ---------------------------------------------------------------------------
// Source parsing and validation

/** A branch or tag name: `[A-Za-z0-9._/-]{1,128}`, no leading `-`, no `..`. */
export function validateGitRef(value: unknown): string {
  if (typeof value !== "string" || !/^[A-Za-z0-9._/-]{1,128}$/.test(value) || value.startsWith("-") || value.includes("..") ||
      value.startsWith("/") || value.endsWith("/") || value.includes("//") || value.endsWith(".lock")) {
    bad("Git refs may use letters, digits, '.', '_', '/' and '-' (up to 128 characters) and cannot start with '-' or contain '..'.");
  }
  return value;
}

/** An abbreviated or full lowercase commit SHA. */
export function validateGitSha(value: unknown): string {
  if (typeof value !== "string" || !/^[0-9a-f]{7,40}$/.test(value)) bad("Commit SHAs must be 7 to 40 lowercase hexadecimal characters.");
  return value;
}

function ipv4Blocked(address: string): boolean {
  const parts = address.split(".").map(Number);
  if (parts.length !== 4 || parts.some((part) => !Number.isInteger(part) || part < 0 || part > 255)) return true;
  const [a, b, c] = parts;
  return a === 0 || a === 10 || a === 127 || a >= 224 ||
    (a === 100 && b >= 64 && b <= 127) || (a === 169 && b === 254) || (a === 172 && b >= 16 && b <= 31) ||
    (a === 192 && b === 168) || (a === 192 && b === 0 && (c === 0 || c === 2)) || (a === 198 && (b === 18 || b === 19)) ||
    (a === 198 && b === 51 && c === 100) || (a === 203 && b === 0 && c === 113);
}

function ipv6Words(address: string): number[] | undefined {
  let value = address.toLowerCase().replace(/^\[|\]$/g, "");
  const zone = value.indexOf("%");
  if (zone >= 0) value = value.slice(0, zone);
  const v4 = /(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(value);
  if (v4) {
    const [a, b, c, d] = v4.slice(1).map(Number);
    if ([a, b, c, d].some((part) => part > 255)) return undefined;
    value = `${value.slice(0, v4.index)}${((a << 8) | b).toString(16)}:${((c << 8) | d).toString(16)}`;
  }
  const halves = value.split("::");
  if (halves.length > 2) return undefined;
  const head = halves[0] ? halves[0].split(":") : [];
  const tail = halves.length === 2 && halves[1] ? halves[1].split(":") : [];
  const parts = halves.length === 2 ? [...head, ...Array(8 - head.length - tail.length).fill("0"), ...tail] : head;
  if (parts.length !== 8 || parts.some((part) => !/^[0-9a-f]{1,4}$/.test(part))) return undefined;
  return parts.map((part) => parseInt(part, 16));
}

function ipv6Blocked(address: string): boolean {
  const words = ipv6Words(address);
  if (!words) return true;
  const [first, second] = words;
  const embedded = () => ipv4Blocked(`${words[6] >> 8}.${words[6] & 255}.${words[7] >> 8}.${words[7] & 255}`);
  if (words.every((word) => word === 0)) return true; // ::
  if (words.slice(0, 7).every((word) => word === 0) && words[7] === 1) return true; // ::1
  if ((first & 0xfe00) === 0xfc00 || (first & 0xffc0) === 0xfe80 || (first & 0xffc0) === 0xfec0 || (first & 0xff00) === 0xff00) return true;
  if (first === 0x2002 || (first === 0x2001 && (second === 0x0db8 || second === 0))) return true;
  if (first === 0x0100 && second === 0 && words[2] === 0 && words[3] === 0) return true;
  // IPv4-mapped, IPv4-compatible, IPv4-translated and NAT64 addresses.
  if (words.slice(0, 4).every((word) => word === 0) && words[4] === 0xffff && words[5] === 0) return true;
  if (words.slice(0, 5).every((word) => word === 0) && (words[5] === 0xffff || words[5] === 0)) return embedded();
  if (first === 0x64 && second === 0xff9b && words[2] === 1) return true;
  if (first === 0x64 && second === 0xff9b) return embedded();
  return false;
}

/** Whether `hostname` (a URL hostname or a resolved address) is local, private or otherwise not a public host. */
export function isBlockedHost(hostname: string): boolean {
  const host = hostname.toLowerCase().replace(/\.$/, "");
  if (!host) return true;
  if (host.startsWith("[") || host.includes(":")) return ipv6Blocked(host);
  if (net.isIP(host) === 4) return ipv4Blocked(host);
  if (/^[\d.]+$/.test(host)) return true;
  if (host === "localhost" || host.endsWith(".localhost") || host.endsWith(".local") || host.endsWith(".internal") ||
      host.endsWith(".home.arpa") || host.endsWith(".lan") || !host.includes(".")) return true;
  return false;
}

/**
 * A normalized https Git URL. Rejects other schemes (file, ssh, git, http,
 * `ext::` transports), embedded credentials, option-like and control
 * characters, queries and fragments, and local or private hosts.
 */
export function validateGitUrl(value: unknown): string {
  if (typeof value !== "string") bad("Enter an https:// repository URL.");
  const raw = value.trim();
  if (!raw || raw.length > 2048 || CONTROL.test(raw) || /\s/.test(raw) || raw.startsWith("-") || raw.includes("::")) {
    bad("Plugin repositories must use a plain https:// URL.");
  }
  if (!/^https:\/\//i.test(raw)) bad("Plugin repositories must use an https:// URL.");
  let url: URL;
  try { url = new URL(raw); } catch { bad("Enter a valid https:// repository URL."); }
  if (url.protocol !== "https:") bad("Plugin repositories must use an https:// URL.");
  const authority = raw.slice("https://".length).split(/[/?#]/, 1)[0];
  if (url.username || url.password || authority.includes("@")) bad("Repository URLs cannot contain credentials.");
  if (url.search || url.hash) bad("Repository URLs cannot include a query or fragment.");
  if (isBlockedHost(url.hostname)) bad("Repository URLs must name a public host, not a local or private address.");
  return url.href;
}

function githubRepo(owner: string, repo: string): string {
  const name = repo.replace(/\.git$/i, "");
  if (!GITHUB_OWNER.test(owner) || !GITHUB_REPO.test(name) || name === "." || name === "..") bad("Enter a GitHub repository as owner/repo.");
  return `${owner}/${name}`;
}

/** A repository-relative POSIX path without `..`, absolute or empty segments. */
function subdirectory(value: unknown, label = "Plugin path"): string {
  if (typeof value !== "string") bad(`${label} must be a relative path.`);
  const raw = value.trim().replace(/^\.\/+/, "").replace(/\/+$/, "");
  if (raw === "" || raw === ".") return ".";
  if (raw.length > 512 || CONTROL.test(raw) || raw.includes("\\") || path.posix.isAbsolute(raw) ||
      raw.split("/").some((part) => !part || part === "." || part === "..")) {
    bad(`${label} must stay inside the repository: ${raw.slice(0, 100)}`);
  }
  return raw;
}

/**
 * Parse a plugin source: a catalog ID (`egm`), GitHub shorthand (`owner/repo`,
 * `owner/repo@ref`, `plugin@owner/repo[@ref]`), an https Git URL, or an
 * absolute local directory path.
 */
export function parsePluginSource(spec: unknown): PluginSource {
  if (typeof spec !== "string") bad("Enter a plugin source.");
  const value = spec.trim();
  if (!value || value.length > 4096 || CONTROL.test(value)) bad("Enter a plugin source.");
  if (value.startsWith("-")) bad("Plugin sources cannot start with '-'.");
  if (path.isAbsolute(value)) return { kind: "local", path: path.resolve(value) };
  if (/^[A-Za-z][A-Za-z0-9+.-]*:/.test(value) || value.includes("::")) {
    const url = validateGitUrl(value);
    const github = /^https:\/\/github\.com\/([^/]+)\/([^/]+?)(?:\.git)?\/?$/i.exec(url);
    return github ? { kind: "github", repo: githubRepo(github[1], github[2]) } : { kind: "git", url };
  }
  const shorthand = /^(?:([A-Za-z0-9][A-Za-z0-9._-]{0,99})@)?([^/@\s]+)\/([^/@\s]+)(?:@(.+))?$/.exec(value);
  if (shorthand) {
    const [, pluginName, owner, repo, ref] = shorthand;
    return { kind: "github", repo: githubRepo(owner, repo), ...(ref ? { ref: validateGitRef(ref) } : {}),
      ...(pluginName ? { pluginName } : {}) };
  }
  if (CATALOG_ID.test(value)) {
    if (!findCatalogPlugin(value)) notFound(`No catalog plugin is named ${value}.`);
    return { kind: "catalog", catalogId: value };
  }
  bad("Enter a catalog plugin, owner/repo, an https:// Git URL or an absolute folder path.");
}

/** Validate a source object received over the API (or returned by parsePluginSource). */
function normalizeSource(source: unknown): PluginSource {
  if (typeof source === "string") return parsePluginSource(source);
  if (!record(source) || typeof source.kind !== "string") bad("Enter a plugin source.");
  const ref = source.ref === undefined ? {} : { ref: validateGitRef(source.ref) };
  const sha = source.sha === undefined ? {} : { sha: validateGitSha(source.sha) };
  const sub = source.path === undefined || source.kind === "local" ? {} : { path: subdirectory(source.path) };
  const pluginName = source.pluginName === undefined ? {} : { pluginName: marketplacePluginName(source.pluginName) };
  switch (source.kind) {
    case "catalog":
      if (typeof source.catalogId !== "string" || !findCatalogPlugin(source.catalogId)) notFound("Catalog plugin not found.");
      return { kind: "catalog", catalogId: source.catalogId, ...ref };
    case "github": {
      const [owner, repo, extra] = typeof source.repo === "string" ? source.repo.split("/") : [];
      if (!owner || !repo || extra !== undefined) bad("Enter a GitHub repository as owner/repo.");
      return { kind: "github", repo: githubRepo(owner, repo), ...ref, ...sha, ...sub, ...pluginName };
    }
    case "git": return { kind: "git", url: validateGitUrl(source.url), ...ref, ...sha, ...sub, ...pluginName };
    case "local":
      if (typeof source.path !== "string" || !path.isAbsolute(source.path) || source.path.length > 4096 || CONTROL.test(source.path)) {
        bad("Choose an absolute plugin directory path.");
      }
      return { kind: "local", path: path.resolve(source.path), ...pluginName };
    default: bad("Unsupported plugin source.");
  }
}

function marketplacePluginName(value: unknown): string {
  if (typeof value !== "string" || !PLUGIN_NAME.test(value)) bad("Plugin names use letters, digits, '.', '_' and '-'.");
  return value;
}

function describeSource(source: PluginSource): string {
  switch (source.kind) {
    case "catalog": return source.catalogId;
    case "github": return `${source.repo}${source.ref ? `@${source.ref}` : ""}`;
    case "git": return source.url;
    case "local": return source.path;
  }
}

// ---------------------------------------------------------------------------
// git

/** Clone a repository into `destination`; used in tests instead of git. */
export type CloneImpl = (request: { url: string; ref?: string; sha?: string; destination: string; signal: AbortSignal }) =>
  Promise<void | { commit?: string }>;

export interface GitCloneOptions {
  ref?: string;
  sha?: string;
  signal?: AbortSignal;
  /** Overall limit for the clone (default 60 s). */
  timeoutMs?: number;
  cloneImpl?: CloneImpl;
  /** Parent folder for the temporary checkout (default: the OS temp folder). */
  tempRoot?: string;
}

export interface ClonedRepository {
  directory: string;
  commit?: string;
  /** Remove the temporary checkout. */
  cleanup(): Promise<void>;
}

const GIT_CONFIG = [
  "-c", `core.hooksPath=${os.devNull}`, "-c", "core.symlinks=false", "-c", "core.fsmonitor=false",
  "-c", "submodule.recurse=false", "-c", "protocol.allow=never", "-c", "protocol.https.allow=always",
  "-c", "protocol.file.allow=never", "-c", "protocol.ext.allow=never", "-c", "http.followRedirects=false",
  "-c", "credential.helper=", "-c", "core.askPass=true", "-c", "advice.detachedHead=false",
];
const PASSTHROUGH_ENV = ["HTTPS_PROXY", "https_proxy", "HTTP_PROXY", "http_proxy", "ALL_PROXY", "all_proxy", "NO_PROXY", "no_proxy",
  "SSL_CERT_FILE", "SSL_CERT_DIR", "GIT_SSL_CAINFO", "GIT_SSL_CAPATH", "SYSTEMROOT", "TMPDIR", "TEMP", "TMP"];

/** A minimal environment: no user or system git config, no prompts, https only. */
function gitEnv(home: string): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {
    HOME: home, XDG_CONFIG_HOME: home,
    GIT_TERMINAL_PROMPT: "0", GIT_ALLOW_PROTOCOL: "https", GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: os.devNull,
    GIT_ASKPASS: "true", SSH_ASKPASS: "true", GIT_LFS_SKIP_SMUDGE: "1", LC_ALL: "C",
  };
  for (const key of PASSTHROUGH_ENV) if (process.env[key]) env[key] = process.env[key];
  return env;
}

function gitError(error: { code?: string | number | null }, stderr: string, signal: AbortSignal): PluginRegistryError {
  if (error.code === "ENOENT") return new PluginRegistryError(503, "Git is required to install plugins from repositories.");
  if (signal.aborted) {
    return signal.reason instanceof PluginRegistryError ? signal.reason : new PluginRegistryError(400, "Plugin installation was cancelled.");
  }
    const detail = stderr.split("\n").map((line) => line.replace(/[\u0000-\u001f\u007f]/g, "").trim())
    .filter((line) => line && !line.startsWith("Cloning into")).at(-1)?.slice(0, 300);
  return new PluginRegistryError(502, `Could not clone the plugin repository${detail ? `: ${detail}` : "."}`);
}

function runGit(args: string[], cwd: string, base: NodeJS.ProcessEnv, signal: AbortSignal): Promise<string> {
  return new Promise((resolve, reject) => {
    const { executable, env: settings } = gitSettings();
    const env = { ...base, ...settings };
    execFile(executable, [...GIT_CONFIG, ...args], { cwd, env, signal, maxBuffer: 1024 * 1024, windowsHide: true, killSignal: "SIGKILL" },
      (error, stdout, stderr) => {
        if (error) reject(gitError(error, String(stderr ?? ""), signal));
        else resolve(String(stdout));
      });
  });
}

/** Refuse hosts that resolve to local or private addresses (best effort against DNS tricks). */
async function assertPublicHost(hostname: string): Promise<void> {
  if (net.isIP(hostname.replace(/^\[|\]$/g, ""))) return;
  let addresses: Array<{ address: string }>;
  try { addresses = await dns.lookup(hostname, { all: true, verbatim: true }); }
  catch { throw new PluginRegistryError(502, `Could not resolve ${hostname}.`); }
  if (!addresses.length || addresses.some(({ address }) => isBlockedHost(address))) {
    bad("Repository URLs must name a public host, not a local or private address.");
  }
}

/**
 * Shallow-clone an https repository into a new temporary folder. git runs
 * without a shell and with hooks, symlinks, submodules, credential helpers,
 * prompts and every protocol but https disabled. The caller must call
 * `cleanup()`; on failure the folder is removed before this rejects.
 */
export async function cloneGitRepo(url: string, options: GitCloneOptions = {}): Promise<ClonedRepository> {
  const safeUrl = validateGitUrl(url);
  const ref = options.ref === undefined ? undefined : validateGitRef(options.ref);
  const sha = options.sha === undefined ? undefined : validateGitSha(options.sha);
  if (options.signal?.aborted) bad("Plugin installation was cancelled.");
  const parent = await fs.mkdtemp(path.join(options.tempRoot ?? os.tmpdir(), "penguin-plugin-clone-"));
  const directory = path.join(parent, "repo");
  const cleanup = () => fs.rm(parent, { recursive: true, force: true });
  const controller = new AbortController();
  const timeoutMs = options.timeoutMs ?? CLONE_TIMEOUT_MS;
  const timer = setTimeout(() => controller.abort(new PluginRegistryError(504, `Cloning the plugin repository took longer than ${Math.round(timeoutMs / 1000)} seconds.`)), timeoutMs);
  const cancel = () => controller.abort(new PluginRegistryError(400, "Plugin installation was cancelled."));
  options.signal?.addEventListener("abort", cancel, { once: true });
  // The caller may have cancelled while the temporary folder was created.
  if (options.signal?.aborted) cancel();
  let succeeded = false;
  try {
    if (controller.signal.aborted) throw controller.signal.reason;
    let commit: string | undefined;
    if (options.cloneImpl) {
      const result = await options.cloneImpl({ url: safeUrl, ...(ref ? { ref } : {}), ...(sha ? { sha } : {}), destination: directory,
        signal: controller.signal });
      commit = result && typeof result.commit === "string" && /^[0-9a-f]{40}$/.test(result.commit) ? result.commit : undefined;
    } else {
      const hostname = new URL(safeUrl).hostname;
      await assertPublicHost(hostname);
      const env = gitEnv(parent);
      await runGit(["clone", "--depth", "1", "--single-branch", "--no-tags", ...(ref ? ["--branch", ref] : []), "--", safeUrl, directory],
        parent, env, controller.signal);
      const head = async () => (await runGit(["rev-parse", "HEAD"], directory, env, controller.signal)).trim();
      commit = await head();
      if (sha && !commit.startsWith(sha)) {
        if (sha.length !== 40) bad("The pinned commit is not the head of the branch; pin it with its full 40-character SHA.");
        // Re-verify DNS right before the secondary fetch against DNS rebinding TOCTOU.
        await assertPublicHost(hostname);
        await runGit(["fetch", "--depth", "1", "--no-tags", "origin", sha], directory, env, controller.signal);
        await runGit(["checkout", "--detach", "--quiet", sha], directory, env, controller.signal);
        commit = await head();
      }
      if (!/^[0-9a-f]{40}$/.test(commit)) commit = undefined;
    }
    if (controller.signal.aborted) throw controller.signal.reason;
    const info = await fs.lstat(directory).catch(() => undefined);
    if (!info?.isDirectory() || info.isSymbolicLink()) throw new PluginRegistryError(502, "The plugin repository could not be checked out.");
    if (sha && commit && !commit.startsWith(sha)) throw new PluginRegistryError(409, "The repository does not contain the pinned commit.");
    succeeded = true;
    return { directory, ...(commit ? { commit } : {}), cleanup };
  } catch (error) {
    if (controller.signal.aborted && !(error instanceof PluginRegistryError)) {
      throw controller.signal.reason instanceof PluginRegistryError ? controller.signal.reason : error;
    }
    throw error;
  } finally {
    clearTimeout(timer);
    options.signal?.removeEventListener("abort", cancel);
    if (!succeeded) await cleanup();
  }
}

// ---------------------------------------------------------------------------
// Directories and marketplaces

/** A real directory path for `absolute`, refusing symbolic links and anything but a folder. */
async function realDirectory(absolute: string, missingMessage: string): Promise<string> {
  const info = await fs.lstat(absolute).catch((error: NodeJS.ErrnoException) => {
    if (error.code === "ENOENT" || error.code === "ENOTDIR") return undefined;
    throw error;
  });
  if (!info) notFound(missingMessage);
  if (info.isSymbolicLink() || !info.isDirectory()) bad("Plugin sources must be regular folders, not symbolic links.");
  return fs.realpath(absolute);
}

/** `relative` inside `root` (a real path) as a real folder with no symbolic link on the way; undefined when missing. */
async function insideDirectory(root: string, relative: string): Promise<string | undefined> {
  if (relative === ".") return root;
  const absolute = path.join(root, ...relative.split("/"));
  const info = await fs.lstat(absolute).catch((error: NodeJS.ErrnoException) => {
    if (error.code === "ENOENT" || error.code === "ENOTDIR") return undefined;
    throw error;
  });
  if (!info) return undefined;
  if (info.isSymbolicLink() || !info.isDirectory() || await fs.realpath(absolute) !== absolute) {
    bad(`Plugin folders cannot be or pass through symbolic links: ${relative}`);
  }
  return absolute;
}

async function hasPluginManifest(directory: string): Promise<boolean> {
  for (const file of [PLUGIN_MANIFEST, ".claude-plugin/plugin.json", CODEX_MANIFEST]) {
    const info = await fs.lstat(path.join(directory, file)).catch(() => undefined);
    if (info) return true;
  }
  // Other tools use a root plugin.json too; only an Agent Plugins manifest counts.
  try {
    return isPortableManifest(JSON.parse(await readTextFile(path.join(directory, PORTABLE_MANIFEST),
      { strictPath: true, maxBytes: MAX_MARKETPLACE_BYTES })));
  } catch { return false; }
}

export type MarketplaceSource =
  | { kind: "local"; path: string }
  | { kind: "github"; repo: string; ref?: string; sha?: string; path?: string }
  | { kind: "git"; url: string; ref?: string; sha?: string; path?: string }
  | { kind: "unsupported"; type: string };

export interface MarketplacePlugin {
  name: string;
  description?: string;
  version?: string;
  category?: string;
  homepage?: string;
  author?: string;
  source: MarketplaceSource;
  /** Absolute folder of a local entry that exists. */
  directory?: string;
  /** Why this entry cannot be installed. */
  error?: string;
}

export interface Marketplace {
  name: string;
  displayName?: string;
  description?: string;
  owner?: string;
  /** Marketplace file, relative to the inspected folder. */
  file: string;
  plugins: MarketplacePlugin[];
  /** Entries that were skipped (invalid or duplicate names). */
  ignored: string[];
}

function remoteEntrySource(value: Record<string, unknown>): MarketplaceSource {
  const type = typeof value.source === "string" ? value.source : "";
  const pin = { ...(value.ref !== undefined ? { ref: validateGitRef(value.ref) } : {}),
    ...(value.sha !== undefined ? { sha: validateGitSha(value.sha) } : {}) };
  if (type === "github") {
    const [owner, repo, extra] = typeof value.repo === "string" ? value.repo.split("/") : [];
    if (!owner || !repo || extra !== undefined) bad("GitHub marketplace sources need repo: owner/repo.");
    return { kind: "github", repo: githubRepo(owner, repo), ...pin };
  }
  if (type === "url" || type === "git-subdir") {
    const sub = type === "git-subdir" ? { path: subdirectory(value.path, "git-subdir path") } : {};
    if (type === "git-subdir" && sub.path === ".") delete (sub as { path?: string }).path;
    const shorthand = typeof value.url === "string" && /^[^/:@\s]+\/[^/:@\s]+$/.test(value.url.trim()) ? value.url.trim().split("/") : undefined;
    if (shorthand) return { kind: "github", repo: githubRepo(shorthand[0], shorthand[1]), ...pin, ...sub };
    const url = validateGitUrl(value.url);
    const github = /^https:\/\/github\.com\/([^/]+)\/([^/]+?)(?:\.git)?\/?$/i.exec(url);
    return github ? { kind: "github", repo: githubRepo(github[1], github[2]), ...pin, ...sub } : { kind: "git", url, ...pin, ...sub };
  }
  return { kind: "unsupported", type: type.slice(0, 40) || "unknown" };
}

/** A marketplace-relative folder: a string, or OpenAI's `{ "source": "local", "path": "./x" }`. */
function localEntryPath(source: unknown): string | undefined {
  if (typeof source === "string") return source.trim();
  if (!record(source) || source.source !== "local") return undefined;
  if (typeof source.path !== "string") bad("Local marketplace sources need a path.");
  return source.path.trim();
}

/**
 * Read `.claude-plugin/marketplace.json` (or `.agents/plugins/marketplace.json`)
 * in `dir`: a regular, singly linked file of at most 256 KiB. Relative string
 * sources must name folders inside `dir` without `..` or symbolic links;
 * object sources (`github`, `url`, `git-subdir`) are validated but not fetched.
 * Returns undefined when `dir` has no marketplace file.
 */
export async function inspectMarketplaceDirectory(dir: string): Promise<Marketplace | undefined> {
  const root = await fs.realpath(dir);
  let file: string | undefined;
  let parsed: unknown;
  for (const relative of MARKETPLACE_FILES) {
    const absolute = path.join(root, ...relative.split("/"));
    const info = await fs.lstat(absolute).catch((error: NodeJS.ErrnoException) => {
      if (error.code === "ENOENT" || error.code === "ENOTDIR") return undefined;
      throw error;
    });
    if (!info) continue;
    if (info.isSymbolicLink() || !info.isFile() || info.nlink > 1 || info.size > MAX_MARKETPLACE_BYTES ||
        await fs.realpath(absolute) !== absolute) {
      bad(`${relative} must be a regular file no larger than 256 KiB.`);
    }
    try { parsed = JSON.parse(await readTextFile(absolute, { strictPath: true, maxBytes: MAX_MARKETPLACE_BYTES })); }
    catch (error) {
      if (error instanceof SyntaxError) bad(`${relative} must contain valid JSON.`);
      throw error;
    }
    file = relative;
    break;
  }
  if (!file) return undefined;
  if (!record(parsed) || !Array.isArray(parsed.plugins)) bad(`${file} must list its plugins.`);
  if (parsed.plugins.length > MAX_MARKETPLACE_PLUGINS) bad(`Marketplaces may list up to ${MAX_MARKETPLACE_PLUGINS} plugins.`);
  const metadata = record(parsed.metadata) ? parsed.metadata : {};
  let pluginRoot = ".";
  if (metadata.pluginRoot !== undefined) {
    try { pluginRoot = subdirectory(metadata.pluginRoot, "metadata.pluginRoot"); } catch { pluginRoot = "."; }
  }
  const owner = typeof parsed.owner === "string" ? text(parsed.owner, 200) : record(parsed.owner) ? text(parsed.owner.name, 200) : undefined;
  const description = text(parsed.description, 1000) ?? text(metadata.description, 1000);
  const displayName = record(parsed.interface) ? text(parsed.interface.displayName, 100) : undefined;
  const marketplace: Marketplace = { name: text(parsed.name, 100) ?? path.basename(root), ...(displayName ? { displayName } : {}), ...(description ? { description } : {}),
    ...(owner ? { owner } : {}), file, plugins: [], ignored: [] };
  for (const [index, item] of parsed.plugins.entries()) {
    const name = record(item) && typeof item.name === "string" && PLUGIN_NAME.test(item.name) ? item.name : undefined;
    if (!record(item) || !name || marketplace.plugins.some((plugin) => plugin.name === name)) {
      marketplace.ignored.push(name ? `${name} (duplicate)` : `plugins[${index}]`);
      continue;
    }
    const author = typeof item.author === "string" ? text(item.author, 200) : record(item.author) ? text(item.author.name, 200) : undefined;
    const homepage = text(item.homepage, 500);
    const entry: MarketplacePlugin = { name, source: { kind: "unsupported", type: "unknown" },
      ...(text(item.description, 1000) ? { description: text(item.description, 1000) } : {}),
      ...(text(item.version, 50) ? { version: text(item.version, 50) } : {}),
      ...(text(item.category, 50) ? { category: text(item.category, 50) } : {}),
      ...(homepage && /^https:\/\//i.test(homepage) ? { homepage } : {}),
      ...(author ? { author } : {}) };
    try {
      const raw = localEntryPath(item.source);
      if (raw !== undefined) {
        // "./x" is relative to the marketplace root; a bare "x" to metadata.pluginRoot.
        const relative = /^\.(?:\/|$)/.test(raw) || pluginRoot === "." ? subdirectory(raw, "Marketplace plugin source")
          : subdirectory(path.posix.join(pluginRoot, subdirectory(raw, "Marketplace plugin source")), "Marketplace plugin source");
        entry.source = { kind: "local", path: relative };
        const directory = await insideDirectory(root, relative);
        if (directory) entry.directory = directory;
        else entry.error = `Plugin folder not found: ${relative}`;
        if (record(item.policy) && item.policy.installation === "NOT_AVAILABLE") entry.error = "The marketplace marks this plugin as not available.";
      } else if (record(item.source)) {
        entry.source = remoteEntrySource(item.source);
        if (entry.source.kind === "unsupported") entry.error = `Marketplace source type ${entry.source.type} is not supported.`;
      } else {
        entry.error = "Marketplace entry has no source.";
      }
    } catch (error) {
      entry.error = error instanceof Error ? error.message : String(error);
    }
    marketplace.plugins.push(entry);
  }
  return marketplace;
}

// ---------------------------------------------------------------------------
// Inspection and installation

export interface PluginInstallerOptions {
  cloneImpl?: CloneImpl;
  signal?: AbortSignal;
  timeoutMs?: number;
  tempRoot?: string;
  /** Installed plugins, to mark entries that are already installed. */
  installed?: readonly InstalledPlugin[];
}

export interface InspectedPlugin {
  name: string;
  id?: string;
  displayName?: string;
  description?: string;
  version?: string;
  category?: string;
  /** Where the plugin itself lives. */
  source: MarketplaceSource["kind"];
  /** Remote entries are fetched only when installed. */
  remote: boolean;
  installable: boolean;
  error?: string;
  skillCount?: number;
  agentCount?: number;
  hookCount?: number;
  mcpCount?: number;
  hasIcon?: boolean;
  alreadyInstalled?: boolean;
  /** Undefined for native Penguin plugins. */
  format?: PluginManifest["format"];
  /** Permissions the plugin will ask for. */
  permissions?: string[];
  /** Parts of the plugin Penguin will not load. */
  ignored?: string[];
}

export interface PluginSourceInspection {
  kind: "plugin" | "marketplace";
  source: PluginSource;
  marketplace?: { name: string; displayName?: string; description?: string; owner?: string; pluginCount: number };
  plugins: InspectedPlugin[];
}

function manifestSummary(manifest: PluginManifest, installed?: readonly InstalledPlugin[]) {
  return {
    id: manifest.id,
    ...(manifest.displayName ? { displayName: manifest.displayName } : {}),
    ...(manifest.description ? { description: manifest.description } : {}),
    version: manifest.version,
    ...(manifest.format ? { format: manifest.format } : {}), permissions: manifest.permissions, ignored: manifest.ignored ?? [],
    skillCount: manifest.skills?.length ?? 0, agentCount: manifest.agents?.length ?? 0,
    hookCount: manifest.hooks?.length ?? 0, mcpCount: manifest.mcpServers?.length ?? 0,
    hasIcon: Boolean(manifest.iconPath),
    alreadyInstalled: Boolean(installed?.some((plugin) => plugin.id === manifest.id)),
  };
}

/** A repository source for a catalog entry. */
function catalogSource(catalogId: string, ref?: string): { source: PluginSource & { kind: "github" }; pluginName: string } {
  const entry = findCatalogPlugin(catalogId);
  if (!entry) notFound(`No catalog plugin is named ${catalogId}.`);
  const pinned = ref ?? entry.install.ref;
  return { source: { kind: "github", repo: entry.install.repo, ...(pinned ? { ref: validateGitRef(pinned) } : {}),
    ...(entry.install.path ? { path: entry.install.path } : {}) }, pluginName: entry.install.pluginName };
}

/** Open a source as a folder: local folders directly, repositories as temporary clones. */
async function openSource(source: Exclude<PluginSource, { kind: "catalog" }>, options: PluginInstallerOptions,
  cleanups: Array<() => Promise<void>>) {
  if (options.signal?.aborted) bad("Plugin installation was cancelled.");
  if (source.kind === "local") {
    if (!path.isAbsolute(source.path)) bad("Choose an absolute plugin directory path.");
    return { root: await realDirectory(source.path, "The selected plugin directory no longer exists."), commit: undefined };
  }
  const url = source.kind === "github" ? `https://github.com/${source.repo}.git` : source.url;
  const cloned = await cloneGitRepo(url, { ref: source.ref, sha: source.sha, signal: options.signal, timeoutMs: options.timeoutMs,
    cloneImpl: options.cloneImpl, tempRoot: options.tempRoot });
  cleanups.push(cloned.cleanup);
  return { root: await fs.realpath(cloned.directory), commit: cloned.commit };
}

async function withCleanup<T>(run: (cleanups: Array<() => Promise<void>>) => Promise<T>): Promise<T> {
  const cleanups: Array<() => Promise<void>> = [];
  try { return await run(cleanups); }
  finally { for (const cleanup of cleanups.reverse()) await cleanup().catch(() => undefined); }
}

/**
 * Describe what a source offers without installing it. Repositories are
 * cloned for the look; remote entries inside a marketplace are listed but
 * not fetched.
 */
export async function inspectPluginSource(input: string | PluginSource, options: PluginInstallerOptions = {}): Promise<PluginSourceInspection> {
  const parsed = normalizeSource(input);
  const { source, pluginName } = parsed.kind === "catalog" ? catalogSource(parsed.catalogId, parsed.ref)
    : { source: parsed, pluginName: parsed.pluginName };
  return withCleanup(async (cleanups) => {
    const { root } = await openSource(source, options, cleanups);
    if (options.signal?.aborted) bad("Plugin inspection was cancelled.");
    const sub = source.kind !== "local" && source.path ? source.path : ".";
    const directory = await insideDirectory(root, sub) ?? notFound(`The repository has no folder ${sub}.`);
    const marketplace = await inspectMarketplaceDirectory(directory);
    if (marketplace) {
      const plugins: InspectedPlugin[] = [];
      for (const entry of marketplace.plugins) {
        if (options.signal?.aborted) bad("Plugin inspection was cancelled.");
        if (pluginName && entry.name !== pluginName) continue;
        const base = { name: entry.name, ...(entry.description ? { description: entry.description } : {}),
          ...(entry.version ? { version: entry.version } : {}), ...(entry.category ? { category: entry.category } : {}),
          source: entry.source.kind, remote: entry.source.kind === "github" || entry.source.kind === "git" };
        if (entry.error) { plugins.push({ ...base, installable: false, error: entry.error }); continue; }
        if (!entry.directory) { plugins.push({ ...base, installable: base.remote }); continue; }
        try {
          const manifest = await readPluginManifest(entry.directory);
          plugins.push({ ...base, ...manifestSummary(manifest, options.installed), ...(entry.description ? { description: entry.description } : {}),
            installable: true });
        } catch (error) {
          plugins.push({ ...base, installable: false, error: error instanceof Error ? error.message : String(error) });
        }
      }
      return { kind: "marketplace", source: parsed, plugins,
        marketplace: { name: marketplace.name, ...(marketplace.displayName ? { displayName: marketplace.displayName } : {}), ...(marketplace.description ? { description: marketplace.description } : {}),
          ...(marketplace.owner ? { owner: marketplace.owner } : {}), pluginCount: marketplace.plugins.length } };
    }
    if (!await hasPluginManifest(directory)) bad("No plugin manifest or marketplace was found at this source.");
    const manifest = await readPluginManifest(directory);
    return { kind: "plugin", source: parsed, plugins: [{ name: manifest.name, ...manifestSummary(manifest, options.installed),
      source: source.kind === "local" ? "local" : source.kind, remote: false, installable: true }] };
  });
}

export interface PluginInstallRequest {
  /** A source string (see parsePluginSource) or a parsed source. */
  source?: string | PluginSource;
  catalogId?: string;
  /** Marketplace entry to install; optional when the marketplace lists one plugin. */
  pluginName?: string;
  ref?: string;
  sha?: string;
}

interface ResolvedPlugin { directory: string; origin: PluginInstallOrigin }

/** Find the plugin folder for `pluginName` inside an opened source folder, following one level of remote entries. */
async function resolvePlugin(source: Exclude<PluginSource, { kind: "catalog" }>, pluginName: string | undefined, depth: number,
  origin: PluginInstallOrigin, options: PluginInstallerOptions, cleanups: Array<() => Promise<void>>): Promise<ResolvedPlugin> {
  const { root, commit } = await openSource(source, options, cleanups);
  const here: PluginInstallOrigin = { ...origin, kind: source.kind,
    ...(source.kind === "github" ? { repo: source.repo } : source.kind === "git" ? { url: source.url } : {}),
    ...(source.kind !== "local" && source.ref ? { ref: source.ref } : {}),
    ...(source.kind !== "local" && source.sha ? { sha: source.sha } : {}),
    ...(commit ? { commit } : {}) };
  let directory = root;
  let base = ".";
  if (source.kind !== "local" && source.path && source.path !== ".") {
    const sub = await insideDirectory(root, source.path);
    if (sub) { directory = sub; base = source.path; }
    else if (!pluginName) notFound(`The repository has no folder ${source.path}.`);
  }
  const withPath = (relative: string) => {
    const joined = path.posix.normalize(path.posix.join(base, relative));
    return joined === "." ? {} : { path: joined };
  };
  const marketplace = await inspectMarketplaceDirectory(directory);
  const rootPlugin = await hasPluginManifest(directory);
  const installRoot = async (): Promise<ResolvedPlugin> => {
    if (pluginName) {
      const manifest = await readPluginManifest(directory);
      if (manifest.id !== pluginName && manifest.name !== pluginName) bad(`This source contains ${manifest.id}, not ${pluginName}.`);
    }
    return { directory, origin: { ...here, ...(pluginName ? { pluginName } : {}), ...withPath(".") } };
  };
  if (!marketplace) {
    if (!rootPlugin) bad("No plugin manifest or marketplace was found at this source.");
    return installRoot();
  }
  const names = marketplace.plugins.map(({ name }) => name);
  let entry: MarketplacePlugin | undefined;
  if (pluginName) {
    entry = marketplace.plugins.find(({ name }) => name === pluginName);
    if (!entry) {
      if (rootPlugin) return installRoot();
      notFound(`Marketplace ${marketplace.name} has no plugin named ${pluginName}. Available: ${names.join(", ") || "none"}.`);
    }
  } else if (marketplace.plugins.length === 1) entry = marketplace.plugins[0];
  else if (!marketplace.plugins.length && rootPlugin) return installRoot();
  else if (!marketplace.plugins.length) bad(`Marketplace ${marketplace.name} lists no plugins.`);
  else bad(`Marketplace ${marketplace.name} lists ${names.length} plugins; choose one: ${names.join(", ")}.`);
  const selected: PluginInstallOrigin = { ...here, marketplace: marketplace.name, pluginName: entry.name };
  if (entry.error) bad(entry.error);
  if (entry.source.kind === "local") {
    if (!entry.directory) notFound(`Plugin folder not found: ${entry.source.path}`);
    const relative = entry.source.path;
    return { directory: entry.directory, origin: { ...selected, ...withPath(relative) } };
  }
  if (entry.source.kind === "unsupported") bad(`Marketplace source type ${entry.source.type} is not supported.`);
  if (depth >= 1) bad("Marketplace entries that point to other repositories are followed only one level deep.");
  const nested: PluginInstallOrigin = { kind: entry.source.kind, ...(origin.source ? { source: origin.source } : {}),
    ...(origin.catalogId ? { catalogId: origin.catalogId } : {}), marketplace: marketplace.name };
  return resolvePlugin({ ...entry.source }, entry.name, depth + 1, nested, options, cleanups);
}

/**
 * Install a plugin from a catalog entry, repository, marketplace or local
 * folder through `registry.install` (disabled, without grants), recording
 * where it came from. Temporary clones are always removed.
 */
export async function installPluginFromSource(registry: PluginRegistry, request: PluginInstallRequest,
  options: PluginInstallerOptions = {}): Promise<InstalledPlugin> {
  if (!record(request)) bad("Choose a plugin to install.");
  const ref = request.ref === undefined || request.ref === "" ? undefined : validateGitRef(request.ref);
  const sha = request.sha === undefined || request.sha === "" ? undefined : validateGitSha(request.sha);
  let pluginName = request.pluginName === undefined || request.pluginName === "" ? undefined : marketplacePluginName(request.pluginName);
  let parsed: PluginSource;
  if (request.catalogId !== undefined) {
    if (typeof request.catalogId !== "string" || !CATALOG_ID.test(request.catalogId)) bad("Choose a catalog plugin.");
    parsed = { kind: "catalog", catalogId: request.catalogId };
  } else if (request.source !== undefined) parsed = normalizeSource(request.source);
  else bad("Choose a plugin source.");
  const label = typeof request.source === "string" ? request.source.trim() : describeSource(parsed);
  let source: Exclude<PluginSource, { kind: "catalog" }>;
  let catalogId: string | undefined;
  if (parsed.kind === "catalog") {
    const resolved = catalogSource(parsed.catalogId, ref ?? parsed.ref);
    source = resolved.source;
    pluginName ??= resolved.pluginName;
    catalogId = parsed.catalogId;
  } else {
    source = parsed;
    pluginName ??= parsed.pluginName;
  }
  if (source.kind !== "local") source = { ...source, ...(ref ? { ref } : {}), ...(sha ? { sha } : {}) };
  const origin: PluginInstallOrigin = { kind: source.kind, source: label.slice(0, 4096), ...(catalogId ? { catalogId } : {}) };
  return withCleanup(async (cleanups) => {
    const resolved = await resolvePlugin(source, pluginName, 0, origin, options, cleanups);
    if (options.signal?.aborted) bad("Plugin installation was cancelled.");
    return registry.install(resolved.directory, resolved.origin);
  });
}

// ---------------------------------------------------------------------------
// Claude Code installed plugins

export interface ClaudeInstalledPlugin {
  /** Unique key: `name@marketplace`, with `#n` for further installations of the same plugin. */
  key: string;
  id: string;
  name: string;
  displayName?: string;
  version: string;
  description?: string;
  scope?: string;
  marketplace?: string;
  installPath: string;
  hasIcon: boolean;
  iconPath?: string;
  skillCount: number;
  agentCount: number;
  hookCount: number;
  mcpCount: number;
  alreadyInstalled: boolean;
}

export interface ClaudeDiscoveryOptions {
  /** Claude Code home (default: `$PENGUIN_CLAUDE_HOME` or `~/.claude`). */
  claudeHome?: string;
  installed?: readonly InstalledPlugin[];
  env?: NodeJS.ProcessEnv;
}

export function claudeHomeDirectory(options: ClaudeDiscoveryOptions = {}): string {
  const env = options.env ?? process.env;
  const configured = options.claudeHome ?? (env.PENGUIN_CLAUDE_HOME?.trim() || undefined);
  return path.resolve(configured ?? path.join(os.homedir(), ".claude"));
}

/**
 * Plugins listed in Claude Code's `plugins/installed_plugins.json` (v1:
 * `{ "name@mkt": [...] }`, v2: `{ version: 2, plugins: { "name@mkt": [...] } }`).
 * Only installations whose folder exists as a regular directory (not a
 * symbolic link) with a valid manifest are returned.
 */
export async function discoverClaudeInstalledPlugins(options: ClaudeDiscoveryOptions = {}): Promise<ClaudeInstalledPlugin[]> {
  const pluginsDir = path.join(claudeHomeDirectory(options), "plugins");
  const dirInfo = await fs.lstat(pluginsDir).catch(() => undefined);
  if (!dirInfo?.isDirectory() || dirInfo.isSymbolicLink()) return [];
  let realPluginsDir: string;
  try { realPluginsDir = await fs.realpath(pluginsDir); } catch { return []; }
  const file = path.join(realPluginsDir, "installed_plugins.json");
  const info = await fs.lstat(file).catch(() => undefined);
  if (!info?.isFile() || info.isSymbolicLink() || info.nlink !== 1 || info.size > MAX_CLAUDE_INDEX_BYTES) return [];
  let parsed: unknown;
  try { parsed = JSON.parse(await readTextFile(file, { strictPath: true, maxBytes: MAX_CLAUDE_INDEX_BYTES })); }
  catch { return []; }
  if (!record(parsed)) return [];
  const index = record(parsed.plugins) ? parsed.plugins : parsed;
  const result: ClaudeInstalledPlugin[] = [];
  const seen = new Set<string>();
  for (const [pluginKey, value] of Object.entries(index).slice(0, 500)) {
    if (result.length >= MAX_CLAUDE_DISCOVERED) break;
    if (pluginKey === "version" || pluginKey.length > 200 || CONTROL.test(pluginKey)) continue;
    const installs = Array.isArray(value) ? value : record(value) ? [value] : [];
    const at = pluginKey.lastIndexOf("@");
    const marketplace = at > 0 ? text(pluginKey.slice(at + 1), 100) : undefined;
    for (const [position, install] of installs.slice(0, 16).entries()) {
      if (result.length >= MAX_CLAUDE_DISCOVERED) break;
      if (!record(install) || typeof install.installPath !== "string" || !path.isAbsolute(install.installPath) ||
          install.installPath.length > 4096 || CONTROL.test(install.installPath)) continue;
      const installPath = path.resolve(install.installPath);
      if (seen.has(installPath)) continue;
      const folder = await fs.lstat(installPath).catch(() => undefined);
      if (!folder?.isDirectory() || folder.isSymbolicLink()) continue;
      let manifest: PluginManifest;
      try { manifest = await readPluginManifest(installPath); } catch { continue; }
      seen.add(installPath);
      const scope = text(install.scope, 50);
      result.push({
        key: position === 0 ? pluginKey : `${pluginKey}#${position}`,
        id: manifest.id, name: manifest.name, ...(manifest.displayName ? { displayName: manifest.displayName } : {}),
        version: manifest.version, ...(manifest.description ? { description: manifest.description } : {}),
        ...(scope ? { scope } : {}), ...(marketplace ? { marketplace } : {}), installPath,
        hasIcon: Boolean(manifest.iconPath), ...(manifest.iconPath ? { iconPath: manifest.iconPath } : {}),
        skillCount: manifest.skills?.length ?? 0, agentCount: manifest.agents?.length ?? 0,
        hookCount: manifest.hooks?.length ?? 0, mcpCount: manifest.mcpServers?.length ?? 0,
        alreadyInstalled: Boolean(options.installed?.some((plugin) => plugin.id === manifest.id)),
      });
    }
  }
  return result;
}

/** The discovered Claude Code plugin with `key`, re-verified from disk. */
export async function findClaudeInstalledPlugin(key: unknown, options: ClaudeDiscoveryOptions = {}): Promise<ClaudeInstalledPlugin> {
  if (typeof key !== "string" || !key || key.length > 220 || CONTROL.test(key)) bad("Choose a Claude Code plugin.");
  const entry = (await discoverClaudeInstalledPlugins(options)).find((plugin) => plugin.key === key);
  if (!entry) notFound("That Claude Code plugin is no longer installed.");
  return entry;
}

/** Copy a plugin Claude Code installed into the registry (disabled, without grants). */
export async function installClaudeInstalledPlugin(registry: PluginRegistry, key: unknown,
  options: ClaudeDiscoveryOptions = {}): Promise<InstalledPlugin> {
  const entry = await findClaudeInstalledPlugin(key, options);
  return registry.install(entry.installPath, { kind: "claude-import", source: entry.installPath, claudeKey: entry.key,
    pluginName: entry.name, ...(entry.marketplace ? { marketplace: entry.marketplace } : {}) });
}
