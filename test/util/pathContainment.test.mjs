import assert from "node:assert/strict";
import { mkdir, mkdtemp, realpath, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { test } from "node:test";
import { isInside, relativeInside } from "../../src/util/pathContainment.ts";

const check = (cases) => {
  for (const [root, target, expected] of cases) {
    const label = `${JSON.stringify(target)} in ${JSON.stringify(root)}`;
    assert.equal(relativeInside(root, target), expected, label);
    assert.equal(isInside(root, target), expected !== undefined, label);
  }
};

test("a folder contains itself and everything below it", () => {
  check([
    ["/repo", "/repo", ""],
    ["/repo", "/repo/a.ts", "a.ts"],
    ["/repo", "/repo/src/a.ts", path.join("src", "a.ts")],
    ["/repo", "/", undefined],
    ["/repo/src", "/repo", undefined],
    ["/repo/src", "/repo/test", undefined],
  ]);
});

test("a sibling with the same prefix is outside", () => {
  check([
    ["/repo", "/repo-evil", undefined],
    ["/repo", "/repo-evil/a.ts", undefined],
    ["/repo", "/repository", undefined],
    ["/repo-evil", "/repo", undefined],
    ["/repo/", "/repo-evil", undefined],
  ]);
});

test("the root folder contains every absolute path", () => {
  check([
    ["/", "/", ""],
    ["/", "/etc", "etc"],
    ["/", "/etc/passwd", path.join("etc", "passwd")],
    ["/", "/..", ""],
    ["//", "/etc", "etc"],
  ]);
});

test("traversal is judged by where it ends", () => {
  check([
    ["/repo", "/repo/..", undefined],
    ["/repo", "/repo/../etc/passwd", undefined],
    ["/repo", "/repo/src/../../etc/passwd", undefined],
    ["/repo", "/repo/../repo-evil", undefined],
    ["/repo", "/repo/../../../../..", undefined],
    ["/repo", "/repo/src/../a.ts", "a.ts"],
    ["/repo", "/repo/../repo/a.ts", "a.ts"],
    ["/repo/src/..", "/repo/a.ts", "a.ts"],
  ]);
});

test("trailing and repeated separators and dot segments do not matter", () => {
  check([
    ["/repo/", "/repo", ""],
    ["/repo", "/repo/", ""],
    ["/repo//", "/repo/.", ""],
    ["/repo/", "/repo/src/", "src"],
    ["/repo/./", "/repo//src///a.ts", path.join("src", "a.ts")],
    ["/repo/", "/repo/../", undefined],
  ]);
});

test("a name that only starts with two dots is an ordinary child", () => {
  check([
    ["/repo", "/repo/..notes", "..notes"],
    ["/repo", "/repo/..notes/a.ts", path.join("..notes", "a.ts")],
    ["/repo", "/repo/...", "..."],
    ["/repo", "/repo/..notes/../..", undefined],
    ["/repo/..notes", "/repo", undefined],
  ]);
});

test("relative input counts from the current directory, as in path.resolve", () => {
  check([
    [".", process.cwd(), ""],
    [process.cwd(), "src/a.ts", path.join("src", "a.ts")],
    ["src", "src/a.ts", "a.ts"],
    ["src", "a.ts", undefined],
    [path.join(process.cwd(), "src"), "../a.ts", undefined],
  ]);
});

test("links are not followed, so callers compare real paths", async (t) => {
  const base = await realpath(await mkdtemp(path.join(tmpdir(), "penguin-containment-")));
  t.after(() => rm(base, { recursive: true, force: true }));
  const root = path.join(base, "repo");
  const outside = path.join(base, "repo-evil");
  await Promise.all([mkdir(root), mkdir(outside)]);
  await writeFile(path.join(outside, "secret"), "x");
  await symlink(outside, path.join(root, "link"));
  const target = path.join(root, "link", "secret");
  assert.equal(isInside(root, target), true, "the name alone looks inside");
  assert.equal(isInside(root, await realpath(target)), false, "its real location is not");
});

test("it agrees with a comparison of whole segments for every short path", () => {
  const names = ["repo", "repo-evil", "..", ".", "..a", ""];
  const paths = [""];
  for (let depth = 0; depth < 3; depth++) paths.push(...paths.flatMap((base) => names.map((name) => `${base}/${name}`)));
  const unique = [...new Set(paths.map((item) => item || "/"))];
  const segments = (item) => path.resolve(item).split(path.sep).filter(Boolean);
  for (const root of unique.filter((_, index) => index % 5 === 0)) {
    const base = segments(root);
    for (const target of unique) {
      const parts = segments(target);
      const expected = base.every((part, index) => parts[index] === part) ? parts.slice(base.length).join(path.sep) : undefined;
      if (relativeInside(root, target) !== expected) assert.fail(`${root} -> ${target}: ${relativeInside(root, target)}, expected ${expected}`);
    }
  }
});
