// PENGUIN: provider endpoint policy. Every provider request carries the
// provider credentials, so the endpoint is checked once where a provider is
// constructed, before any key can be sent: HTTPS for remote hosts, plain HTTP
// only for loopback development servers, and never credentials in the URL.
// Provider requests also refuse redirects (fetch `redirect: "error"`), so an
// endpoint cannot bounce a key to another origin.
import { ConfigError } from "./provider.js";
import { isLoopbackHostname } from "../util/loopback.js";

export { isLoopbackHostname };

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
