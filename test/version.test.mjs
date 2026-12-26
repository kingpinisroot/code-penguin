import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { test } from "node:test";

const root = new URL("../", import.meta.url);
const read = (file) => readFile(new URL(file, root), "utf8");

/** The entries under "## Unreleased" above the section of `version`. A release must not leave any behind. */
function unreleasedAbove(changelog, version) {
  const [above] = changelog.split(`\n## ${version}\n`);
  return above.split(/^## /m).filter((section) => /^\[?unreleased\b/i.test(section))
    .map((section) => section.slice(section.indexOf("\n") + 1).trim()).join("\n").trim();
}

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

test("the changelog lists every change under the current version", async () => {
  const { version } = JSON.parse(await read("package.json"));
  assert.equal(unreleasedAbove(await read("CHANGELOG.md"), version), "", `move the "Unreleased" entries of CHANGELOG.md into ## ${version}`);

  const released = "\n## 1.2.3\n\n- Released.\n\n## 1.2.2\n\n- Older.\n";
  assert.equal(unreleasedAbove("# Changelog\n\n## Unreleased\n\n- Forgotten.\n" + released, "1.2.3"), "- Forgotten.");
  assert.equal(unreleasedAbove("# Changelog\n\n## [Unreleased]\n\n- Forgotten.\n" + released, "1.2.3"), "- Forgotten.");
  assert.equal(unreleasedAbove("# Changelog\n\n## Unreleased\n" + released, "1.2.3"), "");
  assert.equal(unreleasedAbove("# Changelog\n" + released, "1.2.3"), "");
});
