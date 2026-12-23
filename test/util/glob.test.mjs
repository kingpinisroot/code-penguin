import test from "node:test";
import assert from "node:assert/strict";
import path from "node:path";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { fileURLToPath, pathToFileURL } from "node:url";

import { compileGlob, matchesGlob, matchesAnyGlob } from "../../src/util/glob.ts";
import { killableEnv } from "../fixtures/childProcess.mjs";

const execFileAsync = promisify(execFile);
const root = path.dirname(fileURLToPath(import.meta.url));
const globModule = pathToFileURL(path.resolve(root, "../../src/util/glob.ts")).href;

test("glob matching keeps the documented semantics", () => {
  const cases = [
    ["*.ts", "src/deep/a.ts", true],
    ["*.ts", "a.tsx", false],
    ["src/**/*.ts", "src/a.ts", true],
    ["src/**/*.ts", "src/x/y/a.ts", true],
    ["src/**/*.ts", "lib/a.ts", false],
    ["src/*", "src/a", true],
    ["src/*", "src/a/b", false],
    ["docs/**", "docs/a/b.md", true],
    ["docs/**", "docs", false],
    ["build/", "build/out.js", true],
    ["build/", "x/build", true],
    ["/dist", "dist/a", true],
    ["/dist", "x/dist/a", false],
    ["node_modules", "a/node_modules/b.js", true],
    ["*.{ts,tsx}", "a.tsx", true],
    ["{src,lib}/**/*.js", "lib/x/y.js", true],
    ["x/{a,b/c}/y", "x/b/c/y", true],
    ["{a,{b,c}}.txt", "c.txt", true],
    ["a{,b}c", "ac", true],
    ["[abc].txt", "b.txt", true],
    ["[abc].txt", "d.txt", false],
    ["[!a]*.md", "b.md", true],
    ["[!a]*.md", "ab.md", false],
    ["[a-c]?.ts", "b2.ts", true],
    ["?.ts", "q.ts", true],
    ["?.ts", "qq.ts", false],
    ["**/test/**", "a/test/b", true],
    ["a/**/b", "a/b", true],
    ["a/**/b", "a/x/y/b", true],
    [".env*", "a/.env.local", true],
  ];
  for (const [pattern, file, expected] of cases) {
    assert.equal(matchesGlob(file, pattern), expected, `${pattern} vs ${file}`);
  }
  assert.equal(matchesAnyGlob("./src/a.ts", ["*.md", "src/**"]), true);
  assert.throws(() => compileGlob("{a,b"), /Unbalanced braces/);
  assert.throws(() => compileGlob("[z-a]"), /Invalid character range/);
  assert.throws(() => compileGlob("x".repeat(513)), /under 512 characters/);
  assert.throws(() => compileGlob(""), /non-empty/);
});

test("full-path globs match the whole relative path only", () => {
  const glob = compileGlob("**/*.ts", { full: true });
  assert.equal(glob.test("a.ts"), true);
  assert.equal(glob.test("src/x/a.ts"), true);
  assert.equal(compileGlob("*.ts", { full: true }).test("src/a.ts"), false);
  assert.equal(compileGlob("src", { full: true }).test("src/a.ts"), false);
});

test("brace expansion is bounded", () => {
  // 2^8 = 256 alternatives exceeds the limit; 2^6 = 64 is fine.
  assert.throws(() => compileGlob("{a,b}".repeat(8)), /more than 128 alternatives/);
  assert.equal(compileGlob("{a,b}".repeat(6)).test("abaaba"), true);
  assert.throws(() => compileGlob(`{${"{a,b},".repeat(70)}c}`), /more than 128 alternatives/);
  // Nested groups multiply as well.
  assert.throws(() => compileGlob("{{a,b,c,d},{e,f,g,h}}".repeat(3)), /more than 128 alternatives/);
});

test("adversarial patterns and long paths finish quickly in a killable process", async () => {
  // Each case backtracked catastrophically with the former regular expression
  // compiler. The child is killed if it does not finish within the timeout.
  const worker = `
    const { compileGlob } = await import(process.argv[1]);
    const deep = Array.from({ length: 2000 }, () => "a").join("/") + "/y";
    const wide = "a".repeat(4000) + "b";
    const cases = [
      ["*a*a*a*a*a*a*a*a*a*a*a*a*c", wide],
      ["**/**/**/**/**/**/**/**/**/**/x", deep],
      ["a*".repeat(100) + "c", wide],
      ["**/" + "a*/".repeat(60) + "z", deep],
      ["{a,b}*{a,b}*{a,b}*{a,b}*{a,b}*{a,b}*c", wide],
      ["?*".repeat(200) + "c", wide],
    ];
    const started = performance.now();
    const results = cases.map(([pattern, file]) => compileGlob(pattern).test(file));
    process.stdout.write(JSON.stringify({ results, ms: performance.now() - started }));
  `;
  const { stdout } = await execFileAsync(process.execPath,
    ["--import", "tsx", "--input-type=module", "--eval", worker, globModule],
    { env: killableEnv(), timeout: 20_000, killSignal: "SIGKILL" });
  const { results, ms } = JSON.parse(stdout);
  assert.deepEqual(results, [false, false, false, false, false, false]);
  assert.ok(ms < 5_000, `adversarial globs took ${ms}ms`);
});

test("compiled matchers are cached with a bounded size", () => {
  const first = compileGlob("cache-probe-*.ts");
  assert.equal(compileGlob("cache-probe-*.ts"), first);
  for (let index = 0; index < 600; index++) compileGlob(`evict-${index}-*.md`);
  // The probe was evicted after more than 512 newer patterns.
  assert.notEqual(compileGlob("cache-probe-*.ts"), first);
});
