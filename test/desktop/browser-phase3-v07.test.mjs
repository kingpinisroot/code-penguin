// Phase 3 (v0.7) Wave 4 browser coverage: 3-lane runs, cross-chat approval inbox,
// single-rail settings, live appearance undo, structured integrations table and the
// unified command palette + setup dock. Set PENGUIN_PHASE3_QA_DIR to write reports
// and screenshots outside the repository.
import assert from "node:assert/strict";
import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { test } from "node:test";
import { setTimeout as delay } from "node:timers/promises";

import { appendSessionEvent, createSession } from "../../src/sessions/index.ts";
import { runEndFields } from "../../src/sessions/run-end.ts";
import { threadBrowser, threadPage } from "./workbench-test-helpers.mjs";

const QA_DIR = process.env.PENGUIN_PHASE3_QA_DIR;

const ERROR_SCRIPT = `
  window.__errors = [];
  window.addEventListener("error", event => window.__errors.push("error: " + event.message));
  window.addEventListener("unhandledrejection", event => window.__errors.push("rejection: " + String(event.reason)));
  const __originalConsoleError = console.error;
  console.error = (...args) => { window.__errors.push("console.error: " + args.map(String).join(" ")); __originalConsoleError(...args); };
`;

const KEY_CODES = { Escape: 27, Tab: 9, Enter: 13, s: 83, n: 78, c: 67, k: 75, p: 80 };

async function press(send, key, modifiers = 0) {
  const code = key.length === 1 ? "Key" + key.toUpperCase() : key;
  const extra = { key, code, windowsVirtualKeyCode: KEY_CODES[key] ?? 0, modifiers };
  await send("Input.dispatchKeyEvent", { type: "keyDown", ...extra });
  await send("Input.dispatchKeyEvent", { type: "keyUp", ...extra });
}

async function size(page, width, height) {
  await page.send("Emulation.setDeviceMetricsOverride", { width, height, deviceScaleFactor: 1, mobile: false });
  await page.evaluate(`new Promise(resolve => {
    const done = () => innerWidth === ${width} && innerHeight === ${height} ? resolve(true) : requestAnimationFrame(done);
    done();
  })`);
  await page.send("Runtime.evaluate", { expression: "1" });
}

async function screenshot(page, name, scheme) {
  if (!QA_DIR) return;
  await mkdir(QA_DIR, { recursive: true });
  await page.send("Emulation.setEmulatedMedia", { features: [{ name: "prefers-color-scheme", value: scheme }] });
  await delay(350);
  const { data } = await page.send("Page.captureScreenshot", { format: "png" });
  await writeFile(join(QA_DIR, name), Buffer.from(data, "base64"));
}

async function saveReport(name, data) {
  if (!QA_DIR) return;
  await mkdir(QA_DIR, { recursive: true });
  await writeFile(join(QA_DIR, name), JSON.stringify(data, null, 2) + "\n");
}

test("Phase 3 Wave 4: 3-slot topbar, 3-lane runs, canonical IDs and peer tail window",
  { ...threadBrowser, timeout: 120_000 }, async (t) => {
    const sessions = [];
    const page = await threadPage(t, async (create) => {
      for (const title of ["Alpha chat", "Beta chat", "Gamma chat"]) {
        const session = await create(title);
        sessions.push({ ...session, title });
        for (let turn = 0; turn < 15; turn++) {
          await appendSessionEvent(session, { type: "user", role: "user", content: `${title} question ${turn}` });
          await appendSessionEvent(session, { type: "assistant", role: "assistant",
            content: `${title} answer ${turn}\n` + "detail line\n".repeat(14) });
        }
      }
    }, undefined, ERROR_SCRIPT);
    const { send, evaluate, until } = page;

    await size(page, 1600, 900);
    await until(`q('[data-session-id="${sessions[0].id}"] .session')`);
    await evaluate(`q('[data-session-id="${sessions[0].id}"] .session').click()`);
    await until('q(".session-row[aria-current]") && q("#breadcrumb").textContent === "Alpha chat"');

    const runOf = (id, session, pending = 0) => ({
      id, kind: "chat", sessionId: session.id, projectId: session.projectId ?? null,
      steering: pending ? "queued" : null, pendingApprovals: pending, canPause: false, pauseRequested: false,
      startedAt: Date.now() - 20_000, stopRequested: false, runtime: "penguin",
      model: { provider: "fixture", model: "deepseek-chat" }, permissionPreset: "workspace-write",
      phase: pending ? "approval" : "responding", guidance: { mode: "queued", pending: 0, items: [] },
    });
    const approvalA = {
      id: "approval-lane", runId: "run-b", sessionId: sessions[1].id, projectId: sessions[1].projectId ?? null,
      kind: "tool", tool: "bash", args: { command: "rm -rf [redacted]" }, summary: "Run command", canRemember: true,
      redacted: true, createdAt: Date.now(), expiresAt: Date.now() + 300_000, batchIndex: 1, batchCount: 1,
    };

    await evaluate(`(() => {
      const originalFetch = window.fetch;
      window.__runLimit = 3;
      window.__runs = ${JSON.stringify([runOf("run-a", sessions[0]), runOf("run-b", sessions[1], 1)])};
      window.__approvals = ${JSON.stringify([approvalA])};
      window.fetch = (path, options = {}) => {
        if (path === "/api/runs") return Response.json({ limit: window.__runLimit, runs: window.__runs,
          pendingApprovals: window.__approvals.length, now: Date.now() });
        if (path === "/api/approvals") return Response.json({ approvals: window.__approvals, timeoutMs: 300000, now: Date.now() });
        if (path.startsWith("/api/approvals/cache")) return Response.json({ entries: [], now: Date.now() });
        return originalFetch(path, options);
      };
      window.dispatchEvent(new Event("focus"));
    })()`);
    await until('q("#run-count").textContent === "2" && q("#approval-count").textContent === "1"');

    // Slots follow state.runLimit and show empty / running / waiting.
    const slotsTwo = await evaluate(`[...document.querySelectorAll("#run-cockpit-open .run-slots .run-slot")]
      .map(node => node.dataset.state)`);
    assert.deepEqual(slotsTwo, ["running", "waiting", "empty"]);
    assert.match(await evaluate('q("#run-count").textContent'), /^\d+$/);
    assert.match(await evaluate('q("#approval-count").textContent'), /^\d+$/);

    await evaluate('window.__runLimit = 2; window.dispatchEvent(new Event("focus"))');
    await until('document.querySelectorAll("#run-cockpit-open .run-slots .run-slot").length === 2 && ' +
      'q("#run-cockpit-open .run-limit").textContent === "of 2 runs"');
    assert.deepEqual(await evaluate(`[...document.querySelectorAll("#run-cockpit-open .run-slots .run-slot")]
      .map(node => node.dataset.state)`), ["running", "waiting"]);
    await evaluate('window.__runLimit = 3; window.dispatchEvent(new Event("focus"))');
    await until('document.querySelectorAll("#run-cockpit-open .run-slots .run-slot").length === 3 && ' +
      'q("#run-cockpit-open .run-limit").textContent === "of 3 runs"');

    await evaluate(`window.__runs = [...window.__runs, ${JSON.stringify(runOf("run-c", sessions[2]))}];
      window.dispatchEvent(new Event("focus"));`);
    await until('q("#run-count").textContent === "3"');
    const slotsThree = await evaluate(`[...document.querySelectorAll("#run-cockpit-open .run-slots .run-slot")]
      .map(node => node.dataset.state)`);
    assert.deepEqual(slotsThree, ["running", "waiting", "running"]);

    // The runs view mounts all three lanes; at 1600x900 the runs container is at least 1280px wide.
    await evaluate('q("#runs-view-open").click()');
    await until('!q("#runs").hidden && document.querySelectorAll("#runs .run-lanes .run-lane").length === 3');
    await until(`document.querySelectorAll("#runs .run-lane .lane-messages").length === 2 &&
      [...document.querySelectorAll("#runs .run-lane .lane-messages")].every(node => node.textContent.includes("question 14"))`);

    const layout1600 = await evaluate(`(() => {
      const shell = q("#runs .runs-shell");
      const lanes = [...document.querySelectorAll("#runs .run-lane")];
      return {
        shellWidth: shell.getBoundingClientRect().width,
        count: q("#runs .run-lanes").dataset.count,
        lanes: lanes.map(lane => ({ key: lane.dataset.laneKey, focused: lane.dataset.focused,
          display: getComputedStyle(lane).display, width: lane.getBoundingClientRect().width })),
      };
    })()`);
    assert.equal(layout1600.count, "3");
    assert.equal(layout1600.lanes.length, 3);
    assert.equal(layout1600.lanes.filter(lane => lane.focused === "true").length, 1);
    assert.ok(layout1600.shellWidth >= 1280, "runs container is wide enough for 3 lanes: " + layout1600.shellWidth);
    assert.ok(layout1600.lanes.every(lane => lane.display !== "none" && lane.width > 0), JSON.stringify(layout1600.lanes));

    // Canonical IDs exist exactly once; peer lanes use laneDomId IDs only.
    const ids = await evaluate(`(() => {
      const all = [...document.querySelectorAll("[id]")].map(node => node.id);
      const duplicates = [...new Set(all.filter((id, index) => all.indexOf(id) !== index))];
      const canonical = ["messages", "scroll", "approval", "run-status", "run-timing"]
        .map(id => [id, document.querySelectorAll("#" + id).length]);
      const peers = [...document.querySelectorAll("#runs .run-lane")].filter(lane => lane.dataset.focused === "false")
        .map(lane => ({ key: lane.dataset.laneKey, ids: [...lane.querySelectorAll("[id]")].map(node => node.id),
          messageId: lane.querySelector(".lane-messages")?.id, scrollId: lane.querySelector(".lane-scroll")?.id }));
      return { duplicates, canonical, peers };
    })()`);
    assert.deepEqual(ids.duplicates, []);
    assert.deepEqual(ids.canonical, [["messages", 1], ["scroll", 1], ["approval", 1], ["run-status", 1], ["run-timing", 1]]);
    assert.equal(ids.peers.length, 2);
    for (const peer of ids.peers) {
      for (const id of peer.ids) {
        assert.ok(!["messages", "scroll", "approval", "run-status", "run-timing"].includes(id), `${id} must not be canonical`);
      }
      assert.equal(peer.messageId, `lane-${peer.key}-messages`);
      assert.equal(peer.scrollId, `lane-${peer.key}-scroll`);
    }

    // Peer lanes show only the latest 3 turns (tailWindow) and offer "Load earlier messages".
    const tail = await evaluate(`(() => {
      const lane = [...document.querySelectorAll("#runs .run-lane")].find(node => node.dataset.focused === "false");
      const history = lane.querySelector(".lane-history");
      const focused = [...document.querySelectorAll("#runs .run-lane")].find(node => node.dataset.focused === "true");
      return { text: lane.querySelector(".lane-messages").textContent,
        historyHidden: history.hidden, historyText: history.textContent,
        focusedHistoryHidden: focused.querySelector(".lane-history").hidden };
    })()`);
    for (const visibleTurn of [12, 13, 14]) assert.match(tail.text, new RegExp(`question ${visibleTurn}(?!\\d)`));
    for (const hiddenTurn of [0, 1, 2, 10, 11]) assert.doesNotMatch(tail.text, new RegExp(`question ${hiddenTurn}(?!\\d)`));
    assert.equal(tail.historyHidden, false);
    assert.equal(tail.historyText, "Load earlier messages");
    assert.equal(tail.focusedHistoryHidden, true);

    // Live Phase 3 screenshots (3 lanes, inbox) before expanding the peer lane.
    await screenshot(page, "phase3-s4-runs-1600x900-light.png", "light");
    await screenshot(page, "phase3-s4-runs-1600x900-dark.png", "dark");
    await page.send("Emulation.setEmulatedMedia", { features: [] });

    // prefers-reduced-motion: reduce removes the run-slot pulse.
    await send("Emulation.setEmulatedMedia", { features: [{ name: "prefers-reduced-motion", value: "reduce" }] });
    const reduced = await evaluate(`(() => {
      const slot = q('.run-slot[data-state="running"]');
      return { animationName: getComputedStyle(slot).animationName,
        reducedDuration: getComputedStyle(document.documentElement).getPropertyValue("--reduced-duration").trim() };
    })()`);
    assert.equal(reduced.animationName, "none");
    assert.equal(reduced.reducedDuration, "1ms");
    await send("Emulation.setEmulatedMedia", { features: [] });

    // Expanding the peer lane keeps the first drawn message at its viewport offset.
    const beforeAnchor = await evaluate(`(() => {
      const lane = [...document.querySelectorAll("#runs .run-lane")].find(node => node.dataset.focused === "false");
      const scroll = lane.querySelector(".lane-scroll");
      scroll.scrollTop = 40;
      const anchor = lane.querySelector(".lane-messages [data-event-index]");
      return { eventIndex: anchor.dataset.eventIndex,
        offset: anchor.getBoundingClientRect().top - scroll.getBoundingClientRect().top,
        scrollTop: scroll.scrollTop, scrollHeight: scroll.scrollHeight, clientHeight: scroll.clientHeight };
    })()`);
    await evaluate(`[...document.querySelectorAll("#runs .run-lane")]
      .find(node => node.dataset.focused === "false").querySelector(".lane-history").click()`);
    await until(`[...document.querySelectorAll("#runs .run-lane")]
      .find(node => node.dataset.focused === "false").querySelector(".lane-messages").textContent.includes("question 2")`);
    const afterAnchor = await evaluate(`(() => {
      const lane = [...document.querySelectorAll("#runs .run-lane")].find(node => node.dataset.focused === "false");
      const scroll = lane.querySelector(".lane-scroll");
      const anchor = lane.querySelector('.lane-messages [data-event-index="${beforeAnchor.eventIndex}"]');
      return { found: Boolean(anchor), offset: anchor.getBoundingClientRect().top - scroll.getBoundingClientRect().top,
        scrollTop: scroll.scrollTop, scrollHeight: scroll.scrollHeight,
        historyHidden: lane.querySelector(".lane-history").hidden };
    })()`);
    assert.equal(afterAnchor.found, true);
    assert.ok(Math.abs(afterAnchor.offset - beforeAnchor.offset) <= 1,
      `anchor moved from ${beforeAnchor.offset} to ${afterAnchor.offset}`);
    assert.ok(afterAnchor.scrollHeight > beforeAnchor.scrollHeight);

    // At <=1279px the runs shell is narrower than 1280px: only the focused lane is shown.
    await size(page, 1279, 800);
    await evaluate('new Promise(resolve => requestAnimationFrame(() => resolve(true)))');
    const collapsed = await evaluate(`(() => {
      const shell = q("#runs .runs-shell");
      const lanes = [...document.querySelectorAll("#runs .run-lane")];
      return { shellWidth: shell.getBoundingClientRect().width,
        lanes: lanes.map(lane => ({ focused: lane.dataset.focused, display: getComputedStyle(lane).display,
          width: lane.getBoundingClientRect().width })) };
    })()`);
    assert.ok(collapsed.shellWidth < 1280, "runs container is narrower than 1280px: " + collapsed.shellWidth);
    assert.equal(collapsed.lanes.filter(lane => lane.focused === "true" && lane.display !== "none" && lane.width > 0).length, 1);
    assert.equal(collapsed.lanes.filter(lane => lane.focused === "false" && lane.display !== "none").length, 0);
    assert.equal(await evaluate('document.querySelectorAll("#messages").length'), 1);

    await size(page, 1280, 800);
    await screenshot(page, "phase3-s4-runs-1280x800-dark.png", "dark");

    // Returning to chat restores the canonical elements into #chat.
    await evaluate('q("#back-to-chat").click()');
    await until('!q("#chat").hidden');
    assert.ok(await evaluate('q("#chat #scroll") !== null && q("#chat #messages") !== null'));
    const restored = await evaluate(`["messages", "scroll", "approval", "run-status", "run-timing"]
      .map(id => document.querySelectorAll("#" + id).length)`);
    assert.deepEqual(restored, [1, 1, 1, 1, 1]);

    assert.deepEqual(await evaluate("window.__errors"), []);
    await saveReport("phase3-s4-runs.json", {
      slots: { twoRuns: slotsTwo, threeRuns: slotsThree, runLimit2: ["running", "waiting"] }, layout1600,
      canonical: ids.canonical, duplicateIds: ids.duplicates, peers: ids.peers, tail,
      reducedMotion: reduced, anchor: { before: beforeAnchor, after: afterAnchor }, collapsed,
    });
  });

test("Phase 3 Wave 4: cross-chat approval inbox, local Skip/Next navigation and scoped cache",
  { ...threadBrowser, timeout: 90_000 }, async (t) => {
    let first;
    let second;
    const page = await threadPage(t, async (create) => {
      first = await create("First chat");
      second = await create("Second chat");
    }, undefined, ERROR_SCRIPT);
    const { send, evaluate, until } = page;
    const evidence = {};
    t.after(() => saveReport("phase3-s4-inbox-refinement4.json", evidence));
    await size(page, 1600, 900);
    await until(`q('[data-session-id="${first.id}"] .session')`);
    await evaluate(`q('[data-session-id="${first.id}"] .session').click()`);
    await until('q(".session-row[aria-current]") && q("#breadcrumb").textContent === "First chat"');

    const now = Date.now();
    const approvals = [
      { id: "approval-a", runId: "run-a", sessionId: first.id, projectId: first.projectId ?? null, kind: "tool",
        tool: "bash", args: { command: "rm -rf [redacted]" }, summary: "Run command", canRemember: true, redacted: true,
        risk: { level: "high", action: "execute", summary: "Delete build directory", command: "rm -rf [redacted]",
          cwd: "/workspace", signals: ["destructive-command"] },
        createdAt: now, expiresAt: now + 300_000, batchIndex: 1, batchCount: 1 },
      { id: "approval-b", runId: "run-b", sessionId: second.id, projectId: second.projectId ?? null, kind: "tool",
        tool: "readFile", args: { path: "README.md" }, summary: "Read README.md", canRemember: true, redacted: true,
        createdAt: now + 1, expiresAt: now + 300_000, batchIndex: 1, batchCount: 1 },
    ];
    const cacheEntries = [
      { id: "cache-a1", label: "rm -rf [redacted]", tool: "bash", uses: 1, runId: "run-a",
        sessionId: first.id, projectId: null, match: "bash", caller: "lead", createdAt: now, lastUsedAt: now, title: "First chat" },
      { id: "cache-a2", label: "npm test", tool: "bash", uses: 2, runId: "run-a",
        sessionId: first.id, projectId: null, match: "bash", caller: "lead", createdAt: now, lastUsedAt: now, title: "First chat" },
      { id: "cache-b1", label: "beta command", tool: "bash", uses: 1, runId: "run-b",
        sessionId: second.id, projectId: null, match: "bash", caller: "lead", createdAt: now, lastUsedAt: now, title: "Second chat" },
    ];

    await evaluate(`(() => {
      const originalFetch = window.fetch;
      window.__approvals = ${JSON.stringify(approvals)};
      window.__cacheEntries = ${JSON.stringify(cacheEntries)};
      window.__cacheGets = [];
      window.__clears = [];
      window.__decisions = [];
      window.fetch = async (path, options = {}) => {
        if (path === "/api/approvals") return Response.json({ approvals: window.__approvals, timeoutMs: 300000, now: Date.now() });
        if (path === "/api/approval") {
          window.__decisions.push(JSON.parse(options.body));
          return Response.json({ decided: true });
        }
        if (path === "/api/approvals/cache/clear") {
          const target = JSON.parse(options.body);
          window.__clears.push(target);
          const before = window.__cacheEntries.length;
          window.__cacheEntries = window.__cacheEntries.filter(entry =>
            target.scope === "entry" ? entry.id !== target.id : target.scope === "run" ? entry.runId !== target.id : false);
          return Response.json({ cleared: before - window.__cacheEntries.length, entries: window.__cacheEntries });
        }
        if (path.startsWith("/api/approvals/cache")) {
          window.__cacheGets.push(path);
          return Response.json({ entries: window.__cacheEntries, now: Date.now() });
        }
        if (path === "/api/runs") return Response.json({ limit: 3, runs: [], pendingApprovals: window.__approvals.length, now: Date.now() });
        return originalFetch(path, options);
      };
      window.dispatchEvent(new Event("focus"));
    })()`);
    await until('!q("#approval-inbox-open").hidden && q("#approval-count").textContent === "2"');
    await evaluate('q("#approval-inbox-open").click()');
    await until('q("#approval-inbox").open && document.querySelectorAll("#approval-list > .inbox-card").length === 2');

    // Owner badges, titles and the redacted command are visible.
    const cards = await evaluate(`[...document.querySelectorAll("#approval-list > .inbox-card")].map(card => ({
      key: card.dataset.inboxKey, owner: card.dataset.owner,
      ownerLabel: card.querySelector(".inbox-owner").textContent,
      title: card.querySelector(".inbox-title").textContent,
      detail: card.querySelector(".inbox-card-detail").textContent,
      jump: card.querySelector(".inbox-jump")?.textContent,
    }))`);
    assert.deepEqual(cards.map(({ key, owner, ownerLabel, title, jump }) => ({ key, owner, ownerLabel, title, jump })), [
      { key: "approval-a", owner: "current", ownerLabel: "Current chat", title: "First chat", jump: "Jump to chat" },
      { key: "approval-b", owner: "other", ownerLabel: "Other chat", title: "Second chat", jump: "Jump to chat" },
    ]);
    assert.match(cards[0].detail, /rm -rf \[redacted\]/);
    assert.match(cards[0].detail, /\$ rm -rf \[redacted\]/);
    evidence.cards = cards;

    // Refinement #4: the gap between the nav pair and the decide pair is wider than a gap inside a pair.
    const gaps = await evaluate(`(() => {
      const card = q("#approval-list > .inbox-card");
      const nav = card.querySelector(".shortcut-pair-nav");
      const decide = card.querySelector(".shortcut-pair-decide");
      const actions = card.querySelector(".inbox-actions");
      const navButtons = [...nav.querySelectorAll("button")];
      const decideButtons = [...decide.querySelectorAll("button")];
      const rect = node => { const box = node.getBoundingClientRect();
        return { left: box.left, right: box.right, top: box.top, bottom: box.bottom, width: box.width, height: box.height }; };
      const navRect = rect(nav), decideRect = rect(decide);
      return {
        nav: navRect, decide: decideRect, actions: rect(actions),
        navButtons: navButtons.map(rect), decideButtons: decideButtons.map(rect),
        navLabels: navButtons.map(button => button.textContent),
        decideLabels: decideButtons.map(button => button.textContent),
        navAria: navButtons.map(button => button.getAttribute("aria-keyshortcuts")),
        interPairGap: decideRect.left - navRect.right,
        verticalOverlap: Math.min(navRect.bottom, decideRect.bottom) - Math.max(navRect.top, decideRect.top),
        intraNavGaps: navButtons.slice(1).map((button, index) =>
          rect(button).left - rect(navButtons[index]).right),
        intraDecideGaps: decideButtons.slice(1).map((button, index) =>
          rect(button).left - rect(decideButtons[index]).right),
        computed: { navGap: getComputedStyle(nav).gap, actionsColumnGap: getComputedStyle(actions).columnGap },
      };
    })()`);
    assert.ok(gaps.decide.top < gaps.nav.bottom && gaps.decide.bottom > gaps.nav.top,
      "nav and decide pairs share the same row band: " + JSON.stringify(gaps));
    assert.deepEqual(gaps.navLabels, ["SkipS", "NextN"]);
    assert.deepEqual(gaps.navAria, ["s", "n"]);
    assert.ok(gaps.intraNavGaps.length === 1 && gaps.intraNavGaps[0] > 0);
    assert.ok(gaps.intraDecideGaps.length >= 1 && gaps.intraDecideGaps.every(gap => gap > 0));
    for (const gap of [...gaps.intraNavGaps, ...gaps.intraDecideGaps]) {
      assert.ok(gaps.interPairGap > gap, `inter-pair ${gaps.interPairGap} must exceed intra-pair ${gap}`);
    }
    assert.ok(gaps.interPairGap > 6, "inter-pair gap uses the actions gap: " + gaps.interPairGap);
    evidence.refinement4 = gaps;

    // Scoped cache: only the active entry's run is listed, even when the server returns every run.
    await until(`!q("#approval-inbox .approval-cache").hidden &&
      document.querySelectorAll("#approval-inbox .approval-cache-row").length === 2`);
    const cacheInitial = await evaluate(`({
      rows: [...document.querySelectorAll("#approval-inbox .approval-cache-row")].map(row =>
        ({ id: row.dataset.cacheId, text: row.textContent })),
      gets: window.__cacheGets,
    })`);
    assert.deepEqual(cacheInitial.rows.map(row => row.id), ["cache-a1", "cache-a2"]);
    assert.ok(cacheInitial.rows.every(row => !row.text.includes("beta command")));
    assert.ok(cacheInitial.gets.some(path => path.includes("runId=run-a")));
    evidence.cacheInitial = cacheInitial;

    await evaluate('q("#approval-inbox .approval-cache-row[data-cache-id=cache-a1] button").click()');
    await until('window.__clears.length === 1 && document.querySelectorAll("#approval-inbox .approval-cache-row").length === 1');
    assert.deepEqual(await evaluate('window.__clears[0]'), { scope: "entry", id: "cache-a1" });
    assert.deepEqual(await evaluate(`[...document.querySelectorAll("#approval-inbox .approval-cache-row")].map(row => row.dataset.cacheId)`),
      ["cache-a2"]);

    await evaluate('q("#approval-inbox .approval-cache [data-cache-scope=run]").click()');
    await until('window.__clears.length === 2 && q("#approval-inbox .approval-cache").hidden');
    assert.deepEqual(await evaluate('window.__clears[1]'), { scope: "run", id: "run-a" });
    assert.equal(await evaluate('window.__cacheEntries.length'), 1);
    assert.equal(await evaluate('window.__cacheEntries[0].runId'), "run-b");
    assert.ok((await evaluate('window.__clears')).every(target => target.scope === "entry" || target.scope === "run"));
    evidence.cacheClears = await evaluate('window.__clears');

    // Jumping to the other chat closes the inbox and opens that chat.
    await evaluate(`q("#approval-list > .inbox-card[data-inbox-key=approval-b] .inbox-jump").click()`);
    await until('!q("#approval-inbox").open && q("#breadcrumb").textContent === "Second chat"');
    assert.equal(await evaluate('window.__decisions.length'), 0);

    // Skip and Next are local only: no decision is posted, and the cursor moves through the entries.
    await evaluate('q("#approval-inbox-open").click()');
    await until('q("#approval-inbox").open && document.querySelectorAll("#approval-list > .inbox-card").length === 2');
    const inboxState = () => evaluate(`({
      active: q("#approval-list > .inbox-card[data-active=true]")?.dataset.inboxKey ?? null,
      position: q(".runs-inbox-pos")?.textContent ?? null,
      order: [...document.querySelectorAll("#approval-list > .inbox-card")].map(card =>
        [card.dataset.inboxKey, card.dataset.active]),
      focused: document.activeElement?.closest?.(".inbox-card")?.dataset.inboxKey ?? null,
      cacheRun: q("#approval-inbox .approval-cache [data-cache-scope=run]")?.dataset.cacheId ?? null,
      cacheRows: [...document.querySelectorAll("#approval-inbox .approval-cache-row")].map(row => row.dataset.cacheId),
      cacheHidden: q("#approval-inbox .approval-cache").hidden,
      cacheGets: [...window.__cacheGets],
      decisions: window.__decisions.length,
    })`);
    await evaluate(`q("#approval-list > .inbox-card[data-active=true] [data-inbox-action=skip]").click()`);
    await until(`q("#approval-list > .inbox-card[data-active=true]")?.dataset.inboxKey === "approval-b" &&
      document.querySelectorAll("#approval-inbox .approval-cache-row").length === 1`);
    await delay(100);
    const afterSkip = await inboxState();
    evidence.afterSkip = afterSkip;
    evidence.decisionsPosted = afterSkip.decisions;
    assert.equal(afterSkip.active, "approval-b", JSON.stringify(afterSkip));
    assert.equal(afterSkip.position, "1 / 2");
    assert.equal(afterSkip.cacheRun, "run-b");
    assert.deepEqual(afterSkip.cacheRows, ["cache-b1"]);
    assert.equal(afterSkip.cacheHidden, false);
    assert.ok(afterSkip.cacheGets.some(path => path.includes("runId=run-b")), JSON.stringify(afterSkip.cacheGets));
    assert.equal(afterSkip.decisions, 0);
    await evaluate(`q("#approval-list > .inbox-card[data-active=true] [data-inbox-action=next]").click()`);
    await until(`q("#approval-list > .inbox-card[data-active=true]")?.dataset.inboxKey === "approval-a" &&
      q("#approval-inbox .approval-cache").hidden`);
    await delay(100);
    const afterNext = await inboxState();
    evidence.afterNext = afterNext;
    assert.equal(afterNext.active, "approval-a", JSON.stringify(afterNext));
    assert.equal(afterNext.position, "2 / 2");
    assert.equal(afterNext.cacheRun, "run-a");
    assert.deepEqual(afterNext.cacheRows, []);
    assert.equal(afterNext.cacheHidden, true);
    assert.ok(afterNext.cacheGets.some(path => path.includes("runId=run-a")), JSON.stringify(afterNext.cacheGets));
    assert.equal(afterNext.decisions, 0);
    await evaluate(`q("#approval-inbox").dispatchEvent(new KeyboardEvent("keydown", { key: "n", bubbles: true, cancelable: true }))`);
    await until(`q("#approval-list > .inbox-card[data-active=true]")?.dataset.inboxKey === "approval-b" &&
      document.querySelectorAll("#approval-inbox .approval-cache-row").length === 1`);
    await delay(100);
    const afterKey = await inboxState();
    evidence.afterKey = afterKey;
    assert.equal(afterKey.active, "approval-b", JSON.stringify(afterKey));
    assert.equal(afterKey.position, "1 / 2");
    assert.equal(afterKey.cacheRun, "run-b");
    assert.deepEqual(afterKey.cacheRows, ["cache-b1"]);
    assert.equal(afterKey.decisions, 0);
    // Skip on the last card wraps back to the other run and swaps its cache in too.
    await evaluate(`q("#approval-list > .inbox-card[data-active=true] [data-inbox-action=skip]").click()`);
    await until(`q("#approval-list > .inbox-card[data-active=true]")?.dataset.inboxKey === "approval-a" &&
      q("#approval-inbox .approval-cache").hidden`);
    await delay(100);
    const afterLastSkip = await inboxState();
    evidence.afterLastSkip = afterLastSkip;
    assert.equal(afterLastSkip.active, "approval-a", JSON.stringify(afterLastSkip));
    assert.equal(afterLastSkip.position, "1 / 2");
    assert.equal(afterLastSkip.cacheRun, "run-a");
    assert.deepEqual(afterLastSkip.cacheRows, []);
    assert.equal(afterLastSkip.cacheHidden, true);
    assert.equal(afterLastSkip.decisions, 0);

    assert.deepEqual(await evaluate("window.__errors"), []);
  });

test("Fix Round 1: waiting lane, continuation focus and cross-project title links",
  threadBrowser, async (t) => {
    let waiting;
    let paused;
    let activeProjectId = "alpha";
    const projects = [];
    const page = await threadPage(t, async (_create, { workspace, home }) => {
      const betaWorkspace = join(home, "beta-workspace");
      await mkdir(betaWorkspace);
      projects.push({ id: "alpha", name: "Alpha", workspace, sources: [] },
        { id: "beta", name: "Beta", workspace: betaWorkspace, sources: [] });
      waiting = await createSession({ workspace, penguinHome: home, model: "fixture",
        title: "Waiting for review", projectId: "alpha" });
      await appendSessionEvent(waiting, { type: "user", role: "user", content: "Review the release notes" });
      await appendSessionEvent(waiting, { type: "assistant", role: "assistant", content: "Ready to read the changelog" });
      paused = await createSession({ workspace: betaWorkspace, penguinHome: home, model: "fixture",
        title: "Paused chat", projectId: "beta" });
      await appendSessionEvent(paused, { type: "meta", ...runEndFields({ state: "paused" }) });
    }, {
      get: () => ({ projects, activeProjectId }),
      key: async () => undefined,
      keyStorage: () => false,
      save: async update => { if (update.kind === "projectActivate") activeProjectId = update.id; },
    }, ERROR_SCRIPT);
    const { send, evaluate, until } = page;
    await size(page, 1600, 900);
    await evaluate(`q('[data-session-id="${waiting.id}"] .session').click()`);
    await until('q("#breadcrumb").textContent === "Waiting for review"');

    const now = Date.now();
    const owner = { sessionId: waiting.id, projectId: "alpha" };
    const run = { ...owner, id: "waiting-run", kind: "chat", phase: "approval",
      pendingApprovals: 1, startedAt: now, runtime: "penguin" };
    const approval = { ...owner, id: "waiting-approval", runId: run.id, kind: "tool",
      tool: "readFile", args: { path: "CHANGELOG.md" }, summary: "Read changelog",
      createdAt: now, expiresAt: now + 300_000, batchIndex: 1, batchCount: 1 };
    const cache = { ...owner, id: "waiting-cache", runId: run.id,
      label: "Read release notes", tool: "readFile", uses: 1 };
    await evaluate(`(() => {
      const originalFetch = window.fetch;
      window.fetch = (path, options) => {
        if (path === "/api/runs") return Response.json({ limit: 3, runs: [${JSON.stringify(run)}], pendingApprovals: 1 });
        if (path === "/api/approvals") return Response.json({ approvals: [${JSON.stringify(approval)}] });
        if (path.startsWith("/api/approvals/cache?")) return Response.json({ entries: [${JSON.stringify(cache)}] });
        return originalFetch(path, options);
      };
      window.dispatchEvent(new Event("focus"));
    })()`);
    await until('q("#run-count").textContent === "1" && q("#request-dock [data-request-id=waiting-approval]")');
    const lane = `#runs [data-lane-session="${waiting.id}"]`;
    await evaluate('q("#runs-view-open").click()');
    await until(`q('${lane}[data-focused=true] #messages')?.textContent.includes("Ready to read the changelog")`);
    await evaluate('q("#back-to-chat").click(); q("#projects [data-project=beta]").click()');
    await until('q("#breadcrumb-project").textContent === "Beta" && !q("#chat").hidden && !q("#new").disabled');
    await evaluate('q("#new").click()');
    await until('!q("#empty").hidden && !q("#messages").childElementCount');
    await evaluate('q("#runs-view-open").click()');
    await until(`!q("#runs").hidden && q('${lane}')`);
    assert.equal(await evaluate(`q('${lane}').dataset.focused`), "false");
    assert.equal(await evaluate(`q('${lane} #empty') === null`), true);
    assert.equal(await evaluate(`q('${lane} .lane-badge[data-waiting=true]')?.textContent`), "Waiting for approval");
    assert.deepEqual(await evaluate(`(() => {
      const button = q('${lane} .lane-dock button');
      return [button?.textContent, button?.checkVisibility(), button?.disabled];
    })()`), ["Focus to decide", true, false]);
    await until(`q('${lane} .lane-messages')?.textContent.includes("Review the release notes") &&
      q('${lane} .lane-messages').textContent.includes("Ready to read the changelog")`);
    assert.equal(await evaluate('q("#breadcrumb-project").textContent'), "Beta");

    // Focusing the continuation moves the cursor in both copies and clears the previous run's cache.
    const surfaces = ["#approval-inbox", "#runs .runs-inbox"];
    const continuation = `[data-inbox-key="continue:${paused.id}"]`;
    await evaluate('q("#approval-inbox-open").click()');
    await until(`q("#approval-inbox").open && q('#approval-list ${continuation} .inbox-jump') &&
      ${JSON.stringify(surfaces)}.every(surface => !q(surface + " .approval-cache").hidden &&
        q(surface + " .approval-cache-row[data-cache-id=waiting-cache]"))`);
    const activeKeys = () => evaluate(`${JSON.stringify(surfaces)}.map(surface =>
      [...document.querySelectorAll(surface + " .inbox-card[data-active=true]")].map(card => card.dataset.inboxKey))`);
    assert.deepEqual(await activeKeys(), [["waiting-approval"], ["waiting-approval"]]);
    await evaluate(`q('#approval-list ${continuation} .inbox-jump').focus()`);
    assert.equal(await evaluate('document.activeElement.closest(".inbox-card").dataset.kind'), "paused");
    assert.deepEqual(await activeKeys(), [[`continue:${paused.id}`], [`continue:${paused.id}`]]);
    assert.equal(await evaluate('q(".runs-inbox-pos").textContent'), "2 / 2");
    assert.deepEqual(await evaluate(`${JSON.stringify(surfaces)}.map(surface => {
      const cache = q(surface + " .approval-cache");
      return [cache.hidden, cache.querySelectorAll(".approval-cache-row").length, q(surface + " [data-cache-scope=run]").dataset.cacheId];
    })`), [[true, 0, ""], [true, 0, ""]]);

    // Ctrl+C on a title from Alpha copies that project's deep link while Beta stays active.
    await evaluate(`q("#approval-inbox").close();
      Object.defineProperty(navigator, "clipboard", { configurable: true, value: {
        writeText: async text => { window.__copiedLink = text; }
      } })`);
    await press(send, "k", 2);
    await until('q("#command-palette").open');
    await evaluate(`q("#command-query").value = "Waiting for review";
      q("#command-query").dispatchEvent(new Event("input", { bubbles: true }))`);
    await until(`q("#command-results [aria-selected=true]")?.dataset.id === "chat:${waiting.id}"`);
    await press(send, "c", 2);
    await until('q("#command-status").textContent === "Link copied."');
    const link = new URL(await evaluate("window.__copiedLink"), page.url);
    const [view, query] = link.hash.split("?");
    assert.equal(view, "#chat");
    assert.deepEqual(Object.fromEntries(new URLSearchParams(query)), { projectId: "alpha", chatId: waiting.id });
    assert.equal(await evaluate('q("#breadcrumb-project").textContent'), "Beta");
    assert.deepEqual(await evaluate("window.__errors"), []);
  });

test("Phase 3 Wave 4: single-rail settings with 17 categories in 5 groups and overflow-y auto",
  { ...threadBrowser, timeout: 90_000 }, async (t) => {
    const page = await threadPage(t, async (create) => { await create("Settings rail"); }, undefined, ERROR_SCRIPT);
    const { send, evaluate, until } = page;
    const CATEGORIES = ["overview", "interface", "chat-input", "voice", "notifications", "background", "shortcuts",
      "models", "agent", "prompt", "integrations", "catalog", "workspace", "memory", "security", "advanced", "about"];

    await size(page, 1600, 900);
    await evaluate('q("[data-view=settings]").click()');
    await until('!q("#settings").hidden && !q("#settings-rail").hidden');

    const rail = await evaluate(`(() => ({
      railHidden: q("#settings-rail").hidden,
      railDisplay: getComputedStyle(q("#settings-rail")).display,
      sidebarDisplay: getComputedStyle(q("#sidebar")).display,
      settingsRailFlag: q(".shell").dataset.settingsRail,
      groups: [...document.querySelectorAll("#settings-categories [role=group]")].map(group => ({
        label: group.querySelector(".settings-group")?.textContent,
        buttons: [...group.querySelectorAll("[data-settings]")].map(button => button.dataset.settings),
      })),
      categories: [...document.querySelectorAll("#settings-categories [data-settings]")].map(button => button.dataset.settings),
    }))()`);
    assert.equal(rail.railHidden, false);
    assert.notEqual(rail.railDisplay, "none");
    assert.equal(rail.sidebarDisplay, "none");
    assert.equal(rail.settingsRailFlag, "true");
    assert.equal(rail.groups.length, 5);
    assert.deepEqual(rail.groups.map(group => group.label),
      ["General", "Intelligence", "Extensions", "Workspace", "System"]);
    assert.deepEqual(rail.categories, CATEGORIES);
    assert.equal(rail.categories.length, 17);

    async function measureRail(width, height) {
      await size(page, width, height);
      await evaluate('q("[data-settings=interface]").click()');
      await delay(60);
      const metrics = await evaluate(`(() => {
        const nav = q("#settings-categories");
        const style = getComputedStyle(nav);
        const buttons = [...nav.querySelectorAll("[data-settings]")];
        const last = buttons.at(-1);
        nav.scrollTop = nav.scrollHeight;
        const navRect = nav.getBoundingClientRect();
        const lastRect = last.getBoundingClientRect();
        return { viewport: [innerWidth, innerHeight], overflowY: style.overflowY, clientHeight: nav.clientHeight,
          scrollHeight: nav.scrollHeight, scrollTop: nav.scrollTop, buttonCount: buttons.length,
          last: last.dataset.settings, lastTop: lastRect.top, lastBottom: lastRect.bottom,
          navTop: navRect.top, navBottom: navRect.bottom,
          lastVisible: lastRect.height > 0 && lastRect.top >= navRect.top - 1 && lastRect.bottom <= navRect.bottom + 1,
          visibleCount: buttons.filter(button => button.getBoundingClientRect().height > 0).length };
      })()`);
      assert.equal(metrics.overflowY, "auto");
      assert.equal(metrics.buttonCount, 17);
      assert.equal(metrics.last, "about");
      assert.equal(metrics.lastVisible, true, JSON.stringify(metrics));
      return metrics;
    }
    const at1280x800 = await measureRail(1280, 800);
    const at1280x720 = await measureRail(1280, 720);
    assert.ok(at1280x720.scrollHeight > at1280x720.clientHeight, "17 categories need scrolling below 900px height");

    // Every category can be scrolled into view and opens its panel at 1280x800.
    await size(page, 1280, 800);
    const opened = [];
    for (const category of CATEGORIES) {
      const result = await evaluate(`(() => {
        const nav = q("#settings-categories");
        const button = q('#settings-categories [data-settings="${category}"]');
        button.scrollIntoView({ block: "nearest" });
        const buttonRect = button.getBoundingClientRect();
        const navRect = nav.getBoundingClientRect();
        const reachable = buttonRect.height > 0 && buttonRect.top >= navRect.top - 1 && buttonRect.bottom <= navRect.bottom + 1;
        button.click();
        return { category: "${category}", reachable,
          panelVisible: !q('[data-settings-panel="${category}"]').hidden,
          current: button.getAttribute("aria-current") === "true" };
      })()`);
      assert.deepEqual(result, { category, reachable: true, panelVisible: true, current: true });
      opened.push(result);
    }

    // #settings-exit and Escape both return to chat.
    await evaluate('q("#settings-exit").click()');
    await until('!q("#chat").hidden && q("#settings").hidden');
    const afterExit = await evaluate(`({ railDisplay: getComputedStyle(q("#settings-rail")).display,
      sidebarDisplay: getComputedStyle(q("#sidebar")).display, flag: q(".shell").dataset.settingsRail ?? null })`);
    assert.deepEqual(afterExit, { railDisplay: "none", sidebarDisplay: "flex", flag: null });

    await evaluate('q("[data-view=settings]").click()');
    await until('!q("#settings").hidden && !q("#settings-rail").hidden');
    await evaluate('q("#settings-title").focus()');
    await press(send, "Escape");
    await until('!q("#chat").hidden && q("#settings").hidden');

    // Integrations and MCP views keep the single settings rail and hide #sidebar.
    await evaluate('q("#sidebar [data-view=integrations]").click()');
    await until('!q("#integrations").hidden');
    const integrationsRail = await evaluate(`({ railDisplay: getComputedStyle(q("#settings-rail")).display,
      sidebarDisplay: getComputedStyle(q("#sidebar")).display, flag: q(".shell").dataset.settingsRail ?? null,
      railHidden: q("#settings-rail").hidden })`);
    assert.equal(integrationsRail.railHidden, false);
    assert.notEqual(integrationsRail.railDisplay, "none");
    assert.equal(integrationsRail.sidebarDisplay, "none");
    assert.equal(integrationsRail.flag, "true");

    await evaluate('q("#integration-hub [data-view=mcp]").click()');
    await until('!q("#mcp").hidden');
    const mcpRail = await evaluate(`({ railDisplay: getComputedStyle(q("#settings-rail")).display,
      sidebarDisplay: getComputedStyle(q("#sidebar")).display, flag: q(".shell").dataset.settingsRail ?? null })`);
    assert.notEqual(mcpRail.railDisplay, "none");
    assert.equal(mcpRail.sidebarDisplay, "none");
    assert.equal(mcpRail.flag, "true");

    // 360x640 mobile: every settings page stays free of horizontal overflow.
    await evaluate('q("#sidebar [data-view=settings]").click()');
    await until('!q("#settings").hidden');
    await size(page, 360, 640);
    const mobile = [];
    for (const category of CATEGORIES) {
      const result = await evaluate(`(() => {
        q('[data-settings="${category}"]').click();
        const detail = q(".settings-detail");
        return { category: "${category}", scrollWidth: detail.scrollWidth, clientWidth: detail.clientWidth,
          overflow: detail.scrollWidth - detail.clientWidth };
      })()`);
      assert.ok(result.overflow <= 1, `${category} overflows .settings-detail: ${JSON.stringify(result)}`);
      mobile.push(result);
    }

    assert.deepEqual(await evaluate("window.__errors"), []);
    await saveReport("phase3-s5-settings-rail.json", {
      rail, at1280x800, at1280x720, opened, afterExit, integrationsRail, mcpRail, mobile,
    });
  });

test("Phase 3 Wave 4: live appearance drawer with undo and keep through serialized autosave",
  { ...threadBrowser, timeout: 90_000 }, async (t) => {
    let appearance = { theme: "dark", accent: "blue", systemColor: "penguin", palette: {} };
    const writes = [];
    let activeWrites = 0;
    let maxActiveWrites = 0;
    const page = await threadPage(t, async (create) => { await create("Appearance"); }, {
      get: () => ({ appearance }),
      key: async () => undefined,
      keyStorage: () => false,
      mcpAuthToken: async () => undefined,
      async save(update) {
        if (update.kind !== "appearance") return;
        activeWrites++;
        maxActiveWrites = Math.max(maxActiveWrites, activeWrites);
        writes.push(structuredClone(update));
        await delay(60);
        const { kind: _kind, ...look } = update;
        appearance = look;
        activeWrites--;
      },
    }, ERROR_SCRIPT);
    const { send, evaluate, until } = page;
    await size(page, 1600, 900);

    await evaluate('q("[data-view=settings]").click(); q("[data-settings=interface]").click()');
    await until('!q("#appearance-drawer").hidden && q("#appearance-drawer").dataset.open === "true"');
    const initial = await evaluate(`({
      drawerHidden: q("#appearance-drawer").hidden,
      drawerOpen: q("#appearance-drawer").dataset.open,
      settingsHome: q("#appearance-drawer").dataset.settingsHome,
      layoutOpen: q(".settings-layout").dataset.appearanceOpen,
      undoHidden: q("#appearance-undo").hidden,
      keepHidden: q("#appearance-keep").hidden,
      toggleExpanded: q("#appearance-drawer-toggle").getAttribute("aria-expanded"),
      themeRevert: Boolean(q("#theme-shelf #theme-revert")) && q("#theme-revert").tagName === "BUTTON",
    })`);
    assert.deepEqual(initial, {
      drawerHidden: false, drawerOpen: "true", settingsHome: "interface", layoutOpen: "true",
      undoHidden: true, keepHidden: true, toggleExpanded: "true", themeRevert: true,
    });

    // A live edit reveals Undo and Keep and saves the normal appearance payload only.
    await evaluate('q("[name=theme][value=light]").click()');
    await until('q("#appearance-undo").hidden === false && q("#appearance-keep").hidden === false');
    await until('q("#appearance-status").textContent === "Saved" && q("[name=theme]:checked").value === "light"');
    assert.equal(writes.length, 1);
    const payloadKeys = Object.keys(writes[0]).sort();
    assert.deepEqual(payloadKeys, ["accent", "density", "kind", "palette", "systemColor", "theme"]);
    assert.equal(writes[0].kind, "appearance");
    assert.equal(writes[0].theme, "light");
    assert.equal(appearance.theme, "light");

    // Undo restores the earlier look through the same serialized write path.
    await evaluate('q("#appearance-undo").click()');
    await until('q("#appearance-status").textContent === "Appearance changes undone." && q("[name=theme]:checked").value === "dark"');
    await until('q("#appearance-undo").hidden && q("#appearance-keep").hidden');
    assert.equal(writes.length, 2);
    assert.deepEqual(Object.keys(writes[1]).sort(), payloadKeys);
    assert.equal(writes[1].kind, "appearance");
    assert.equal(writes[1].theme, "dark");
    assert.equal(appearance.theme, "dark");
    assert.equal(maxActiveWrites, 1, "appearance writes never run side by side");
    assert.equal(await evaluate('q("#appearance-announcement").textContent'), "Appearance changes undone.");

    // Keep discards the undo history but keeps the look.
    await evaluate('q("[name=theme][value=light]").click()');
    await until('q("#appearance-undo").hidden === false && q("#appearance-keep").hidden === false');
    await until('q("#appearance-status").textContent === "Saved"');
    assert.equal(writes.length, 3);
    await evaluate('q("#appearance-keep").click()');
    await until('q("#appearance-undo").hidden && q("#appearance-keep").hidden');
    assert.equal(appearance.theme, "light");
    assert.equal(appearance.palette ? Object.keys(appearance.palette).length : 0, 0);

    await screenshot(page, "phase3-s5-settings-1600x900-light.png", "light");
    // Switch to dark for the dark screenshot, then keep it too.
    await evaluate('q("[name=theme][value=dark]").click()');
    await until('q("#appearance-status").textContent === "Saved" && q("[name=theme]:checked").value === "dark"');
    await evaluate('q("#appearance-keep").click()');
    await until('q("#appearance-undo").hidden && q("#appearance-keep").hidden');
    await screenshot(page, "phase3-s5-settings-1600x900-dark.png", "dark");
    assert.equal(await evaluate('q("#theme-shelf #theme-revert") !== null'), true);
    assert.equal(maxActiveWrites, 1);

    assert.deepEqual(await evaluate("window.__errors"), []);
    await saveReport("phase3-s6-appearance.json", {
      initial, payloadKeys, writes: writes.map(write => ({ keys: Object.keys(write).sort(), kind: write.kind, theme: write.theme })),
      maxActiveWrites, finalTheme: appearance.theme,
    });
  });

test("Fix Round 1: Appearance Undo handles manual reverts, in-flight saves and settings reset",
  threadBrowser, async (t) => {
    let appearance = { theme: "dark", accent: "blue", systemColor: "penguin", palette: {} };
    const page = await threadPage(t, async create => { await create("Appearance Undo"); }, {
      get: () => ({ appearance }),
      key: async () => undefined,
      keyStorage: () => false,
      mcpAuthToken: async () => undefined,
      async save({ kind, ...look }) {
        if (kind === "appearance") appearance = look;
      },
    }, ERROR_SCRIPT);
    const { evaluate, until } = page;
    await size(page, 1600, 900);
    await evaluate('q("[data-view=settings]").click(); q("[data-settings=interface]").click()');
    await until('!q("#appearance-drawer").hidden && q("[name=theme]:checked")?.value === "dark"');

    const chooseTheme = theme => evaluate(`q("[name=theme][value=${theme}]").click()`);
    const hidden = 'q("#appearance-undo").hidden && q("#appearance-keep").hidden';
    const offered = '!q("#appearance-undo").hidden && !q("#appearance-keep").hidden';
    const saved = 'q("#appearance-status").textContent === "Saved"';

    // The loaded look and the form use different property orders for the same values.
    await chooseTheme("light");
    await until(offered);
    await chooseTheme("dark");
    assert.equal(await evaluate(hidden), true);
    await until(saved);
    assert.equal(appearance.theme, "dark");

    // Hold each write at the network boundary so Undo must wait for its own save.
    await evaluate(`(() => {
      const originalFetch = window.fetch;
      window.__holdAppearance = true;
      window.fetch = (path, options) => {
        if (window.__holdAppearance && path === "/api/preferences" && options.method === "PUT") {
          const update = JSON.parse(options.body);
          if (update.kind === "appearance") {
            return new Promise(resolve => {
              window.__appearanceInFlight = update.theme;
              window.__releaseAppearance = () => resolve(originalFetch(path, options));
            });
          }
        }
        return originalFetch(path, options);
      };
    })()`);
    await chooseTheme("light");
    await until(`window.__appearanceInFlight === "light" && ${offered}`);
    await evaluate('q("#appearance-undo").click()');
    assert.equal(await evaluate('q("[name=theme]:checked").value'), "dark");
    assert.equal(appearance.theme, "dark");
    await evaluate("window.__releaseAppearance()");
    await until('window.__appearanceInFlight === "dark"');
    assert.equal(appearance.theme, "light");
    await evaluate("window.__holdAppearance = false; window.__releaseAppearance()");
    await until('q("#appearance-announcement").textContent === "Appearance changes undone."');
    assert.equal(await evaluate(hidden), true);
    assert.equal(await evaluate('q("#appearance-status").textContent'), "Appearance changes undone.");
    assert.equal(appearance.theme, "dark");

    await chooseTheme("light");
    await until(`(${offered}) && (${saved})`);
    await evaluate(`q("[data-settings=advanced]").click();
      q("#advanced-danger button").click();
      const confirm = q("#advanced-danger input");
      confirm.value = "RESET";
      confirm.dispatchEvent(new Event("input", { bubbles: true }));
      q("#advanced-danger .armed").click()`);
    await until('q("#advanced-danger [role=status]").textContent === "Settings were reset."');
    await evaluate('q("[data-settings=interface]").click()');
    await until('!q("#appearance-drawer").hidden && q("[name=theme]:checked").value === "system"');
    assert.equal(await evaluate(hidden), true);
    assert.equal(appearance.theme, "system");
    assert.deepEqual(await evaluate("window.__errors"), []);
  });

test("Phase 3 Wave 4: structured integrations table with global-only project switch",
  { ...threadBrowser, timeout: 90_000 }, async (t) => {
    const globalServer = { transport: "http", url: "https://docs.example/mcp" };
    const projectServer = { transport: "stdio", command: "true" };
    const page = await threadPage(t, async (create, { home }) => {
      await writeFile(join(home, "penguin.json"), JSON.stringify({ version: 1,
        mcpServers: { configdocs: { transport: "stdio", command: "true" } } }));
      await create("Integrations table");
    }, {
      get: () => ({ mcp: { globaldocs: globalServer, projecttool: projectServer },
        mcpScopes: { globaldocs: "global", projecttool: "project" } }),
      keyStorage: () => false, key: async () => undefined, mcpAuthToken: async () => undefined, save: async () => {},
    }, ERROR_SCRIPT);
    const { evaluate, until } = page;
    await size(page, 1600, 900);

    await evaluate('q("#sidebar [data-view=integrations]").click()');
    await until('!q("#integrations").hidden');
    await evaluate('q("#integration-hub [data-view=mcp]").click()');
    await until('q("#servers table.integration-table")');

    const table = await evaluate(`(() => {
      const node = q("#servers table.integration-table");
      return {
        inServers: node.parentElement.id === "servers",
        headers: [...node.querySelectorAll("thead th")].map(cell => cell.textContent),
        rows: [...node.querySelectorAll("tbody tr.mcp-server-row")].map(row => ({
          server: row.dataset.server, scope: row.dataset.scope,
          tools: row.querySelector(".integration-col-tools").textContent,
          switches: [...row.querySelectorAll('[role="switch"]')].map(control => ({
            label: control.getAttribute("aria-label"), checked: control.getAttribute("aria-checked"),
            clazz: control.className })),
          stepper: Boolean(row.querySelector(".mcp-stepper")),
          stepperSteps: row.querySelectorAll(".mcp-stepper .mcp-step").length,
          runtimeMatrix: Boolean(row.querySelector("details.runtime-matrix")),
          columns: row.querySelectorAll(":scope > td").length,
        })),
        pageOverflow: document.documentElement.scrollWidth - innerWidth,
      };
    })()`);
    assert.equal(table.inServers, true);
    assert.deepEqual(table.headers, ["Server", "Scope", "OAuth", "Tools", "Status", "Actions"]);
    assert.deepEqual(table.rows.map(row => row.server).sort(), ["configdocs", "globaldocs", "projecttool"]);
    assert.ok(table.rows.every(row => row.tools === "Not checked"), JSON.stringify(table.rows.map(row => row.tools)));
    assert.ok(table.rows.every(row => row.tools !== "0 tools"));
    assert.ok(table.rows.every(row => row.stepper && row.stepperSteps === 3));
    assert.ok(table.rows.some(row => row.runtimeMatrix), "runtime matrix details are rendered");
    assert.equal(table.rows.every(row => row.columns === 7), true,
      JSON.stringify(table.rows.map(row => ({ server: row.server, columns: row.columns }))));

    const globalRow = table.rows.find(row => row.server === "globaldocs");
    assert.equal(globalRow.scope, "global");
    assert.equal(globalRow.switches.length, 1);
    assert.match(globalRow.switches[0].label, /Enabled in this project · globaldocs/);
    for (const row of table.rows.filter(row => row.server !== "globaldocs")) {
      assert.equal(row.switches.length, 0, `${row.server} is not a global server and has no project switch`);
    }
    assert.equal(table.pageOverflow <= 1, true);

    await screenshot(page, "phase3-s5-integrations-1600x900-dark.png", "dark");

    assert.deepEqual(await evaluate("window.__errors"), []);
    await saveReport("phase3-s5-integrations.json", { table });
  });

test("Phase 3 Wave 4: unified command palette ranking, Ctrl+P Quick Open and setup dock",
  { ...threadBrowser, timeout: 90_000 }, async (t) => {
    let chat;
    const page = await threadPage(t, async (create, { workspace, home }) => {
      await writeFile(join(home, "desktop-ui-state.json"), JSON.stringify({ version: 1, viewStates: {},
        onboarding: { completedSteps: [], dismissed: true } }));
      await writeFile(join(workspace, "launch-plan.md"), "# Launch plan\n");
      chat = await create("Launch plan notes");
      await appendSessionEvent(chat, { type: "user", role: "user", content: "launch plan details" });
      await create("Other chat");
    }, undefined, ERROR_SCRIPT);
    const { send, evaluate, until } = page;
    await size(page, 1600, 900);

    await until('!q("#setup-card").hidden && q("#setup-card").classList.contains("setup-dock") && q("#setup-card button")');

    // Unprefixed Ctrl+K opens the palette and ranks chat titles first, Messages before Files.
    await evaluate('q("#prompt").focus()');
    await press(send, "k", 2);
    await until('q("#command-palette").open');
    await evaluate('q("#command-query").value = "launch"; q("#command-query").dispatchEvent(new Event("input", { bubbles: true }))');
    await until(`[...document.querySelectorAll("#command-results [role=group]")].some(group => group.getAttribute("aria-label") === "Files")`);

    const palette = await evaluate(`(() => ({
      groups: [...document.querySelectorAll("#command-results [role=group]")].map(group => ({
        label: group.getAttribute("aria-label"),
        options: [...group.querySelectorAll(".command-option")].map(option => option.dataset.id),
      })),
      selected: q("#command-results [aria-selected=true]")?.dataset.id,
    }))()`);
    assert.equal(palette.groups[0].label, "Chats");
    assert.ok(palette.groups[0].options.includes(`chat:${chat.id}`));
    const labels = palette.groups.map(group => group.label);
    assert.ok(labels.includes("Messages"), JSON.stringify(labels));
    assert.ok(labels.includes("Files"), JSON.stringify(labels));
    assert.ok(labels.indexOf("Messages") < labels.indexOf("Files"), "Messages must come before Files: " + JSON.stringify(labels));
    assert.equal(palette.selected, `chat:${chat.id}`);

    // The palette sits above the setup dock and never overlaps it.
    const overlap = await evaluate(`(() => {
      const rect = selector => { const box = q(selector).getBoundingClientRect();
        return { top: box.top, bottom: box.bottom, left: box.left, right: box.right, width: box.width, height: box.height }; };
      const paletteBox = rect("#command-palette");
      const setupBox = rect("#setup-card");
      const composerBox = rect("#composer");
      const requestBox = rect("#request-dock");
      return {
        palette: paletteBox, setup: setupBox, composer: composerBox, requestDock: requestBox,
        paletteOverlapsSetup: !(paletteBox.bottom <= setupBox.top + 1 || paletteBox.top >= setupBox.bottom - 1),
        bannerDisplay: getComputedStyle(q("#model-setup-banner")).display,
      };
    })()`);
    assert.equal(overlap.paletteOverlapsSetup, false, JSON.stringify(overlap));
    assert.equal(overlap.bannerDisplay, "none");
    assert.ok(overlap.setup.top >= overlap.palette.bottom - 1 || overlap.setup.bottom <= overlap.palette.top + 1);

    // Live Phase 3 screenshots with palette + setup dock.
    await screenshot(page, "phase3-s6-palette-setup-1600x900-light.png", "light");
    await screenshot(page, "phase3-s6-palette-setup-1600x900-dark.png", "dark");
    await page.send("Emulation.setEmulatedMedia", { features: [] });

    // Ctrl+P inside the palette closes it and opens Quick Open.
    await evaluate('q("#command-query").focus()');
    await press(send, "p", 2);
    await until('q("#quick-dialog").open && !q("#command-palette").open');
    assert.equal(await evaluate('q("#quick-dialog").tagName'), "DIALOG");
    await evaluate('q("#quick-dialog").close()');
    await until('!q("#quick-dialog").open');

    // Setup dock sits between #request-dock and #composer with exactly two buttons and a non-button 3-step indicator.
    const setup = await evaluate(`(() => {
      const card = q("#setup-card");
      const request = q("#request-dock");
      const composer = q("#composer");
      const rect = node => { const box = node.getBoundingClientRect();
        return { top: box.top, bottom: box.bottom, left: box.left, right: box.right, width: box.width, height: box.height }; };
      return {
        hidden: card.hidden, classes: card.className, step: card.dataset.step,
        wrapSetup: card.closest(".composer-wrap").dataset.setupDock,
        title: card.querySelector(".setup-card-copy strong")?.textContent,
        text: card.querySelector(".setup-card-copy p")?.textContent,
        buttons: [...card.querySelectorAll("button")].map(button => button.textContent),
        stepsTag: card.querySelector(".setup-dock-steps")?.tagName,
        stepsAria: card.querySelector(".setup-dock-steps")?.getAttribute("aria-label"),
        steps: [...card.querySelectorAll(".setup-dock-steps li")].map(item =>
          ({ text: item.textContent, tag: item.tagName, buttons: item.querySelectorAll("button").length })),
        afterRequestDock: Boolean(request.compareDocumentPosition(card) & Node.DOCUMENT_POSITION_FOLLOWING),
        beforeComposer: Boolean(card.compareDocumentPosition(composer) & Node.DOCUMENT_POSITION_FOLLOWING),
        cardRect: rect(card), requestRect: rect(request), composerRect: rect(composer),
        pageOverflow: document.documentElement.scrollWidth - innerWidth,
      };
    })()`);
    assert.equal(setup.hidden, false);
    assert.match(setup.classes, /setup-dock/);
    assert.equal(setup.wrapSetup, "true");
    assert.equal(setup.title, "Finish setting up Code Penguin");
    assert.match(setup.text, /^\d+ of 5 steps complete\./);
    assert.deepEqual(setup.buttons, ["Continue setup", "Getting started"]);
    assert.equal(setup.buttons.length, 2);
    assert.equal(setup.stepsTag, "OL");
    assert.equal(setup.stepsAria, "Setup milestones");
    assert.deepEqual(setup.steps.map(step => step.text), ["1. Project", "2. Model", "3. Runtime"]);
    assert.ok(setup.steps.every(step => step.buttons === 0 && step.tag === "LI"));
    assert.ok(["1", "2", "3"].includes(setup.step));
    assert.equal(setup.afterRequestDock, true);
    assert.equal(setup.beforeComposer, true);
    assert.ok(setup.requestRect.bottom <= setup.cardRect.top + 1 || setup.requestRect.height === 0);
    assert.ok(setup.cardRect.bottom <= setup.composerRect.top + 1);
    assert.equal(setup.pageOverflow <= 1, true);

    assert.deepEqual(await evaluate("window.__errors"), []);
    await saveReport("phase3-s6-palette-setup.json", { palette, overlap, setup });
  });
