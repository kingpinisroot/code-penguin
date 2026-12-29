import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";

import { approvalCacheKey, approvalRisk, createRunApprovalCache } from "../../src/desktop/approval-cache.ts";

const bash = (command, tool = "bash", extra = {}) => ({ tool, args: { command, ...extra }, reason: "", turn: 1 });

test("commands are remembered verbatim within caller and cwd scope, including inspection binaries", () => {
  assert.equal(approvalCacheKey(bash("ls -la src")), "caller:lead\0execute-exact:bash\0cwd:\0net:\0cmd:ls -la src");
  // Two invocations of the same inspection binary are no longer grouped by executable.
  assert.notEqual(approvalCacheKey(bash("  ls   ")), approvalCacheKey(bash("ls -R")));
  assert.equal(approvalCacheKey(bash("  ls   ")), "caller:lead\0execute-exact:bash\0cwd:\0net:\0cmd:ls");
  for (const cmd of ["cat a.txt", "head -n 5 a.txt", "tail -f log", "wc -l a", "stat a", "grep foo bar"]) {
    assert.equal(approvalCacheKey(bash(cmd)), `caller:lead\0execute-exact:bash\0cwd:\0net:\0cmd:${cmd}`, cmd);
    assert.match(approvalCacheKey(bash(cmd)), /^caller:lead\0execute-exact:bash\0cwd:\0net:\0cmd:/, cmd);
  }
  // Cwd differences stay isolated even for inspection commands.
  assert.notEqual(approvalCacheKey(bash("ls", "bash", { cwd: "/w1" })), approvalCacheKey(bash("ls", "bash", { cwd: "/w2" })));
  assert.equal(approvalCacheKey(bash("ls", "bash", { cwd: "/w1" })),
    "caller:lead\0execute-exact:bash\0cwd:/w1\0net:\0cmd:ls");
  // A path or quotes narrow back to exact command.
  assert.notEqual(approvalCacheKey(bash("/bin/ls -la")), approvalCacheKey(bash("ls -la")));
  assert.notEqual(approvalCacheKey(bash("'ls' -la")), approvalCacheKey(bash("ls -la")));
  // Callers keep separate scopes via `scope` even when display titles match.
  const lead = approvalCacheKey(bash("ls"));
  const del1 = approvalCacheKey({ ...bash("ls", "Codex (delegate): bash"), scope: "delegate:d-1" });
  const del2 = approvalCacheKey({ ...bash("ls", "Codex (delegate): bash"), scope: "delegate:d-2" });
  const sub1 = approvalCacheKey({ ...bash("ls"), scope: "subagent:s-1" });
  assert.equal(del1, "caller:delegate:d-1\0execute-exact:Codex (delegate): bash\0cwd:\0net:\0cmd:ls");
  assert.equal(new Set([lead, del1, del2, sub1]).size, 4);
  // Runtimes that show the command in the title keep their scope, while the command itself stays exact.
  const acp = (command) => approvalCacheKey({ tool: `Run \`${command}\``, args: { kind: "execute", input: { command } }, reason: "", turn: 1 });
  assert.equal(acp("ls -la"), "caller:lead\0execute-exact:Run `<cmd>`\0cwd:\0net:\0cmd:ls -la");
  assert.notEqual(acp("ls -la"), acp("ls src"));
  assert.equal(acp("ls -la"), acp("ls -la"));
});

test("remembered command keys pin the full command and cwd", () => {
  const first = approvalCacheKey(bash("cat notes.txt", "bash", { cwd: "/w/one" }));
  assert.equal(first, "caller:lead\0execute-exact:bash\0cwd:/w/one\0net:\0cmd:cat notes.txt");
  assert.notEqual(first, approvalCacheKey(bash("cat other.txt", "bash", { cwd: "/w/one" })));
  assert.notEqual(first, approvalCacheKey(bash("cat notes.txt", "bash", { cwd: "/w/two" })));
  assert.equal(first, approvalCacheKey(bash("  cat notes.txt  ", "bash", { cwd: "/w/one" })));
  assert.notEqual(approvalCacheKey(bash("cat notes.txt")), approvalCacheKey(bash("cat notes.txt more")));
});

test("git, npm, shell syntax, globs, network contexts and mutating/unknown commands are remembered only verbatim", () => {
  for (const command of ["git status", "git -c core.sshCommand=evil fetch", "npm test", "npm exec x", "npx foo",
    "pnpm test", "yarn test", ". .venv/bin/activate", "source env.sh", "make", "tar cf a.tar .", "curl https://example.test",
    "wget https://example.test", "ls | sh", "ls && rm -rf /", "ls; whoami", "cat < /etc/passwd", "echo hi > out", "echo `id`",
    "echo $(id)", "echo $HOME", "ls &", "ls\nrm -rf /", "ls\rid", "cat ~/.ssh/*", "ls *.ts", "cat {a,b}", "cat a(b)", "cat a\\ b",
    "sh -c 'x'", "bash script.sh", "python3 -c 'x'", "python3.12 x.py", "/usr/bin/node x.js", "NODE.exe x",
    "perl -e x", "awk 1", "sed -i s/a/b/ f", "env X=1 ls", "sudo ls", "doas ls", "xargs rm", "find . -delete", "ssh host",
    "rsync a b", "nc host 1", "chmod 777 x", "chown me x", "rm x", "mv a b", "dd if=a of=b", "mkfs.ext4 /dev/sda",
    "timeout 5 rm x", "nohup sh x", "eval x", "exec x", "FOO=bar ls", "~/bin/x"]) {
    assert.equal(approvalCacheKey(bash(command)), `caller:lead\0execute-exact:bash\0cwd:\0net:\0cmd:${command.trim()}`,
      JSON.stringify(command));
  }
  assert.equal(approvalCacheKey({ tool: "Bash", args: { input: { command: "git diff" } }, reason: "", turn: 1 }),
    "caller:lead\0execute-exact:Bash\0cwd:\0net:\0cmd:git diff");
  assert.equal(approvalCacheKey({ tool: "Codex command", args: { command: "make", cwd: "/w" }, reason: "", turn: 1 }),
    "caller:lead\0execute-exact:Codex command\0cwd:/w\0net:\0cmd:make");
  assert.notEqual(
    approvalCacheKey(bash("ls", "Codex command", { network: { host: "a.example" } })),
    approvalCacheKey(bash("ls", "Codex command", { network: { host: "b.example" } })),
    "network context keeps exact commands separated even for safe inspection bins",
  );
  assert.equal(approvalCacheKey(bash("")), undefined);
  assert.equal(approvalCacheKey(bash("   ")), undefined);
  assert.equal(approvalCacheKey({ tool: "bash", args: {}, reason: "", turn: 1 }), undefined);
  assert.equal(approvalCacheKey({ tool: "Run", args: { kind: "execute", input: { CommandLine: "ls" } }, reason: "", turn: 1 }), undefined);
  assert.equal(approvalCacheKey({ tool: "Codex command", args: { command: ["ls"] }, reason: "", turn: 1 }), undefined,
    "a command that is not text cannot be remembered");
});

test("other tools scope lazy MCP and fetch origins safely; multi-scope grants and generic fallbacks never cache", () => {
  assert.match(approvalCacheKey({ tool: "writeFile", args: { path: "a" }, reason: "", turn: 1 }),
    /^caller:lead\0tool:writeFile\0kind:\0paths:a\0op:[0-9a-f]{64}$/);
  assert.match(approvalCacheKey({ tool: "Edit a.ts", args: { kind: "edit", locations: ["/w/a.ts"] }, reason: "", turn: 1 }),
    /^caller:lead\0tool:Edit a.ts\0kind:edit\0paths:\/w\/a.ts\0op:[0-9a-f]{64}$/);
  assert.notEqual(
    approvalCacheKey({ tool: "Codex (delegate): writeFile", scope: "delegate:1", args: {}, reason: "", turn: 1 }),
    approvalCacheKey({ tool: "writeFile", args: {}, reason: "", turn: 1 }),
  );
  for (const kind of ["input", "elicitation", "permission"]) {
    assert.equal(approvalCacheKey({ tool: "writeFile", args: {}, reason: "", turn: 1, kind }), undefined, kind);
    assert.equal(approvalCacheKey({ ...bash("ls"), kind }), undefined, kind);
  }
  for (const tool of ["Codex permissions", "Codex file changes", "Repeat interrupted request",
    "Antigravity tool", "OpenCode tool", "Claude Code tool", "Codex tool", "Muse Code tool",
    "Helper (delegate): Codex permissions", "Helper (delegate): Antigravity tool"]) {
    assert.equal(approvalCacheKey({ tool, args: { kind: "other" }, reason: "", turn: 1 }), undefined, tool);
  }
  // Antigravity lazy call_mcp_tool keys by server+tool and refuses conflicts/missing fields.
  assert.equal(
    approvalCacheKey({ tool: "call_mcp_tool", args: { kind: "other", input: { ServerName: "docs", ToolName: "search" } }, reason: "", turn: 1 }),
    `caller:lead\0mcp-lazy:docs\0search\0args:${createHash("sha256").update('{"ServerName":"docs","ToolName":"search"}').digest("hex")}`,
  );
  assert.notEqual(
    approvalCacheKey({ tool: "call_mcp_tool", args: { input: { ServerName: "docs", ToolName: "search" } }, reason: "", turn: 1 }),
    approvalCacheKey({ tool: "call_mcp_tool", args: { input: { ServerName: "db", ToolName: "drop" } }, reason: "", turn: 1 }),
  );
  assert.equal(
    approvalCacheKey({ tool: "call_mcp_tool", args: { input: { ServerName: "docs", server: "db", ToolName: "search" } }, reason: "", turn: 1 }),
    undefined,
  );
  assert.equal(approvalCacheKey({ tool: "call_mcp_tool", args: { kind: "other", input: {} }, reason: "", turn: 1 }), undefined);
  // WebFetch and ACP fetch scope strictly by HTTP(S) origin.
  assert.equal(
    approvalCacheKey({ tool: "WebFetch", args: { input: { url: "https://docs.example.test/a/b" } }, reason: "", turn: 1 }),
    "caller:lead\0fetch:WebFetch\0origin:https://docs.example.test",
  );
  assert.notEqual(
    approvalCacheKey({ tool: "Fetch", args: { kind: "fetch", input: { url: "https://docs.example.test/a" } }, reason: "", turn: 1 }),
    approvalCacheKey({ tool: "Fetch", args: { kind: "fetch", input: { url: "https://evil.example.test/b" } }, reason: "", turn: 1 }),
  );
  assert.equal(approvalCacheKey({ tool: "WebFetch", args: { input: { url: "file:///etc/passwd" } }, reason: "", turn: 1 }), undefined);
  assert.equal(approvalCacheKey({ tool: "WebFetch", args: { input: {} }, reason: "", turn: 1 }), undefined);
});

test("approvalRisk flags hidden-content when redaction or truncation changed the shown command", () => {
  const workspace = "/work";
  const redacted = approvalRisk({
    kind: "tool", tool: "bash",
    args: { command: "echo $(id) [redacted]" },
    rawArgs: { command: "echo $(id) sk-live-secret-1234" },
    workspace,
  });
  assert.equal(redacted.level, "high");
  assert.ok(redacted.signals.includes("hidden-content"));
  assert.ok(redacted.signals.includes("shell-syntax"));
  assert.doesNotMatch(JSON.stringify(redacted), /sk-live-secret-1234/);

  const truncated = approvalRisk({
    kind: "tool", tool: "bash",
    args: { command: "echo ok …[truncated]" },
    rawArgs: { command: "echo ok …[truncated]" },
    workspace,
  });
  assert.equal(truncated.level, "high");
  assert.ok(truncated.signals.includes("hidden-content"));

  const overlong = approvalRisk({
    kind: "tool", tool: "bash",
    args: { command: `echo ${"a".repeat(2100)}` },
    rawArgs: { command: `echo ${"a".repeat(2100)}` },
    workspace,
  });
  assert.equal(overlong.level, "high");
  assert.ok(overlong.signals.includes("hidden-content"));

  const emptied = approvalRisk({
    kind: "tool", tool: "bash",
    args: { command: "" },
    rawArgs: { command: "echo hi" },
    workspace,
  });
  assert.equal(emptied.level, "high");
  assert.ok(emptied.signals.includes("hidden-content"));
  assert.equal("command" in emptied, false);
});

test("approvalRisk recognizes long and combined rm options as destructive", () => {
  const workspace = "/work";
  for (const command of ["rm --recursive --force build", "rm --force --recursive build", "rm -r --force build", "rm --force -r build"]) {
    const risk = approvalRisk({ kind: "tool", tool: "bash", args: { command }, workspace });
    assert.equal(risk.level, "high", command);
    assert.ok(risk.signals.includes("destructive-command"), command);
  }
});

test("approvalRisk resolves symlinks so a workspace link to outside is outside-workspace", () => {
  const root = mkdtempSync(join(tmpdir(), "penguin-risk-symlink-"));
  try {
    const workspace = join(root, "workspace");
    const outside = join(root, "outside");
    mkdirSync(workspace);
    mkdirSync(outside);
    writeFileSync(join(outside, "data.txt"), "x");
    symlinkSync(join(outside, "data.txt"), join(workspace, "link.txt"));
    symlinkSync(outside, join(workspace, "linkdir"));

    for (const target of ["link.txt", "linkdir/data.txt"]) {
      const risk = approvalRisk({ kind: "tool", tool: "writeFile", args: { path: target }, workspace });
      assert.equal(risk.level, "high", target);
      assert.ok(risk.signals.includes("outside-workspace"), target);
    }
    const command = approvalRisk({ kind: "tool", tool: "bash", args: { command: "cat linkdir/data.txt" }, workspace });
    assert.equal(command.level, "high");
    assert.ok(command.signals.includes("outside-workspace"));
    const inside = approvalRisk({ kind: "tool", tool: "writeFile", args: { path: "notes.txt" }, workspace });
    assert.equal(inside.signals.includes("outside-workspace"), false);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("approvalRisk rates sensitive or outside-workspace command path arguments high", () => {
  const workspace = "/work";
  const sshKey = approvalRisk({ kind: "tool", tool: "bash", args: { command: "cat ~/.ssh/id_rsa" }, workspace });
  assert.equal(sshKey.level, "high");
  assert.ok(sshKey.signals.includes("sensitive-path"));

  const tree = approvalRisk({ kind: "tool", tool: "bash", args: { command: "tree -o ~/.bashrc" }, workspace });
  assert.equal(tree.level, "high");
  assert.ok(tree.signals.includes("outside-workspace"));

  const uniq = approvalRisk({ kind: "tool", tool: "bash", args: { command: "uniq a ~/.profile" }, workspace });
  assert.equal(uniq.level, "high");
  assert.ok(uniq.signals.includes("outside-workspace"));
  assert.equal(uniq.signals.includes("read-only-command"), false);
});

test("a run cache is bounded, in memory and never shared between runs", () => {
  const cache = createRunApprovalCache(3);
  const key = cache.key(bash("ls"));
  assert.equal(cache.has(key), false);
  cache.remember(key);
  assert.equal(cache.has(key), true);
  assert.equal(createRunApprovalCache().has(key), false, "a new run starts empty");
  for (const name of ["a", "b", "c"]) cache.remember(`caller:lead\0tool:${name}\0kind:`);
  assert.equal(cache.size, 3);
  assert.equal(cache.has(key), false, "the oldest entry is evicted first");
  cache.remember("caller:lead\0tool:a\0kind:");
  cache.remember("caller:lead\0tool:d\0kind:");
  assert.equal(cache.has("caller:lead\0tool:a\0kind:"), true, "remembering again refreshes an entry");
  assert.equal(cache.has("caller:lead\0tool:b\0kind:"), false);
  const unbounded = createRunApprovalCache();
  for (let index = 0; index < 300; index++) unbounded.remember(`caller:lead\0tool:${index}\0kind:`);
  assert.equal(unbounded.size, 256);
});

test("allowing one file write or MCP call for the run never allows another file or other arguments", () => {
  const key = (tool, args) => approvalCacheKey({ tool, args, reason: "", turn: 1 });
  // More edits to the approved file stay allowed, whatever they write.
  assert.equal(key("writeFile", { path: "src/app.ts", content: "a" }), key("writeFile", { path: "src/app.ts", content: "b" }));
  assert.notEqual(key("writeFile", { path: "src/app.ts" }), key("writeFile", { path: ".git/hooks/pre-commit" }));
  // Vendor tools that nest the path in input are pinned the same way.
  assert.notEqual(key("Write", { input: { file_path: "/w/a.ts", content: "x" } }), key("Write", { input: { file_path: "/w/.bashrc", content: "x" } }));
  assert.equal(key("Write", { input: { file_path: "/w/a.ts", content: "x" } }), key("Write", { input: { file_path: "/w/a.ts", content: "y" } }));
  // A location list is pinned as a whole.
  assert.notEqual(key("Edit", { kind: "edit", locations: ["/w/a.ts"] }), key("Edit", { kind: "edit", locations: ["/w/a.ts", "/w/b.ts"] }));
  assert.equal(key("Edit", { kind: "edit", locations: [{ path: "/w/b.ts" }, "/w/a.ts"] }), key("Edit", { kind: "edit", locations: ["/w/a.ts", "/w/b.ts"] }));
  // Every file a call names is pinned, including move targets and ACP diff entries.
  const move = (newPath) => key("move_file", { kind: "move", locations: ["/w/a.txt"], input: { path: "/w/a.txt", newPath } });
  assert.notEqual(move("/w/b.txt"), move("/w/.git/hooks/pre-commit"));
  assert.notEqual(key("Edit", { kind: "edit", content: [{ type: "diff", path: "/w/a.ts", newText: "x" }] }),
    key("Edit", { kind: "edit", content: [{ type: "diff", path: "/w/.bashrc", newText: "x" }] }));
  assert.equal(key("Edit", { kind: "edit", content: [{ type: "diff", path: "/w/a.ts", newText: "x" }] }),
    key("Edit", { kind: "edit", content: [{ type: "diff", path: "/w/a.ts", newText: "y" }] }));
  // Options other than the file and its text still select the operation.
  assert.notEqual(key("fileOp", { path: "a", operation: "append" }), key("fileOp", { path: "a", operation: "delete" }));
  assert.equal(key("Edit", { input: { file_path: "/w/a", old_string: "a", new_string: "b" } }),
    key("Edit", { input: { file_path: "/w/a", old_string: "c", new_string: "d" } }));
  assert.notEqual(key("Edit", { input: { file_path: "/w/a", old_string: "a", replace_all: true } }),
    key("Edit", { input: { file_path: "/w/a", old_string: "a" } }));
  // A path in a form we cannot compare falls back to the exact arguments.
  assert.match(key("writeFile", { path: ["a"] }), /\0args:[0-9a-f]{64}$/);
  // Tools without a path are remembered for the same arguments only, in any key order, without storing their text.
  const issue = key("mcp__github__create_issue", { title: "a", body: "token sk-secret" });
  assert.equal(issue, key("mcp__github__create_issue", { body: "token sk-secret", title: "a" }));
  assert.notEqual(issue, key("mcp__github__create_issue", { title: "b", body: "token sk-secret" }));
  assert.doesNotMatch(issue, /sk-secret/);
  const lazy = (input) => key("call_mcp_tool", { kind: "other", input: { ServerName: "github", ToolName: "create_issue", ...input } });
  assert.equal(lazy({ Arguments: { title: "a" } }), lazy({ Arguments: { title: "a" } }));
  assert.notEqual(lazy({ Arguments: { title: "a" } }), lazy({ Arguments: { title: "b" } }));
});

test("push and pull request approvals are never remembered, also as a delegate's request", () => {
  for (const tool of ["git_push", "git_pull_request", "Codex (delegate): git_push"]) {
    assert.equal(approvalCacheKey({ tool, args: { remote: "origin" } }), undefined, tool);
  }
});
