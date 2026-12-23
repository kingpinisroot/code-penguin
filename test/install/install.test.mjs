// PENGUIN: end-to-end installer test against an isolated HOME and prefix.
//
// The test never uses the real HOME, never publishes anything, and requires no
// network: install.sh packs the local checkout and installs with npm --offline.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { killableEnv } from "../fixtures/childProcess.mjs";

const HERE = dirname(fileURLToPath(import.meta.url));
const ROOT = dirname(dirname(HERE));
const INSTALL = join(ROOT, "install.sh");
const UNINSTALL = join(ROOT, "uninstall.sh");
const TIMEOUT = 120_000;

function childEnv(overrides) {
  const env = { ...process.env };
  for (const key of Object.keys(env)) {
    if (key.toLowerCase().startsWith("npm_config_")) delete env[key];
  }
  delete env.PENGUIN_PREFIX;
  delete env.PENGUIN_SKIP_BUILD;
  return { ...killableEnv(env), NO_UPDATE_NOTIFIER: "1", ...overrides };
}

function run(command, args, env) {
  return spawnSync(command, args, {
    cwd: ROOT,
    env,
    encoding: "utf8",
    timeout: TIMEOUT - 5_000,
  });
}

function ensureBuild() {
  if (existsSync(join(ROOT, "dist", "penguin.mjs"))) return;
  const built = spawnSync(process.execPath, ["build.js"], {
    cwd: ROOT,
    env: killableEnv(),
    encoding: "utf8",
    timeout: TIMEOUT - 5_000,
  });
  assert.equal(
    built.status,
    0,
    `node build.js failed\nstdout:\n${built.stdout}\nstderr:\n${built.stderr}`,
  );
}

test("installs, verifies and uninstalls Code Penguin in an isolated prefix", {
  timeout: TIMEOUT,
}, async (t) => {
  ensureBuild();

  const tmp = await mkdtemp(join(tmpdir(), "penguin-install-test-"));
  t.after(() => rm(tmp, { recursive: true, force: true }));

  const home = join(tmp, "home");
  const prefix = join(tmp, "prefix");
  await mkdir(home, { recursive: true });

  const env = childEnv({
    HOME: home,
    PENGUIN_PREFIX: prefix,
    PENGUIN_SKIP_BUILD: "1",
    TMPDIR: tmp,
  });

  const installed = run(INSTALL, [], env);
  assert.equal(
    installed.status,
    0,
    `install.sh failed\nstdout:\n${installed.stdout}\nstderr:\n${installed.stderr}`,
  );
  assert.match(installed.stdout, /installed successfully/i);

  const bin = join(prefix, "bin", "penguin");
  const aliasBin = join(prefix, "bin", "code-penguin");
  const desktopBin = join(prefix, "bin", "penguin-desktop");
  const pkgDir = join(prefix, "lib", "node_modules", "penguin-agent-harness");
  assert.ok(existsSync(bin), `expected installed binary at ${bin}`);
  assert.ok(existsSync(pkgDir), `expected installed package at ${pkgDir}`);
  assert.ok(existsSync(join(pkgDir, "package.json")));
  const aliasInstalled = existsSync(aliasBin);

  const version = run(bin, ["--version"], env);
  assert.equal(
    version.status,
    0,
    `penguin --version failed\nstdout:\n${version.stdout}\nstderr:\n${version.stderr}`,
  );
  assert.match(version.stdout, /penguin version \d+\.\d+\.\d+/);

  const help = run(bin, ["--help"], env);
  assert.equal(help.status, 0, `penguin --help failed: ${help.stderr}`);
  assert.match(help.stdout, /Code Penguin|penguin/i);
  assert.match(help.stdout, /Commands:/);
  assert.match(help.stdout, /doctor/);
  const desktopHelp = run(desktopBin, ["--help"], env);
  assert.equal(desktopHelp.status, 0, desktopHelp.stderr);
  assert.match(desktopHelp.stdout, /penguin-desktop/);

  // Unrelated files under the prefix must survive uninstall.
  const otherBin = join(prefix, "bin", "other-tool");
  const otherPkg = join(prefix, "lib", "node_modules", "other-package");
  await writeFile(otherBin, "#!/bin/sh\nexit 0\n");
  await mkdir(otherPkg, { recursive: true });
  await writeFile(join(otherPkg, "package.json"), '{"name":"other-package"}\n');

  const uninstalled = run(UNINSTALL, [], env);
  assert.equal(
    uninstalled.status,
    0,
    `uninstall.sh failed\nstdout:\n${uninstalled.stdout}\nstderr:\n${uninstalled.stderr}`,
  );
  assert.equal(existsSync(bin), false, "uninstall must remove the penguin binary");
  assert.equal(existsSync(desktopBin), false, "uninstall must remove the desktop launcher");
  assert.equal(existsSync(pkgDir), false, "uninstall must remove the package directory");
  if (aliasInstalled) {
    assert.equal(existsSync(aliasBin), false, "uninstall must remove the package's code-penguin alias");
  }
  assert.ok(existsSync(otherBin), "uninstall must not remove unrelated binaries");
  assert.ok(existsSync(otherPkg), "uninstall must not remove unrelated packages");
});

test("uninstall refuses an empty or root prefix", { timeout: 30_000 }, async (t) => {
  const tmp = await mkdtemp(join(tmpdir(), "penguin-uninstall-test-"));
  t.after(() => rm(tmp, { recursive: true, force: true }));
  await mkdir(join(tmp, "home"), { recursive: true });

  for (const prefix of ["/", ""]) {
    const refused = run(
      UNINSTALL,
      [],
      childEnv({ HOME: join(tmp, "home"), PENGUIN_PREFIX: prefix }),
    );
    assert.notEqual(
      refused.status,
      0,
      `uninstall.sh must refuse PENGUIN_PREFIX='${prefix}'`,
    );
    assert.match(refused.stderr, /error/i);
  }
});

test("install and uninstall reject parent-directory prefix segments", { timeout: 30_000 }, async (t) => {
  const tmp = await mkdtemp(join(tmpdir(), "penguin-prefix-test-"));
  t.after(() => rm(tmp, { recursive: true, force: true }));
  const home = join(tmp, "home");
  await mkdir(home, { recursive: true });
  const prefix = `${join(tmp, "safe")}/../escape`;

  for (const script of [INSTALL, UNINSTALL]) {
    const refused = run(
      script,
      [],
      childEnv({ HOME: home, PENGUIN_PREFIX: prefix }),
    );
    assert.notEqual(refused.status, 0, `${script} must reject a '..' prefix`);
    assert.match(refused.stderr, /must not contain '\.\.'/i);
  }
  assert.equal(existsSync(join(tmp, "escape")), false);
});
