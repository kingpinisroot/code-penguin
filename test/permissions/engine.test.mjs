import { test } from "node:test";
import assert from "node:assert/strict";
import { homedir, userInfo } from "node:os";

import { PermissionEngine } from "../../src/permissions/engine.ts";

test("classifies dangerous shell commands as deny", () => {
  const engine = new PermissionEngine();
  for (const command of [
    "sudo apt install curl",
    "rm -rf /",
    "rm -rf /*",
    "rm -rf ~",
    "dd if=/dev/zero of=/dev/sda",
    "mkfs.ext4 /dev/sda1",
    "shutdown now",
    "chmod 777 /",
    "echo oops > /dev/sda",
  ]) {
    assert.equal(engine.classifyBashCommand(command), "deny", command);
  }
});

test("classifies common read-only inspection commands as safe", () => {
  const engine = new PermissionEngine();
  for (const command of ["ls -la", "git status --short", "rg TODO src", "pwd", "wc -l a.txt"]) {
    assert.equal(engine.classifyBashCommand(command), "safe", command);
  }
  for (const command of ["npm install express", "git push origin main", "touch new.txt"]) {
    assert.equal(engine.classifyBashCommand(command), "ask", command);
  }
});

test("permission checks use the environment supplied by the application host", () => {
  const engine = new PermissionEngine([], "ask", { HOME: "/tmp", USER: "isolated" });
  assert.equal(engine.classifyBashCommand("rm -rf $HOME/cache"), "ask");
});

test("ordered rules allow specific tools and fall back to the configured default", () => {
  const engine = new PermissionEngine(
    [
      { tool: "readFile", decision: "allow" },
      { tool: "writeFile", decision: "deny" },
    ],
    "ask",
  );
  assert.equal(engine.checkTool("readFile", { path: "a.txt" }), "allow");
  assert.equal(engine.checkTool("writeFile", { path: "a.txt" }), "deny");
  assert.equal(engine.checkTool("bash", { command: "touch x" }), "ask");
  assert.equal(new PermissionEngine([], "allow").checkTool("glob", {}), "allow");
});

test("checkTool auto-allows classified read-only commands and keeps explicit rules authoritative", () => {
  const engine = new PermissionEngine([], "ask");
  for (const command of ["ls -la", "node --version", "git status --short", "rg TODO src", "ls | grep src"]) {
    assert.equal(engine.checkTool("bash", { command }), "allow", command);
  }
  for (const command of ["rm file.txt", "npm install express", "cat .env", "ls > out.txt", "find . -name x"]) {
    assert.equal(engine.checkTool("bash", { command }), "ask", command);
  }
  assert.equal(new PermissionEngine([{ tool: "bash", decision: "ask", pattern: "ls.*" }])
    .checkTool("bash", { command: "ls -la" }), "ask");
  assert.equal(new PermissionEngine([{ tool: "bash", decision: "deny", pattern: "git status.*" }])
    .checkTool("bash", { command: "git status" }), "deny");
  assert.equal(new PermissionEngine([], "allow").checkTool("bash", { command: "rm file.txt" }), "allow");
});

test("patterns match command/path context and invalid patterns fail closed", () => {
  const engine = new PermissionEngine([
    { tool: "bash", decision: "allow", pattern: "npm test(?: .*)?" },
    { tool: "readFile", decision: "deny", pattern: "secret" },
  ]);
  assert.equal(engine.checkTool("bash", { command: "npm test -- --watch=false" }), "allow");
  assert.equal(engine.checkTool("bash", { command: "npm install" }), "ask");
  assert.equal(engine.checkTool("readFile", { path: "/tmp/secret.txt" }), "deny");
  const invalid = new PermissionEngine([
    { tool: "bash", decision: "allow", pattern: "[" },
  ]);
  assert.equal(invalid.checkTool("bash", { command: "anything" }), "ask");
});

test("dangerous shell commands cannot be allowed by a wildcard rule", () => {
  const engine = new PermissionEngine([{ tool: "*", decision: "allow" }]);
  assert.equal(engine.checkTool("bash", { command: "sudo id" }), "deny");
  assert.equal(engine.checkTool("bash", { command: "ls" }), "allow");
});

test("cat is not treated as automatically safe", () => {
  assert.equal(new PermissionEngine().checkTool("bash", { command: "cat .env" }), "ask");
});

test("denies recursive deletion of root and home targets through quoting/expansion", () => {
  const engine = new PermissionEngine();
  const home = process.env.HOME || homedir();
  const linuxHome = `/home/${userInfo().username}`;
  for (const command of [
    'rm -rf "$HOME"',
    "rm -rf '$HOME'",
    "rm -rf ${HOME}",
    `rm -rf ${home}`,
    `rm -rf ${linuxHome}`,
    "rm -rf /home",
    "rm -rf /home/*",
    "rm -rf /root",
    "rm -rf /root/.ssh",
    "rm -rf /*",
    "rm -rf /./",
    "rm -rf /tmp/../",
    "rm -rf /home/user/../other",
    "rm -r -f /",
    "rm --recursive --force /",
    "rm -Rf /",
    "rm -f /",
    "rm -rf ~/",
    'rm -rf "~"',
    "rm -rf ~/project",
    "rm -rf ~root",
  ]) {
    assert.equal(engine.classifyBashCommand(command), "deny", command);
  }
});

test("denies quoted/backslashed destructive commands and device writes", () => {
  const engine = new PermissionEngine();
  for (const command of [
    '"rm" -rf /',
    'r"m" -rf /',
    'r\\m -rf /',
    '"r""m" -rf "/"',
    'rm -rf "//"',
    "rm -rf '/root'",
    '"sudo" id',
    's"u"do id',
    '"shutdown" now',
    'm"kfs.ext4" /dev/sda1',
    'd"d" if=/dev/zero of=/dev/sda',
    'echo x > "/dev/nvme0n1"',
    "echo x > /dev/mmcblk0",
    ":(){ :|:& };:",
    ": ( ) { : | : & } ; :",
    "bomb(){ bomb|bomb& };bomb",
  ]) {
    assert.equal(engine.classifyBashCommand(command), "deny", command);
  }
});

test("denies destructive commands inside substitutions and nested shells", () => {
  const engine = new PermissionEngine();
  for (const command of [
    "echo $(rm -rf /)",
    'echo "$(rm -rf $HOME)"',
    "echo `rm -rf ~`",
    'echo "$(echo $(rm -rf /))"',
    "echo $(bash -c 'rm -rf /')",
    'bash -c "rm -rf ~"',
    "bash -lc 'rm -rf /'",
    "bash -c -- 'rm -rf /'",
    "bash -c -e 'rm -rf ~'",
    "cat <(rm -rf /)",
    "tee >(find / -delete)",
    "sh -c 'rm -rf $HOME'",
    "sh -c 'find / -delete'",
    'eval "rm -rf /"',
    "echo $(find / -delete)",
    "echo `find / -delete`",
    "echo $(dd if=/dev/zero of=/dev/sda)",
  ]) {
    assert.equal(engine.classifyBashCommand(command), "deny", command);
  }
});

test("denies find-delete and exec-rm over root and home paths", () => {
  const engine = new PermissionEngine();
  for (const command of [
    "find / -delete",
    "find / -type f -delete",
    "find / -depth -delete",
    "find ~ -delete",
    "find $HOME -delete",
    'find "$HOME" -delete',
    "find /home/* -delete",
    "find /root -delete",
    "find / -exec rm -rf {} +",
    "find / -exec rm -rf {} \\;",
    "find / -execdir rm -rf {} +",
    "find -L / -delete",
    "find -- / -delete",
    "find / -exec sh -c 'rm -rf /' \\;",
  ]) {
    assert.equal(engine.classifyBashCommand(command), "deny", command);
  }
});

test("denies xargs rm -rf invocations", () => {
  const engine = new PermissionEngine();
  for (const command of [
    "xargs rm -rf",
    "xargs -0 rm -rf",
    "xargs -n 1 rm -rf",
    "xargs -I{} rm -rf {}",
    "find / -print0 | xargs -0 rm -rf",
    'echo "$HOME" | xargs rm -rf',
    "ls | xargs rm -rf",
    "xargs -0 sh -c 'rm -rf /'",
  ]) {
    assert.equal(engine.classifyBashCommand(command), "deny", command);
  }
});

test("ordinary non-destructive commands are not denied", () => {
  const engine = new PermissionEngine();
  assert.equal(engine.classifyBashCommand("rm file.txt"), "ask");
  assert.equal(engine.classifyBashCommand("rm -f file.txt"), "ask");
  assert.equal(engine.classifyBashCommand("rm -rf ./build"), "ask");
  assert.equal(engine.classifyBashCommand("rm -rf /tmp/penguin-build"), "ask");
  assert.equal(engine.classifyBashCommand("find . -name x"), "ask");
  assert.equal(engine.classifyBashCommand("find ./src -name '*.ts'"), "ask");
  assert.equal(engine.classifyBashCommand("find /tmp -name x"), "ask");
  assert.equal(engine.classifyBashCommand("find / -name x"), "ask");
  assert.equal(engine.classifyBashCommand("xargs rm file.txt"), "ask");
  assert.equal(engine.classifyBashCommand("xargs grep foo"), "ask");
  assert.equal(engine.classifyBashCommand("echo hi"), "safe");
  assert.equal(engine.classifyBashCommand('echo "rm -rf /"'), "safe");
});

test("dangerous variants cannot be allowed by a wildcard rule", () => {
  const engine = new PermissionEngine([{ tool: "*", decision: "allow" }]);
  assert.equal(engine.checkTool("bash", { command: 'rm -rf "$HOME"' }), "deny");
  assert.equal(engine.checkTool("bash", { command: "echo $(rm -rf /)" }), "deny");
  assert.equal(engine.checkTool("bash", { command: "find / -delete" }), "deny");
  assert.equal(engine.checkTool("bash", { command: "echo hi" }), "allow");
});

test("first matching ask wins over a later allow, including when tools are allowed by default", () => {
  const engine = new PermissionEngine([
    { tool: "readFile", pattern: "private", decision: "ask" },
    { tool: "bash", pattern: "git status", decision: "ask" },
    { tool: "*", decision: "allow" },
  ], "allow");
  assert.equal(engine.checkTool("readFile", { path: "private.txt" }, true), "ask");
  assert.equal(engine.checkTool("readFile", { path: "public.txt" }), "allow");
  assert.equal(engine.checkTool("bash", "git status"), "ask");
  assert.equal(engine.checkTool("bash", "git status && pwd"), "ask");
  const invalid = new PermissionEngine([
    { tool: "bash", pattern: "[", decision: "allow" },
    { tool: "*", decision: "allow" },
  ]);
  assert.equal(invalid.checkTool("bash", "git status"), "ask");
});

test("shell rules match full commands and authorize every segment independently", () => {
  const engine = new PermissionEngine([
    { tool: "bash", pattern: "git status|pwd", decision: "allow" },
    { tool: "bash", pattern: 'echo "a;b"', decision: "allow" },
    { tool: "bash", pattern: "curl .*", decision: "deny" },
  ]);
  for (const operator of [";", "&&", "||", "|", "\n"]) {
    assert.equal(engine.checkTool("bash", `git status ${operator} pwd`), "allow", operator);
    // Both segments are harmless inspection commands.
    assert.equal(engine.checkTool("bash", `git status ${operator} date`), "allow", operator);
    assert.equal(engine.checkTool("bash", `git status ${operator} touch file`), "ask", operator);
    assert.equal(engine.checkTool("bash", `git status ${operator} curl example.invalid`), "deny", operator);
  }
  for (const command of ["mygit status", "git status-more",
    "git status > file", "git status & pwd", "(git status)",
    "git status $OPTION", "git status $(date)", "git status `date`"]) {
    assert.equal(engine.checkTool("bash", command), "ask", command);
  }
  // Harmless inspection commands are allowed even without an explicit rule.
  assert.equal(engine.checkTool("bash", "git status --short"), "allow");
  assert.equal(engine.checkTool("bash", "echo git status"), "allow");
  assert.equal(engine.checkTool("bash", 'echo "a;b" && pwd'), "allow");
  assert.equal(engine.classifyBashCommand("git status; date"), "safe");
  assert.equal(engine.classifyBashCommand("git status; touch file"), "ask");
  assert.equal(engine.classifyBashCommand("git status-more"), "ask");
});

test("shell denylist reasons about commands, not blocked words in data", () => {
  const engine = new PermissionEngine();
  for (const command of [
    'echo "sudo mkfs reboot rm -rf / > /dev/sda"',
    "grep shutdown logs", "rg poweroff .", "echo $(echo hello) sudo",
    "echo hi # ; sudo id", "command -v sudo", "xargs echo rm -rf",
    "find / -name '-delete'", "echo 'bomb(){ bomb|bomb& };bomb'",
  ]) {
    assert.notEqual(engine.classifyBashCommand(command), "deny", command);
  }
  for (const command of [
    "rm -rf /etc", "rm -rf /mnt/data", "rm -rf ..", "rm -rf dir/../../target",
    'rm -rf "$TARGET"', "rm -rf /tmp/*", "rm --rec /etc", "rm -f /etc/passwd",
    "find ../ -delete", 'find "$TARGET" -delete', "echo hello >| /dev/sda",
    "echo hello &> /dev/sda", "> /dev/null sudo id", "xargs -n 1 sudo id",
    "find ./src -exec sudo id +", "echo ok; sudo id",
  ]) {
    assert.equal(engine.classifyBashCommand(command), "deny", command);
  }
});

test("safe classification rejects options that run helpers or change state", () => {
  const engine = new PermissionEngine();
  for (const command of [
    "rg TODO src", "rg -n -i 'a b' src", "grep -rn foo .", "git status --short", "git diff",
    "git diff --stat HEAD^", "git log --oneline -5", "git show HEAD", "git diff --no-ext-diff",
    "git branch", "git branch -a", "git branch --list 'feat/*'", "git branch --merged main",
    "git rev-parse HEAD", "git ls-files", "node --version", "date +%s", "file README.md",
  ]) {
    assert.equal(engine.classifyBashCommand(command), "safe", command);
    assert.equal(engine.checkTool("bash", command), "allow", command);
  }
  for (const command of [
    "rg --pre cat TODO", "rg --pre=./run.sh TODO", "rg TODO --pre ./run.sh", "rg '--pre=sh' x",
    "rg --pre-glob '*' x", "rg -z TODO", "rg -uz TODO", "rg --search-zip TODO", "rg --hostname-bin ./h x",
    "git diff --ext-diff", "git log -p --ext-diff", "git show --ext-diff HEAD", "git diff --ext",
    "git log --output=/tmp/out", "git diff --output /tmp/out", "git -c core.pager=sh log",
    "git --git-dir=/tmp/x status", "git -C ../other status", "git branch -D main", "git branch -d main",
    "git branch new-branch", "git branch -m old new", "git branch --set-upstream-to=origin/x",
    "git branch --delete main", "node --version script.js", "npm --version install x", "npm -v",
    "date -s 2020-01-01", "date --set=2020-01-01", "file -C -m magic", "nice ls", "timeout 5 ls",
  ]) {
    assert.equal(engine.classifyBashCommand(command), "ask", command);
    assert.equal(engine.checkTool("bash", command), "ask", command);
  }
});

test("explicit allow rules still authorize options the classifier rejects", () => {
  const engine = new PermissionEngine([{ tool: "bash", decision: "allow", pattern: "rg --pre .*" }]);
  assert.equal(engine.checkTool("bash", "rg --pre ./decompress TODO"), "allow");
  assert.equal(engine.checkTool("bash", "rg --pre ./decompress TODO > out"), "ask");
});

test("deny rules and a deny fallback take precedence over the safe classifier", () => {
  const denyAll = new PermissionEngine([], "deny");
  for (const command of ["ls", "git status", "rg TODO", "ls | grep x", "ls > out", "echo $(pwd)"]) {
    assert.equal(denyAll.checkTool("bash", command), "deny", command);
  }
  // A deny fallback does not override an explicit allow or ask rule.
  const allowed = new PermissionEngine([
    { tool: "bash", decision: "allow", pattern: "ls" },
    { tool: "bash", decision: "ask", pattern: "pwd" },
  ], "deny");
  assert.equal(allowed.checkTool("bash", "ls"), "allow");
  assert.equal(allowed.checkTool("bash", "pwd"), "ask");
  assert.equal(allowed.checkTool("bash", "ls && git status"), "deny");
  assert.equal(allowed.checkTool("bash", "ls > out"), "deny");
  for (const rules of [
    [{ tool: "bash", decision: "deny" }],
    [{ tool: "*", decision: "deny" }],
    [{ tool: "bash", decision: "deny", pattern: "git .*" }],
  ]) {
    const engine = new PermissionEngine(rules, "ask");
    assert.equal(engine.checkTool("bash", "git status"), "deny", JSON.stringify(rules));
    assert.equal(engine.checkTool("bash", "ls; git diff"), "deny", JSON.stringify(rules));
  }
  // Read-only tools allowed by default still honor a deny fallback.
  assert.equal(denyAll.checkTool("readFile", { path: "a" }, true), "deny");
});

test("wrapper options are parsed with their arity before finding the wrapped command", () => {
  const engine = new PermissionEngine([{ tool: "*", decision: "allow" }]);
  for (const command of [
    "nice -n 10 rm -rf /", "nice -n10 rm -rf /", "nice -10 rm -rf /", "nice --adjustment 5 rm -rf /",
    "nice --adj=5 rm -rf /", "exec -a name rm -rf /", "exec -cl rm -rf /", "exec -la name rm -rf /",
    "timeout 10 rm -rf /", "timeout -s KILL 10s rm -rf /", "timeout --signal=KILL -k 5 10 rm -rf /",
    "timeout --preserve-status 1 sudo id", "env -i rm -rf /", "env -u HOME rm -rf /", "env -C /tmp rm -rf /",
    "env - A=1 B=2 rm -rf /", "env -- rm -rf /", "env -S 'rm -rf /'", "env -S'sudo id'",
    "env --split-string='rm -rf /'", "busybox rm -rf /", "busybox sh -c 'rm -rf /'", "ionice -c 3 rm -rf /",
    "ionice -c3 -n7 sudo id", "stdbuf -oL -e 0 rm -rf /", "stdbuf --output=L rm -rf /", "nohup rm -rf /",
    "setsid -f rm -rf /", "taskset -c 0 rm -rf /", "time -p rm -rf /", "watch -n 1 rm -rf /",
    "command -p rm -rf /", "builtin exec rm -rf /", "nice timeout 5 env -i rm -rf /",
    "find . -exec nice -n 5 rm -rf / ;", "xargs timeout 5 sudo id",
  ]) {
    assert.equal(engine.checkTool("bash", command), "deny", command);
  }
  for (const command of [
    "nice -n 10 ls", "timeout 10 npm test", "env -u HOME node --version", "command -v rm",
    "command -V sudo", "ionice -p 123", "taskset -p 123", "env --help", "exec -a name ls",
  ]) {
    assert.notEqual(engine.checkTool("bash", command), "deny", command);
  }
});

test("ambiguous or malformed wrapper invocations are never classified as safe", () => {
  const engine = new PermissionEngine();
  // Unknown wrapper options cannot hide a dangerous command later in the words.
  for (const command of [
    "nice --mystery 3 rm -rf /", "timeout --unknown x 5 rm -rf /", "exec -z rm -rf /", "env -X rm -rf /",
    "nice --a 3 rm -rf /",
  ]) {
    assert.equal(engine.classifyBashCommand(command), "deny", command);
  }
  for (const command of [
    "nice", "timeout", "env", "exec", "env -S", "nice -n", "timeout 5", "nice --mystery ls",
    "strace ls", "unknown-wrapper ls", "nice\tls", "'nice' -n 5 ls",
  ]) {
    assert.equal(engine.classifyBashCommand(command), "ask", command);
  }
  // Pathologically ambiguous commands exhaust the analysis budget and fail closed.
  const words = Array.from({ length: 200 }, (_, index) => `--opt${index}`).join(" ");
  assert.equal(engine.classifyBashCommand(`nice --mystery ${words} rm -rf /`), "deny");
});

test("mayAsk is true whenever checkTool could ask for some arguments", () => {
  const engine = (rules, fallback) => new PermissionEngine(rules, fallback);
  const readRule = (decision, pattern) => ({ tool: "readFile", decision, ...(pattern ? { pattern } : {}) });
  assert.equal(engine([]).mayAsk("readFile", true), false);
  assert.equal(engine([]).mayAsk("readFile"), true);
  assert.equal(engine([], "deny").mayAsk("readFile"), false);
  assert.equal(engine([], "allow").mayAsk("readFile"), false);
  assert.equal(engine([], "allow").mayAsk("bash", true), true, "a shell command can always need approval");
  assert.equal(engine([readRule("ask", "secret")]).mayAsk("readFile", true), true);
  assert.equal(engine([readRule("ask", "secret")]).mayAsk("grep", true), false);
  assert.equal(engine([readRule("allow", "public"), { tool: "*", decision: "ask" }]).mayAsk("readFile", true), true);
  assert.equal(engine([readRule("deny"), readRule("ask")]).mayAsk("readFile", true), false, "the first rule answers every call");
  // A pattern can fail while it matches, which asks. A rule without a known decision is no answer.
  assert.equal(engine([readRule("deny", "secret")]).mayAsk("readFile", true), true);
  assert.equal(engine([readRule(undefined), readRule("ask", "secret")]).mayAsk("readFile", true), true);
  assert.equal(engine([readRule("maybe")]).mayAsk("readFile", true), true);

  // Against checkTool itself, over every list of up to two rules. It may be too careful, never too bold.
  const rules = ["readFile", "grep", "*"].flatMap((tool) => ["allow", "deny", "ask", undefined, "maybe"].flatMap((decision) =>
    [undefined, "a", "("].map((pattern) => ({ tool, decision, ...(pattern ? { pattern } : {}) }))));
  for (const list of [[], ...rules.map((rule) => [rule]), ...rules.flatMap((first) => rules.map((second) => [first, second]))]) {
    for (const fallback of ["allow", "deny", "ask"]) for (const allowByDefault of [true, false]) {
      const checked = engine(list, fallback);
      const asks = ["a.txt", "b.txt"].some((path) => !["allow", "deny"].includes(checked.checkTool("readFile", { path }, allowByDefault)));
      if (asks) assert.equal(checked.mayAsk("readFile", allowByDefault), true, JSON.stringify({ list, fallback, allowByDefault }));
    }
  }
});
