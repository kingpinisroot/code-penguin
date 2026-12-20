// PENGUIN: MCP OAuth 2.1 client support (authorization code + PKCE).
//
// Flow (MCP authorization spec):
//   401 -> WWW-Authenticate resource_metadata -> protected resource metadata
//       -> authorization server metadata -> dynamic client registration
//       -> authorization code + PKCE -> token exchange -> refresh on expiry.
//
// GitHub offers no dynamic registration and its code exchange requires a client
// secret even with PKCE, so a configured GitHub client ID uses the device
// authorization grant (RFC 8628), which needs no secret.
//
// Everything here is transport-level and dependency-free. Tokens are handled by
// the caller (the desktop server) and stored by the Electron preference layer;
// this module never logs or persists a credential.

import { createHash, randomBytes } from "node:crypto";
import { VERSION } from "../version.js";
import { MCP_PROTOCOL_VERSION } from "./index.js";

export interface OAuthMetadata {
  authorizationEndpoint: string;
  tokenEndpoint: string;
  registrationEndpoint?: string;
  deviceAuthorizationEndpoint?: string;
  scopesSupported?: string[];
  codeChallengeMethodsSupported?: string[];
  authorizationServer: string;
}

export interface OAuthClient {
  clientId: string;
  clientSecret?: string;
}

export interface OAuthTokens {
  accessToken: string;
  refreshToken?: string;
  expiresAt?: number;
  tokenEndpoint: string;
  clientId: string;
  clientSecret?: string;
  scope?: string;
  /** MCP resource the token was issued for (RFC 8707). */
  resource?: string;
  authorizationServer?: string;
}

export interface DeviceAuthorization {
  deviceCode: string;
  userCode: string;
  verificationUri: string;
  expiresInMs: number;
  intervalMs: number;
}

/** An OAuth error response. The message never repeats server-provided text. */
export class OAuthError extends Error {
  constructor(public code: string, label: string) {
    super(ERROR_HINTS[code] ?? `${label} was refused (${code}).`);
  }
}

const ERROR_HINTS: Readonly<Record<string, string>> = Object.freeze({
  access_denied: "Authorization was declined.",
  expired_token: "The sign-in code expired. Start again.",
  device_flow_disabled: "Device flow is turned off for this OAuth app. Select “Enable Device Flow” in the app's settings, then try again.",
  incorrect_client_credentials: "The authorization server did not accept the OAuth client ID. Check it in the server settings.",
  invalid_client: "The authorization server did not accept the OAuth client ID. Check it in the server settings.",
});

const DEVICE_GRANT = "urn:ietf:params:oauth:grant-type:device_code";

export type FetchLike = typeof fetch;

const MAX_METADATA_BYTES = 1024 * 1024;
const REQUEST_TIMEOUT_MS = 20_000;

function boundedSignal(signal?: AbortSignal): AbortSignal {
  const timeout = AbortSignal.timeout(REQUEST_TIMEOUT_MS);
  return signal ? AbortSignal.any([signal, timeout]) : timeout;
}

function secureUrl(value: unknown, label: string): URL {
  if (typeof value !== "string" || !value) throw new Error(`${label} is missing.`);
  let url: URL;
  try { url = new URL(value); } catch { throw new Error(`${label} is not a valid URL.`); }
  if (url.username || url.password || url.search || url.hash) {
    throw new Error(`${label} must not contain credentials, a query or a fragment.`);
  }
  const loopback = ["localhost", "127.0.0.1", "[::1]"].includes(url.hostname);
  if (url.protocol !== "https:" && !(url.protocol === "http:" && loopback)) {
    throw new Error(`${label} must use HTTPS (HTTP is only allowed on loopback).`);
  }
  return url;
}

async function readJson(response: Response, label: string, body?: string): Promise<Record<string, unknown>> {
  const text = body ?? await response.text();
  if (text.length > MAX_METADATA_BYTES) throw new Error(`${label} returned too much data.`);
  if (!response.ok) throw new Error(`${label} failed (HTTP ${response.status}).`);
  let parsed: unknown;
  try { parsed = JSON.parse(text); } catch { throw new Error(`${label} returned invalid JSON.`); }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) throw new Error(`${label} returned an invalid object.`);
  return parsed as Record<string, unknown>;
}

async function getJson(fetchImpl: FetchLike, url: string, label: string, signal?: AbortSignal): Promise<Record<string, unknown>> {
  const response = await fetchImpl(url, { headers: { Accept: "application/json" }, redirect: "error", signal: boundedSignal(signal) });
  return readJson(response, label);
}

async function postJson(fetchImpl: FetchLike, url: string, body: unknown, label: string, signal?: AbortSignal): Promise<Record<string, unknown>> {
  const response = await fetchImpl(url, {
    method: "POST", headers: { Accept: "application/json", "Content-Type": "application/json" },
    body: JSON.stringify(body), redirect: "error", signal: boundedSignal(signal),
  });
  return readJson(response, label);
}

async function postForm(fetchImpl: FetchLike, url: string, body: URLSearchParams, label: string, signal?: AbortSignal): Promise<Record<string, unknown>> {
  const response = await fetchImpl(url, {
    method: "POST", headers: { Accept: "application/json", "Content-Type": "application/x-www-form-urlencoded" },
    body: body.toString(), redirect: "error", signal: boundedSignal(signal),
  });
  // RFC 6749 reports errors with HTTP 400; GitHub reports them with HTTP 200.
  const text = await response.text();
  let code: unknown;
  try { code = JSON.parse(text.length > MAX_METADATA_BYTES ? "" : text)?.error; } catch { /* readJson reports it */ }
  if (typeof code === "string" && /^[A-Za-z0-9_.-]{1,64}$/.test(code)) throw new OAuthError(code, label);
  return readJson(response, label, text);
}

/** Probe an MCP endpoint and read the OAuth protected-resource metadata location. */
export async function probeMcpAuthorization(fetchImpl: FetchLike, serverUrl: string,
  signal?: AbortSignal): Promise<{ resource: string; metadataUrl: string } | undefined> {
  const url = secureUrl(serverUrl, "The MCP server URL");
  const response = await fetchImpl(url.href, {
    method: "POST",
    headers: { Accept: "application/json, text/event-stream", "Content-Type": "application/json" },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize", params: {
      protocolVersion: MCP_PROTOCOL_VERSION, capabilities: {},
      clientInfo: { name: "code-penguin", version: VERSION },
    } }),
    redirect: "error",
    signal: boundedSignal(signal),
  }).catch((error: unknown) => {
    throw new Error(`Could not reach the MCP server: ${error instanceof Error ? error.message : String(error)}`);
  });
  await response.body?.cancel().catch(() => undefined);
  if (response.status === 200) return undefined;
  if (response.status !== 401) throw new Error(`The MCP server returned HTTP ${response.status} instead of 401 Unauthorized.`);
  const header = response.headers.get("www-authenticate") ?? "";
  const parameter = /(?:^|[,\s])resource_metadata\s*=\s*"([^"]+)"/i.exec(header)?.[1]
    ?? /(?:^|[,\s])resource_metadata\s*=\s*([^,\s]+)/i.exec(header)?.[1];
  const metadataUrl = parameter ? secureUrl(parameter, "The protected resource metadata URL").href
    : await wellKnownResourceMetadata(fetchImpl, url, signal);
  return { resource: url.href, metadataUrl };
}

/** RFC 9728 without a header: metadata for the endpoint's own path first, then for the whole origin. */
async function wellKnownResourceMetadata(fetchImpl: FetchLike, url: URL, signal?: AbortSignal): Promise<string> {
  const root = `${url.origin}/.well-known/oauth-protected-resource`;
  const path = url.pathname.replace(/\/+$/, "");
  if (!path) return root;
  try {
    const metadata = await getJson(fetchImpl, root + path, "The protected resource metadata", signal);
    if (Array.isArray(metadata.authorization_servers)) return root + path;
  } catch { signal?.throwIfAborted(); }
  return root;
}

/** Resolve protected-resource metadata to the authorization server metadata. */
export async function discoverOAuth(fetchImpl: FetchLike, metadataUrl: string,
  signal?: AbortSignal): Promise<OAuthMetadata> {
  const resourceMetadata = await getJson(fetchImpl, secureUrl(metadataUrl, "The resource metadata URL").href,
    "The protected resource metadata", signal);
  const servers = Array.isArray(resourceMetadata.authorization_servers) ? resourceMetadata.authorization_servers : [];
  const issuer = servers.find((entry): entry is string => typeof entry === "string" && Boolean(entry));
  if (!issuer) throw new Error("The MCP server did not advertise an authorization server.");
  const issuerUrl = secureUrl(issuer, "The authorization server");
  const suffix = issuerUrl.pathname.replace(/\/$/, "");
  const candidates = [
    `${issuerUrl.origin}/.well-known/oauth-authorization-server${suffix}`,
    `${issuerUrl.origin}/.well-known/openid-configuration${suffix}`,
    `${issuerUrl.origin}${suffix}/.well-known/openid-configuration`,
    `${issuerUrl.origin}/.well-known/openid-configuration`,
  ];
  let lastError: unknown;
  for (const candidate of [...new Set(candidates)]) {
    try {
      const metadata = await getJson(fetchImpl, candidate, "The authorization server metadata", signal);
      const authorizationEndpoint = secureUrl(metadata.authorization_endpoint, "The authorization endpoint").href;
      const tokenEndpoint = secureUrl(metadata.token_endpoint, "The token endpoint").href;
      return {
        authorizationEndpoint, tokenEndpoint,
        ...(typeof metadata.registration_endpoint === "string"
          ? { registrationEndpoint: secureUrl(metadata.registration_endpoint, "The registration endpoint").href } : {}),
        ...(typeof metadata.device_authorization_endpoint === "string"
          ? { deviceAuthorizationEndpoint: secureUrl(metadata.device_authorization_endpoint, "The device authorization endpoint").href } : {}),
        ...(Array.isArray(metadata.scopes_supported)
          ? { scopesSupported: metadata.scopes_supported.filter((scope): scope is string => typeof scope === "string") } : {}),
        ...(Array.isArray(metadata.code_challenge_methods_supported)
          ? { codeChallengeMethodsSupported: metadata.code_challenge_methods_supported.filter((method): method is string => typeof method === "string") } : {}),
        authorizationServer: issuerUrl.href,
      };
    } catch (error) { lastError = error; }
  }
  throw new Error(`Could not read the authorization server metadata: ${lastError instanceof Error ? lastError.message : String(lastError)}`);
}

export function createPkce(): { verifier: string; challenge: string } {
  const verifier = randomBytes(48).toString("base64url");
  return { verifier, challenge: createHash("sha256").update(verifier).digest("base64url") };
}

export function createState(): string {
  return randomBytes(24).toString("base64url");
}

/** github.com and GitHub Enterprise Cloud with data residency. */
function isGitHub(metadata: OAuthMetadata): boolean {
  const { hostname } = new URL(metadata.authorizationServer);
  return hostname === "github.com" || hostname.endsWith(".ghe.com");
}

/** What to do when the server has no client registration and no client ID is configured. */
export function clientRequiredMessage(metadata: OAuthMetadata): string {
  if (!isGitHub(metadata)) {
    return "This authorization server requires a pre-registered client. Enter its public OAuth client ID and scopes in the server settings.";
  }
  const { origin } = new URL(metadata.authorizationServer);
  return `GitHub requires a pre-registered client. Register an OAuth app at ${origin}/settings/applications/new with “Enable Device Flow” selected, ` +
    "then edit this server and enter the app's client ID and the scopes you need. No client secret is needed. You can use a personal access token instead.";
}

/** Whether a pre-registered client must use the device grant because the code exchange needs a secret. */
export function usesDeviceFlow(metadata: OAuthMetadata): boolean {
  return isGitHub(metadata) && Boolean(metadata.deviceAuthorizationEndpoint);
}

/** Ask for a device code and the user code to enter in the browser (RFC 8628). */
export async function startDeviceAuthorization(fetchImpl: FetchLike, metadata: OAuthMetadata,
  options: { clientId: string; scope?: string; resource: string; signal?: AbortSignal }): Promise<DeviceAuthorization> {
  const data = await postForm(fetchImpl, secureUrl(metadata.deviceAuthorizationEndpoint, "The device authorization endpoint").href,
    new URLSearchParams({ client_id: options.clientId, resource: options.resource, ...(options.scope ? { scope: options.scope } : {}) }),
    "Device authorization", options.signal);
  const { device_code: deviceCode, user_code: userCode, expires_in: expiresIn, interval } = data;
  if (typeof deviceCode !== "string" || !deviceCode || typeof userCode !== "string" || !userCode || userCode.length > 64) {
    throw new Error("The authorization server did not return a device code.");
  }
  return {
    deviceCode, userCode,
    verificationUri: secureUrl(data.verification_uri, "The verification address").href,
    expiresInMs: (typeof expiresIn === "number" && expiresIn > 0 ? expiresIn : 900) * 1000,
    intervalMs: (typeof interval === "number" && interval > 0 ? interval : 5) * 1000,
  };
}

/** Check a device authorization once. `pending` and `slow_down` mean ask again later; other errors throw. */
export async function pollDeviceAuthorization(fetchImpl: FetchLike, options: {
  metadata: OAuthMetadata; deviceCode: string; clientId: string; resource: string; scope?: string; signal?: AbortSignal;
}): Promise<OAuthTokens | "pending" | "slow_down"> {
  try {
    const data = await postForm(fetchImpl, options.metadata.tokenEndpoint, new URLSearchParams({
      grant_type: DEVICE_GRANT, device_code: options.deviceCode, client_id: options.clientId, resource: options.resource,
    }), "Device sign-in", options.signal);
    return tokensFrom(data, {
      tokenEndpoint: options.metadata.tokenEndpoint, clientId: options.clientId, scope: options.scope,
      resource: options.resource, authorizationServer: options.metadata.authorizationServer,
    });
  } catch (error) {
    if (error instanceof OAuthError && error.code === "authorization_pending") return "pending";
    if (error instanceof OAuthError && error.code === "slow_down") return "slow_down";
    throw error;
  }
}

/** Register a public client (PKCE, no secret) when the server supports it. */
export async function registerOAuthClient(fetchImpl: FetchLike, metadata: OAuthMetadata,
  options: { redirectUri: string; scope?: string; signal?: AbortSignal }): Promise<OAuthClient> {
  if (!metadata.registrationEndpoint) {
    throw new Error(clientRequiredMessage(metadata));
  }
  const data = await postJson(fetchImpl, metadata.registrationEndpoint, {
    client_name: "Code Penguin",
    redirect_uris: [options.redirectUri],
    grant_types: ["authorization_code", "refresh_token"],
    response_types: ["code"],
    token_endpoint_auth_method: "none",
    ...(options.scope ? { scope: options.scope } : {}),
  }, "Client registration", options.signal);
  const clientId = typeof data.client_id === "string" ? data.client_id.trim() : "";
  if (!clientId) throw new Error("The authorization server did not return a client ID.");
  return { clientId, ...(typeof data.client_secret === "string" && data.client_secret ? { clientSecret: data.client_secret } : {}) };
}

export function authorizationUrl(metadata: OAuthMetadata, options: {
  clientId: string; redirectUri: string; state: string; challenge: string; scope?: string; resource: string;
}): string {
  const url = new URL(metadata.authorizationEndpoint);
  const params: Record<string, string> = {
    response_type: "code", client_id: options.clientId, redirect_uri: options.redirectUri,
    state: options.state, code_challenge: options.challenge, code_challenge_method: "S256",
    resource: options.resource,
    ...(options.scope ? { scope: options.scope } : {}),
  };
  for (const [name, value] of Object.entries(params)) url.searchParams.set(name, value);
  return url.href;
}

function tokensFrom(data: Record<string, unknown>, base: {
  tokenEndpoint: string; clientId: string; clientSecret?: string; scope?: string; resource?: string; authorizationServer?: string;
  refreshToken?: string;
}): OAuthTokens {
  const accessToken = typeof data.access_token === "string" ? data.access_token : "";
  if (!accessToken) throw new Error("The authorization server did not return an access token.");
  const tokenType = typeof data.token_type === "string" ? data.token_type.toLowerCase() : "bearer";
  if (tokenType !== "bearer") throw new Error("The authorization server returned an unsupported token type.");
  const expiresIn = typeof data.expires_in === "number" && data.expires_in > 0 ? data.expires_in : undefined;
  return {
    accessToken,
    ...(typeof data.refresh_token === "string" && data.refresh_token ? { refreshToken: data.refresh_token }
      : base.refreshToken ? { refreshToken: base.refreshToken } : {}),
    ...(expiresIn ? { expiresAt: Date.now() + expiresIn * 1000 } : {}),
    tokenEndpoint: base.tokenEndpoint,
    clientId: base.clientId,
    ...(base.clientSecret ? { clientSecret: base.clientSecret } : {}),
    ...(typeof data.scope === "string" && data.scope ? { scope: data.scope }
      : base.scope ? { scope: base.scope } : {}),
    ...(base.resource ? { resource: base.resource } : {}),
    ...(base.authorizationServer ? { authorizationServer: base.authorizationServer } : {}),
  };
}

export async function exchangeOAuthCode(fetchImpl: FetchLike, options: {
  metadata: OAuthMetadata; code: string; verifier: string; client: OAuthClient;
  redirectUri: string; resource: string; scope?: string; signal?: AbortSignal;
}): Promise<OAuthTokens> {
  const body = new URLSearchParams({
    grant_type: "authorization_code", code: options.code, code_verifier: options.verifier,
    client_id: options.client.clientId, redirect_uri: options.redirectUri, resource: options.resource,
  });
  if (options.client.clientSecret) body.set("client_secret", options.client.clientSecret);
  const data = await postForm(fetchImpl, options.metadata.tokenEndpoint, body, "Token exchange", options.signal);
  return tokensFrom(data, {
    tokenEndpoint: options.metadata.tokenEndpoint, clientId: options.client.clientId,
    clientSecret: options.client.clientSecret, scope: options.scope, resource: options.resource,
    authorizationServer: options.metadata.authorizationServer,
  });
}

/** Refresh an expired token. Returns undefined when no refresh token exists. */
export async function refreshOAuthTokens(fetchImpl: FetchLike, tokens: OAuthTokens,
  signal?: AbortSignal): Promise<OAuthTokens | undefined> {
  if (!tokens.refreshToken) return undefined;
  const body = new URLSearchParams({
    grant_type: "refresh_token", refresh_token: tokens.refreshToken, client_id: tokens.clientId,
  });
  if (tokens.clientSecret) body.set("client_secret", tokens.clientSecret);
  if (tokens.resource) body.set("resource", tokens.resource);
  const data = await postForm(fetchImpl, tokens.tokenEndpoint, body, "Token refresh", signal);
  return tokensFrom(data, { ...tokens });
}

/** A usable access token, or undefined when it is expired and cannot be refreshed. */
export function validAccessToken(tokens: OAuthTokens | undefined, skewMs = 60_000): string | undefined {
  if (!tokens?.accessToken) return undefined;
  if (tokens.expiresAt !== undefined && Date.now() > tokens.expiresAt - skewMs) return undefined;
  return tokens.accessToken;
}
