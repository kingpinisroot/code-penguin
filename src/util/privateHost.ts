// PENGUIN: recognizes hosts on this computer or in a private network by name or address, without a DNS lookup.
import { isIP } from "node:net";
import { isLoopbackHostname } from "./loopback.js";

const PRIVATE_SUFFIX = /(^|\.)(localhost|local|internal|intranet|lan|home|corp|home\.arpa)$/i;

function privateIpv4(host: string) {
  const parts = host.split(".").map(Number);
  if (parts.length !== 4 || parts.some((part) => !Number.isInteger(part) || part < 0 || part > 255)) return false;
  const [a, b] = parts;
  return a === 0 || a === 10 || a === 127 || (a === 169 && b === 254) || (a === 172 && b >= 16 && b <= 31) ||
    (a === 192 && b === 168) || (a === 100 && b >= 64 && b <= 127) || a >= 224;
}

/** True for hostnames (as the URL parser prints them) that are not public. A public name may still lead to a private address. */
export function isPrivateHostname(hostname: string): boolean {
  const host = hostname.toLowerCase().replace(/\.$/, "");
  if (!host || isLoopbackHostname(host)) return true;
  const bare = host.startsWith("[") ? host.slice(1, -1) : host;
  const ip = isIP(bare);
  if (ip === 4) return privateIpv4(bare);
  if (ip === 6) {
    // Loopback, unspecified, unique-local, link-local and IPv4-mapped addresses.
    if (bare === "::" || bare === "::1" || /^f[cd]/i.test(bare) || /^fe[89ab]/i.test(bare)) return true;
    const mapped = /^::ffff:(.+)$/i.exec(bare);
    return Boolean(mapped);
  }
  // Single-label names (intranet hosts) and private suffixes.
  return !host.includes(".") || PRIVATE_SUFFIX.test(host);
}
