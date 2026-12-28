// PENGUIN: provider endpoint policy. Every provider request carries the
// provider credentials, so the endpoint is checked once where a provider is
// constructed, before any key can be sent: HTTPS for remote hosts, plain HTTP
// only for loopback development servers, and never credentials in the URL.
// Provider requests also refuse redirects (fetch `redirect: "error"`), so an
// endpoint cannot bounce a key to another origin.
import { ConfigError } from "./provider.js";
import { isLoopbackHostname } from "../util/loopback.js";
import { isPrivateHostname } from "../util/privateHost.js";

export { isLoopbackHostname };

const VENDOR_KEYS = [["api.openai.com", "OPENAI_API_KEY"], ["api.deepseek.com", "DEEPSEEK_API_KEY"], ["api.anthropic.com", "ANTHROPIC_API_KEY"]] as const;

/** The vendor key variable that belongs to a first-party API host; undefined for gateways and local servers. */
export function vendorKeyName(baseUrl: string): typeof VENDOR_KEYS[number][1] | undefined {
  let host: string;
  try { host = new URL(baseUrl).hostname.replace(/\.$/, ""); } catch { return undefined; }
  return VENDOR_KEYS.find(([domain]) => host === domain)?.[1];
}

/**
 * Whether an endpoint can be assumed to answer several requests at once, as cloud APIs do. A model server on this computer or in
 * a private network (Tailscale names included) often has a single slot and keeps further requests without response headers until
 * they time out. Ollama, also known by its default port 11434, is the user's own server wherever it runs.
 */
export function takesConcurrentRequests(provider: string, baseUrl: string | undefined): boolean {
  if (provider === "ollama" || !baseUrl) return false;
  let url: URL;
  try { url = new URL(baseUrl); } catch { return false; }
  if (url.port === "11434") return false;
  return !isPrivateHostname(url.hostname) && !/\.ts\.net\.?$/i.test(url.hostname);
}

/** Throws a ConfigError unless `value` is an acceptable provider endpoint. */
export function assertProviderEndpoint(value: string): URL {
  let url: URL;
  try { url = new URL(value); }
  catch { throw new ConfigError("Enter a complete HTTP or HTTPS provider URL.", "model.baseUrl"); }
  if (url.protocol !== "https:" && url.protocol !== "http:") {
    throw new ConfigError(`Provider URLs must use HTTPS (got ${url.protocol.replace(/:$/, "")}).`, "model.baseUrl");
  }
  if (url.username || url.password) {
    throw new ConfigError("Provider URLs cannot contain a user name or password; use an API key setting instead.", "model.baseUrl");
  }
  if (url.protocol === "http:" && !isLoopbackHostname(url.hostname)) {
    throw new ConfigError(
      `Provider URL ${url.origin} uses plain HTTP. Use HTTPS, or HTTP only for a server on this computer (localhost, 127.0.0.1, [::1]).`,
      "model.baseUrl",
    );
  }
  return url;
}
