import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { test } from "node:test";

const root = new URL("../", import.meta.url);
const read = (file) => readFile(new URL(file, root), "utf8");

test("every place that names the current version agrees with package.json", async () => {
  const { version } = JSON.parse(await read("package.json"));
  assert.match(version, /^\d+\.\d+\.\d+$/);
  const lock = JSON.parse(await read("package-lock.json"));
  assert.equal(lock.version, version, "package-lock.json version");
  assert.equal(lock.packages[""].version, version, "package-lock.json root package version");
  assert.equal(JSON.parse(await read("tui/package.json")).version, version, "tui/package.json version");
  assert.ok((await read("src/version.ts")).includes(`export const VERSION = "${version}";`), "src/version.ts VERSION");

  const expected = [
    ["README.md", `badge/Version-${version}-blue`],
    ["README.md", `alt="Version ${version}"`],
    ["README.md", `code-penguin-desktop_${version}_amd64.deb`],
    ["site/index.html", `This page describes version ${version}.`],
    ["site/index.html", `<h3>Or build ${version} yourself</h3>`],
    ["site/index.html", `./dist/packages/code-penguin-desktop_${version}_amd64.deb`],
    ["docs/INSTALL.md", `penguin version ${version}`],
    ["docs/INSTALL.md", `a tag such as \`v${version}\``],
    [".github/ISSUE_TEMPLATE/bug_report.yml", `placeholder: "${version}"`],
    ["CHANGELOG.md", `## ${version}\n`],
  ];
  const files = new Map();
  for (const [file, text] of expected) {
    if (!files.has(file)) files.set(file, await read(file));
    assert.ok(files.get(file).includes(text), `${file} must name version ${version} ("${text}")`);
  }
});
