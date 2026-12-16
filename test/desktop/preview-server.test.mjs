import assert from "node:assert/strict";
import { link, mkdir, mkdtemp, realpath, rm, symlink, writeFile } from "node:fs/promises";
import { request as httpRequest } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";

import { PREVIEW_LIMITS, PreviewError, WorkspacePreview } from "../../src/desktop/preview-server.ts";

async function fixture(t) {
  const base = await realpath(await mkdtemp(join(tmpdir(), "penguin-preview-")));
  t.after(() => rm(base, { recursive: true, force: true }));
  const root = join(base, "workspace");
  await mkdir(join(root, "site", "nested"), { recursive: true });
  await mkdir(join(root, "empty"), { recursive: true });
  await mkdir(join(root, ".git"), { recursive: true });
  await writeFile(join(root, "index.html"), "<h1>Home</h1>");
  await writeFile(join(root, "app.js"), "console.log(1)");
  await writeFile(join(root, "site", "index.html"), "<a href='nested/page.html'>x</a>");
  await writeFile(join(root, "site", "nested", "page.html"), "<p>page</p>");
  await writeFile(join(root, "secret.txt"), "denied");
  await writeFile(join(root, ".env"), "TOKEN=1");
  await writeFile(join(root, ".git", "config"), "[core]");
  await writeFile(join(base, "outside.txt"), "outside");
  await symlink(join(base, "outside.txt"), join(root, "escape.txt"));
  await symlink(join(root, "app.js"), join(root, "alias.js"));
  await link(join(root, "secret.txt"), join(root, "hardlink.txt"));
  const scope = { workspace: root, isDenied: (file) => file.endsWith("secret.txt") };
  const preview = new WorkspacePreview();
  t.after(() => preview.stop());
  return { base, root, scope, preview };
}

/** Raw HTTP so the Host header and method are exactly what a client sends. */
function raw(url, { method = "GET", host } = {}) {
  const target = new URL(url);
  return new Promise((resolve, reject) => {
    const request = httpRequest({ host: target.hostname, port: target.port, path: target.pathname + target.search, method,
      headers: host ? { host } : {} }, (response) => {
      const chunks = [];
      response.on("data", (chunk) => chunks.push(chunk));
      response.on("end", () => resolve({ status: response.statusCode, headers: response.headers, body: Buffer.concat(chunks).toString() }));
    });
    request.on("error", reject);
    request.end();
  });
}

test("the preview serves workspace files read-only on loopback with safe headers", async (t) => {
  const { scope, preview, root } = await fixture(t);
  assert.deepEqual(preview.status(), { running: false });
  const url = await preview.urlFor(scope, "index.html");
  const origin = new URL(url).origin;
  assert.match(origin, /^http:\/\/127\.0\.0\.1:\d+$/);
  assert.deepEqual(preview.status(), { running: true, origin, workspace: root });
  const page = await raw(url);
  assert.equal(page.status, 200);
  assert.equal(page.body, "<h1>Home</h1>");
  assert.equal(page.headers["content-type"], "text/html; charset=utf-8");
  assert.equal(page.headers["x-content-type-options"], "nosniff");
  assert.equal(page.headers["cache-control"], "no-store");
  assert.equal(page.headers["cross-origin-resource-policy"], "same-origin");
  assert.equal(page.headers["access-control-allow-origin"], undefined);
  // Preview scripts keep HTTPS network access but cannot reach plain-HTTP
  // origins such as the desktop API or other loopback services, and no other
  // page may frame them.
  const csp = Object.fromEntries(page.headers["content-security-policy"].split("; ").map((directive) => {
    const [name, ...sources] = directive.split(" ");
    return [name, sources];
  }));
  for (const name of ["default-src", "script-src", "style-src", "img-src", "font-src", "media-src", "connect-src", "frame-src", "worker-src", "form-action"]) {
    assert.ok(csp[name], name);
    assert.ok(!csp[name].some((source) => source === "http:" || source === "ws:" || source === "*" || source.startsWith("http://")), name);
  }
  assert.deepEqual(csp["frame-ancestors"], ["'none'"]);
  assert.deepEqual(csp["object-src"], ["'none'"]);
  assert.ok(csp["script-src"].includes("'self'") && csp["connect-src"].includes("'self'"));
  assert.equal(page.headers["x-frame-options"], "DENY");
  // Error responses carry the same policy.
  const missing = await raw(url.replace("index.html", "missing.html"));
  assert.equal(missing.status, 404);
  assert.equal(missing.headers["content-security-policy"], page.headers["content-security-policy"]);
  const head = await raw(url, { method: "HEAD" });
  assert.equal(head.status, 200);
  assert.equal(head.body, "");
  assert.equal(head.headers["content-length"], String("<h1>Home</h1>".length));
  const script = await raw(url.replace("index.html", "app.js"));
  assert.equal(script.headers["content-type"], "text/javascript; charset=utf-8");
  // A symlink that stays inside the workspace is served as its target.
  assert.equal((await raw(url.replace("index.html", "alias.js"))).body, "console.log(1)");

  for (const method of ["POST", "PUT", "DELETE", "PATCH", "OPTIONS"]) {
    const refused = await raw(url, { method });
    assert.equal(refused.status, 405, method);
    assert.equal(refused.headers.allow, "GET, HEAD");
  }
  // DNS rebinding: any other Host is refused.
  assert.equal((await raw(url, { host: `localhost:${new URL(url).port}` })).status, 421);
  assert.equal((await raw(url, { host: "evil.example" })).status, 421);
});

test("folders are never listed; index.html is served and slashes are normalized", async (t) => {
  const { scope, preview } = await fixture(t);
  const folder = await preview.urlFor(scope, "site");
  assert.match(folder, /\/site\/$/);
  assert.equal((await raw(folder)).body, "<a href='nested/page.html'>x</a>");
  const noSlash = await raw(folder.slice(0, -1));
  assert.equal(noSlash.status, 308);
  assert.match(noSlash.headers.location, /\/site\/$/);
  assert.equal((await raw(new URL("nested/page.html", folder).href)).body, "<p>page</p>");
  const root = await preview.urlFor(scope, ".");
  assert.equal((await raw(root)).body, "<h1>Home</h1>");
  // A folder without index.html is a 404, not a listing.
  await assert.rejects(preview.urlFor(scope, "empty"), (error) => error instanceof PreviewError && /without index\.html/.test(error.message));
  const listing = await raw(new URL("empty/", root).href);
  assert.equal(listing.status, 404);
  assert.doesNotMatch(listing.body, /index|empty/);
  assert.equal((await raw(new URL("site/nested/", root).href)).status, 404);
});

test("path escapes, symlinks out, hidden, denied and hard-linked files are refused", async (t) => {
  const { scope, preview } = await fixture(t);
  const root = await preview.urlFor(scope, "index.html").then((url) => url.slice(0, url.lastIndexOf("/") + 1));
  const token = new URL(root).pathname;
  for (const path of ["../outside.txt", "%2e%2e/outside.txt", "site/%2e%2e/%2e%2e/outside.txt", "..%2foutside.txt", "site%2findex.html",
    "escape.txt", ".env", ".git/config", "secret.txt", "hardlink.txt", "missing.html", "%00", "site/..%5c..%5coutside.txt"]) {
    const response = await raw(`${root}${path}`);
    assert.equal(response.status, 404, path);
    assert.doesNotMatch(response.body, /outside|TOKEN|denied|\[core\]/, path);
  }
  // Without the secret prefix nothing is served, including the app's API paths.
  const wrong = `${token.slice(0, -2)}${token.at(-2) === "A" ? "B" : "A"}/index.html`;
  for (const path of ["/index.html", "/api/bootstrap", "/", wrong]) {
    assert.equal((await raw(new URL(path, root).href)).status, 404, path);
  }
  for (const [path, pattern] of [["../outside.txt", /outside the workspace/], ["escape.txt", /outside the workspace/],
    [".env", /Hidden/], ["secret.txt", /protected/], ["missing.html", /does not exist/], ["/etc/passwd", /relative/]]) {
    await assert.rejects(preview.urlFor(scope, path), (error) => error instanceof PreviewError && pattern.test(error.message), path);
  }
});

test("stopping the preview closes the server; restarts and workspace switches rotate the URL", async (t) => {
  const { scope, preview, base } = await fixture(t);
  const first = await preview.urlFor(scope, "index.html");
  // Hold a keep-alive connection open; stop must still finish.
  const held = new Promise((resolve) => {
    const request = httpRequest(first, { agent: false, headers: { connection: "keep-alive" } }, (response) => { response.resume(); response.on("end", resolve); });
    request.end();
  });
  await held;
  await preview.stop();
  await preview.stop(); // idempotent
  assert.deepEqual(preview.status(), { running: false });
  await assert.rejects(raw(first), (error) => error.code === "ECONNREFUSED");

  const second = await preview.urlFor(scope, "index.html");
  assert.notEqual(new URL(second).pathname, new URL(first).pathname);
  assert.equal((await raw(new URL(new URL(first).pathname, second).href)).status, 404);

  const other = join(base, "other");
  await mkdir(other);
  await writeFile(join(other, "index.html"), "<h1>Other</h1>");
  const switched = await preview.urlFor({ workspace: other, isDenied: () => false }, "index.html");
  assert.equal(new URL(switched).origin, new URL(second).origin);
  assert.equal((await raw(second)).status, 404);
  assert.equal((await raw(switched)).body, "<h1>Other</h1>");
});

test("preview streams sparse files within byte and slot budgets and releases both after disconnect", { timeout: 15000 }, async t => {
  const { root, preview, scope } = await fixture(t);
  const { truncate } = await import("node:fs/promises");
  const { setTimeout: delay } = await import("node:timers/promises");
  const { fileMaxBytes, maxInFlightBytes, maxRequests, chunkBytes } = PREVIEW_LIMITS;
  const file = join(root, "large.bin");
  await writeFile(file, "");
  await truncate(file, fileMaxBytes);
  const url = await preview.urlFor(scope, "large.bin");
  const small = url.replace("large.bin", "app.js");
  const head = await raw(url, { method: "HEAD" });
  assert.equal(Number(head.headers["content-length"]), fileMaxBytes);
  assert.equal(head.body, "");
  // Leave the reader paused after headers, so TCP backpressure keeps the
  // stream alive. Allocating a full per-request buffer would break this check.
  const allocate = Buffer.alloc;
  let largest = 0;
  t.mock.method(Buffer, "alloc", (n, ...args) => { largest = Math.max(largest, n); return allocate(n, ...args); });
  const hold = () => new Promise((resolve, reject) => {
    const req = httpRequest(url, { agent: false }, res => { res.pause(); resolve(res); });
    req.on("error", reject);
    req.end();
  });
  async function release(responses) {
    for (const res of responses) res.destroy();
    for (let i = 0; i < 100; i++) {
      if (!preview.active && !preview.reserved) return;
      await delay(10);
    }
    assert.fail("preview resources were not released after disconnect");
  }
  const large = await Promise.all(Array.from({ length: maxInFlightBytes / fileMaxBytes }, hold));
  assert.ok(large.every(res => res.statusCode === 200));
  assert.equal(preview.reserved, maxInFlightBytes);
  const busy = await raw(small);
  assert.equal(busy.status, 503);
  assert.equal(busy.headers.connection, "close");
  assert.equal((await raw(small, { method: "HEAD" })).status, 200);
  await release(large);
  await truncate(file, maxInFlightBytes / maxRequests);
  const active = await Promise.all(Array.from({ length: maxRequests }, hold));
  assert.ok(active.every(res => res.statusCode === 200));
  assert.equal((await raw(small, { method: "HEAD" })).status, 503);
  await release(active);
  assert.ok(largest <= chunkBytes, "no full-size preview allocation");
  assert.equal((await raw(small)).body, "console.log(1)");
  await truncate(file, fileMaxBytes + 1);
  assert.equal((await raw(url)).status, 413);
  assert.equal((await raw(url, { method: "HEAD" })).status, 413);
});

test("preview refuses symlink aliases of hidden files", async t => {
  const { root, preview, scope } = await fixture(t);
  await symlink(join(root, ".env"), join(root, "visible.txt"));
  const home = await preview.urlFor(scope, "index.html");
  assert.equal((await raw(home.replace("index.html", "visible.txt"))).status, 404);
});
