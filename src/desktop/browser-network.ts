// The isolated Chromium partition uses this loopback-only SOCKS5 transport.
// Resolve at CONNECT time and dial the checked literal. Chromium never gets a
// second DNS lookup, even for redirects, workers or WebSocket connections.
import { lookup } from "node:dns/promises";
import { BlockList, createConnection, createServer, isIP, type Socket } from "node:net";
import { networkInterfaces } from "node:os";

const development = new BlockList();
const reserved = new BlockList();
const globalV6 = new BlockList();
globalV6.addSubnet("2000::", 3, "ipv6");
for (const [network, bits] of [
  ["127.0.0.0", 8], ["10.0.0.0", 8], ["172.16.0.0", 12], ["192.168.0.0", 16],
] as const) development.addSubnet(network, bits);
development.addAddress("::1", "ipv6");
development.addSubnet("fc00::", 7, "ipv6");
for (const [network, bits] of [
  ["0.0.0.0", 8], ["100.64.0.0", 10], ["169.254.0.0", 16], ["192.0.0.0", 24],
  ["192.0.2.0", 24], ["192.88.99.0", 24], ["198.18.0.0", 15], ["198.51.100.0", 24],
  ["203.0.113.0", 24], ["224.0.0.0", 3], ["168.63.129.16", 32],
] as const) reserved.addSubnet(network, bits);
reserved.addAddress("fd00:ec2::254", "ipv6");
reserved.addSubnet("2001::", 23, "ipv6");
reserved.addSubnet("2001:db8::", 32, "ipv6");
reserved.addSubnet("2002::", 16, "ipv6");
reserved.addSubnet("3fff::", 20, "ipv6");

function canonical(address: string) {
  if (isIP(address) === 4) return address;
  if (isIP(address) !== 6 || address.includes("%")) throw new Error("Invalid network address.");
  const ip = new URL(`http://[${address}]/`).hostname.slice(1, -1);
  const mapped = /^::ffff:([a-f0-9]+):([a-f0-9]+)$/.exec(ip);
  if (!mapped) return ip;
  const high = parseInt(mapped[1], 16), low = parseInt(mapped[2], 16);
  return [high >> 8, high & 255, low >> 8, low & 255].join(".");
}

export function addressKind(input: string) {
  const ip = canonical(input);
  const family = isIP(ip) === 6 ? "ipv6" : "ipv4";
  if (reserved.check(ip, family)) return "blocked";
  if (development.check(ip, family)) return "development";
  // Only global unicast IPv6. Excludes link-local, NAT64, unspecified,
  // multicast and IPv4-compatible addresses.
  if (family === "ipv6" && !globalV6.check(ip, family)) return "blocked";
  if (Object.values(networkInterfaces()).some(entries => entries?.some(entry => entry.address === ip))) return "development";
  return "public";
}

type Resolve = (host: string) => Promise<string[]>;
type Access = "public" | "development" | "approved" | "blocked";
type Target = { host: string; port: number; address: string };
type NetworkOptions = {
  blockedOrigins: () => string[];
  previewOrigin: () => string | undefined;
  resolve?: Resolve;
};

export class BrowserNetwork {
  private readonly grants = new Map<string, string>();
  constructor(private readonly options: NetworkOptions) {}

  private async target(input: string, port: number): Promise<Target & { access: Access }> {
    if (!port || port > 65535 || !Number.isInteger(port) || !input || /[^a-zA-Z0-9._:-]/.test(input)) throw new Error("Invalid browser target.");
    const literal = isIP(input);
    const host = literal === 6 ? new URL(`http://[${input}]`).hostname.slice(1, -1)
      : new URL(`http://${input}/`).hostname.toLowerCase();
    if (input.includes(":") && literal !== 6) throw new Error("Invalid host.");
    const resolve = this.options.resolve ?? (async name => (await lookup(name, { all: true })).map(item => item.address));
    const addresses = isIP(host) ? [host] : await resolve(host);
    const ips = [...new Set(addresses.map(canonical))];
    if (!ips.length) throw new Error("No browser address found.");
    const address = ips.find(ip => ip === "127.0.0.1") ?? ips[0];
    const target = { host, port, address };
    const types = ips.map(addressKind);
    const key = JSON.stringify([host, port]);
    const pin = this.grants.get(key);
    const apiPort = this.options.blockedOrigins().some(origin => Number(new URL(origin).port) === port);
    if (types.includes("blocked") || (apiPort && types.includes("development")) ||
        types.some(kind => kind !== types[0]) || (pin && pin !== address)) return { ...target, access: "blocked" };
    if (host === "127.0.0.1" && this.options.previewOrigin() === `http://127.0.0.1:${port}`) {
      return { ...target, access: "public" };
    }
    return { ...target, access: pin ? "approved" : types[0] };
  }

  // Check logical requests too, including those using existing connections.
  // The transport repeats enforcement independently, with its own dial IP.
  async allowsRequest(url: URL) {
    if (url.protocol === "data:" || url.protocol === "blob:") return true;
    const port = Number(url.port || (url.protocol === "https:" || url.protocol === "wss:" ? 443 : 80));
    const { access } = await this.target(url.hostname.replace(/^\[|\]$/g, ""), port);
    return access === "approved" || access === "public";
  }

  /** Only the trusted address bar calls this, never a page or agent tool. */
  async userNavigation(url: URL, confirm: (target: Target) => Promise<boolean>) {
    const target = await this.target(url.hostname.replace(/^\[|\]$/g, ""), Number(url.port || (url.protocol === "https:" ? 443 : 80)));
    if (target.access === "blocked") throw new Error("This network address is blocked.");
    if (target.access !== "development") return;
    if (!await confirm(target)) throw new Error("Local development access declined.");
    this.grants.set(JSON.stringify([target.host, target.port]), target.address);
  }

  async connectAddress(host: string, port: number) {
    const target = await this.target(host, port);
    if (!["approved", "public"].includes(target.access)) throw new Error("Private network access blocked.");
    return target.address;
  }
}

// Minimal SOCKS5 CONNECT only. Never accept UDP, BIND, or a fallback to DIRECT.
function serve(client: Socket, network: BrowserNetwork) {
  let buffer = Buffer.alloc(0);
  let greeted = false;
  let upstream: Socket | undefined;
  const close = () => { client.destroy(); upstream?.destroy(); };
  const refuse = () => { if (!client.destroyed) client.end(Buffer.from([5, 2, 0, 1, 0, 0, 0, 0, 0, 0])); };
  client.setTimeout(15_000, close);
  client.on("error", close).on("close", close);
  client.on("data", function handshake(chunk: Buffer) {
    if (buffer.length + chunk.length > 1024) return close();
    buffer = Buffer.concat([buffer, chunk]);
    if (!greeted) {
      if (buffer.length < 2 || buffer.length < 2 + buffer[1]) return;
      if (buffer[0] !== 5 || !buffer.subarray(2, 2 + buffer[1]).includes(0)) return close();
      buffer = buffer.subarray(2 + buffer[1]);
      client.write(Buffer.from([5, 0]));
      greeted = true;
    }
    if (buffer.length < 5) return;
    const type = buffer[3];
    if (buffer[0] !== 5 || buffer[1] !== 1 || buffer[2] !== 0 || ![1, 3, 4].includes(type)) return close();
    const end = type === 1 ? 8 : type === 4 ? 20 : 5 + buffer[4];
    if (buffer.length < end + 2) return;
    if (buffer.length !== end + 2) return close();
    const host = type === 1 ? buffer.subarray(4, end).join(".") : type === 3 ? buffer.toString("utf8", 5, end)
      : Array.from({ length: 8 }, (_, i) => buffer.readUInt16BE(4 + i * 2).toString(16)).join(":");
    const port = buffer.readUInt16BE(end);
    client.pause();
    client.off("data", handshake);
    void network.connectAddress(host, port).then(address => {
      if (client.destroyed) return;
      const remote = upstream = createConnection({ host: address, port });
      remote.once("error", refuse);
      remote.once("connect", () => {
        client.setTimeout(0);
        remote.off("error", refuse).on("error", close).on("close", () => client.end());
        client.write(Buffer.from([5, 0, 0, 1, 0, 0, 0, 0, 0, 0]));
        client.pipe(remote).pipe(client);
      });
    }).catch(refuse);
  });
}

export async function browserProxy(options: NetworkOptions) {
  const network = new BrowserNetwork(options);
  const sockets = new Set<Socket>();
  const server = createServer(client => {
    sockets.add(client);
    client.once("close", () => sockets.delete(client));
    serve(client, network);
  });
  server.maxConnections = 256;
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => { server.off("error", reject); resolve(); });
  });
  const bound = server.address();
  if (!bound || typeof bound === "string") throw new Error("Browser proxy unavailable.");
  return {
    network,
    port: bound.port,
    close() { server.close(); for (const socket of sockets) socket.destroy(); },
  };
}
