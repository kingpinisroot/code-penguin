import assert from "node:assert/strict";
import { test } from "node:test";

import { approvalCacheKey, createRunApprovalCache } from "../../src/desktop/approval-cache.ts";

const bash = (command, tool = "bash", extra = {}) => ({ tool, args: { command, ...extra }, reason: "", turn: 1 });

test("only allowlisted inspection commands are remembered by executable within caller and cwd scope", () => {
  assert.equal(approvalCacheKey(bash("ls -la src")), "caller:lead\0execute-bin:bash\0cwd:\0net:\0bin:ls");
  assert.equal(approvalCacheKey(bash("  ls   ")), approvalCacheKey(bash("ls -R")));
  for (const cmd of ["cat a.txt", "head -n 5 a.txt", "tail -f log", "wc -l a", "stat a", "grep foo bar"]) {
    assert.match(approvalCacheKey(bash(cmd)), /^caller:lead\0execute-bin:bash\0cwd:\0net:\0bin:/, cmd);
  }
  // Cwd differences stay isolated even for inspection commands.
  assert.notEqual(approvalCacheKey(bash("ls", "bash", { cwd: "/w1" })), approvalCacheKey(bash("ls", "bash", { cwd: "/w2" })));
  // A path or quotes narrow back to exact command.
  assert.notEqual(approvalCacheKey(bash("/bin/ls -la")), approvalCacheKey(bash("ls -la")));
  assert.notEqual(approvalCacheKey(bash("'ls' -la")), approvalCacheKey(bash("ls -la")));
  // Callers keep separate scopes via `scope` even when display titles match.
  const lead = approvalCacheKey(bash("ls"));
  const del1 = approvalCacheKey({ ...bash("ls", "Codex (delegate): bash"), scope: "delegate:d-1" });
  const del2 = approvalCacheKey({ ...bash("ls", "Codex (delegate): bash"), scope: "delegate:d-2" });
  const sub1 = approvalCacheKey({ ...bash("ls"), scope: "subagent:s-1" });
  assert.equal(del1, "caller:delegate:d-1\0execute-bin:Codex (delegate): bash\0cwd:\0net:\0bin:ls");
  assert.equal(new Set([lead, del1, del2, sub1]).size, 4);
  // Runtimes that show the command in the title keep their scope without pinning the command.
  const acp = (command) => approvalCacheKey({ tool: `Run \`${command}\``, args: { kind: "execute", input: { command } }, reason: "", turn: 1 });
  assert.equal(acp("ls -la"), "caller:lead\0execute-bin:Run `<cmd>`\0cwd:\0net:\0bin:ls");
  assert.equal(acp("ls -la"), acp("ls src"));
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
  assert.equal(approvalCacheKey({ tool: "writeFile", args: { path: "a" }, reason: "", turn: 1 }),
    "caller:lead\0tool:writeFile\0kind:");
  assert.equal(approvalCacheKey({ tool: "Edit a.ts", args: { kind: "edit", locations: ["/w/a.ts"] }, reason: "", turn: 1 }),
    "caller:lead\0tool:Edit a.ts\0kind:edit");
  assert.notEqual(
    approvalCacheKey({ tool: "Codex (delegate): writeFile", scope: "delegate:1", args: {}, reason: "", turn: 1 }),
    approvalCacheKey({ tool: "writeFile", args: {}, reason: "", turn: 1 }),
  );
  for (const kind of ["input", "elicitation", "permission"]) {
    assert.equal(approvalCacheKey({ tool: "writeFile", args: {}, reason: "", turn: 1, kind }), undefined, kind);
    assert.equal(approvalCacheKey({ ...bash("ls"), kind }), undefined, kind);
  }
  for (const tool of ["Codex permissions", "Codex file changes", "Repeat interrupted request",
    "Antigravity tool", "OpenCode tool", "Claude Code tool", "Codex tool",
    "Helper (delegate): Codex permissions", "Helper (delegate): Antigravity tool"]) {
    assert.equal(approvalCacheKey({ tool, args: { kind: "other" }, reason: "", turn: 1 }), undefined, tool);
  }
  // Antigravity lazy call_mcp_tool keys by server+tool and refuses conflicts/missing fields.
  assert.equal(
    approvalCacheKey({ tool: "call_mcp_tool", args: { kind: "other", input: { ServerName: "docs", ToolName: "search" } }, reason: "", turn: 1 }),
    "caller:lead\0mcp-lazy:docs\0search",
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
