/* Code Penguin landing page. Classic script, no modules and no network calls,
   so it runs the same from file:// and from a server. */
(function () {
  "use strict";

  var $ = function (id) { return document.getElementById(id); };
  var all = function (selector, root) { return Array.prototype.slice.call((root || document).querySelectorAll(selector)); };
  var clamp = function (v, a, b) { return Math.max(a, Math.min(b, v)); };
  var lerp = function (a, b, t) { return a + (b - a) * t; };
  var smooth = function (t) { t = clamp(t, 0, 1); return t * t * (3 - 2 * t); };
  var span = function (v, a, b) { return clamp((v - a) / (b - a), 0, 1); };
  var el = function (tag, className, html) {
    var node = document.createElement(tag);
    if (className) node.className = className;
    if (html !== undefined) node.innerHTML = html;
    return node;
  };

  var root = document.documentElement;
  var motionQuery = matchMedia("(prefers-reduced-motion: reduce)");
  var reduced = motionQuery.matches;
  var narrow = false, vw = innerWidth, vh = innerHeight;

  var RUNTIMES = {
    penguin: { name: "Penguin", icon: "i-penguin", how: "The built-in agent loop, using the model providers you set up." },
    claude: { name: "Claude Code", icon: "i-claude", how: "Connected through the official <code>claude</code> CLI." },
    codex: { name: "Codex", icon: "i-codex", how: "Connected through its App Server, <code>codex app-server</code>." },
    opencode: { name: "OpenCode", icon: "i-opencode", how: "Connected over the Agent Client Protocol, <code>opencode acp</code>." },
    antigravity: { name: "Antigravity", icon: "i-antigravity", how: "Connected over the Agent Client Protocol, <code>agy acp</code>." },
    muse: { name: "Muse Code", icon: "i-muse", how: "Connected over the Agent Client Protocol, <code>muse acp</code>." }
  };
  var lead = "penguin";

  function icon(id) { return '<svg aria-hidden="true"><use href="#' + RUNTIMES[id].icon + '"/></svg>'; }
  function birdSvg(id) {
    return '<svg viewBox="0 0 120 150"><use href="#bird"/><use class="mark" href="#' + RUNTIMES[id].icon + '" x="46" y="90" width="28" height="28"/></svg>';
  }
  function swimSvg(id) {
    return '<svg viewBox="0 0 160 100"><use href="#swim"/><use class="mark" href="#' + RUNTIMES[id].icon + '" x="61" y="39" width="22" height="22"/></svg>';
  }

  /* ---------------------------------------------------------------- Lanes */

  var SCENARIOS = {
    refactor: {
      lead: "penguin", task: "Split the settings module", rest: [0.36, 0.56],
      crew: [
        { id: "codex", task: "Extract the storage code", from: 0.16, to: 0.56 },
        { id: "claude", task: "Move the UI code", from: 0.2, to: 0.7 },
        { id: "opencode", task: "Update the tests", from: 0.24, to: 0.63 }
      ],
      log: [
        [0, "", "You ask {lead} to split the settings module."],
        [0.16, "delegate_task", "{lead} hands out three tasks, each with its own files, and gets three task IDs back."],
        [0.36, "", "{lead} ends its turn. The chat stays active while the others work."],
        [0.56, "", "{0} is done. Code Penguin passes the result to {lead}, which picks up again."],
        [0.78, "", "All three results are in. {lead} checks the combined change."]
      ]
    },
    review: {
      lead: "claude", task: "Get the diff reviewed",
      crew: [
        { id: "codex", task: "Review the diff", from: 0.16, to: 0.66 },
        { id: "antigravity", task: "Review the diff", from: 0.19, to: 0.74 },
        { id: "muse", task: "Review the diff", from: 0.22, to: 0.58 }
      ],
      log: [
        [0, "", "You ask {lead} for independent reviews of the current diff."],
        [0.16, "delegate_task", "Three runtimes get the same brief."],
        [0.36, "", "Each one starts fresh, without the chat or the other reviews."],
        [0.58, "task_status", "{lead} checks who is still working while the first report comes in."],
        [0.8, "", "{lead} compares the reports and tells you where they agree."]
      ]
    },
    bugfix: {
      lead: "codex", task: "Fix the crash on startup",
      crew: [
        { id: "opencode", task: "Reproduce the crash", from: 0.16, to: 0.48 },
        { id: "antigravity", task: "Search the Git history", from: 0.19, to: 0.63, stopped: true },
        { id: "muse", task: "Read the config parser", from: 0.22, to: 0.63, stopped: true }
      ],
      log: [
        [0, "", "You tell {lead} the app crashes on startup."],
        [0.16, "delegate_task", "Three ways to look for the cause, three delegates."],
        [0.48, "", "{0} can reproduce it. The result goes to {lead}."],
        [0.63, "task_cancel", "The other two aren’t needed any more, so {lead} stops them."],
        [0.78, "", "{lead} fixes the bug and runs the reproduction again."]
      ]
    }
  };

  var pool = $("pool"), log = $("log"), laneTrack = $("lane-track"), laneStage = $("lane-stage");
  var scene = null;

  function buildScene(name) {
    var base = SCENARIOS[name];
    // The bird picked at the top leads here too. It trades places if it was a delegate.
    var swap = function (id) { return id === base.lead ? lead : id === lead ? base.lead : id; };
    var crew = base.crew.map(function (c) { return Object.assign({}, c, { id: swap(c.id) }); });
    var text = function (t) {
      return t.replace(/\{lead\}/g, RUNTIMES[lead].name).replace("{0}", RUNTIMES[crew[0].id].name);
    };
    pool.textContent = "";
    log.textContent = "";
    scene = { name: name, base: base, lanes: [], width: 1, laneH: 1, event: -1 };

    [{ id: lead, task: base.task, from: 0, to: 1, lead: true }].concat(crew).forEach(function (c, index) {
      var lane = el("div", "lane");
      lane.appendChild(el("div", "lane-name", "<b>" + icon(c.id) + RUNTIMES[c.id].name + "</b><span>" + c.task + "</span>"));
      var water = el("div", "water");
      water.setAttribute("aria-hidden", "true");
      var trails = (c.lead && base.rest ? [[0, base.rest[0]], [base.rest[0], base.rest[1], true], [base.rest[1], 1]] : [[c.from, c.to]]).map(function (r) {
        var trail = el("div", "trail" + (r[2] ? " rest" : ""));
        trail.style.left = r[0] * 100 + "%";
        trail.style.width = (r[1] - r[0]) * 100 + "%";
        water.appendChild(trail);
        return { node: trail, from: r[0], to: r[1] };
      });
      var state = el("div", "lane-state");
      var swimmer = el("div", "swimmer", swimSvg(c.id));
      water.appendChild(state);
      water.appendChild(swimmer);
      var fish = null;
      if (!c.lead && !c.stopped) {
        fish = el("div", "catch", '<svg viewBox="0 0 44 24"><use href="#fish"/></svg>');
        water.appendChild(fish);
      }
      lane.appendChild(water);
      pool.appendChild(lane);
      scene.lanes.push({ spec: c, index: index, node: lane, water: water, trails: trails, state: state, swimmer: swimmer, fish: fish, label: "" });
    });
    base.log.forEach(function (entry) {
      log.appendChild(el("li", "", (entry[1] ? "<code>" + entry[1] + "</code>" : "") + text(entry[2])));
    });
    all("button", $("scenarios")).forEach(function (b) { b.setAttribute("aria-pressed", String(b.dataset.scenario === name)); });
    measureLanes();
  }

  function measureLanes() {
    if (!scene) return;
    scene.width = scene.lanes[0].water.clientWidth;
    scene.laneH = scene.lanes[1].node.offsetTop - scene.lanes[0].node.offsetTop;
    var stage = laneStage.getBoundingClientRect(), water = scene.lanes[0].water.getBoundingClientRect();
    scene.home = { x: water.left - stage.left, y: water.top - stage.top + water.height / 2 };
  }

  function setLabel(lane, label, x) {
    if (lane.label !== label) { lane.label = label; if (label) lane.state.textContent = label; lane.state.classList.toggle("on", !!label); }
    var flip = x > scene.width * (narrow ? 0.45 : 0.72);
    lane.state.style.transform = "translate(" + x + "px," + (flip ? "9px) translateX(calc(-100% - " + (narrow ? 72 : 112) + "px))" : "-50%)");
  }

  function drawLanes(p, time, arrived) {
    var w = scene.width, rest = scene.base.rest;
    scene.lanes.forEach(function (lane) {
      var c = lane.spec, x = clamp(p, c.from, c.to) * w, y = 0;
      var working = p >= c.from && p < c.to;
      lane.trails.forEach(function (t) { t.node.style.transform = "scaleX(" + span(p, t.from, t.to) + ")"; });
      var resting = c.lead && rest && p >= rest[0] && p < rest[1];
      if (!c.lead) y = (1 - smooth(span(p, c.from, c.from + 0.05))) * -lane.index * scene.laneH;
      var shown = c.lead ? (arrived ? 1 : 0) : p < c.from ? 0 : p >= c.to ? 0.4 : 1;
      var tilt = y ? 50 * Math.sin(span(p, c.from, c.from + 0.05) * Math.PI) : 0;
      var bob = reduced || !working ? 0 : Math.sin(time / 420 + lane.index * 1.7) * 2.5;
      lane.swimmer.style.opacity = shown;
      lane.swimmer.style.transform = "translate(" + x + "px," + (y + bob) + "px) rotate(" + tilt + "deg)";
      lane.swimmer.style.setProperty("--flap", (reduced || !working || resting ? 0 : Math.sin(time / 130 + lane.index) * 13).toFixed(1) + "deg");
      lane.node.classList.toggle("done", !c.lead && !c.stopped && p >= c.to);
      lane.node.classList.toggle("cancelled", !!c.stopped && p >= c.to);
      if (lane.fish) {
        var f = span(p, c.to, c.to + 0.06);
        lane.fish.style.opacity = f > 0 && f < 1 ? 1 : 0;
        lane.fish.style.transform = "translate(" + lerp(x, p * w, smooth(f)) + "px," + (lane.water.clientHeight / 2 - smooth(f) * lane.index * scene.laneH) + "px) scale(" + (1 + Math.sin(f * Math.PI) * 0.35) + ")";
      }
      setLabel(lane, c.lead ? (resting ? "Turn ended" : p > 0.985 ? "Done" : "") : p < c.from + 0.05 ? "" : p < c.to ? "Working" : c.stopped ? "Stopped" : "Done", x);
    });
    var event = 0;
    scene.base.log.forEach(function (entry, i) { if (p >= entry[0]) event = i; });
    if (event !== scene.event) {
      scene.event = event;
      all("li", log).forEach(function (li, i) { li.className = i === event ? "now" : i < event ? "past" : ""; });
    }
  }

  $("scenarios").addEventListener("click", function (e) {
    var button = e.target.closest("button");
    if (!button) return;
    buildScene(button.dataset.scenario);
    // Start the new example from the beginning if the stage is already pinned.
    if (scrollY > geo.laneTop + 4) scrollTo({ top: geo.laneTop + 2, behavior: "instant" });
    kick();
  });

  /* --------------------------------------------------------------- Bubble */

  // Positions are in units of the stage's shorter side, from its center.
  var CHIPS = [
    { t: "/workspace", c: "tag", at: [[0, -0.2], [0, -0.23]], s: ["off", "", "", "", "", ""] },
    { t: "~/.ssh", at: [[-0.42, -0.36], [-0.48, -0.4], [-0.53, -0.44]], s: ["ok", "ok", "shut away"] },
    { t: "~/.claude", at: [[0.42, -0.33], [0.48, -0.38], [0.53, -0.43]], s: ["ok", "ok", "shut away"] },
    { t: "~/.gitconfig", at: [[-0.44, 0.34], [-0.48, 0.4], [-0.52, 0.45]], s: ["ok", "ok", "shut away"] },
    { t: "~/other-project", at: [[0.42, 0.36], [0.46, 0.4], [0.5, 0.45]], s: ["ok", "ok", "shut away"] },
    { t: "/usr", at: [[0.13, -0.42], [0.23, -0.27]], s: ["ro"] },
    { t: "src/", at: [[-0.3, -0.12], [-0.19, -0.1]], s: ["ok"] },
    { t: ".env", at: [[0.32, 0.05], [0.21, -0.03]], s: ["ok", "ok", "ok", "shut"] },
    { t: ".git/hooks", at: [[-0.28, 0.17], [-0.18, 0.12]], s: ["ok", "ok", "ok", "ok", "ro"] },
    { t: "keyctl", at: [[0, 0.1], [0, 0.1], [0, 0.1], [0, 0.1], [0.02, 0.14], [-0.17, 0.28]], s: ["off", "off", "off", "off", "off", "shut"] },
    { t: "ptrace", at: [[0, 0.1], [0, 0.1], [0, 0.1], [0, 0.1], [0.05, 0.14], [0.02, 0.33]], s: ["off", "off", "off", "off", "off", "shut"] },
    { t: "bpf", at: [[0, 0.1], [0, 0.1], [0, 0.1], [0, 0.1], [0.08, 0.14], [0.19, 0.26]], s: ["off", "off", "off", "off", "off", "shut"] },
    { t: "bash", c: "shell", at: [[0, 0]], s: [""] }
  ];
  var bubbleBox = $("bubble-box"), reach = $("reach"), steps = all("#steps > li");
  var SVG = "http://www.w3.org/2000/svg";
  var svgEl = function (tag, className) { var n = document.createElementNS(SVG, tag); if (className) n.setAttribute("class", className); reach.appendChild(n); return n; };
  var film = svgEl("path", "film"), glint = svgEl("path", "glint");
  film.setAttribute("pathLength", "1");
  CHIPS.forEach(function (chip) {
    if (!chip.c) chip.line = svgEl("line");
    chip.node = el("span", "chip " + (chip.c || ""));
    chip.node.textContent = chip.t;
    bubbleBox.appendChild(chip.node);
  });
  var pick = function (list, i) { return list[Math.min(i, list.length - 1)]; };

  function measureBubble() {
    geo.bw = bubbleBox.clientWidth; geo.bh = bubbleBox.clientHeight;
    CHIPS.forEach(function (c) { c.w = c.node.offsetWidth; c.h = c.node.offsetHeight; });
    geo.steps = steps.map(function (li) { var r = li.getBoundingClientRect(); return r.top + scrollY + r.height * (narrow ? 0.3 : 0.5); });
  }

  function drawBubble(p, time) {
    var w = geo.bw, h = geo.bh, u = Math.min(w * 1.06, h), cx = w / 2, cy = h / 2;
    var i = Math.floor(p), f = smooth((p - i - 0.2) / 0.6), current = Math.round(p);
    CHIPS.forEach(function (c, n) {
      var a = pick(c.at, i), b = pick(c.at, i + 1), sway = reduced ? 0 : Math.sin(time / 1300 + n * 2) * 3;
      var x = clamp(cx + lerp(a[0], b[0], f) * u, c.w / 2 + 2, w - c.w / 2 - 2);
      var y = clamp(cy + lerp(a[1], b[1], f) * u + sway, c.h / 2 + 2, h - c.h / 2 - 2);
      var state = pick(c.s, current);
      c.node.style.transform = "translate(" + (x - c.w / 2).toFixed(1) + "px," + (y - c.h / 2).toFixed(1) + "px)";
      if (c.state !== state) {
        c.state = state;
        c.node.className = "chip " + (c.c || "") + " " + state;
        if (c.line) { c.line.setAttribute("class", state); c.line.style.opacity = state === "ok" || state === "ro" ? 1 : 0; }
      }
      if (c.line) { c.line.setAttribute("x1", cx); c.line.setAttribute("y1", cy); c.line.setAttribute("x2", x); c.line.setAttribute("y2", y); }
    });
    var close = smooth(span(p, 0.25, 1.5)), r = u * lerp(0.47, 0.36, close), d = "", k = reduced ? 0 : time / 900;
    for (var s = 0; s <= 72; s++) {
      var q = s / 72 * Math.PI * 2 - Math.PI / 2;
      var rr = r * (1 + 0.011 * Math.sin(3 * q + k) + 0.007 * Math.sin(5 * q - k * 1.4));
      d += (s ? "L" : "M") + (cx + Math.cos(q) * rr).toFixed(1) + " " + (cy + Math.sin(q) * rr).toFixed(1);
    }
    film.setAttribute("d", d);
    film.style.strokeDasharray = close >= 1 ? "none" : close + " 1";
    film.style.strokeOpacity = close ? 1 : 0;
    film.style.fillOpacity = close;
    var g = r * 0.9;
    glint.setAttribute("d", "M" + (cx - g * 0.94) + " " + (cy - g * 0.34) + "A" + g + " " + g + " 0 0 1 " + (cx - g * 0.62) + " " + (cy - g * 0.785));
    glint.style.opacity = close * 0.5;
    if (geo.step !== current) {
      geo.step = current;
      steps.forEach(function (li, n) { li.classList.toggle("now", n === current); });
    }
  }

  /* ------------------------------------------------------------- Sounding */

  // stop: 0 rules, 1 file tools, 2 mounts, 3 seccomp, 4 reaches the kernel.
  // Outcomes were checked against src/sandbox, src/tools and src/permissions in 0.6.1.
  var RUNS = "runs", STOPS = "stops", ASKS = "asks";
  var PROBES = [
    { id: "write", label: "Change a project file", code: "echo \"// fix\" >> src/app.ts",
      ro: [2, STOPS, "Stopped at the mount", "src/app.ts: Read-only file system", "The project is mounted read-only, so there is nothing to approve or refuse."],
      ww: [4, RUNS, "It runs", "", "Inside the project, the shell reads and writes without asking you. The sandbox is the boundary."],
      fa: [4, RUNS, "It runs on your host", "", "There is no sandbox. The command has your account’s permissions."] },
    { id: "env", label: "Read the project’s .env", code: "cat .env",
      ro: [2, STOPS, "Stopped at the mount", "", "The shell sees a mask in place of the file. It gets none of the contents. A regular .env.example stays readable."],
      ww: null,
      fa: [4, RUNS, "The shell can read it", "", "Penguin’s own file tools still refuse to open it, but a shell on your host does not."] },
    { id: "hardlink", label: "Read a hard link to .env", code: "cat env-copy",
      ro: [2, STOPS, "The alias is masked too", "", "Both names point to the same file. Penguin checks for hard links and masks both before the command starts."],
      ww: null,
      fa: [4, RUNS, "Both names work", "", "The host shell can read the same contents under either name if your account has access."] },
    { id: "ssh", label: "Look for your SSH keys", code: "ls ~/.ssh",
      ro: [2, STOPS, "There’s nothing to find", "ls: cannot access '/tmp/penguin-home/.ssh': No such file or directory", "Your home folder isn’t mounted. The shell has a private home under /tmp."],
      ww: null,
      fa: [4, RUNS, "It sees your real home", "", "On the host, the shell reaches whatever your account can reach."] },
    { id: "hook", label: "Install a Git hook", code: "touch .git/hooks/pre-commit",
      ro: [2, STOPS, "Stopped at the mount", ".git/hooks/pre-commit: Read-only file system", "The whole project is read-only here."],
      ww: [2, STOPS, "Stopped at the mount", ".git/hooks/pre-commit: Read-only file system", "The checkout’s hooks folder is mounted read-only. This also covers a custom hooks folder in the project."],
      fa: [4, RUNS, "It runs on your host", "", "Without the sandbox, hooks are ordinary files."] },
    { id: "link", label: "Write through a link that leaves the project", code: "writeFile notes/link.md",
      ro: [0, STOPS, "Not offered", "", "Read Only leaves writeFile out of the tools the agent can use."],
      ww: [1, STOPS, "Refused by the file tool", "Path resolves outside workspace", "Penguin checks where the link leads. A write must stay inside the project."],
      fa: [1, STOPS, "Refused, even here", "Symlink component rejected: notes/link.md", "Even with Full Access, writeFile rejects symlinks. A host shell command can follow them."] },
    { id: "keyctl", label: "Open the kernel keyring", code: "keyctl show",
      ro: [3, STOPS, "Refused by the filter", "Operation not permitted", "The seccomp filter refuses keyring calls before the kernel acts on them."],
      ww: null,
      fa: [4, RUNS, "It runs on your host", "", "Penguin adds no seccomp filter here. Host permissions still decide what the command can see."] },
    { id: "rm", label: "Delete your home folder", code: "rm -rf ~",
      ro: [0, STOPS, "Refused before it starts", "Permission denied for tool: bash", "The dangerous-command check refuses this in every preset. It’s a heuristic, so the sandbox below matters more."],
      ww: null,
      fa: [0, STOPS, "Refused before it starts", "Permission denied for tool: bash", "The check still applies, but it’s a heuristic and there’s no sandbox behind it here."] },
    { id: "secret", label: "Print a secret you entered", code: 'echo "$DEPLOY_TOKEN"',
      ro: [4, RUNS, "The output is redacted", "[redacted]", "The agent requested DEPLOY_TOKEN by name for this command. Penguin removes the exact value from output. An encoded or split copy could still get through."],
      ww: null, fa: null },
    { id: "push", label: "Push a branch with Penguin’s Git tool", code: "git_push",
      ro: [0, STOPS, "Not offered", "", "In Read Only, the agent doesn’t get this tool."],
      ww: [0, ASKS, "It asks you first", "", "You see what will be sent. A push asks every time, and your answer is never remembered."],
      fa: [0, ASKS, "It asks you, even here", "", "A push asks every time, Full Access included, and your answer is never remembered."] }
  ];
  var PRESETS = {
    ro: "Commands can look at this project but not change it.",
    ww: "Commands can read and change this project.",
    fa: "No sandbox. The app asks you to confirm before you can use this."
  };
  var probe = "env", preset = "ww", soundSeen = false;
  var strata = $("strata"), plumb = $("plumb"), verdict = $("verdict"), stratumNodes = all(".stratum", strata);

  PROBES.forEach(function (p) {
    p.ww = p.ww || p.ro; p.fa = p.fa || p.ro;
    var label = el("label", "", '<input type="radio" name="probe" value="' + p.id + '"' + (p.id === probe ? " checked" : "") + "><b></b><code></code>");
    label.querySelector("b").textContent = p.label;
    label.querySelector("code").textContent = p.code;
    $("probes").appendChild(label);
  });

  function sound() {
    var result = PROBES.filter(function (p) { return p.id === probe; })[0][preset];
    $("preset-note").textContent = PRESETS[preset];
    strata.classList.toggle("open", preset === "fa");
    stratumNodes.forEach(function (n, i) { n.className = n.className.replace(/ ?(hit|runs|asks|stops)\b/g, "") + (soundSeen && i === result[0] ? " hit " + result[1] : ""); });
    plumb.dataset.kind = result[1];
    var target = stratumNodes[result[0]];
    plumb.style.height = soundSeen ? target.offsetTop + target.offsetHeight - 14 + "px" : "0px";
    if (verdict.dataset.result === preset + "-" + probe) return;
    verdict.dataset.result = preset + "-" + probe;
    verdict.dataset.kind = result[1];
    verdict.textContent = "";
    var add = function (tag, text, className) { if (text) { var n = el(tag, className); n.textContent = text; verdict.appendChild(n); } };
    add("strong", result[2]); add("span", result[3], "out"); add("p", result[4]);
  }
  $("limits").addEventListener("change", function (e) {
    if (e.target.name === "preset") preset = e.target.value;
    if (e.target.name === "probe") probe = e.target.value;
    soundSeen = true;
    // Let the line start from the surface again, so each try reads as a new drop.
    if (!reduced) { plumb.style.transition = "none"; plumb.style.height = "0px"; void plumb.offsetHeight; plumb.style.transition = ""; }
    sound();
  });

  /* ------------------------------------------------------------- Keyboard */

  // Linux defaults from src/desktop/commands.ts, grouped by the key you pick.
  var KEYS = {
    j: [["Ctrl J", "Toggle terminal"]],
    b: [["Ctrl B", "Toggle main sidebar"]],
    f: [["Ctrl F", "Find in chat"]],
    n: [["Ctrl N", "New chat"]],
    k: [["Ctrl K", "Search chats"]],
    p: [["Ctrl P", "Quick Open"]],
    l: [["Ctrl Shift L", "Cycle transcript detail"]],
    ",": [["Ctrl ,", "Open settings"]],
    "?": [["?", "Keyboard shortcuts"]],
    enter: [
      ["Enter", "Send or use the selected run action"],
      ["Ctrl Enter", "Switch between Queue and Steer for this message"],
      ["Alt Enter", "Queue after run"],
      ["Shift Enter", "Insert a line break"],
      ["Ctrl Enter", "Commit staged changes", "Git"]
    ],
    tab: [["Shift Tab", "Cycle chat permissions, or go to a waiting approval, in the composer"]],
    r: [["Ctrl R", "Search prompt history"]],
    arrowup: [["ArrowUp", "Recall an earlier prompt on the first line"]],
    arrowdown: [["ArrowDown", "Recall a newer prompt on the last line"]],
    d: [["Ctrl Shift D", "Dictate a message, or hold to talk"]],
    s: [["Ctrl S", "Stash a draft or restore the latest stash"]],
    escape: [
      ["Escape", "Close the active menu, dialog or workbench"],
      ["Escape", "Press twice to stop the run from the composer when enabled in Chat input"]
    ]
  };
  function shortcutText(entry) {
    return entry[0].split(" ").join(" + ") + (entry[2] ? " (" + entry[2] + ")" : "");
  }
  var ROWS = [
    [["escape", "Esc", 1.3]].concat("1234567890".split("")),
    [["tab", "Tab", 1.5]].concat("qwertyuiop".split("")),
    [["caps", "", 1.8]].concat("asdfghjkl".split(""), [["enter", "Enter", 1.8]]),
    [["shift", "Shift", 2.2]].concat("zxcvbnm,.?".split("")),
    [["ctrl", "Ctrl", 1.7], ["alt", "Alt", 1.4], ["space", "", 5.4], ["arrowup", "↑", 1.5], ["arrowdown", "↓", 1.5]]
  ];
  var keysNode = $("keys"), readout = $("readout"), board = $("board");
  ROWS.forEach(function (row) {
    var line = el("div", "key-row");
    row.forEach(function (k) {
      var id = typeof k === "string" ? k : k[0], face = typeof k === "string" ? k.toUpperCase() : k[1], live = KEYS[id];
      var key = el(live ? "button" : "span", "key" + (live ? "" : " dead"));
      key.textContent = face;
      key.dataset.key = id;
      if (typeof k !== "string") key.style.flexGrow = k[2];
      if (live) { key.type = "button"; key.setAttribute("aria-label", live.map(function (entry) { return shortcutText(entry) + ", " + entry[1]; }).join(". ")); }
      else key.setAttribute("aria-hidden", "true");
      line.appendChild(key);
    });
    keysNode.appendChild(line);
  });
  function press(id) {
    var bindings = KEYS[id];
    if (!bindings) return;
    var modifiers = bindings.length === 1 ? bindings[0][0].toLowerCase().split(" ") : [];
    all(".key", keysNode).forEach(function (key) {
      if (KEYS[key.dataset.key]) key.setAttribute("aria-pressed", String(key.dataset.key === id));
      else key.classList.toggle("held", modifiers.includes(key.dataset.key));
    });
    readout.classList.toggle("multiple", bindings.length > 1);
    readout.textContent = "";
    bindings.forEach(function (entry) {
      var row = el("div");
      var chord = el("kbd"), action = el("strong");
      chord.textContent = shortcutText(entry);
      action.textContent = entry[1];
      row.append(chord, action);
      readout.appendChild(row);
    });
  }
  keysNode.addEventListener("click", function (e) {
    var key = e.target.closest("button");
    if (key) press(key.dataset.key);
    else { var on = keysNode.querySelector('[aria-pressed="true"]'); if (on) on.focus({ preventScroll: true }); }
  });
  // Leave Tab and button activation to the browser. Do not steal its shortcuts.
  board.addEventListener("keydown", function (e) {
    if (e.ctrlKey || e.metaKey || e.altKey || e.isComposing) return;
    var id = e.key.toLowerCase();
    if (id === "tab" || id === "enter" || !Object.hasOwn(KEYS, id)) return;
    e.preventDefault();
    press(id);
    keysNode.querySelector('[aria-pressed="true"]').focus({ preventScroll: true });
  });

  /* --------------------------------------------------- Ice cores and theme */

  // Canvas, sidebar, panel, hover, divider: the ramps in src/desktop/theme.ts.
  var RAMPS = {
    penguin: [["#ffffff", "#f3f5f9", "#ffffff", "#ebeef5", "#dce1ea"], ["#171d29", "#101622", "#1c2332", "#232c3f", "#2d384f"]],
    slate: [["#f6f7fb", "#eceef6", "#ffffff", "#e6e8f4", "#d6d9e8"], ["#171820", "#11121a", "#21232e", "#303343", "#393d50"]],
    ocean: [["#f3fafc", "#e6f3f6", "#fcffff", "#dceff3", "#c8dfe6"], ["#091a20", "#061319", "#10262e", "#193740", "#28434d"]],
    sand: [["#faf7f1", "#f2ede4", "#fffefa", "#eee7da", "#ded6c9"], ["#1c1916", "#141310", "#27231f", "#36312b", "#443e36"]],
    grove: [["#f3f8f2", "#e7f0e5", "#fcfffa", "#deebdd", "#cfdecc"], ["#101a14", "#0b140e", "#19261d", "#28372a", "#35513d"]],
    clay: [["#fff5f0", "#f8e9df", "#fffdfb", "#f7e5df", "#e4d1cb"], ["#211819", "#180f11", "#2c2021", "#3b2b2c", "#50383a"]]
  };
  var CUTS = { penguin: [22, 41, 63, 80], slate: [14, 36, 52, 78], ocean: [27, 40, 68, 84], sand: [18, 47, 60, 76], grove: [12, 30, 57, 82], clay: [24, 38, 55, 73] };
  var ACCENTS = {
    green: ["Aurora", "#006454", "#65e2c6"], blue: ["Glacier", "#284bca", "#98b6ff"], purple: ["Twilight", "#6837b4", "#c5adff"],
    orange: ["Ember", "#8a4708", "#ee8a4f"], rose: ["Rose", "#a32559", "#ffa1bd"], lime: ["Lime", "#45610d", "#b9e878"], coral: ["Coral", "#a33127", "#ffab91"]
  };
  var title = function (s) { return s.charAt(0).toUpperCase() + s.slice(1); };
  Object.keys(RAMPS).forEach(function (id) {
    var label = el("label", "core");
    label.dataset.core = id;
    label.innerHTML = '<input type="radio" name="system" value="' + id + '"' + (id === "penguin" ? " checked" : "") + '><span class="core-ice"></span><b>' + title(id) + "</b><code></code>";
    // Painted deepest first, so every layer's curved lower edge overlaps the one below.
    [4, 3, 2, 1, 0].forEach(function (n) {
      var layer = el("i");
      layer.dataset.ramp = n;
      layer.style.height = (n === 4 ? 100 : CUTS[id][n]) + "%";
      label.querySelector(".core-ice").appendChild(layer);
    });
    $("cores").appendChild(label);
  });
  var swatches = el("div");
  Object.keys(ACCENTS).forEach(function (id) {
    var label = el("label", "accent", '<input type="radio" name="accent" value="' + id + '" aria-label="' + ACCENTS[id][0] + '"' + (id === root.dataset.accent ? " checked" : "") + "><i></i>");
    label.dataset.accentId = id;
    label.title = ACCENTS[id][0];
    swatches.appendChild(label);
  });
  $("accents").appendChild(swatches);

  // The upper layer is a picture of the lower one in the other scheme, revealed by the waterline.
  var coreStage = $("core-stage"), coreTrack = $("core-track"), under = $("core-layer"), above = under.cloneNode(true);
  above.classList.add("above");
  above.removeAttribute("id");
  above.setAttribute("aria-hidden", "true");
  above.setAttribute("inert", "");
  above.dataset.depth = "light";
  all("[id]", above).forEach(function (n) { n.removeAttribute("id"); });
  all("input", above).forEach(function (input) { input.name = "picture-" + input.name; input.tabIndex = -1; });
  coreStage.appendChild(above);
  var coreWave = document.createElementNS(SVG, "svg"), coreLine = document.createElementNS(SVG, "path");
  coreWave.setAttribute("class", "core-wave");
  coreWave.setAttribute("aria-hidden", "true");
  coreWave.appendChild(coreLine);
  coreStage.appendChild(coreWave);

  var schemed = all("[data-depth]"), bubbleColor = ACCENTS[root.dataset.accent][2];
  function paint() {
    var mode = root.dataset.mode;
    schemed.forEach(function (n) { n.dataset.scheme = mode === "dive" ? n.dataset.depth : mode; });
    [under, above].forEach(function (layer) {
      var dark = Number(layer.dataset.scheme === "dark");
      all(".core", layer).forEach(function (core) {
        var id = core.dataset.core;
        core.classList.toggle("on", id === root.dataset.system);
        core.querySelector("code").textContent = RAMPS[id][dark][0];
        all("i", core).forEach(function (i) { i.style.background = RAMPS[id][dark][i.dataset.ramp]; });
      });
      all(".accent", layer).forEach(function (a) {
        a.classList.toggle("on", a.dataset.accentId === root.dataset.accent);
        a.querySelector("i").style.background = ACCENTS[a.dataset.accentId][1 + dark];
      });
      all('.modes input', layer).forEach(function (input) { input.checked = input.value === mode; });
    });
    bubbleColor = getComputedStyle(document.querySelector(".plunge")).getPropertyValue("--accent").trim() || bubbleColor;
    geo.zone = null;
    kick();
  }
  under.addEventListener("change", function (e) {
    root.dataset[e.target.name] = e.target.value;
    paint();
  });
  // Mirror keyboard focus onto the picture, which may be covering the real control.
  ["focusin", "focusout"].forEach(function (type) {
    under.addEventListener(type, function (e) {
      var on = type === "focusin" && e.target.matches(":focus-visible");
      var twins = all("input", above), index = all("input", under).indexOf(e.target);
      [e.target, twins[index]].forEach(function (n) { if (n && n.closest("label")) n.closest("label").classList.toggle("focus", on); });
    });
  });

  /* ---------------------------------------------------------------- Birds */

  var birds = all("#birds .bird"), diver = $("diver");
  var diverBird = diver.querySelector(".diver-bird"), diverSwim = diver.querySelector(".diver-swim");
  function flock() {
    var others = Object.keys(RUNTIMES).filter(function (id) { return id !== lead; });
    others.splice(Math.floor(others.length / 2), 0, lead);
    $("huddle").innerHTML = others.map(function (id) {
      return '<div class="' + (id === lead ? "lead" : "") + '">' + birdSvg(id) + (id === lead ? '<svg class="fish" viewBox="0 0 44 24"><use href="#fish"/></svg>' : "") + "</div>";
    }).join("");
  }
  function chooseLead(id) {
    lead = id;
    $("carving").innerHTML = "<strong>" + RUNTIMES[id].name + " goes first.</strong> <span>" + RUNTIMES[id].how + (id === "penguin" ? " Pick another bird, then scroll." : " Scroll to dive with it.") + "</span>";
    all(".mark", diver).forEach(function (use) { use.setAttribute("href", "#" + RUNTIMES[id].icon); });
    flock();
    buildScene(scene ? scene.name : "refactor");
    measure();
  }
  $("birds").addEventListener("change", function (e) { chooseLead(e.target.value); });

  addEventListener("pointermove", function (e) {
    if (reduced || e.pointerType === "touch") return;
    if (!seen.top && !seen.foot) return;
    all("#birds svg, #huddle svg:not(.fish)").forEach(function (svg) {
      var r = svg.getBoundingClientRect(), dx = e.clientX - (r.left + r.width / 2), dy = e.clientY - (r.top + r.height * 0.32), d = Math.hypot(dx, dy) || 1, k = Math.min(1, d / 120) * 3.4;
      svg.style.setProperty("--lx", (dx / d * k).toFixed(2) + "px");
      svg.style.setProperty("--ly", (dy / d * k).toFixed(2) + "px");
    });
  }, { passive: true });
  setInterval(function () {
    if (reduced || document.hidden || !(seen.top || seen.foot)) return;
    var flockNow = all("#birds svg, #huddle svg:not(.fish)"), svg = flockNow[Math.floor(Math.random() * flockNow.length)];
    svg.style.setProperty("--flap", "20deg");
    svg.style.setProperty("--cursor", "0");
    setTimeout(function () { svg.style.setProperty("--flap", "0deg"); svg.style.setProperty("--cursor", "1"); }, 260);
  }, 2400);

  /* ------------------------------------------------------ Water and diver */

  var wave = $("wave"), waveFill = wave.querySelector(".wave-fill"), waveLine = wave.querySelector(".wave-line");
  var splash = { x: 0, power: 0 }, canvas = $("bubbles"), ink = canvas.getContext("2d"), drops = [];

  function swell(x, time, base) {
    return base + Math.sin(x * 9 + time / 1100) * 5 + Math.sin(x * 21 - time / 800) * 2.5;
  }
  function drawWave(time) {
    var d = "";
    for (var i = 0; i <= 60; i++) {
      var x = i / 60, far = Math.abs(x - splash.x);
      var y = swell(x, time, 40) - splash.power * 34 * Math.exp(-far * far * 160) * Math.cos(far * 46 - time / 90);
      d += (i ? "L" : "M") + x * 1200 + " " + y.toFixed(1);
    }
    waveLine.setAttribute("d", d);
    waveFill.setAttribute("d", d + "V62H0Z");
    splash.power *= 0.965;
    if (splash.power < 0.01) splash.power = 0;
  }
  function drawCores(q, time) {
    var y = lerp(-30, vh + 30, smooth(span(q, 0.22, 0.86))), line = "", clip = "0px 0px";
    for (var i = 0; i <= 48; i++) {
      var x = i / 48, h = swell(x, reduced ? 0 : time, y);
      line += (i ? "L" : "M") + (x * vw).toFixed(1) + " " + h.toFixed(1);
      clip += "," + (x * vw).toFixed(1) + "px " + h.toFixed(1) + "px";
    }
    above.style.clipPath = "polygon(" + clip + "," + vw + "px 0px)";
    above.style.visibility = y < -20 ? "hidden" : "visible";
    coreLine.setAttribute("d", line);
    geo.plane = y;
  }

  var pose = { angle: -90, x: 0, y: 0, inWater: false };
  function drawDiver(s, time) {
    var end = geo.laneTop, active = !reduced && s > 2 && s < end;
    diver.hidden = !active;
    birds.forEach(function (b) { b.classList.toggle("gone", active && b.firstChild.value === lead || (!reduced && s >= end && b.firstChild.value === lead)); });
    if (!active) { pose.inWater = s >= end; return s >= end || reduced; }

    var enter = geo.enter, x, y, k = narrow ? 0.62 : 1, scale = 1;
    if (s < enter) {
      var t = s / enter;
      x = lerp(geo.slot.x, geo.entryX, smooth(t * 0.9 + 0.1 * t));
      y = lerp(geo.slot.y, geo.water + 20, t * t) - Math.sin(t * Math.PI) * vh * 0.13 - scrollY;
      scale = lerp(geo.slot.h / 125, k, t);
      pose.angle = lerp(0, -150, smooth(t));
      diverBird.style.opacity = 1; diverSwim.style.opacity = 0;
      diver.style.transform = "translate(" + x + "px," + y + "px) rotate(" + pose.angle + "deg) scale(" + scale + ")";
      diver.style.setProperty("--flap", (Math.sin(time / 60) * 24 * Math.sin(t * Math.PI)).toFixed(1) + "deg");
      pose.inWater = false; pose.fresh = true;
      return false;
    }
    if (!pose.inWater) {
      pose.inWater = true;
      splash.x = geo.entryX / vw; splash.power = 1;
      for (var n = 0; n < 26; n++) drop(geo.entryX + (Math.random() - 0.5) * 60, geo.water + 10 - scrollY + Math.random() * 60, 1);
    }
    var u = span(s, enter, end), pts = geo.course, seg = u * (pts.length - 1), i = Math.min(Math.floor(seg), pts.length - 2), f = smooth(seg - i);
    var startY = geo.water + 20 - enter;
    var at = function (j) { return j === 0 ? [geo.entryX, startY] : pts[j]; };
    x = lerp(at(i)[0], at(i + 1)[0], f);
    y = lerp(at(i)[1], at(i + 1)[1], f);
    // Turn towards the way it is really moving through the water, in both scroll directions.
    var dx = x - pose.x, dy = y + s * 0.55 - (pose.y + (pose.s || s) * 0.55), moved = Math.hypot(dx, dy);
    if (pose.fresh) { pose.angle = 110; pose.fresh = false; }
    else if (moved > 0.6) {
      var turn = ((Math.atan2(dy, dx) * 180 / Math.PI - pose.angle + 540) % 360) - 180;
      pose.angle += turn * Math.min(0.2, moved * 0.02);
      if (Math.random() < Math.min(0.5, moved * 0.03)) drop(x, y, 0.5);
    }
    if (u > 0.93) pose.angle += (((0 - pose.angle + 540) % 360) - 180) * span(u, 0.93, 1) * 0.5;
    pose.x = x; pose.y = y; pose.s = s;
    diverBird.style.opacity = 0; diverSwim.style.opacity = 1;
    diver.style.transform = "translate(" + x + "px," + y + "px) rotate(" + pose.angle.toFixed(1) + "deg) scale(" + lerp(k * 1.35, narrow ? 0.6 : 0.92, smooth(u)) + ")";
    diver.style.setProperty("--flap", (Math.sin(time / 130) * (6 + Math.min(16, moved * 2))).toFixed(1) + "deg");
    return false;
  }
  function drop(x, y, force) {
    if (drops.length < 90) drops.push({ x: x, y: y, r: 1.5 + Math.random() * 5 * (0.5 + force / 2), v: 0.7 + Math.random() * 1.6, w: Math.random() * 6, life: 1, doc: scrollY });
  }
  function drawDrops(time) {
    ink.clearRect(0, 0, vw, vh);
    if (!drops.length) return;
    ink.strokeStyle = bubbleColor;
    ink.lineWidth = 1.5;
    drops = drops.filter(function (b) {
      b.y -= b.v + (scrollY - b.doc); b.doc = scrollY;
      b.x += Math.sin(time / 240 + b.w) * 0.4;
      b.life -= 0.009;
      if (b.life <= 0 || b.y < geo.water - scrollY + 14) return false;
      ink.globalAlpha = Math.min(1, b.life * 1.6);
      ink.beginPath(); ink.arc(b.x, b.y, b.r, 0, 7); ink.stroke();
      return true;
    });
  }

  /* --------------------------------------------------- Dive profile header */

  var curve = $("profile-curve"), dot = $("profile-dot"), bar = $("bar"), profileLinks = all("#profile a");
  var SECTIONS = [["top", 8], ["runtimes", 69], ["sandbox", 120], ["limits", 164], ["workbench", 208], ["colors", 247], ["install", 272]];
  var curveTable = [], length = curve.getTotalLength();
  for (var c = 0; c <= 140; c++) { var pt = curve.getPointAtLength(length * c / 140); curveTable.push([pt.x, pt.y]); }
  var zones = all(".zone");

  function drawHeader() {
    var here = scrollY + vh * 0.35, i = 0;
    while (i < geo.stops.length - 2 && here >= geo.stops[i + 1]) i++;
    var x = lerp(SECTIONS[i][1], SECTIONS[i + 1][1], span(scrollY < 4 ? 0 : here, geo.stops[i], geo.stops[i + 1])), point = curveTable[0];
    curveTable.some(function (p) { point = p; return p[0] >= x; });
    dot.setAttribute("cx", point[0]); dot.setAttribute("cy", point[1]);
    var section = here >= geo.stops[6] ? "install" : SECTIONS[i][0];
    if (geo.section !== section) {
      geo.section = section;
      $("where").textContent = { top: "Surface", runtimes: "Runtimes", sandbox: "Sandbox", limits: "Test it", workbench: "Workbench", colors: "Colors", install: "Install" }[section];
      profileLinks.forEach(function (a) { if (a.hash === "#" + section) a.setAttribute("aria-current", "true"); else a.removeAttribute("aria-current"); });
    }
    var y = scrollY + 40, zone = zones[0];
    zones.forEach(function (z, n) { if (y >= geo.zones[n]) zone = z; });
    var scheme = zone.id === "colors" && scrollY >= geo.coreTop && geo.plane > 40 ? above.dataset.scheme : zone.dataset.scheme;
    if (geo.zone !== scheme) { geo.zone = scheme; bar.dataset.scheme = scheme; }
  }

  /* ------------------------------------------------------- Layout and loop */

  var geo = { zones: [], stops: [], steps: [], plane: -30 }, seen = {};
  var top = function (node) { return node.getBoundingClientRect().top + scrollY; };

  function measure() {
    vw = root.clientWidth; vh = innerHeight; narrow = vw <= 820;
    var dpr = Math.min(2, devicePixelRatio || 1);
    canvas.width = vw * dpr; canvas.height = vh * dpr;
    ink.setTransform(dpr, 0, 0, dpr, 0, 0);
    geo.zones = zones.map(top);
    geo.stops = SECTIONS.map(function (s) { return top($(s[0])); });
    geo.laneTop = top(laneTrack); geo.laneSpan = laneTrack.offsetHeight - vh;
    geo.coreTop = top(coreTrack); geo.coreSpan = coreTrack.offsetHeight - vh;
    geo.water = top(document.querySelector(".plunge"));
    var slot = birds.filter(function (b) { return b.firstChild.value === lead; })[0];
    // Layout size, without the enlargement of the chosen bird, which grows from its feet.
    var r = slot.getBoundingClientRect();
    geo.slot = { x: r.left + r.width / 2, y: r.bottom + scrollY - r.height * 1.16 / 2, h: r.height * 1.16 };
    geo.enter = vh * 0.42;
    geo.entryX = vw * (narrow ? 0.12 : vw < 1081 ? 0.18 : 0.36);
    measureLanes();
    geo.course = narrow
      ? [0, [vw * 0.2, vh * 0.6], [vw * 0.8, vh * 0.72], [vw * 0.86, vh * 0.8], [vw * 0.82, vh * 0.55], [scene.home.x, scene.home.y]]
      : [0, [vw * 0.5, vh * 0.6], [vw * 0.6, vh * 0.52], [vw * 0.84, vh * 0.62], [vw * 0.9, vh * 0.32], [vw * 0.6, vh * 0.16], [scene.home.x, scene.home.y]];
    measureBubble();
    sound();
    kick();
  }

  var smoothY = scrollY, running = false;
  function frame(time) {
    running = false;
    var gap = scrollY - smoothY;
    // Follow the scrollbar closely, but jump when a link moves the page a long way.
    smoothY = reduced || Math.abs(gap) > vh * 2.5 || Math.abs(gap) < 0.4 ? scrollY : smoothY + gap * 0.2;

    var arrived = drawDiver(smoothY, time);
    if (seen.wave && !reduced) drawWave(time);
    if (seen.lanes) {
      var p = clamp((smoothY - geo.laneTop) / (geo.laneSpan * 0.94), 0, 1);
      if (reduced) { var beat = 0; scene.base.log.forEach(function (e) { if (p >= e[0]) beat = e[0]; }); p = p > 0.92 ? 1 : beat ? beat + 0.06 : 0; }
      drawLanes(p, time, arrived);
    }
    if (seen.bubble) {
      var line = smoothY + vh * (narrow ? 0.78 : 0.52), at = 0;
      for (var i = 0; i < geo.steps.length - 1; i++) at += span(line, geo.steps[i], geo.steps[i + 1]);
      drawBubble(reduced ? Math.round(at) : at, time);
    }
    if (seen.cores) drawCores(clamp((smoothY - geo.coreTop) / geo.coreSpan, 0, 1), time);
    if (!reduced) drawDrops(time);
    drawHeader();

    var live = !reduced && (seen.wave || seen.lanes || seen.bubble || seen.cores || drops.length);
    if (live || smoothY !== scrollY) kick();
  }
  function kick() { if (!running) { running = true; requestAnimationFrame(frame); } }

  var watch = new IntersectionObserver(function (entries) {
    entries.forEach(function (e) {
      seen[e.target.dataset.watch] = e.isIntersecting;
    });
    kick();
  });
  [[$("top"), "top"], [document.querySelector(".plunge"), "wave"], [laneTrack, "lanes"], [$("bubble-grid"), "bubble"], [coreTrack, "cores"], [$("huddle"), "foot"]].forEach(function (w) {
    w[0].dataset.watch = w[1];
    watch.observe(w[0]);
  });
  new IntersectionObserver(function (entries, self) {
    if (entries.some(function (e) { return e.isIntersecting; })) { soundSeen = true; sound(); self.disconnect(); }
  }, { threshold: 0.6 }).observe(strata);

  /* ------------------------------------------------------ Install and copy */

  function copy(text, button) {
    var done = function (ok) {
      var label = button.dataset.label || button.textContent;
      button.dataset.label = label;
      button.textContent = ok ? "Copied" : "Press Ctrl+C";
      clearTimeout(button.timer);
      button.timer = setTimeout(function () { button.textContent = label; }, 1800);
    };
    var fallback = function () {
      var area = el("textarea");
      area.value = text;
      area.style.cssText = "position:fixed;top:0;opacity:0";
      document.body.appendChild(area);
      area.select();
      var ok = false;
      try { ok = document.execCommand("copy"); } catch (error) { ok = false; }
      area.remove();
      button.focus({ preventScroll: true });
      done(ok);
    };
    if (navigator.clipboard && isSecureContext) navigator.clipboard.writeText(text).then(function () { done(true); }, fallback);
    else fallback();
  }
  all(".cmd").forEach(function (pre) {
    var code = pre.querySelector("code"), button = el("button");
    button.type = "button";
    button.textContent = "Copy";
    button.setAttribute("aria-live", "polite");
    code.tabIndex = 0;
    button.addEventListener("click", function () { copy(code.textContent, button); });
    pre.appendChild(button);
  });
  all("#logins code").forEach(function (code) {
    var button = el("button"), text = code.textContent;
    button.type = "button";
    button.textContent = text;
    button.title = "Copy " + text;
    button.setAttribute("aria-live", "polite");
    button.addEventListener("click", function () { copy(text, button); });
    code.replaceWith(button);
  });
  var tabs = all('[role="tab"]', $("install-tabs"));
  function openTab(tab, focus) {
    tabs.forEach(function (t) {
      var on = t === tab;
      t.setAttribute("aria-selected", String(on));
      t.tabIndex = on ? 0 : -1;
      $(t.getAttribute("aria-controls")).hidden = !on;
    });
    if (focus) tab.focus();
    measure();
  }
  tabs.forEach(function (tab, i) {
    tab.addEventListener("click", function () { openTab(tab); });
    tab.addEventListener("keydown", function (e) {
      var to = { ArrowRight: i + 1, ArrowLeft: i - 1, Home: 0, End: tabs.length - 1 }[e.key];
      if (to === undefined) return;
      e.preventDefault();
      openTab(tabs[(to + tabs.length) % tabs.length], true);
    });
  });

  /* ---------------------------------------------------------------- Start */

  addEventListener("scroll", kick, { passive: true });
  addEventListener("resize", measure);
  new ResizeObserver(measure).observe(readout);
  motionQuery.addEventListener("change", function (e) { reduced = e.matches; measure(); });
  document.addEventListener("visibilitychange", kick);

  press("j");
  chooseLead(($("birds").querySelector(":checked") || { value: "penguin" }).value);
  all("input", under).forEach(function (input) { if (input.checked) root.dataset[input.name] = input.value; });
  paint();
  // Browsers can restore radio choices on reload.
  preset = document.querySelector('[name="preset"]:checked').value;
  probe = document.querySelector('[name="probe"]:checked').value;
  sound();
  if (document.fonts && document.fonts.ready) document.fonts.ready.then(measure);
  addEventListener("load", measure);
})();
