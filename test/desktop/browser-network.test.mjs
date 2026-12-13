import { test } from "node:test";
import assert from "node:assert/strict";
import { addressKind, BrowserNetwork } from "../../src/desktop/browser-network.ts";

const options = {
  blockedOrigins: () => ["http://127.0.0.1:4321"],
  previewOrigin: () => "http://127.0.0.1:5555",
};

test("browser connections reject private, link-local, metadata and alternate loopback spellings", async () => {
  const net = new BrowserNetwork({ ...options, resolve: async () => ["127.0.0.1"] });
  for (const host of ["127.1", "127.0.0.2", "0x7f000001", "2130706433", "0177.0.0.1", "localhost.", "LOCALHOST",
    "0.0.0.0", "::", "::1", "::ffff:7f00:1", "::ffff:192.168.1.1", "10.1.1.1", "172.16.0.1", "172.31.0.1",
    "192.168.0.1", "169.254.169.254", "169.254.1.2", "100.100.100.200", "168.63.129.16", "fe80::a", "fc00::1",
    "fd00:ec2::254", "64:ff9b::a00:1", "ff02::1", "2002:7f00:1::", "metadata.google.internal"]) {
    await assert.rejects(net.connectAddress(host, 80), /blocked/, host);
  }
  assert.equal(addressKind("2606:4700:4700::1111"), "public");
  assert.equal(addressKind("8.8.8.8"), "public");
  assert.equal(await net.connectAddress("127.0.0.1", 5555), "127.0.0.1");
  await assert.rejects(net.connectAddress("alias.test", 5555));
  for (const url of ["http://alias.test:4321", "http://169.254.169.254", "http://[fd00:ec2::254]"]) {
    await assert.rejects(net.userNavigation(new URL(url), async () => true), /blocked/);
  }
});

test("browser pins the actual dial address, checks every new connection and scopes explicit consent", async () => {
  let records = ["8.8.8.8"];
  const net = new BrowserNetwork({ ...options, resolve: async () => records });
  assert.equal(await net.connectAddress("dev.test", 3000), "8.8.8.8");
  records = ["8.8.8.8", "10.0.0.2"];
  await assert.rejects(net.connectAddress("dev.test", 3000));
  records = ["10.0.0.2"];
  await assert.rejects(net.connectAddress("dev.test", 3000));
  const url = new URL("http://dev.test:3000");
  await assert.rejects(net.userNavigation(url, async () => false), /declined/);
  await assert.rejects(net.connectAddress("dev.test", 3000));
  await net.userNavigation(url, async target => target.address === "10.0.0.2");
  assert.equal(await net.connectAddress("dev.test", 3000), "10.0.0.2");
  for (const [host, port] of [["dev.test", 3001], ["other.test", 3000], ["10.0.0.2", 3000]]) {
    await assert.rejects(net.connectAddress(host, port));
  }
  records = ["10.0.0.3"];
  await assert.rejects(net.connectAddress("dev.test", 3000));
});

test("request checks include sockets and redirect destinations, and cannot authorize a rebound dial", async () => {
  let ip = "8.8.8.8";
  const net = new BrowserNetwork({ ...options, resolve: async () => [ip] });
  assert.equal(await net.allowsRequest(new URL("https://site.test/a")), true);
  ip = "169.254.169.254";
  await assert.rejects(net.connectAddress("site.test", 443), /blocked/);
  for (const scheme of ["http", "https", "ws", "wss"]) {
    assert.equal(await net.allowsRequest(new URL(scheme + "://site.test/b")), false);
  }
  assert.equal(await net.allowsRequest(new URL("http://[::1]:8080")), false);
  await net.userNavigation(new URL("http://[::1]:8080"), async () => true);
  assert.equal(await net.allowsRequest(new URL("ws://[::1]:8080")), true);
  assert.equal(await net.allowsRequest(new URL("ws://127.0.0.1:8080")), false);
});
