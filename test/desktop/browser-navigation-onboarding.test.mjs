import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, realpath, rename, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { ArtifactStore, MemoryDraftStore, startDesktop } from "../../dist/desktop/server.mjs";
import { appendSessionEvent, createSession, loadSession, runtimeLink, runtimeSegments } from "../../src/sessions/index.ts";
import { updateThreadMetadata } from "../../src/sessions/threads.ts";
import { SubagentTranscriptStore } from "../../src/subagents/transcript.ts";

import { browserPage, desktopApi, executable, threadBrowser, threadPage, waitFor } from "./workbench-test-helpers.mjs";

test("Slice A picker pages, filters, keyboard selection, metadata, read receipts and archive", threadBrowser, async t => {
  const { send, evaluate, until, browse, submit } = await threadPage(t, async create => {
    for (let i = 0; i < 20; i++) await create("Chat " + i);
    const external = await create("External");
    await appendSessionEvent(external, { type: "meta", runtimeLink: { runtime: "codex", threadId: "private-id" } });
    const chat = await create("Research");
    await appendSessionEvent(chat, { type: "user", role: "user", content: "password=secret-example" });
    await appendSessionEvent(chat, { type: "tool", role: "tool", content: "hidden-result", tool_call_id: "one" });
  });
  await send("Emulation.setDeviceMetricsOverride", { width: 510, height: 680, deviceScaleFactor: 1, mobile: false });
  await evaluate('q("#thread-picker-open").click()');
  await until('q(".thread-pages small")?.textContent === "1–20 of 22"');
  assert.ok(await evaluate('document.activeElement === q("#thread-search") && q("#dialog").scrollWidth <= q("#dialog").clientWidth + 1'));
  for (let i = 0; i < 2; i++) await send("Input.dispatchKeyEvent", { type: "keyDown", key: "ArrowDown" });
  assert.ok(await evaluate('document.activeElement === q(".thread-row:nth-child(2)[aria-current]")'));
  await evaluate('press("Next")');
  await until('q(".thread-pages small").textContent === "21–22 of 22"');
  await evaluate('findChat("missing chat")');
  await until('q(".thread-list").textContent.includes("No chats")');
  await evaluate('findChat("External")');
  await until('q(".thread-heading h3")?.textContent === "External"');
  assert.doesNotMatch(await evaluate('q(".thread-preview").textContent'), /private-id|Inject message|Fork…/);
  await evaluate('findChat("Research")');
  await until('q(".thread-heading h3")?.textContent === "Research"');
  assert.doesNotMatch(await evaluate('q(".thread-preview").textContent'), /secret-example|hidden-result/);
  await evaluate('press("Pin")');
  await until('q(".thread-actions")?.textContent.includes("Unpin")');
  if (await evaluate('Boolean(q(".thread-unread"))')) {
    await evaluate('press("Mark read")');
    await until('q(".thread-actions")?.textContent.includes("Mark unread")');
  }
  await evaluate('press("Mark unread")');
  await until('q(".thread-unread") && q(".session-row.unread") && q(".thread-heading")');
  await evaluate('press("Edit tags"); q("#dialog [name=tags]").value = "Ice, glacier"');
  await submit("Edit tags");
  await browse("Research");
  await evaluate('findChat("glacier"); q("#dialog [name=unread]").click()');
  await until('q(".thread-tags")?.textContent.includes("glacier")');
  await evaluate('press("Resume")');
  await until('q(".session-row[aria-current]:not(.unread)") && q(".message.user")');
  await browse("Research");
  await evaluate('press("Archive…")');
  await submit("Archive chat?");
  await evaluate('q("#thread-picker-open").click(); q("#dialog [name=archived]").value="only"; q("#dialog [name=archived]").dispatchEvent(new Event("change",{bubbles:true}))');
  await until('q(".thread-heading h3")?.textContent === "Research"');
  await evaluate('press("Restore…")');
  await submit("Restore chat?");
  await browse("Research");
});

test("Slice A verbatim forks, injection, revert and recursive delete confirmation", threadBrowser, async t => {
  const { evaluate, until, browse, submit } = await threadPage(t, async create => {
    const chat = await create("Root");
    for (const content of ["First", "Second"]) {
      await appendSessionEvent(chat, { type: "user", role: "user", content });
      await appendSessionEvent(chat, { type: "assistant", role: "assistant", content: "Reply" });
    }
  });
  for (const [source, title] of [["Root", "Branch"], ["Branch", "Leaf"]]) {
    await browse(source);
    await evaluate(`press("Fork…"); q("#dialog [name=eventIndex]").value="1"; q("#dialog [name=title]").value="${title}"`);
    await submit("Fork chat");
    assert.equal(await evaluate('document.querySelectorAll(".message.user").length'), 1);
  }
  await browse("Leaf");
  await evaluate('press("Inject message…"); q("#dialog [name=content]").value="Draft text"');
  await submit("Inject message");
  assert.match(await evaluate('q("#messages").textContent'), /Manually added/);
  await browse("Leaf");
  await evaluate('press("Revert…")');
  await submit("Revert conversation?");
  assert.equal(await evaluate('q("#prompt").value'), "Draft text");
  await browse("Root");
  await evaluate('press("Delete…")');
  await until('q("#dialog-title").textContent === "Delete chat?"');
  assert.match(await evaluate('q("#dialog-body").textContent'), /2 descendant branches/);
  assert.equal(await evaluate('q("#dialog [name=descendants]").value'), "detach");
  await submit("Delete chat?");
  await browse("Branch");
  assert.match(await evaluate('q(".thread-heading").textContent'), /Original deleted/);
  await evaluate('press("Delete…")');
  await until('q("#dialog [name=descendants]")');
  await evaluate('q("#dialog [name=descendants]").value = "delete"');
  await submit("Delete chat?");
  assert.equal(await evaluate('document.querySelectorAll(".session").length'), 0);
});

test("Slice A usage distinguishes missing metrics, reported cache, partial prices and estimates", threadBrowser, async t => {
  const { evaluate, until, browse } = await threadPage(t, async create => {
    await create("Empty");
    const chat = await create("Measured");
    await appendSessionEvent(chat, { type: "meta", model: "alpha",
      runUsageDetails: { reported: { promptTokens: 100, completionTokens: 0, cachedInputTokens: 80, reasoningOutputTokens: 0 }, estimated: {} },
      runCache: { readTokens: 80, hitRate: 0.8, reportedResponses: 1, unreportedResponses: 0 },
      runCost: { status: "priced", currency: "USD", amount: 0.5, pricedResponses: 1, unpricedResponses: 0, reasons: [], priceSource: "user-config" },
      runAttribution: { version: 1, basis: "estimated-context", runtime: "penguin", requests: 1,
        entries: [{ key: "mcp:github", kind: "mcp", id: "github", calls: 1, errors: 0, durationMs: 5, schemaTokens: 10, instructionTokens: 0, resultTokens: 50 }] } });
    await appendSessionEvent(chat, { type: "meta", model: "beta", runUsageDetails: { reported: {}, estimated: { promptTokens: 25 } } });
  });
  await browse("Empty");
  await evaluate('press("Usage")');
  await until('q(".thread-usage")?.textContent.includes("No recorded runs")');
  assert.doesNotMatch(await evaluate('q(".thread-usage").textContent'), /cost|cache/i);
  await evaluate('q("#confirm").click()');
  await browse("Measured");
  await evaluate('press("Usage")');
  await until('q(".thread-usage")?.textContent.includes("Recorded runs")');
  await evaluate('const run=[...document.querySelectorAll(".thread-usage details details")].find(d=>d.textContent.includes("alpha"));run.parentElement.open=true;run.open=true');
  await until('q(".thread-usage details details dl")');
  const usage = await evaluate('q(".thread-usage").textContent');
  assert.match(usage, /Reported reasoning tokens0/);
  for (const match of [/By model · 2/, /At least 0[.,]5 USD/, /Cache hit rate80%/, /Reported output0/, /Estimated outputUnknown/,
    /Estimated context/, /mcp · github/, /Not reported/]) assert.match(usage, match);
  assert.doesNotMatch(usage, /cache write/i);
  await evaluate(`const original = window.fetch;
    window.fetch = (url, opts) => url === "/api/usage/subscriptions"
      ? Response.json({version:1, providers:[
        {id:"codex", name:"Codex", windows:[{label:"Weekly", usedPercent:42, resetAt:"2026-12-27T00:00:00Z"}]},
        {id:"claude", name:"Claude Code", windows:[], unavailable:"Not reported"}]})
      : original(url, opts);
    press("Limits")`);
  await until('q(".limit-provider progress")');
  assert.equal(await evaluate('q(".limit-provider progress").value'), 42);
  assert.equal(await evaluate('q(".limit-provider use").getAttribute("href")'), "#i-codex");
  assert.match(await evaluate('q(".limit-provider").textContent'), /Weekly42% usedResets/);
  assert.equal(await evaluate('document.querySelectorAll(".limit-provider progress").length'), 1);
  await evaluate('press("Token usage")');
  assert.ok(await evaluate('q(".thread-usage").getClientRects().length && !q(".limit-provider").getClientRects().length'));
});

test("Slice A retry, safe error messages, pending tools and workspace context", threadBrowser, async t => {
  const { evaluate, until } = await threadPage(t, async create => {
    const chat = await create("Pending");
    await appendSessionEvent(chat, { type: "user", role: "user", content: "Inspect" });
    await appendSessionEvent(chat, { type: "assistant", role: "assistant", content: "",
      tool_calls: [{ id: "one", name: "readFile", args: { path: "hidden-argument" } }] });
  });
  await evaluate(`const originalFetch = window.fetch;
    window.fetch = (url, opts) => {
      if (!url.startsWith("/api/threads?")) return originalFetch(url, opts);
      window.fetch = originalFetch;
      return Promise.resolve(Response.json({code:"busy", error:"hidden-error"}, {status:409}));
    };
    q("#thread-picker-open").click()`);
  await until('q(".thread-error")?.textContent.includes("Another operation")');
  assert.doesNotMatch(await evaluate('q("#dialog").textContent'), /hidden-error/);
  await evaluate('press("Try again")');
  await until('q(".thread-heading h3")?.textContent === "Pending"');
  assert.doesNotMatch(await evaluate('q("#dialog").textContent'), /hidden-argument/);
  await evaluate('press("Inject message…"); q("#dialog [name=content]").value = "Keep this"; q("#confirm").click()');
  await until('!q("#dialog-error").hidden && q("#dialog-error").textContent.includes("pending tool calls")');
  assert.equal(await evaluate('q("#dialog [name=content]").value'), "Keep this");
  await evaluate('q("#cancel").click(); q("#context-indicator").click(); press("Preview workspace context")');
  await until('q(".thread-context")?.textContent.includes("Repository map")');
  await evaluate('q("#dialog [name=paths]").value = "../outside"; press("Preview")');
  assert.match(await evaluate('q(".thread-context").textContent'), /inside the workspace/);
});

test("thread details, transcripts and chat rows explain failed delegates and stopped runtime helpers", threadBrowser, async t => {
  const error = "Access denied <img src=x> " + "more detail ".repeat(30).trim();
  const { evaluate, until, reload } = await threadPage(t, async create => {
    const session = await create("Helpers");
    const save = (role, content, extra) => appendSessionEvent(session, { type: role, role, content, ...extra });
    await save("user", "Check");
    await save("assistant", "", { tool_calls: [{ id: "call", name: "delegate_task", args: { task: "Review changes" } }] });
    await save("tool", JSON.stringify({ subagentId: "delegate", name: "Reviewer", runtime: "penguin", runtimeLabel: "Penguin",
      provider: "faik", model: "gpt-6.2-sol", status: "failed", error, turns: 2, toolsUsed: ["grep"], durationMs: 1200 }),
      { tool_call_id: "call" });
    await save("tool", "OpenCode activity", { name: "OpenCode", activities: [
      { id: "child", display: { version: 1, title: "Explore", category: "agent", status: "running",
        subagent: { id: "child", name: "Explore", task: "Search files", runtime: "opencode", runtimeLabel: "OpenCode",
          model: "subq/subq-savant-1.4", status: "stopped", error: "Runtime closed" } } },
    ] });
  });
  await evaluate('q(".session").click()');
  await until('document.querySelectorAll(".panel-helpers button").length === 2');
  await evaluate('q("#activity-toggle").click(); q("[data-section=Context]").click(); q("#tab-details").click(); q(".panel-section summary").click()');
  assert.equal(await evaluate('document.querySelectorAll("#messages .helper-worker").length'), 2);
  assert.ok(await evaluate('q(".helper-worker .worker-state").textContent === "Failed" && q(".worker-preview").getBoundingClientRect().width > 0'));
  const cases = [
    ["delegate", "call", "faik · gpt-6.2-sol", "failed", error],
    ["child", "child", "OpenCode · subq/subq-savant-1.4", "stopped", "Runtime closed"],
  ];
  for (const [id, call, label, status, reason] of cases) {
    assert.deepEqual(await evaluate(`(() => {
      const row = q(".panel-helpers [data-id=${id}]"), tool = q("#messages [data-call-id=${call}]");
      if (q("#activity-panel").hidden) { q("#activity-toggle").click(); q("[data-section=Context]").click(); }
      const result = [row.querySelector(".helper-target").textContent, row.querySelector(".helper-status").textContent,
        row.querySelector(".danger").title, tool.dataset.state, tool.querySelector(".helper-detail .danger").textContent];
      row.click();
      return result;
    })()`), [label, status, reason, status, reason]);
    await until('q("#subagent-chat").open && q("#subagent-entries .danger")');
    assert.deepEqual(await evaluate(`[q("#subagent-meta .helper-target").textContent, q("#subagent-status").textContent,
      q("#subagent-entries .danger").textContent, !!q(".panel-helpers img, #subagent-chat img, .helper-detail img")]`),
      [label, status, reason, false]);
    if (id === "delegate") assert.match(await evaluate('q("#subagent-meta").textContent'), /2 turns · 1 s · grep/);
    await evaluate('q("#subagent-back").click()');
  }
  await reload('q(".session") && !q("#new").disabled');
  if (!await evaluate('q(".helper-worker") !== null')) await evaluate('q(".session").click()');
  await until('document.querySelectorAll("#messages .helper-worker").length === 2');
  assert.equal(await evaluate('q(".helper-worker .tool-elapsed").textContent'), "1 s");
});

test("subagent transcript fits its content, centers over the chat, copies replies and closes on the backdrop", threadBrowser, async t => {
  const { evaluate, until, send } = await threadPage(t, async (create, { home }) => {
    const session = await create("Transcripts");
    const save = (role, content, extra) => appendSessionEvent(session, { type: role, role, content, ...extra });
    const store = new SubagentTranscriptStore(home);
    const longReply = "A finding with details. ".repeat(80).trim();
    const display = { version: 1, title: "grep", category: "search", status: "completed", summary: "Searched for tests" };
    const helpers = {
      short: [{ kind: "task", text: "Say ready" }, { kind: "assistant", text: "**Ready.**" }],
      tall: [{ kind: "task", text: "Review" }, { kind: "tool", toolCallId: "one", name: "grep", display },
        { kind: "assistant", text: longReply }, { kind: "user", text: "Check again" }, { kind: "assistant", text: longReply }],
    };
    await save("user", "Check");
    await save("assistant", "", { tool_calls: Object.keys(helpers).map(id => ({ id, name: "delegate_task", args: { task: "Review" } })) });
    for (const [id, entries] of Object.entries(helpers)) {
      const helper = { name: id, status: "completed", runtime: "penguin", model: "claude-opus-5-6", turns: 1, toolsUsed: [], durationMs: 1200 };
      await save("tool", JSON.stringify({ subagentId: id, summary: "Done", ...helper }), { tool_call_id: id });
      assert.ok(await store.save(session.id, { id, task: entries[0].text, taskTruncated: false, summary: "Done", summaryTruncated: false,
        error: null, startedAt: null, finishedAt: null, truncated: false, entries, ...helper }));
    }
  }, undefined, "window.penguinDesktop = { copyCode: async text => { window.copied = text; } };");
  await evaluate('q(".session").click()');
  await until('document.querySelectorAll(".panel-helpers button").length === 2');
  const open = async id => {
    await evaluate(`q('.panel-helpers [data-id=${id}]').click()`);
    // The saved transcript replaces the summary shown first.
    await until(`q("#subagent-chat").open && !["Done", undefined].includes(q("#subagent-entries .helper-reply")?.textContent.trim())`);
  };
  const measure = () => evaluate(`(() => {
    const box = q("#subagent-chat").getBoundingClientRect(), column = q("main").getBoundingClientRect(), list = q("#subagent-entries");
    return { height: box.height, width: box.width, left: box.left, top: box.top, scrolls: list.scrollHeight > list.clientHeight + 1,
      dx: Math.abs(box.left + box.right - column.left - column.right) / 2, dy: Math.abs(box.top + box.bottom - column.top - column.bottom) / 2,
      overflow: list.scrollWidth - list.clientWidth };
  })()`);
  const mouse = (type, x, y) => send("Input.dispatchMouseEvent", { type, x, y, button: "left", buttons: type === "mouseReleased" ? 0 : 1, clickCount: 1 });

  for (const width of [1280, 480]) {
    await send("Emulation.setDeviceMetricsOverride", { width, height: 800, deviceScaleFactor: 1, mobile: false });
    await open("short");
    const short = await measure();
    assert.ok(short.height >= 239 && short.height < 340 && !short.scrolls, `short reply at ${width}: ${JSON.stringify(short)}`);
    await evaluate('q("#subagent-back").click()');
    await open("tall");
    const tall = await measure();
    assert.ok(Math.abs(tall.height - 672) < 2 && tall.scrolls, `long transcript at ${width}: ${JSON.stringify(tall)}`);
    for (const box of [short, tall]) assert.ok(box.dx < 1 && box.dy < 1 && box.overflow <= 0 && box.width <= width - 32, JSON.stringify(box));
    await evaluate('q("#subagent-back").click()');
  }

  await send("Emulation.setDeviceMetricsOverride", { width: 1280, height: 800, deviceScaleFactor: 1, mobile: false });
  await open("tall");
  assert.deepEqual(await evaluate(`[document.querySelectorAll(".helper-turn").length, q("#subagent-logo use").getAttribute("href"),
    [...document.querySelectorAll("#subagent-entries .helper-note h3")].map(node => node.textContent), !!q("#subagent-chat img")]`),
  [2, "#i-claude", ["Task", "User note"], false]);
  await evaluate('q("#subagent-back").click()');

  await open("short");
  await evaluate('q(".helper-copy").click()');
  await until('q(".helper-copy").classList.contains("done")');
  assert.deepEqual(await evaluate('[copied, q(".helper-copy").ariaLabel]'), ["**Ready.**", "Copied"]);
  // Selecting text past the edge is not a click on the backdrop.
  const { left, top } = await measure();
  const [x, y] = await evaluate('(() => { const box = q(".helper-reply .markdown").getBoundingClientRect(); return [box.left + 20, box.top + 12]; })()');
  await mouse("mousePressed", x, y);
  await mouse("mouseMoved", left - 40, y);
  await mouse("mouseReleased", left - 40, y);
  assert.equal(await evaluate('q("#subagent-chat").open'), true);
  await mouse("mousePressed", left + 40, top + 20);
  await mouse("mouseReleased", left + 40, top + 20);
  assert.equal(await evaluate('q("#subagent-chat").open'), true);
  await mouse("mousePressed", left - 40, y);
  await mouse("mouseReleased", left - 40, y);
  await until('!q("#subagent-chat").open && !q("#subagent-entries").childElementCount');
  assert.ok(await evaluate("document.activeElement !== document.body"));
});

test("live activity preserves disclosures, safe inputs, source identity and running helper order", threadBrowser, async t => {
  const { evaluate, until } = await threadPage(t, async create => { await create("Live activity"); });
  await evaluate('q(".session").click()');
  await until('q("#breadcrumb").textContent==="Live activity"');
  assert.ok(await evaluate('q(".panel-sources").hidden'));
  await evaluate(`const original=window.fetch;
    window.fetch=(path,opts)=>path.includes("/subagents/") ? (window.transcriptPath=path, Response.json({subagent:{
      id:"2/x",name:"second",status:"completed",hasTranscript:true,truncated:true,entries:[
        {kind:"task",text:"Check"},{kind:"user",text:"Next step"},
        {kind:"tool",toolCallId:"nested",name:"grep",display:finalDisplay},
        {kind:"assistant",text:"**All good**",reasoning:"Safe reasoning"}
      ]}})) : path!=="/api/run"?original(path,opts):new Response(new ReadableStream({start(c){
      window.emit=(type,data)=>c.enqueue(new TextEncoder().encode(JSON.stringify({type,data,at:Date.now()})+"\\n"));
      window.finish=()=>c.close();
      emit("started",{id:"live"});emit("turn_start",{turnId:"t",cause:"prompt"});
      emit("message",{turnId:"t",role:"user",content:"Check"});
      window.call={turnId:"t",id:"a",name:"grep",args:{pattern:"RAW"},
        display:{category:"search",title:"grep",status:"running",summary:"Searched for needle",input:[{label:"Pattern",value:"needle"}]}};
      emit("tool_start",call);
      emit("agent_started",{id:"1",name:"first",task:"Read",prompt:"RAW"});
      emit("agent_finished",{id:"1",name:"first",status:"completed",summary:"Done",output:"RAW"});
      emit("agent_started",{id:"2/x",turnId:"t",name:"second",task:"Check",prompt:"RAW"});
      emit("model_usage",{contextWindow:1000,contextTokens:950,contextTokensSource:"reported"});
    }}));
    q("#prompt").value="Check";q("#prompt").dispatchEvent(new Event("input"))`);
  await until('!q("#send").disabled');
  await evaluate('q("#composer").requestSubmit()');
  await until('q(".tool-group .tool-status") && q(".panel-helpers strong")?.textContent==="second"');
  assert.ok(await evaluate(`!q(".tool-group").open && q(".activity-title").textContent==="Searching for needle" &&
    q(".tool-label").textContent==="Searching for needle"`));
  await evaluate('q(".tool-group > summary").click()');
  assert.ok(await evaluate(`!q(".panel-context").hidden && q(".panel-context [role=progressbar]").ariaValueNow==="95" &&
    q(".panel-context [role=progressbar]").dataset.level==="critical" && q(".panel-context").textContent.includes("950 /")`));
  await evaluate('q("#activity-toggle").click(); q("[data-section=Context]").click(); q("#tab-details").click();q(".panel-section summary").click();q(".panel-helpers button").click()');
  await evaluate(`emit("agent_delta",{id:"2/x",turnId:"t",text:"Checking now"});
    window.nested = (type,display)=>emit("agent_event",{id:"2/x",turnId:"t",event:{type,data:{id:"nested",name:"grep",display,args:"RAW"}}});
    nested("tool_start",call.display)`);
  await until('q("#subagent-entries").innerText.includes("Checking now") && q("#subagent-entries .tool-status")?.dataset.state==="running"');
  await evaluate('nested("tool_end",{...call.display,status:"completed"})');
  await until('q("#subagent-entries .tool-status")?.dataset.state==="completed"');
  assert.equal(await evaluate('document.querySelectorAll("#subagent-entries .tool-status").length'), 1);
  assert.doesNotMatch(await evaluate('q("#subagent-chat").textContent'), /RAW/);
  await evaluate(`q(".tool-status summary").click(); q(".tool-group > summary").click();
    window.finalDisplay={...call.display,status:"completed",output:{text:"line 12"},
      sources:[{id:"s",host:"example.org",url:"https://example.org/"}]};
    emit("tool_end",{...call,display:finalDisplay});
    emit("message",{turnId:"t",role:"tool",toolCallId:"a",display:finalDisplay,content:"RAW"});
    emit("agent_finished",{id:"2/x",name:"second",status:"completed",hasTranscript:true,summary:"All good"})`);
  await until('q("#subagent-entries .markdown strong")?.textContent==="All good"');
  assert.ok(await evaluate(`transcriptPath.endsWith("/subagents/2%2Fx") && q("#subagent-entries .reasoning") && q("#subagent-entries .tool-group") &&
    q("#subagent-entries").textContent.includes("Transcript shortened") && !q(".panel-sources").hidden`));
  await evaluate('q("#subagent-back").click()');
  assert.ok(await evaluate('!q(".tool-group").open && q(".tool-status").open && q(".tool-result").textContent==="line 12" && q(".tool-label").textContent==="Searched for needle"'));
  assert.equal(await evaluate('document.querySelectorAll(".panel-links a").length'), 1);
  assert.equal(await evaluate('document.querySelectorAll(".tool-status").length'), 1);
  assert.doesNotMatch(await evaluate('q("#messages").textContent+q("#activity-panel").textContent'), /RAW/);
  await evaluate(`emit("runtime_activity",{id:"more",display:{...finalDisplay,sources:
    [1,2,3,4].map(id=>({id,host:"example.org",url:"https://example.org/"+id}))}})`);
  await until('q(".panel-sources button").textContent==="Show all (5)"');
  assert.equal(await evaluate('document.querySelectorAll(".panel-links a").length'), 3);
  await evaluate('if (q("#workbench").hidden) q("#activity-toggle").click(); q(".panel-sources button").click()');
  assert.equal(await evaluate('document.querySelectorAll(".panel-links a").length'), 5);
  await evaluate(`emit("agent_started",{id:"child",turnId:"t",name:"Explore",task:"Read",runtimeLabel:"OpenCode",model:"subq/savant"});
    emit("runtime_activity",{id:"child:agent",turnId:"t",name:"Explore",status:"in progress",
      display:{category:"agent",title:"Explore",status:"running",subagent:{name:"Explore",status:"running"}}});
    emit("agent_finished",{id:"child",turnId:"t",status:"failed",error:"Child disconnected",hasTranscript:false})`);
  await until(`q('[data-call-id="child:agent"]')?.dataset.state === "failed"`);
  assert.match(await evaluate(`q('[data-call-id="child:agent"] .helper-detail').textContent`), /OpenCode · subq\/savant.*Child disconnected/);
  await evaluate('emit("finished",{code:0});finish()');
});

test("steer mode settings, configured MCP icons, and full collapsible subagent chat", threadBrowser, async t => {
  const saved = [];
  let steerPayload = null;
  let workspaceDir;
  let defaults = { provider: "p1", model: "m1", enterToSend: true, duringRunMode: "queue", queueAfterRun: true };
  const mcp = { supabase: { transport: "http", url: "https://mcp.supabase.com/mcp", catalogId: "supabase" } };
  const providers = [{ id: "p1", label: "Fixture", adapter: "openai", baseUrl: "http://127.0.0.1:1/v1", models: ["m1"] }];
  const { evaluate, until } = await threadPage(t, async (create, { workspace }) => {
    workspaceDir = workspace;
    await create("Autonomy & Subagents");
  }, {
    get: () => ({
      projects: [{ id: "p", name: "Proj", workspace: workspaceDir, sources: [] }],
      activeProjectId: "p",
      providers,
      defaults,
      mcp,
    }),
    key: async () => undefined,
    keyStorage: () => false,
    save: async (patch) => {
      saved.push(patch);
      if (patch.kind === "composer") {
        defaults = {
          ...defaults,
          enterToSend: patch.enterToSend === true || patch.enterToSend === "true",
          duringRunMode: patch.duringRunMode,
          queueAfterRun: patch.queueAfterRun === true || patch.queueAfterRun === "true",
        };
      }
    },
  });

  // Check MCP configured server icon loaded cleanly.
  await evaluate('q("[data-view=mcp]").click()');
  await until('q("#servers .mcp-server-logo img")?.naturalWidth > 0');

  // Check Steer & Queue settings persist via #composer-settings.
  await evaluate('q("[data-view=settings]").click()');
  await until('!q("#composer-settings").hidden');
  await evaluate(`(() => {
    const form = q("#composer-settings");
    form.elements.duringRunMode.value = "steer";
    form.elements.queueAfterRun.checked = true;
    form.requestSubmit();
  })()`);
  await until('q("#alert span")?.textContent === "Chat input settings saved."');
  assert.ok(await evaluate(`q("#toasts .toast[data-severity=success]")?.textContent.includes("Chat input settings saved.") &&
    q("#toasts .toast[data-severity=success] use")?.getAttribute("href") === "#i-check"`));
  assert.equal(saved.some((p) => p.kind === "composer" && p.duringRunMode === "steer" &&
    (p.queueAfterRun === true || p.queueAfterRun === "true")), true);

  // Switch back to chat, start a mocked run with steer + long full subagent prompt/reply.
  const longTask = "TASK_START " + "T".repeat(650) + " TASK_TAIL";
  const longReply = "REPLY_START " + "R".repeat(2200) + " REPLY_TAIL";
  await evaluate(`const origFetch = window.fetch;
    window.__steerCalls = [];
    const subagentDisplay = {
      category: "agent",
      title: "explore",
      status: "completed",
      subagent: { name: "explore", status: "completed", task: ${JSON.stringify(longTask)}, summary: ${JSON.stringify(longReply)}, durationMs: 400 },
    };
    window.fetch = (path, opts) => {
      if (path === "/api/steer") {
        const body = JSON.parse(opts.body);
        window.__steerCalls.push(body);
        return Promise.resolve(Response.json({ id: "g-steer", status: "queued", text: body.text, position: 1 }));
      }
      if (path === "/api/run") {
        return Promise.resolve(new Response(new ReadableStream({ start(c) {
          window.__emit = (type, data) => c.enqueue(new TextEncoder().encode(JSON.stringify({ type, data, at: Date.now() }) + "\\n"));
          window.__finish = () => c.close();
          __emit("started", { id: "run-steer", guidance: { mode: "queued" } });
          __emit("steer_ready", {});
          __emit("turn_start", { turnId: "t1", cause: "prompt" });
          __emit("message", { turnId: "t1", role: "user", content: "Go" });
          __emit("tool_start", { turnId: "t1", id: "sub-1", name: "task", args: { agent: "explore" }, display: subagentDisplay });
          __emit("agent_started", { id: "sub-1", turnId: "t1", name: "explore", task: ${JSON.stringify(longTask)} });
          __emit("agent_finished", { id: "sub-1", turnId: "t1", name: "explore", status: "completed", summary: ${JSON.stringify(longReply)}, durationMs: 400 });
          __emit("tool_end", { turnId: "t1", id: "sub-1", name: "task", result: { durationMs: 400 }, display: subagentDisplay });
        } })));
      }
      if (path.includes("/subagents/sub-1")) {
        return Promise.resolve(Response.json({ subagent: {
          id: "sub-1", name: "explore", status: "completed", hasTranscript: false,
          task: ${JSON.stringify(longTask)}, summary: ${JSON.stringify(longReply)}, entries: [],
        } }));
      }
      return origFetch(path, opts);
    };
    q(".session").click();`);
  await until('q("#breadcrumb").textContent === "Autonomy & Subagents"');
  await evaluate('q("#prompt").value = "Go"; q("#prompt").dispatchEvent(new Event("input"))');
  await until('!q("#send").disabled');
  await evaluate('q("#composer").requestSubmit()');
  await until('q(".helper-worker .helper-open-chat") && q("#send-hint").textContent.includes("steer this turn")');

  // Steer guidance submits with mode: "steer".
  await evaluate('q("#prompt").value = "Pivot now"; q("#prompt").dispatchEvent(new Event("input"))');
  await until('!q("#send").disabled');
  await evaluate('q("#composer").requestSubmit()');
  await until('window.__steerCalls.length === 1');
  steerPayload = await evaluate('window.__steerCalls[0]');
  assert.deepEqual(steerPayload, { id: "run-steer", text: "Pivot now", mode: "steer" });

  // Subagent inline detail shows collapsible + opens full #subagent-chat without truncation.
  assert.ok(await evaluate('q(".helper-detail details.helper-collapsible") !== null'));
  await evaluate('q(".helper-worker .helper-open-chat").click()');
  await until('q("#subagent-chat").open && q("#subagent-entries details.helper-collapsible")');
  const fullText = await evaluate('q("#subagent-entries").textContent');
  assert.ok(fullText.includes("TASK_START") && fullText.includes("TASK_TAIL"), "full task must render without truncation");
  assert.ok(fullText.includes("REPLY_START") && fullText.includes("REPLY_TAIL"), "full reply must render without truncation");
  await evaluate('q("#subagent-back").click()');
  await evaluate('__emit("finished", { code: 0, stopped: false }); __finish()');
});

test("message palette opens archived hits at the matched event and handles missing events", threadBrowser, async t => {
  let chatId;
  const { evaluate, until, send } = await threadPage(t, async create => {
    await create("Current work");
    const session = await create("Release checklist");
    chatId = session.id;
    await appendSessionEvent(session, { type: "user", role: "user", content: "Check staging first." });
    await appendSessionEvent(session, { type: "assistant", role: "assistant", content: "Staging is ready for deployment." });
    await appendSessionEvent(session, { type: "user", role: "user", content: "More notes\n".repeat(120) });
    await updateThreadMetadata(session, { archived: true });
  });
  await evaluate(`(() => {
    const fetch = window.fetch;
    window.fetch = (url, ...args) => {
      if (!String(url).includes("/api/search?")) return fetch(url, ...args);
      const query = new URL(url, location.href).searchParams.get("q");
      const eventIndex = query === "missing" ? 999 : 1;
      return Promise.resolve(Response.json({ groups: [{ kind: "messages", items: [{
        id: "message:${chatId}:" + eventIndex, label: "Release checklist", sublabel: "Agent · 2 messages",
        snippet: "Staging is ready for <deployment>.", icon: "i-chat",
        payload: { chatId: "${chatId}", eventIndex, archived: true }
      }] }] }));
    };
    window.searchPalette = value => {
      q("#command-query").value = value;
      q("#command-query").dispatchEvent(new Event("input"));
    };
    q("#command-open").click();
    searchPalette("St");
  })()`);
  await until('q("#command-results").ariaBusy === "false"');
  assert.equal(await evaluate('q("#command-results").textContent.includes("Messages")'), false);
  await evaluate('searchPalette("Staging")');
  await until('q(\'[aria-label="Messages"] [data-kind="message"] mark\')');
  const hit = 'q(\'#command-results [data-kind="message"]\')';
  assert.deepEqual(await evaluate(`[...${hit}.querySelectorAll("span")].map(node => node.textContent)`),
    ["Release checklist", "Agent · 2 messages", "Staging is ready for <deployment>."]);
  assert.equal(await evaluate(`${hit}.querySelector("mark").textContent`), "Staging");
  assert.ok(await evaluate(`!${hit}.querySelector("deployment")`));
  await evaluate(`${hit}.click()`);
  await until('q("#chat-find output").textContent === "2 of 2"');
  assert.ok(await evaluate(`q("#breadcrumb").textContent === "Release checklist" &&
    document.activeElement === q("#chat-find input") && q("#chat-find input").value === "Staging" &&
    q('#messages [data-event-index="1"]').getBoundingClientRect().top >= q("#scroll").getBoundingClientRect().top &&
    q('#messages [data-event-index="1"]').getBoundingClientRect().bottom <= q("#scroll").getBoundingClientRect().bottom`));
  await send("Input.dispatchKeyEvent", { type: "keyDown", key: "Escape", code: "Escape", windowsVirtualKeyCode: 27 });
  await until('q("#chat-find").hidden && !CSS.highlights.has("chat-results")');
  await evaluate('q("#command-open").click(); searchPalette("missing")');
  await until(hit);
  await evaluate(`${hit}.click()`);
  await until('q("#chat-find input").value === "missing" && q("#chat-find output").textContent === "0 of 0"');
});

test("command palette groups fuzzy results, modes, keyboard navigation, recents and integration status", threadBrowser, async t => {
  const ids = {};
  const { send, evaluate, until, url } = await threadPage(t, async (create, { workspace, home }) => {
    await mkdir(join(workspace, "src"), { recursive: true });
    await mkdir(join(workspace, "docs"), { recursive: true });
    await writeFile(join(workspace, "src", "hello-world.ts"), "export const hello = 'world';\n");
    await writeFile(join(workspace, "docs", "deploy-guide.md"), "# Deploy guide\n");
    await writeFile(join(home, "penguin.json"), JSON.stringify({
      version: 1,
      skills: [{ id: "fixture-guide", name: "Fixture guide", description: "Test skill", instructions: "Review changes." }],
      mcpServers: { "unused-mcp": { transport: "stdio", command: "true", disabled: true } },
    }));
    const hello = await create("Hello chat");
    ids.hello = hello.id;
    await appendSessionEvent(hello, { type: "user", role: "user", content: "Say hello" });
    await appendSessionEvent(hello, { type: "assistant", role: "assistant", content: "Hello there." });
    await create("Deployment notes");
  }, undefined, `window.q = selector => document.querySelector(selector);`);
  const api = desktopApi(url);
  const boot = await api("/api/bootstrap");
  assert.equal(boot.integrations.statusLabels.off, "Off");
  const projectId = boot.projectId;
  const press = async (key, code = key, windowsVirtualKeyCode) => {
    await send("Input.dispatchKeyEvent", { type: "keyDown", key, code, ...(windowsVirtualKeyCode ? { windowsVirtualKeyCode } : {}) });
    await send("Input.dispatchKeyEvent", { type: "keyUp", key, code, ...(windowsVirtualKeyCode ? { windowsVirtualKeyCode } : {}) });
  };
  const ctrlK = async () => {
    await send("Input.dispatchKeyEvent", { type: "keyDown", key: "k", code: "KeyK", modifiers: 2, windowsVirtualKeyCode: 75 });
    await send("Input.dispatchKeyEvent", { type: "keyUp", key: "k", code: "KeyK", modifiers: 2, windowsVirtualKeyCode: 75 });
  };
  const query = value => evaluate(`(() => {
    const input = q("#command-query");
    input.value = ${JSON.stringify(value)};
    input.dispatchEvent(new Event("input", { bubbles: true }));
  })()`);
  const palette = () => evaluate(`(() => ({
    options: [...document.querySelectorAll("#command-results .command-option")].map(node => ({
      id: node.dataset.id, kind: node.dataset.kind ?? "", label: node.querySelector("span")?.textContent ?? node.textContent,
      text: node.textContent, selected: node.getAttribute("aria-selected") === "true",
      chip: node.querySelector(".status-chip") ? {
        status: node.querySelector(".status-chip").dataset.status,
        label: node.querySelector(".status-chip").textContent,
        title: node.querySelector(".status-chip").title,
      } : null,
    })),
    groups: [...document.querySelectorAll("#command-results > div")].map(group => ({
      heading: group.querySelector(".palette-group")?.textContent,
      ids: [...group.querySelectorAll(".command-option")].map(node => node.dataset.id),
    })),
    status: q("#command-status").textContent,
    empty: q("#command-empty")?.textContent ?? null,
    emptyHidden: q("#command-empty")?.hidden ?? null,
    emptyOutsideList: q("#command-empty") ? !q("#command-results").contains(q("#command-empty")) : null,
    activeDescendant: q("#command-query").getAttribute("aria-activedescendant"),
    pressed: [...q("#command-modes").children].map(node => node.getAttribute("aria-pressed")),
  }))()`);
  const recentIds = () => evaluate(`(() => {
    const group = [...document.querySelectorAll("#command-results > div")]
      .find(node => node.querySelector(".palette-group")?.textContent === "Recent");
    return group ? [...group.querySelectorAll(".command-option")].map(node => node.dataset.id) : [];
  })()`);

  await ctrlK();
  await until('q("#command-palette").open && document.activeElement === q("#command-query")');
  let state = await palette();
  assert.deepEqual(state.groups.map(group => group.heading), ["Commands", "Chats"]);
  assert.ok(state.options.length > 5);
  await evaluate('q("#command-close").click()');
  await until('!q("#command-palette").open');
  await evaluate('q("#command-open").click()');
  await until('q("#command-palette").open && document.activeElement === q("#command-query")');

  await query("theme");
  await until('q(\'#command-results [data-kind="settings"]\')?.textContent.includes("Theme")');
  state = await palette();
  assert.ok(state.groups.some(group => group.heading === "Settings" && group.ids.includes("action:settings:interface:theme")));
  await press("Escape", "Escape", 27);
  await until('q("#command-palette").open && q("#command-query").value === ""');
  await press("Escape", "Escape", 27);
  await until('!q("#command-palette").open');

  await ctrlK();
  await evaluate('q(\'#command-modes [data-prefix="?"]\').click()');
  await until('q("#command-query").value === "?" && q("#command-modes [data-prefix=\\"?\\"]").ariaPressed === "true"');
  state = await palette();
  assert.deepEqual(state.pressed, ["false", "false", "false", "false", "false", "false", "false", "true"]);
  assert.deepEqual(state.groups.map(group => group.heading), ["Choose a mode or type its prefix"]);
  assert.deepEqual(state.options.map(option => option.label),
    ["> Commands", "@ Files", "# Chats", "/ Skills", ": Settings", "! Runs", "~ Projects", "Keyboard shortcuts"]);

  await evaluate('q(\'#command-modes [data-prefix="#"]\').click()');
  await query("#hello");
  await until(`q('#command-results .command-option[data-id="chat:${ids.hello}"]')`);
  state = await palette();
  assert.deepEqual(state.groups.map(group => group.heading), ["Chats"]);
  assert.ok(state.options.some(option => option.id === "chat:" + ids.hello && option.label === "Hello chat"));

  await evaluate('q(\'#command-modes [data-prefix="@"]\').click()');
  await query("@hello");
  await until('q(\'#command-results .command-option[data-id="file:src/hello-world.ts"]\')');
  state = await palette();
  assert.deepEqual(state.groups.map(group => group.heading), ["Files"]);
  assert.ok(state.options.some(option => option.id === "file:src/hello-world.ts" && option.label === "hello-world.ts"));
  await query("@hw");
  await until('q(\'#command-results .command-option[data-id="file:src/hello-world.ts"]\')');

  await evaluate('q(\'#command-modes [data-prefix="@"]\').click()');
  await query("hello");
  await until(`q('#command-results .command-option[data-id="file:src/hello-world.ts"]') && q('#command-results .command-option[data-id="chat:${ids.hello}"]')`);
  state = await palette();
  assert.deepEqual(state.groups.map(group => group.heading), ["Chats", "Messages", "Files"]);
  assert.equal(state.options.find(option => option.selected)?.id, "chat:" + ids.hello);
  assert.equal(state.activeDescendant, "command-option-0");
  await press("ArrowDown", "ArrowDown", 40);
  state = await palette();
  assert.equal(state.options.findIndex(option => option.selected), 1);
  assert.ok(state.options[1].id.startsWith("message:" + ids.hello + ":"));
  assert.equal(state.options[2].id, "file:src/hello-world.ts");
  assert.equal(state.activeDescendant, "command-option-1");
  await press("ArrowUp", "ArrowUp", 38);
  assert.equal((await palette()).options.findIndex(option => option.selected), 0);
  await evaluate('q("#command-query").setSelectionRange(1, 1)');
  await press("End", "End", 35);
  let caret = await evaluate('({ start: q("#command-query").selectionStart, end: q("#command-query").selectionEnd, length: q("#command-query").value.length })');
  assert.equal(caret.start, caret.length);
  assert.equal(caret.end, caret.length);
  assert.equal((await palette()).options.findIndex(option => option.selected), 0);
  await press("Home", "Home", 36);
  caret = await evaluate('({ start: q("#command-query").selectionStart, end: q("#command-query").selectionEnd })');
  assert.equal(caret.start, 0);
  assert.equal(caret.end, 0);
  assert.equal((await palette()).options.findIndex(option => option.selected), 0);
  await press("ArrowDown", "ArrowDown", 40);
  await press("ArrowDown", "ArrowDown", 40);
  await press("Enter", "Enter", 13);
  await until('!q("#command-palette").open && !q("#workbench").hidden && q("#tab-files").ariaSelected === "true"');
  await until('q(".wb-code")?.textContent.includes("export const hello")');
  const fileHash = await evaluate(`(() => {
    const params = new URLSearchParams(location.hash.slice(location.hash.indexOf("?") + 1));
    return { tab: params.get("workbenchTab"), path: params.get("filePath") };
  })()`);
  assert.deepEqual(fileHash, { tab: "files", path: "src/hello-world.ts" });

  await ctrlK();
  await until('q("#command-palette").open && q("#command-query").value === ""');
  await waitFor(async () => (await recentIds()).includes("file:src/hello-world.ts"), "recent file entry");
  assert.deepEqual(await recentIds(), ["file:src/hello-world.ts"]);

  await query("#hello");
  await until(`q('#command-results .command-option[data-id="chat:${ids.hello}"][aria-selected="true"]')`);
  await press("Enter", "Enter", 13);
  await until('!q("#command-palette").open && !q("#chat").hidden && q("#breadcrumb").textContent === "Hello chat"');
  await until('q(".message.assistant")?.textContent.includes("Hello there.")');
  const paletteKey = "penguin-palette:" + projectId;
  const storedAfterChat = await evaluate(`JSON.parse(localStorage.getItem(${JSON.stringify(paletteKey)}))`);
  assert.deepEqual(storedAfterChat.filter(entry => typeof entry?.id === "string" && entry.id.startsWith("chat:")),
    [{ id: "chat:" + ids.hello, label: "Hello chat" }]);
  assert.ok(storedAfterChat.every(entry => !("snippet" in entry)));

  await ctrlK();
  await until('q("#command-palette").open && q("#command-query").value === ""');
  await waitFor(async () => (await recentIds()).length === 2, "both recent entries");
  assert.deepEqual(await recentIds(), ["chat:" + ids.hello, "file:src/hello-world.ts"]);

  await query("sttngs");
  await until('[...document.querySelectorAll("#command-results .command-option")].some(node => node.textContent.includes("Interface"))');
  state = await palette();
  assert.ok(state.groups.some(group => group.heading === "Commands" && group.ids.includes("action:settings:interface")));

  await query("unused");
  await until('q(\'#command-results .command-option[data-id^="integration:"] .status-chip\')');
  state = await palette();
  const integration = state.options.find(option => option.id.startsWith("integration:"));
  assert.ok(integration);
  assert.deepEqual(integration.chip, { status: "off", label: "Off", title: "Disabled in its configuration" });
  await evaluate('q(\'#command-results .command-option[data-id^="integration:"]\').click()');
  await until('!q("#command-palette").open && !q("#mcp").hidden && q("#mcp").classList.contains("view")');
  await until('q(\'#servers .integration-target[data-server="unused-mcp"]\')');
  assert.equal(await evaluate('q(\'[data-view="mcp"]\').getAttribute("aria-current")'), "page");

  await ctrlK();
  await until('q("#command-palette").open');
  await query("zzznomatch");
  await until('q("#command-empty")?.textContent.trim().length > 0 && q("#command-empty").hidden === false && q("#command-status").textContent === "No results found." && q("#command-results").ariaBusy === "false"');
  state = await palette();
  assert.equal(state.status, "No results found.");
  assert.ok(typeof state.empty === "string" && state.empty.trim().length > 0, "empty state guidance is present");
  assert.notEqual(state.empty, state.status);
  assert.equal(state.emptyHidden, false);
  assert.equal(state.emptyOutsideList, true);
  assert.equal(await evaluate('q("#command-results .command-empty")'), null);
  await evaluate('q("#command-close").click()');
  await until('!q("#command-palette").open');

  await evaluate(`(() => {
    const key = ${JSON.stringify(paletteKey)};
    const items = JSON.parse(localStorage.getItem(key));
    localStorage.setItem(key, JSON.stringify([
      ...items.map(entry => entry?.id === ${JSON.stringify("chat:" + ids.hello)} ? { ...entry, snippet: "secret snippet" } : entry),
      { id: "chat:deleted-chat-id", label: "Deleted chat" },
    ]));
  })()`);
  await evaluate("window.beforeReload = true");
  await send("Page.reload");
  await until('!window.beforeReload && q("#new")?.disabled === false');
  await ctrlK();
  await until('q("#command-palette").open && q("#command-query").value === ""');
  await waitFor(async () => (await recentIds()).length === 3, "recents restored after reload");
  assert.deepEqual(await recentIds(), [
    integration.id, "chat:" + ids.hello, "file:src/hello-world.ts",
  ]);
  const cleanedRecents = await evaluate(`JSON.parse(localStorage.getItem(${JSON.stringify(paletteKey)}))`);
  assert.deepEqual(cleanedRecents.find(entry => entry?.id === "chat:" + ids.hello), { id: "chat:" + ids.hello, label: "Hello chat" });
  assert.ok(!cleanedRecents.some(entry => entry?.id === "chat:deleted-chat-id"));
  assert.ok(!JSON.stringify(cleanedRecents).includes("secret snippet"));
});

test("view state restores after reload and deep links cover chat, settings, workbench files and breadcrumbs", threadBrowser, async t => {
  const ids = {};
  const { evaluate, until, reload, url } = await threadPage(t, async (create, { workspace }) => {
    await mkdir(join(workspace, "src"), { recursive: true });
    await writeFile(join(workspace, "src", "hello-world.ts"), "export const hello = 'world';\n");
    const alpha = await create("Alpha chat");
    ids.alpha = alpha.id;
    await appendSessionEvent(alpha, { type: "user", role: "user", content: "Alpha prompt" });
    await appendSessionEvent(alpha, { type: "assistant", role: "assistant", content: "Alpha answer." });
    ids.beta = (await create("Beta chat")).id;
  }, undefined, `window.q = selector => document.querySelector(selector);`);
  const api = desktopApi(url);
  const boot = await api("/api/bootstrap");
  const projectId = boot.projectId;

  assert.equal(await evaluate('q("#breadcrumb-project").textContent'), "project");
  assert.equal(await evaluate('q("#breadcrumb-area").textContent'), "Chat");
  assert.equal(await evaluate('q("#breadcrumb").hidden'), true);
  await evaluate('q("#breadcrumb-project").click()');
  await until('q("#project-picker").open');
  await evaluate('q("#project-picker").open = false');

  await evaluate(`location.hash = "#chat?chatId=${ids.alpha}"`);
  await until(`!q("#chat").hidden && q("#breadcrumb").textContent === "Alpha chat" &&
    q('.session-row[aria-current="true"]')?.dataset.sessionId === ${JSON.stringify(ids.alpha)}`);
  await until('q(".message.assistant")?.textContent.includes("Alpha answer.")');
  await waitFor(async () => {
    const saved = await api("/api/view-state?projectId=" + projectId);
    return saved.view === "chat" && saved.chatId === ids.alpha;
  }, "saved chat view state");

  await evaluate('q("#breadcrumb").click()');
  await until('q("#dialog").open && q("#dialog-title").textContent === "Chat details"');
  await evaluate('q("#confirm").click()');
  await until('!q("#dialog").open');
  await evaluate('q("#breadcrumb-area").click()');
  await until('q("#dialog").open && q("#dialog-title").textContent === "Resume chat"');
  await evaluate('q("#confirm").click()');
  await until('!q("#dialog").open');

  await evaluate(`location.hash = "#settings?settingsSection=security&projectId=${projectId}"`);
  await until('!q("#settings").hidden && q(\'[data-settings="security"]\').getAttribute("aria-current") === "true" && !q(\'[data-settings-panel="security"]\').hidden');
  assert.equal(await evaluate('q("#breadcrumb-area").textContent'), "Settings");
  await until('q("#breadcrumb").textContent === "Security"');
  await evaluate('q("#breadcrumb-area").click()');
  await until('!q(\'[data-settings-panel="overview"]\').hidden && document.activeElement === q("#settings-search")');
  await until('q("#breadcrumb").textContent === "Overview"');
  await evaluate('q("#breadcrumb").click()');
  assert.ok(await evaluate('document.activeElement === q(\'[data-settings="overview"]\')'));

  await evaluate(`location.hash = "#workbench/files/src/hello-world.ts?projectId=${projectId}&chatId=${ids.alpha}"`);
  await until(`!q("#workbench").hidden && q("#tab-files").ariaSelected === "true" &&
    q(".wb-code")?.textContent.includes("export const hello") && q("#breadcrumb").textContent === "Alpha chat"`);
  assert.equal(await evaluate('q("#breadcrumb-tab").hidden'), false);
  assert.equal(await evaluate('q("#breadcrumb-tab").textContent'), "Files › src/hello-world.ts");
  await evaluate('q("#breadcrumb-tab").click()');
  assert.ok(await evaluate('document.activeElement === q("#tab-files")'));
  await evaluate('q("#breadcrumb-project").click()');
  await until('q("#project-picker").open');
  await evaluate('q("#project-picker").open = false');
  await waitFor(async () => {
    const saved = await api("/api/view-state?projectId=" + projectId);
    return saved.view === "chat" && saved.chatId === ids.alpha &&
      saved.workbenchTab === "files" && saved.filePath === "src/hello-world.ts";
  }, "saved workbench view state");

  await evaluate('history.replaceState(null, "", location.pathname)');
  await reload();
  await until(`!q("#workbench").hidden && q("#tab-files").ariaSelected === "true" &&
    q(".wb-code")?.textContent.includes("export const hello") && q("#breadcrumb").textContent === "Alpha chat"`);
  await until('location.hash.includes("workbenchTab=files") && location.hash.includes("filePath=src%2Fhello-world.ts")');
  assert.deepEqual(await evaluate(`(() => {
    const params = new URLSearchParams(location.hash.slice(location.hash.indexOf("?") + 1));
    return [params.get("chatId"), params.get("workbenchTab"), params.get("filePath"), params.get("projectId")];
  })()`), [ids.alpha, "files", "src/hello-world.ts", projectId]);
  assert.equal(await evaluate('q("#breadcrumb-tab").textContent'), "Files › src/hello-world.ts");

  await evaluate(`location.hash = "#settings?settingsSection=security&projectId=${projectId}"`);
  await until('!q("#settings").hidden && q(\'[data-settings="security"]\').getAttribute("aria-current") === "true" && !q(\'[data-settings-panel="security"]\').hidden');
  await reload();
  await until('!q("#settings").hidden && q(\'[data-settings="security"]\').getAttribute("aria-current") === "true" && !q(\'[data-settings-panel="security"]\').hidden && q("#breadcrumb").textContent === "Security"');
  assert.equal(await evaluate('q("#breadcrumb-area").textContent'), "Settings");

  await evaluate(`location.hash = "#chat?projectId=${projectId}"`);
  await until('!q("#chat").hidden && q("#breadcrumb-area").textContent === "Chat"');
  await evaluate(`location.hash = "#settings?settingsSection=interface&anchor=constructor&projectId=${projectId}"`);
  await until('!q("#settings").hidden && q(\'[data-settings="interface"]\').getAttribute("aria-current") === "true" && !q(\'[data-settings-panel="interface"]\').hidden');
  assert.equal(await evaluate('q("#breadcrumb").textContent'), "Interface");
  assert.equal(await evaluate('q("#alert").hidden'), true);
});

test("sidebar filters and recent searches persist while workbench tab pins, recents and overflow survive reload", threadBrowser, async t => {
  const { send, evaluate, until, reload, url } = await threadPage(t, async (create) => {
    const pinned = await create("Pinned chat");
    await updateThreadMetadata(pinned, { pinned: true });
    const unread = await create("Unread chat");
    await updateThreadMetadata(unread, { read: false });
    const archived = await create("Archived chat");
    await updateThreadMetadata(archived, { archived: true });
    const deploy = await create("Deploy notes");
    await appendSessionEvent(deploy, { type: "user", role: "user", content: "Rollout checklist" });
    await updateThreadMetadata(deploy, { read: true });
  }, undefined, `window.q = selector => document.querySelector(selector);`);
  const api = desktopApi(url);
  const projectId = (await api("/api/bootstrap")).projectId;
  const rowTitles = () => evaluate(`[...document.querySelectorAll("#sessions .session-row .session > span")].map(node => node.textContent)`);
  const recentSearches = () => evaluate(`[...q("#recent-searches").options].map(option => option.value)`);

  await until('document.querySelectorAll("#sessions .session-row").length === 3');
  assert.deepEqual((await rowTitles()).sort(), ["Deploy notes", "Pinned chat", "Unread chat"]);
  await evaluate('q(\'#chat-filters [data-filter="pinned"]\').click()');
  await until('q(\'#chat-filters [data-filter="pinned"]\').getAttribute("aria-pressed") === "true" && q("#sessions").textContent.includes("Pinned chat")');
  await waitFor(async () => (await rowTitles()).join("|") === "Pinned chat", "pinned filter");
  await evaluate('q(\'#chat-filters [data-filter="pinned"]\').click()');
  await evaluate('q(\'#chat-filters [data-filter="unread"]\').click()');
  await waitFor(async () => (await rowTitles()).join("|") === "Unread chat", "unread filter");
  await evaluate('q(\'#chat-filters [data-filter="unread"]\').click()');
  await evaluate('q(\'#chat-filters [data-filter="archived"]\').click()');
  await waitFor(async () => (await rowTitles()).join("|") === "Archived chat", "archived filter");
  await evaluate('q(\'#chat-filters [data-filter="archived"]\').click()');
  await waitFor(async () => (await rowTitles()).length === 3, "filters cleared");

  const search = async value => evaluate(`(() => {
    const input = q("#search");
    input.value = ${JSON.stringify(value)};
    input.dispatchEvent(new Event("input", { bubbles: true }));
    input.focus();
  })()`);
  await evaluate('if (q(".shell").dataset.sidebar !== "expanded") q("#menu").click()');
  await search("Deploy");
  await until('q("#sessions").textContent.includes("Deploy notes") && !q("#sessions").textContent.includes("Pinned chat")');
  await send("Input.dispatchKeyEvent", { type: "keyDown", key: "Enter", code: "Enter", windowsVirtualKeyCode: 13 });
  await send("Input.dispatchKeyEvent", { type: "keyUp", key: "Enter", code: "Enter", windowsVirtualKeyCode: 13 });
  await waitFor(async () => (await recentSearches()).join("|") === "Deploy", "first recent search");
  await send("Input.dispatchKeyEvent", { type: "keyDown", key: "Escape", code: "Escape", windowsVirtualKeyCode: 27 });
  await send("Input.dispatchKeyEvent", { type: "keyUp", key: "Escape", code: "Escape", windowsVirtualKeyCode: 27 });
  await until('q("#search").value === ""');
  await waitFor(async () => (await rowTitles()).length === 3, "search cleared");
  assert.deepEqual(await recentSearches(), ["Deploy"]);

  await search("Rollout");
  await until('q("#sessions").textContent.includes("Deploy notes")');
  await send("Input.dispatchKeyEvent", { type: "keyDown", key: "Enter", code: "Enter", windowsVirtualKeyCode: 13 });
  await send("Input.dispatchKeyEvent", { type: "keyUp", key: "Enter", code: "Enter", windowsVirtualKeyCode: 13 });
  await waitFor(async () => (await recentSearches()).join("|") === "Rollout|Deploy", "ordered recent searches");
  await send("Input.dispatchKeyEvent", { type: "keyDown", key: "Escape", code: "Escape", windowsVirtualKeyCode: 27 });
  await send("Input.dispatchKeyEvent", { type: "keyUp", key: "Escape", code: "Escape", windowsVirtualKeyCode: 27 });
  await until('q("#search").value === ""');

  await reload();
  await waitFor(async () => (await recentSearches()).join("|") === "Rollout|Deploy", "recent searches restored after reload");

  await evaluate('if (q("#workbench").hidden) q("#workbench-toggle").click()');
  await until('!q("#workbench").hidden');
  await send("Emulation.setDeviceMetricsOverride", { width: 280, height: 650, deviceScaleFactor: 1, mobile: false });
  await until('innerWidth === 280');
  await evaluate('q("#activity-toggle").click()');
  for (const name of ["sidechat", "files"]) {
    await evaluate(`q("#tab-${name}").click()`);
    await until(`q("#tab-${name}").ariaSelected === "true"`);
  }
  await until(`(() => {
    const button = q("#workbench-overflow"), tabList = q("#workbench [role=tablist]");
    if (!q("#workbench").checkVisibility({ visibilityProperty: true }) ||
        !button.checkVisibility({ visibilityProperty: true })) return false;
    const overflowing = tabList.scrollWidth > tabList.clientWidth + 1;
    return !overflowing && button.dataset.overflow === "false" && !button.classList.contains("overflowing");
  })()`);
  assert.equal(await evaluate('q("#workbench-tabs").matches(":popover-open")'), false);
  await evaluate('q("#workbench-overflow").click()');
  await until('q("#workbench-tabs").matches(":popover-open") && q("#workbench-tabs [data-pin=files]")');
  await waitFor(() => evaluate('document.activeElement === q("#workbench-tabs button")'), "tab menu initial focus");
  assert.deepEqual(await evaluate('[...document.querySelectorAll("#workbench-tabs [data-recent-tab]")].map(node => node.dataset.recentTab)'), ["sidechat"]);
  assert.deepEqual(await evaluate('[...document.querySelectorAll("#workbench-tabs [data-tab]")].map(node => node.dataset.tab)'),
    ["files", "terminal", "details", "drafts", "artifacts", "browser", "sidechat"]);
  await evaluate('q("#workbench-tabs [data-pin=files]").click()');
  await until('q("#tab-files").classList.contains("pinned") && q("#workbench [role=tablist]").children[0].id === "tab-files"');
  await waitFor(() => evaluate('document.activeElement?.dataset.pin === "files" && q("#workbench-tabs [data-pin=files]").getAttribute("aria-pressed") === "true" && q("#workbench-tabs [data-pin=files]").ariaLabel === "Pin Files" && q("#workbench-tabs [data-pin=files]").title === "Pin Files"'), "pin control keeps focus and pressed state");
  assert.deepEqual(await evaluate(`JSON.parse(localStorage.getItem("penguin-tabs:${projectId}")).panels.Tools`),
    { active: "files", pinned: ["files"], recent: ["files", "sidechat"] });
  await evaluate('q("#workbench-tabs [data-recent-tab=sidechat]").click()');
  await until('q("#tab-sidechat").ariaSelected === "true" && !q("#panel-sidechat").hidden && !q("#workbench-tabs").matches(":popover-open") && document.activeElement === q("#tab-sidechat")');
  await evaluate('q("#tab-files").click()');
  await until('q("#tab-files").ariaSelected === "true"');

  await evaluate('window.beforeReload = true');
  await send("Page.reload");
  await until('!window.beforeReload && q("#new")?.disabled === false');
  await until(`!q("#workbench").hidden && q("#workbench").checkVisibility({ visibilityProperty: true }) &&
    q("#tab-files").ariaSelected === "true" && q("#tab-files").classList.contains("pinned") &&
    q("#workbench [role=tablist]").children[0].id === "tab-files"`);
  await until(`(() => {
    const button = q("#workbench-overflow"), tabList = q("#workbench [role=tablist]");
    if (!q("#workbench").checkVisibility({ visibilityProperty: true }) ||
        !button || !button.checkVisibility({ visibilityProperty: true })) return false;
    const overflowing = tabList.scrollWidth > tabList.clientWidth + 1;
    return !overflowing && button.dataset.overflow === "false" && !button.classList.contains("overflowing");
  })()`);
  assert.equal(await evaluate('q("#workbench-tabs").matches(":popover-open")'), false);
  await evaluate('q("#workbench-overflow").click()');
  await until('q("#workbench-tabs").matches(":popover-open") && q("#workbench-tabs [data-pin=files]")');
  assert.deepEqual(await evaluate('(() => { const pin = q("#workbench-tabs [data-pin=files]"); return [pin.getAttribute("aria-pressed"), pin.ariaLabel, pin.title]; })()'), ["true", "Pin Files", "Pin Files"]);
  assert.deepEqual(await evaluate('[...document.querySelectorAll("#workbench-tabs [data-recent-tab]")].map(node => node.dataset.recentTab)'), ["sidechat"]);
  assert.deepEqual(await evaluate('[...document.querySelectorAll("#workbench-tabs [data-tab]")].map(node => node.dataset.tab)'),
    ["files", "terminal", "details", "drafts", "artifacts", "browser", "sidechat"]);
  assert.equal(await evaluate('q("#workbench-overflow").dataset.overflow'), "false");
});

test("foreign chat deep links are rejected without writing view state or hash", threadBrowser, async t => {
  const projects = [];
  const ids = {};
  let activeProjectId = "alpha";
  const { evaluate, until, url } = await threadPage(t, async (_create, { workspace, home }) => {
    const betaWorkspace = join(home, "beta-workspace");
    await mkdir(betaWorkspace, { recursive: true });
    projects.push({ id: "alpha", name: "Alpha", workspace, sources: [] },
      { id: "beta", name: "Beta", workspace: betaWorkspace, sources: [] });
    const alpha = await createSession({ workspace, penguinHome: home, model: "fixture", title: "Alpha chat", projectId: "alpha" });
    ids.alpha = alpha.id;
    await appendSessionEvent(alpha, { type: "user", role: "user", content: "Alpha content" });
    const beta = await createSession({ workspace: betaWorkspace, penguinHome: home, model: "fixture", title: "Beta secret", projectId: "beta" });
    ids.beta = beta.id;
    await appendSessionEvent(beta, { type: "user", role: "user", content: "SECRET beta content" });
  }, {
    get: () => ({ projects, activeProjectId }), keyStorage: () => false, key: async () => undefined,
    save: async update => { if (update.kind === "projectActivate") activeProjectId = update.id; },
  }, `(() => {
    window.__routeWrites = { hashes: [], viewStates: [] };
    const push = history.pushState.bind(history);
    const replace = history.replaceState.bind(history);
    history.pushState = (state, title, url) => { window.__routeWrites.hashes.push(String(url)); return push(state, title, url); };
    history.replaceState = (state, title, url) => { window.__routeWrites.hashes.push(String(url)); return replace(state, title, url); };
    const originalFetch = window.fetch.bind(window);
    window.fetch = async (input, init) => {
      if (init?.method === "PUT" && String(input).includes("/api/view-state")) {
        let body = null;
        try { body = JSON.parse(init.body); } catch { body = null; }
        window.__routeWrites.viewStates.push({ path: String(input), body });
      }
      return originalFetch(input, init);
    };
  })();`);
  const api = desktopApi(url);
  const boot = await api("/api/bootstrap");
  assert.equal(boot.projectId, "alpha");
  await until('q("#breadcrumb-project").textContent === "Alpha"');
  await evaluate('location.hash = "#settings?settingsSection=interface&anchor=constructor&projectId=alpha"');
  await until('!q("#settings").hidden && q(\'[data-settings="interface"]\').getAttribute("aria-current") === "true" && !q(\'[data-settings-panel="interface"]\').hidden');
  assert.equal(await evaluate('q("#breadcrumb").textContent'), "Interface");
  assert.equal(await evaluate('q("#alert").hidden'), true);
  await evaluate('window.__routeWrites.hashes.length = 0; window.__routeWrites.viewStates.length = 0');
  await evaluate(`location.hash = "#chat?chatId=${ids.beta}&projectId=alpha"`);
  await until('q("#alert")?.textContent.includes("That chat belongs to another project.") && q("#alert").hidden === false');
  await delay(350);
  assert.equal(await evaluate('q("#breadcrumb").textContent === "Beta secret"'), false);
  assert.ok(await evaluate('!q("#messages").textContent.includes("SECRET beta content")'));
  assert.equal(await evaluate('q("#breadcrumb-project").textContent'), "Alpha");
  const observed = await evaluate(`({
    hash: location.hash,
    hashes: window.__routeWrites.hashes,
    viewStates: window.__routeWrites.viewStates,
  })`);
  assert.ok(!observed.hash.includes(ids.beta), observed.hash);
  assert.ok(observed.hashes.every(value => !String(value).includes(ids.beta)), "foreign chat id never written to history or hash");
  assert.ok(observed.viewStates.every(entry => entry.body?.chatId !== ids.beta), "foreign chat id never written to view state");
  assert.notEqual((await api("/api/view-state?projectId=alpha")).chatId, ids.beta);
  assert.notEqual((await api("/api/view-state?projectId=beta")).chatId, ids.beta);
});

test("user navigation during route restore wins over the stale restore", threadBrowser, async t => {
  const ids = {};
  const projects = [];
  const { evaluate, until, url } = await threadPage(t, async (_create, { workspace, home }) => {
    projects.push({ id: "alpha", name: "Alpha", workspace, sources: [] });
    const route = await createSession({ workspace, penguinHome: home, model: "fixture", title: "Restore target", projectId: "alpha" });
    ids.route = route.id;
    await appendSessionEvent(route, { type: "user", role: "user", content: "Restore message" });
    const user = await createSession({ workspace, penguinHome: home, model: "fixture", title: "User choice", projectId: "alpha" });
    ids.user = user.id;
    await appendSessionEvent(user, { type: "user", role: "user", content: "User message" });
  }, {
    get: () => ({ projects, activeProjectId: "alpha" }), keyStorage: () => false, key: async () => undefined,
    save: async () => {},
  }, `window.q = selector => document.querySelector(selector);`);
  const api = desktopApi(url);
  const projectId = (await api("/api/bootstrap")).projectId;
  assert.equal(projectId, "alpha");
  await until(`q('.session-row[data-session-id="${ids.route}"]')`);
  await evaluate(`(() => {
    const original = window.fetch.bind(window);
    window.__pendingRoute = null;
    window.fetch = (input, init) => {
      if (String(input) === ${JSON.stringify(`/api/sessions/${ids.route}`)} && (init?.method ?? "GET") === "GET") {
        return new Promise((resolve, reject) => {
          window.__pendingRoute = () => original(input, init).then(resolve, reject);
        });
      }
      return original(input, init);
    };
  })()`);
  await evaluate(`location.hash = "#chat?chatId=${ids.route}&projectId=${projectId}"`);
  await until('typeof window.__pendingRoute === "function"');
  await evaluate(`q('.session-row[data-session-id="${ids.user}"] .session').click()`);
  await until(`!q("#chat").hidden && q("#breadcrumb").textContent === "User choice" &&
    q('.session-row[aria-current="true"]')?.dataset.sessionId === ${JSON.stringify(ids.user)}`);
  await until('q(".message.user")?.textContent.includes("User message")');
  await evaluate('window.__pendingRoute()');
  await delay(350);
  assert.equal(await evaluate('q("#breadcrumb").textContent'), "User choice");
  assert.ok(await evaluate('q(".message.user")?.textContent.includes("User message") && !q("#messages").textContent.includes("Restore message")'));
  const hash = await evaluate('location.hash');
  assert.ok(hash.includes(ids.user), hash);
  assert.ok(!hash.includes(ids.route), hash);
  await waitFor(async () => {
    const saved = await api("/api/view-state?projectId=" + projectId);
    return saved.view === "chat" && saved.chatId === ids.user;
  }, "saved user choice view state");
});

test("project switches restore saved views without persisting a blank view", threadBrowser, async t => {
  const projects = [];
  const ids = {};
  let activeProjectId = "alpha";
  const { evaluate, until, url } = await threadPage(t, async (_create, { workspace, home }) => {
    const betaWorkspace = join(home, "beta-workspace");
    await mkdir(betaWorkspace, { recursive: true });
    projects.push({ id: "alpha", name: "Alpha", workspace, sources: [] },
      { id: "beta", name: "Beta", workspace: betaWorkspace, sources: [] });
    const alpha = await createSession({ workspace, penguinHome: home, model: "fixture", title: "Alpha chat", projectId: "alpha" });
    ids.alpha = alpha.id;
    await appendSessionEvent(alpha, { type: "user", role: "user", content: "Alpha prompt" });
    const beta = await createSession({ workspace: betaWorkspace, penguinHome: home, model: "fixture", title: "Beta chat", projectId: "beta" });
    ids.beta = beta.id;
    await appendSessionEvent(beta, { type: "user", role: "user", content: "Beta prompt" });
  }, {
    get: () => ({ projects, activeProjectId }), keyStorage: () => false, key: async () => undefined,
    save: async update => { if (update.kind === "projectActivate") activeProjectId = update.id; },
  }, `window.q = selector => document.querySelector(selector);`);
  const api = desktopApi(url);
  const savedBeta = await api("/api/view-state?projectId=beta", "PUT", { view: "chat", chatId: ids.beta });
  assert.equal(savedBeta.chatId, ids.beta);
  await until(`q('.session-row[data-session-id="${ids.alpha}"]')`);
  await evaluate(`q('.session-row[data-session-id="${ids.alpha}"] .session').click()`);
  await until('q("#breadcrumb").textContent === "Alpha chat"');
  await evaluate(`(() => {
    const original = window.fetch.bind(window);
    window.__pendingBeta = null;
    window.__viewPuts = [];
    window.fetch = (input, init) => {
      const method = init?.method ?? "GET";
      if (method === "PUT" && String(input).includes("/api/view-state")) {
        let body = null;
        try { body = JSON.parse(init.body); } catch { body = null; }
        window.__viewPuts.push({ path: String(input), body });
      }
      if (String(input) === ${JSON.stringify(`/api/sessions/${ids.beta}`)} && method === "GET") {
        return new Promise((resolve, reject) => {
          window.__pendingBeta = () => original(input, init).then(resolve, reject);
        });
      }
      return original(input, init);
    };
  })()`);
  await evaluate('q("#projects [data-project=beta]").click()');
  await until('q("#workspace-name").textContent === "Beta" && typeof window.__pendingBeta === "function"');
  await delay(400);
  const during = await evaluate('window.__viewPuts.filter(entry => entry.path.includes("projectId=beta"))');
  assert.deepEqual(during, [], "no blank beta view is persisted while the saved view restores");
  await evaluate('window.__pendingBeta()');
  await until('q("#breadcrumb").textContent === "Beta chat" && q("#breadcrumb-project").textContent === "Beta" && q(".message.user")?.textContent.includes("Beta prompt")');
  await waitFor(async () => (await evaluate('window.__viewPuts')).some(entry => entry.path.includes("projectId=beta")),
    "restored beta view saved");
  await waitFor(async () => {
    const saved = await api("/api/view-state?projectId=beta");
    return saved.view === "chat" && saved.chatId === ids.beta;
  }, "saved beta chat restored");
  const puts = await evaluate('window.__viewPuts');
  const betaPuts = puts.filter(entry => entry.path.includes("projectId=beta"));
  assert.ok(betaPuts.length >= 1, "restored beta view was saved");
  assert.ok(betaPuts.every(entry => entry.body?.view === "chat" && entry.body?.chatId === ids.beta),
    "beta view was never saved blank");
});

test("palette chat recents store only id and label and prune deleted chats", threadBrowser, async t => {
  const ids = {};
  const projects = [];
  const { evaluate, send, until, url } = await threadPage(t, async (_create, { workspace, home }) => {
    projects.push({ id: "p", name: "Palette project", workspace, sources: [] });
    ids.one = (await createSession({ workspace, penguinHome: home, model: "fixture", title: "Recent one", projectId: "p" })).id;
    ids.two = (await createSession({ workspace, penguinHome: home, model: "fixture", title: "Recent two", projectId: "p" })).id;
  }, {
    get: () => ({ projects, activeProjectId: "p" }), keyStorage: () => false, key: async () => undefined,
    save: async () => {},
  }, `window.q = selector => document.querySelector(selector);`);
  const api = desktopApi(url);
  assert.equal((await api("/api/bootstrap")).projectId, "p");
  const key = "penguin-palette:p";
  await until(`q('.session-row[data-session-id="${ids.one}"]')`);
  await evaluate('q("#command-open").click()');
  await until('q("#command-palette").open && document.activeElement === q("#command-query")');
  await evaluate(`(() => {
    const input = q("#command-query");
    input.value = "#Recent one";
    input.dispatchEvent(new Event("input", { bubbles: true }));
  })()`);
  await until(`q('#command-results .command-option[data-id="chat:${ids.one}"][aria-selected="true"]')`);
  await send("Input.dispatchKeyEvent", { type: "keyDown", key: "Enter", code: "Enter", windowsVirtualKeyCode: 13 });
  await send("Input.dispatchKeyEvent", { type: "keyUp", key: "Enter", code: "Enter", windowsVirtualKeyCode: 13 });
  await until('!q("#command-palette").open && q("#breadcrumb").textContent === "Recent one"');
  assert.deepEqual(await evaluate(`JSON.parse(localStorage.getItem(${JSON.stringify(key)}))`),
    [{ id: "chat:" + ids.one, label: "Recent one" }]);

  await evaluate(`(() => {
    localStorage.setItem(${JSON.stringify(key)}, JSON.stringify([
      { id: "chat:${ids.one}", label: "Recent one", snippet: "stale snippet" },
      { id: "chat:deleted-chat-id", label: "Deleted chat" },
    ]));
  })()`);
  await send("Page.reload");
  await until('q("#new")?.disabled === false');
  await waitFor(async () => {
    const stored = await evaluate(`JSON.parse(localStorage.getItem(${JSON.stringify(key)}))`);
    return Array.isArray(stored) && stored.length === 1 && !("snippet" in stored[0]);
  }, "palette chat recents cleaned after reload");
  assert.deepEqual(await evaluate(`JSON.parse(localStorage.getItem(${JSON.stringify(key)}))`),
    [{ id: "chat:" + ids.one, label: "Recent one" }]);
  await evaluate('q("#command-open").click()');
  await until('q("#command-palette").open && q("#command-query").value === ""');
  await waitFor(async () => (await evaluate(`(() => {
    const group = [...document.querySelectorAll("#command-results > div")]
      .find(node => node.querySelector(".palette-group")?.textContent === "Recent");
    return group ? [...group.querySelectorAll(".command-option")].map(node => node.dataset.id) : [];
  })()`)).join("|") === "chat:" + ids.one, "palette recent chat restored");
  void ids.two;
});

async function uxOnboardingPage(t, configure) {
  const root = await realpath(await mkdtemp(join(tmpdir(), "penguin-onboarding-ui-")));
  const home = join(root, "home");
  const workspace = join(root, "workspace");
  const scratch = join(root, "scratch");
  const chosen = join(root, "chosen");
  await Promise.all([mkdir(home), mkdir(workspace), mkdir(scratch), mkdir(chosen)]);
  const previous = process.env.PENGUIN_HOME;
  process.env.PENGUIN_HOME = home;
  t.after(async () => {
    if (previous === undefined) delete process.env.PENGUIN_HOME;
    else process.env.PENGUIN_HOME = previous;
    await rm(root, { recursive: true, force: true, maxRetries: 5 });
  });
  const setup = await configure({ root, home, workspace, scratch, chosen });
  const { url, server } = await startDesktop({
    cwd: scratch, scratchWorkspace: scratch,
    ...(setup.preferences ? { preferences: setup.preferences } : {}),
    ...(setup.desktop ?? {}),
  });
  t.after(() => new Promise(resolve => { server.close(resolve); server.closeAllConnections(); }));
  const { send, evaluate } = await browserPage(t, join(root, "browser"));
  if (setup.initScript) {
    await send("Page.enable");
    await send("Page.addScriptToEvaluateOnNewDocument", { source: setup.initScript });
  }
  await send("Page.navigate", { url });
  const until = expression => waitFor(() => evaluate(expression), expression);
  const api = desktopApi(url);
  return { root, home, workspace, scratch, chosen, url, send, evaluate, until, api, ...setup };
}

async function uxKey(send, key, code = key, windowsVirtualKeyCode, modifiers = 0) {
  const extra = { key, code, modifiers, ...(key === "Enter" ? { text: "\r" } : {}),
    ...(windowsVirtualKeyCode ? { windowsVirtualKeyCode } : {}) };
  await send("Input.dispatchKeyEvent", { type: "keyDown", ...extra });
  await send("Input.dispatchKeyEvent", { type: "keyUp", ...extra });
}

async function uxTabTo(send, evaluate, selector, modifiers = 0) {
  for (let attempt = 0; attempt < 40; attempt++) {
    if (await evaluate(`document.activeElement === document.querySelector(${JSON.stringify(selector)})`)) return;
    await uxKey(send, "Tab", "Tab", 9, modifiers);
  }
  throw new Error("Could not focus " + selector + " with Tab");
}

test("first-run onboarding guides project, model, trust and Full Access and handles nested Escape", threadBrowser, async t => {
  const updates = [];
  const { evaluate, until, send, scratch, chosen, home, api, state } = await uxOnboardingPage(t, ({ scratch }) => {
    const state = {
      projects: [{ id: "scratch", name: "Scratch", workspace: scratch, sources: [] }],
      activeProjectId: "scratch",
      providers: [{ id: "profile-fixture", label: "Fixture provider", adapter: "openai",
        baseUrl: "http://127.0.0.1:9/v1", models: ["model-a", "model-b"] }],
      defaults: { provider: "profile-fixture", model: "model-a" },
    };
    const preferences = {
      get: () => structuredClone(state),
      key: async () => "fixture-key",
      keyStorage: () => false,
      mcpAuthToken: async () => undefined,
      async save(update) {
        updates.push(structuredClone(update));
        if (update.kind === "defaults") {
          state.defaults = { ...state.defaults, provider: update.provider, model: update.model,
            maxTurns: update.maxTurns ?? state.defaults.maxTurns, autoContinue: update.autoContinue ?? state.defaults.autoContinue };
        } else if (update.kind === "permissionPreset") {
          state.defaults = { ...state.defaults, permissionPreset: update.preset };
        } else if (update.kind === "projectCreate") {
          state.projects.push(structuredClone(update.project));
          state.activeProjectId = update.project.id;
        } else if (update.kind === "projectActivate") {
          state.activeProjectId = update.id;
        }
      },
    };
    return { state, preferences };
  });
  await until('document.querySelector("#onboarding")?.open === true');
  assert.equal(await evaluate('document.querySelector("#onboarding-body h2").textContent'), "Choose a project");
  assert.deepEqual(await evaluate('[...document.querySelectorAll("#onboarding-progress li")].map(li => li.textContent)'),
    ["1 · Project", "2 · Model", "3 · Trust & permissions"]);
  assert.equal(await evaluate('document.querySelector("#onboarding-progress li[aria-current=step]").dataset.step'), "project");
  assert.equal(await evaluate('document.querySelector("#onboarding-back").hidden'), true);
  assert.equal(await evaluate('document.querySelector("#onboarding-next").textContent'), "Next: Model");
  assert.match(await evaluate('document.querySelector("#onboarding-body .onboarding-note").textContent'),
    /Current project: Scratchpad \(temporary\)/);
  assert.equal(await evaluate('document.querySelector("#onboarding-scratch").textContent'), "Scratchpad selected");
  assert.equal(await evaluate('document.querySelector("#onboarding-scratch").disabled'), true);
  assert.deepEqual(await evaluate(`(() => {
    const row = document.querySelector('[data-onboarding-project="scratch"]');
    return { label: row.querySelector("strong").textContent, detail: row.querySelector("small").textContent,
      current: row.getAttribute("aria-current") };
  })()`), { label: "Scratchpad (temporary)", detail: "Temporary workspace · " + scratch, current: "true" });

  await evaluate(`(() => {
    const input = document.querySelector("#onboarding-folder-path");
    input.value = ${JSON.stringify(chosen)};
    input.dispatchEvent(new Event("input", { bubbles: true }));
    document.querySelector("#onboarding-use-folder").click();
  })()`);
  await until('document.querySelector("#onboarding-status").textContent === "chosen ready." && document.querySelector("#onboarding-body .onboarding-note strong")?.textContent === "chosen"');
  assert.ok(updates.some(update => update.kind === "projectCreate" && update.project.workspace === chosen));
  assert.equal(await evaluate('document.querySelector("#onboarding-progress li[data-step=project]").dataset.done'), "true");

  await evaluate('document.querySelector(\'[data-onboarding-project="scratch"]\').click()');
  await until('document.querySelector("#onboarding-status").textContent === "Scratchpad (temporary) ready." && document.querySelector("#onboarding-body .onboarding-note strong")?.textContent === "Scratchpad (temporary)"');
  assert.equal(await evaluate('document.querySelector("#onboarding-scratch").disabled'), true);
  const chosenProject = state.projects.find(project => project.id !== "scratch");
  await evaluate(`document.querySelector('[data-onboarding-project="${chosenProject.id}"]').click()`);
  await until('document.querySelector("#onboarding-status").textContent === "chosen ready." && document.querySelector("#onboarding-body .onboarding-note strong")?.textContent === "chosen"');

  await evaluate('document.querySelector("#onboarding-next").click()');
  await until('document.querySelector("#onboarding-body h2").textContent === "Connect a provider and model"');
  assert.equal(await evaluate('document.querySelector("#onboarding-progress li[aria-current=step]").dataset.step'), "model");
  assert.equal(await evaluate('document.querySelector("#onboarding-back").hidden'), false);
  assert.equal(await evaluate('document.querySelector("#onboarding-next").textContent'), "Next: Trust & permissions");
  await evaluate('document.querySelector("#onboarding-back").click()');
  await until('document.querySelector("#onboarding-body h2").textContent === "Choose a project"');
  await evaluate('document.querySelector("#onboarding-next").click()');
  await until('document.querySelector("#onboarding-body h2").textContent === "Connect a provider and model"');

  assert.equal(await evaluate('document.querySelector("#onboarding-default-provider").value'), "profile-fixture");
  assert.deepEqual(await evaluate('[...document.querySelector("#onboarding-default-model").options].map(option => option.value)'),
    ["model-a", "model-b"]);
  await evaluate(`(() => {
    const select = document.querySelector("#onboarding-default-model");
    select.value = "model-b";
    select.dispatchEvent(new Event("change", { bubbles: true }));
    document.querySelector("#onboarding-save-default").click();
  })()`);
  await until('document.querySelector("#onboarding-status").textContent === "Default model saved: model-b."');
  assert.ok(updates.some(update => update.kind === "defaults" && update.provider === "profile-fixture" && update.model === "model-b"));
  assert.equal(state.defaults.model, "model-b");

  await evaluate('document.querySelector("#onboarding-next").click()');
  await until('document.querySelector("#onboarding-body h2").textContent === "Trust and permissions"');
  assert.equal(await evaluate('document.querySelector("#onboarding-progress li[aria-current=step]").dataset.step'), "trust");
  assert.equal(await evaluate('document.querySelector("#onboarding-next").textContent'), "Finish setup");
  const trustState = () => evaluate(`(() => {
    const box = document.querySelector("#onboarding-trust").closest(".onboarding-provider");
    const chip = box.querySelector("header .status-chip");
    return { checked: document.querySelector("#onboarding-trust").checked, status: chip?.dataset.status, label: chip?.textContent };
  })()`);
  assert.deepEqual(await trustState(), { checked: false, status: "needs-trust", label: "Not trusted" });
  await evaluate('document.querySelector("#onboarding-trust").click()');
  await until('document.querySelector("#dialog").open && document.querySelector("#dialog-title").textContent === "Trust this folder and its subfolders?"');
  assert.equal(await evaluate('document.querySelector("#onboarding").open'), true);
  assert.equal(await evaluate('document.querySelector("#confirm").textContent'), "Trust folder");
  await uxKey(send, "Escape", "Escape", 27);
  await until('!document.querySelector("#dialog").open');
  assert.equal(await evaluate('document.querySelector("#onboarding").open'), true);
  assert.equal((await trustState()).checked, false);

  await evaluate('document.querySelector("#onboarding-trust").click()');
  await until('document.querySelector("#dialog").open');
  await evaluate('document.querySelector("#confirm").click()');
  await until('!document.querySelector("#dialog").open && document.querySelector("#onboarding-trust").checked && document.querySelector("#onboarding-trust").closest(".onboarding-provider").querySelector("header .status-chip")?.dataset.status === "active"');
  assert.equal((await trustState()).label, "Trusted");
  const trustedFile = await readFile(join(home, "trusted-projects.json"), "utf8");
  assert.ok(JSON.parse(trustedFile).folders.some(folder => folder.path === chosen));

  await evaluate('document.querySelector("#onboarding-permission-full-access").click()');
  await until('document.querySelector("#onboarding-full-access-confirm") !== null');
  assert.equal(await evaluate('document.querySelector("#onboarding-permission-full-access").checked'), true);
  assert.equal(await evaluate('document.querySelector("#onboarding-next").disabled'), true);
  assert.equal(await evaluate('document.querySelector("#onboarding-next").title'), "Confirm Full Access before continuing.");
  await evaluate('document.querySelector("#onboarding-full-access-confirm").click()');
  await until('document.querySelector("#onboarding-full-access-confirm").checked && !document.querySelector("#onboarding-next").disabled');
  assert.equal(await evaluate('document.querySelector("#onboarding-next").title'), "Save setup and start using Code Penguin");
  await evaluate('document.querySelector("#onboarding-next").click()');
  await until('!document.querySelector("#onboarding").open');
  assert.ok(updates.some(update => update.kind === "permissionPreset" && update.preset === "full-access" && update.confirmFullAccess === true));
  assert.equal(state.defaults.permissionPreset, "full-access");
  const onboarding = await api("/api/onboarding");
  assert.ok(typeof onboarding.completedAt === "string");
  for (const step of ["project", "model", "trust", "permissions"]) assert.ok(onboarding.completedSteps.includes(step), step);
  assert.equal(await evaluate('document.querySelector("#setup-card").hidden'), true);
  await until('[...document.querySelectorAll("#toasts .toast")].some(toast => toast.textContent.includes("Setup complete"))');
});

test("onboarding skip keeps a setup card and the checklist supports keyboard marking, dismiss and reopen", threadBrowser, async t => {
  const { evaluate, until, send, api } = await uxOnboardingPage(t, ({ scratch }) => {
    const state = {
      projects: [{ id: "scratch", name: "Scratch", workspace: scratch, sources: [] }],
      activeProjectId: "scratch",
      defaults: {},
    };
    return { state, preferences: {
      get: () => structuredClone(state), key: async () => undefined, keyStorage: () => false,
      mcpAuthToken: async () => undefined, save: async () => {},
    } };
  });
  await until('document.querySelector("#onboarding")?.open === true');
  await uxKey(send, "Escape", "Escape", 27);
  await until('!document.querySelector("#onboarding").open && !document.querySelector("#setup-card").hidden');
  assert.match(await evaluate('document.querySelector("#setup-card").textContent'), /Finish setting up Code Penguin/);
  assert.match(await evaluate('document.querySelector("#setup-card").textContent'), /0 of 5 steps complete/);
  assert.deepEqual(await evaluate('[...document.querySelectorAll("#setup-card button")].map(button => button.textContent)'),
    ["Continue setup", "Getting started"]);
  assert.equal(await evaluate('document.querySelector("#onboarding-checklist-open").hidden'), false);
  assert.equal(await evaluate('document.querySelector("#sidebar #onboarding-checklist-open")'), null);
  assert.equal(await evaluate('!!document.querySelector("[data-subsection=about] #onboarding-checklist-open")'), true);
  assert.equal(await evaluate('!!document.querySelector(".brand + .workspace-integrations #integrations-open")'), true);
  assert.equal(await evaluate('document.querySelector("#onboarding-progress-label").textContent'), "0/5");
  await until('[...document.querySelectorAll("#toasts .toast")].some(toast => toast.textContent.includes("Setup skipped"))');

  await evaluate('[...document.querySelectorAll("#setup-card button")].find(button => button.textContent === "Getting started").click()');
  await until('document.querySelector("#onboarding-checklist").open');
  assert.deepEqual(await evaluate(`[...document.querySelectorAll("#onboarding-checklist-body .onboarding-step-item")].map(item => ({
    step: item.dataset.step, done: item.dataset.done, checked: item.querySelector("input").checked,
  }))`), [
    { step: "project", done: "false", checked: false },
    { step: "model", done: "false", checked: false },
    { step: "trust", done: "false", checked: false },
    { step: "permissions", done: "false", checked: false },
    { step: "first-message", done: "false", checked: false },
  ]);
  await evaluate('document.querySelector("#onboarding-step-project").focus()');
  await uxKey(send, " ", "Space", 32);
  await until('document.querySelector("#onboarding-step-project").checked && document.querySelector("#onboarding-checklist-body .onboarding-step-item[data-step=project]").dataset.done === "true"');
  await until('document.querySelector("#onboarding-progress-label").textContent === "1/5"');
  assert.match(await evaluate('document.querySelector("#setup-card").textContent'), /1 of 5 steps complete/);
  await waitFor(async () => (await api("/api/onboarding")).completedSteps.includes("project"), "project step saved");

  await uxKey(send, "Escape", "Escape", 27);
  await until('!document.querySelector("#onboarding-checklist").open');
  assert.equal(await evaluate('document.querySelector("#setup-card").hidden'), false);
  assert.match(await evaluate('document.querySelector("#setup-card").textContent'), /1 of 5 steps complete/);

  await evaluate('document.querySelector("#onboarding-checklist-open").click()');
  await until('document.querySelector("#onboarding-checklist").open');
  assert.equal(await evaluate('document.querySelector("#onboarding-step-project").checked'), true);
  await evaluate('document.querySelector("#onboarding-checklist-dismiss").click()');
  await until('!document.querySelector("#onboarding-checklist").open && document.querySelector("#setup-card").hidden === false');
  assert.match(await evaluate('document.querySelector("#setup-card").textContent'), /1 of 5 steps complete/);
  assert.equal((await api("/api/onboarding")).dismissed, true);
  await until('[...document.querySelectorAll("#toasts .toast")].some(toast => toast.textContent.includes("Checklist dismissed"))');

  await evaluate('[...document.querySelectorAll("#setup-card button")].find(button => button.textContent === "Getting started").click()');
  await until('document.querySelector("#onboarding-checklist").open && document.querySelector("#onboarding-step-project").checked');
  await evaluate('document.querySelector("#onboarding-checklist-reopen").click()');
  await until('document.querySelector("#onboarding").open && document.querySelector("#onboarding-body h2").textContent === "Connect a provider and model"');
  assert.equal(await evaluate('document.querySelector("#onboarding-checklist").open'), false);
  assert.equal(await evaluate('document.querySelector("#onboarding-next").disabled'), true);
  assert.match(await evaluate('document.querySelector("#onboarding-no-provider .state-title")?.textContent ?? ""'), /No provider configured/);
});

test("onboarding completes with keyboard only", threadBrowser, async t => {
  const { evaluate, until, send, api } = await uxOnboardingPage(t, ({ scratch }) => {
    const state = {
      projects: [{ id: "scratch", name: "Scratch", workspace: scratch, sources: [] }],
      activeProjectId: "scratch",
      providers: [{ id: "profile-fixture", label: "Fixture provider", adapter: "openai",
        baseUrl: "http://127.0.0.1:9/v1", models: ["model-a"] }],
      defaults: { provider: "profile-fixture", model: "model-a", permissionPreset: "workspace-write" },
    };
    return { state, preferences: {
      get: () => structuredClone(state), key: async () => undefined, keyStorage: () => false,
      mcpAuthToken: async () => undefined, save: async () => {},
    } };
  });
  await until('document.querySelector("#onboarding")?.open === true && document.activeElement === document.querySelector("#onboarding-body h2")');
  await uxTabTo(send, evaluate, "#onboarding-next");
  await uxKey(send, "Enter", "Enter", 13);
  await until('document.querySelector("#onboarding-body h2").textContent === "Connect a provider and model"');
  await uxTabTo(send, evaluate, "#onboarding-next");
  await uxKey(send, "Enter", "Enter", 13);
  await until('document.querySelector("#onboarding-body h2").textContent === "Trust and permissions"');
  await uxTabTo(send, evaluate, "#onboarding-next");
  await uxKey(send, "Enter", "Enter", 13);
  await until('!document.querySelector("#onboarding").open');
  await waitFor(async () => typeof (await api("/api/onboarding")).completedAt === "string", "keyboard setup completion");
  await until('[...document.querySelectorAll("#toasts .toast")].some(toast => toast.textContent.includes("Setup complete"))');
  assert.equal(await evaluate('document.querySelector("#onboarding-checklist-open").hidden'), false);
});

test("onboarding does not open while a restored run is active", threadBrowser, async t => {
  const initScript = `
    window.__restoredRunLists = 0;
    const originalFetch = window.fetch;
    window.fetch = (path, options) => {
      if (path === "/api/runs") {
        window.__restoredRunLists++;
        return Promise.resolve(Response.json({
          limit: 3, now: Date.now(), pendingApprovals: 0,
          runs: [{ id: "restored-1", kind: "chat", sessionId: null, projectId: "scratch", steering: null,
            pendingApprovals: 0, canPause: true, pauseRequested: false, startedAt: Date.now() - 2000,
            stopRequested: false, runtime: "penguin", model: { provider: "profile-fixture", model: "model-a" },
            permissionPreset: "workspace-write", phase: "responding", guidance: { mode: "queued", pending: 0, items: [] } }],
        }));
      }
      return originalFetch(path, options);
    };`;
  const { evaluate, until, api } = await uxOnboardingPage(t, ({ scratch }) => {
    const state = {
      projects: [{ id: "scratch", name: "Scratch", workspace: scratch, sources: [] }],
      activeProjectId: "scratch",
      providers: [{ id: "profile-fixture", label: "Fixture provider", adapter: "openai",
        baseUrl: "http://127.0.0.1:9/v1", models: ["model-a"] }],
      defaults: { provider: "profile-fixture", model: "model-a", permissionPreset: "workspace-write" },
    };
    return { state, initScript, preferences: {
      get: () => structuredClone(state), key: async () => undefined, keyStorage: () => false,
      mcpAuthToken: async () => undefined, save: async () => {},
    } };
  });
  await until('document.querySelector("#run-count")?.textContent === "1" && document.querySelector("#new")?.disabled === false');
  assert.equal((await api("/api/bootstrap")).firstRun, true);
  assert.equal(await evaluate('document.querySelector("#run-cockpit-open").getAttribute("aria-label")'), "Running conversations · 1");
  await delay(250);
  assert.equal(await evaluate('document.querySelector("#onboarding").open'), false);
  assert.equal(await evaluate('document.querySelector("#onboarding").hidden'), true);
  assert.ok(await evaluate('window.__restoredRunLists >= 1'));
});

test("error alerts dismiss themselves, pause on hover and focus and respect Until dismissed", threadBrowser, async t => {
  // Only the alert uses timers this long. A tenth of the time keeps the test short.
  const { send, evaluate, until } = await threadPage(t, create => create("Alerts"), undefined, `
    const realTimeout = window.setTimeout;
    window.setTimeout = (run, ms, ...args) => realTimeout(run, ms > 8500 && ms <= 10_000 ? ms / 10 : ms, ...args);
  `);
  const message = "Choose the linked project to open this view.";
  let links = 0;
  // Resolves in the page as soon as the alert is up, so waits below start there.
  const fail = async () => {
    await evaluate('q("#alert span").textContent = ""');
    await evaluate(`location.hash = "#chat?projectId=unknown-${++links}"`);
    await until(`q("#alert span").textContent === ${JSON.stringify(message)}`);
  };
  const shown = () => evaluate('!q("#alert").hidden');
  const point = await (async () => {
    await fail();
    return evaluate(`(() => { const box = q("#alert").getBoundingClientRect(); return { x: box.left + 20, y: box.top + box.height / 2 }; })()`);
  })();
  const move = (x, y) => send("Input.dispatchMouseEvent", { type: "mouseMoved", x, y });
  assert.ok(await shown());
  await until('q("#alert").hidden');
  assert.equal(await evaluate('q("#alert span").textContent'), message, "the text stays readable after the alert hides");

  await fail();
  await move(point.x, point.y);
  await delay(1400);
  assert.ok(await shown(), "hovering holds the alert");
  await move(5, 400);
  await until('q("#alert").hidden');

  await fail();
  await evaluate('q("#alert button").focus()');
  await delay(1400);
  assert.ok(await shown(), "keyboard focus holds the alert");
  await evaluate('q("#alert button").blur()');
  await until('q("#alert").hidden');

  // A new error starts its own full time, also after the last one was closed by hand.
  await fail();
  await delay(600);
  await fail();
  await delay(600);
  assert.ok(await shown(), "a new error restarts the timer");
  await evaluate('q("#alert button").click()');
  assert.equal(await shown(), false);
  await fail();
  await delay(600);
  assert.ok(await shown(), "a closed alert leaves no timer behind");
  await until('q("#alert").hidden');

  await evaluate('q("#message-duration").value = "manual"; q("#message-duration").dispatchEvent(new Event("change"))');
  await fail();
  await delay(1400);
  assert.ok(await shown(), "Until dismissed keeps the alert");
  await evaluate('q("#alert button").click()');
  assert.equal(await shown(), false);
});

test("chat view preserves the reading position across A to B and back", threadBrowser, async t => {
  const { evaluate, until } = await threadPage(t, async create => {
    const long = await create("Long chat");
    for (let index = 0; index < 20; index++) {
      await appendSessionEvent(long, { type: "user", role: "user", content: `Question ${index}` });
      await appendSessionEvent(long, { type: "assistant", role: "assistant",
        content: `Answer ${index}.\n\n` + "A paragraph of the conversation.\n\n".repeat(6) });
    }
    const short = await create("Short chat");
    await appendSessionEvent(short, { type: "user", role: "user", content: "Only question" });
    await appendSessionEvent(short, { type: "assistant", role: "assistant", content: "Only answer" });
  });
  const open = async title => {
    await evaluate(`[...document.querySelectorAll("button.session")].find(node => node.querySelector("span").textContent === ${JSON.stringify(title)}).click()`);
    await until(`q("#breadcrumb").textContent === ${JSON.stringify(title)}`);
  };
  await open("Long chat");
  await until('document.querySelectorAll(".chat-turn").length >= 20');
  const saved = await evaluate(`(() => {
    const scroll = q("#scroll");
    scroll.scrollTop = Math.round((scroll.scrollHeight - scroll.clientHeight) * 0.4);
    scroll.dispatchEvent(new Event("scroll"));
    return scroll.scrollTop;
  })()`);
  assert.ok(saved > 0, "the long chat scrolls");
  await open("Short chat");
  await open("Long chat");
  await until('document.querySelectorAll(".chat-turn").length >= 20');
  const restored = await evaluate('q("#scroll").scrollTop');
  assert.ok(Math.abs(restored - saved) <= 4, `restored ${restored} from ${saved}`);
  assert.ok(await evaluate(`(() => {
    const scroll = q("#scroll");
    return scroll.scrollHeight - scroll.clientHeight - scroll.scrollTop > 32;
  })()`), "the restored view is not following the latest turn");
});

test("agent settings persist the parallel subagent limit across reload",
  { skip: (!executable || typeof WebSocket !== "function") && "Use Node 22+ and set PENGUIN_TEST_BROWSER to a Chromium executable", timeout: 35_000 }, async (t) => {
    const root = await mkdtemp(join(tmpdir(), "penguin-delegate-limit-"));
    const workspace = join(root, "project");
    const home = join(root, "state");
    await Promise.all([mkdir(workspace), mkdir(home)]);
    const previous = process.env.PENGUIN_HOME;
    process.env.PENGUIN_HOME = home;
    t.after(async () => {
      if (previous === undefined) delete process.env.PENGUIN_HOME;
      else process.env.PENGUIN_HOME = previous;
      await rm(root, { recursive: true, force: true, maxRetries: 5 });
    });
    const { url, server } = await startDesktop({ cwd: workspace });
    t.after(() => new Promise((resolve) => { server.close(resolve); server.closeAllConnections(); }));
    const { send, evaluate } = await browserPage(t, join(root, "browser"));
    const openAgentSettings = async () => {
      await evaluate(`document.querySelector('[data-view="settings"]').click();
        document.querySelector('[data-settings="agent"]').click()`);
      await waitFor(() => evaluate(`!document.querySelector("#agent-settings fieldset").disabled`), "agent settings");
    };
    await send("Page.navigate", { url });
    await waitFor(() => evaluate(`document.querySelector("#new")?.disabled === false`), "desktop bootstrap");
    await openAgentSettings();
    assert.deepEqual(await evaluate(`[...document.querySelector('#agent-settings select[name="maxConcurrentDelegates"]').options].map(option => option.value)`),
      ["1", "2", "3", "4"]);
    assert.equal(await evaluate(`document.querySelector('#agent-settings select[name="maxConcurrentDelegates"]').value`), "4");
    await evaluate(`(() => {
      const field = document.querySelector('#agent-settings select[name="maxConcurrentDelegates"]');
      field.value = "2";
      field.dispatchEvent(new Event("change", { bubbles: true }));
    })()`);
    await waitFor(() => evaluate(`document.querySelector('#agent-settings [data-save-status]').textContent === "Saved"`), "saved subagent limit");
    assert.equal(JSON.parse(await readFile(join(home, "penguin.json"), "utf8")).agent.maxConcurrentDelegates, 2);
    // Page.reload resolves before the old document is gone, so wait for the marker to disappear.
    await evaluate("window.__penguinReloading = true");
    await send("Page.reload");
    await waitFor(() => evaluate(`window.__penguinReloading === undefined && document.querySelector("#new")?.disabled === false`)
      .catch(error => {
        if (error.message !== "Inspected target navigated or closed") throw error;
      }), "reloaded desktop");
    await openAgentSettings();
    assert.equal(await evaluate(`document.querySelector('#agent-settings select[name="maxConcurrentDelegates"]').value`), "2");
  });

test("a working subagent shows its live state and can be stopped without stopping the run", threadBrowser, async t => {
  const { evaluate, until } = await threadPage(t, async create => { await create("Delegation"); });
  await evaluate('q(".session").click()');
  await until('q("#breadcrumb").textContent==="Delegation"');
  await evaluate(`const original=window.fetch; window.stops=[];
    window.fetch=(path,opts)=>path==="/api/subagent/stop" ? (stops.push(JSON.parse(opts.body)), Promise.resolve(Response.json({stopping:true})))
      : path!=="/api/run" ? original(path,opts) : Promise.resolve(new Response(new ReadableStream({start(c){
      window.emit=(type,data,at=Date.now())=>c.enqueue(new TextEncoder().encode(JSON.stringify({type,data,at})+"\\n"));
      window.finish=()=>c.close();
      emit("started",{id:"live"});emit("turn_start",{turnId:"t",cause:"prompt"});
      emit("message",{turnId:"t",role:"user",content:"Check"});
      emit("tool_start",{turnId:"t",id:"a",name:"task",display:{category:"agent",title:"task",status:"running",summary:"Delegated to explore"}});
      emit("agent_started",{id:"a",turnId:"t",name:"explore",model:"gpt-6.2-sol",effort:"high",background:true,task:"Look around",status:"running",canStop:true});
      emit("tool_start",{turnId:"t",id:"parent",name:"delegate_task",display:{title:"delegate_task",status:"running",summary:"Delegated to review"}});
      emit("agent_started",{id:"b",parentToolCallId:"parent",turnId:"t",name:"review",model:"claude-opus-4",effort:"medium",task:"Review the changes",status:"queued",canStop:true});
      emit("agent_event",{id:"a",turnId:"t",event:{type:"tool_start",data:{id:"n",name:"grep"}}},Date.now()-12000);
    }})));
    q("#prompt").value="Check";q("#prompt").dispatchEvent(new Event("input"))`);
  await until('!q("#send").disabled');
  await evaluate('q("#composer").requestSubmit()');
  await until('q("#run-status").textContent.startsWith("Subagent working · grep · 1")');
  assert.match(await evaluate('q("#run-status").textContent'), /^Subagent working · grep · 1[0-5]s ago$/);
  assert.deepEqual(await evaluate(`[...document.querySelectorAll(".helper-worker")].map(row =>
    [row.dataset.state, row.querySelector("strong").textContent, row.querySelector(".worker-stop").ariaLabel])`),
  [["running", "explore", "Stop subagent explore"], ["queued", "review", "Stop subagent review"]]);
  assert.equal(await evaluate('q(".session-helpers").textContent'), "2 helpers");
  assert.ok(await evaluate(`q("#subagent-strip").hidden && !q("#messages .tool-status") &&
    q(".worker-background").checkVisibility() && q(".worker-target").textContent==="gpt-6.2-sol · high" &&
    q(".helper-worker .runtime-logo use").getAttribute("href")==="#i-brand-openai"`));
  const timer = await evaluate('q(".helper-worker .tool-elapsed").textContent');
  // The age keeps counting without another event.
  const age = await evaluate('q("#run-status").textContent');
  await until(`q("#run-status").textContent !== ${JSON.stringify(age)}`);
  await until(`q(".helper-worker .tool-elapsed").textContent !== ${JSON.stringify(timer)}`);
  await evaluate('emit("agent_delta",{id:"a",turnId:"t",text:"Checking the desktop renderer and its tests."})');
  await until('q(".worker-preview").textContent.startsWith("Checking")');
  await evaluate('q(".helper-worker .helper-open-chat").click()');
  await until('q("#subagent-chat").open && q("#subagent-entries").innerText.includes("Checking the desktop renderer")');
  await evaluate('q("#subagent-back").click()');
  await evaluate('emit("agent_status",{id:"a",status:"waiting_approval"})');
  await until('q("#run-status").textContent==="Subagent waiting for approval" && q(".helper-worker .worker-state").textContent==="Waiting for approval"');
  await evaluate('emit("agent_status",{id:"a",status:"running"}); q(".helper-worker .worker-stop").click()');
  assert.deepEqual(await evaluate('[stops, q(".helper-worker").dataset.state, q(".worker-stop").disabled]'), [[{ id: "live", subagentId: "a" }], "stopping", true]);
  await evaluate(`emit("agent_finished",{id:"a",turnId:"t",name:"explore",status:"stopped",error:"The user stopped this subagent before it finished.",hasTranscript:false});
    emit("agent_status",{id:"b",status:"running",activity:"starting"})`);
  await until('q(".session-helpers").textContent==="1 helper" && q("#run-status").textContent.startsWith("Subagent working · starting")');
  // The run itself still works, and the transcript keeps the reason.
  assert.ok(await evaluate('!q("#stop").hidden && !q("#stop").disabled'));
  assert.match(await evaluate(`q('[data-call-id="a"]').dataset.state + q('[data-call-id="a"] .helper-detail').textContent`), /^stopped.*user stopped this subagent/);
  await evaluate('emit("agent_finished",{id:"b",name:"review",status:"completed",durationMs:8200,summary:"All five focused tests passed.",hasTranscript:false})');
  await until('q("#subagent-strip").hidden && !q("#run-status").textContent.startsWith("Subagent working")');
  assert.ok(await evaluate(`!q(".session-helpers") && !q(".helper-worker .tool-elapsed[data-started-at]") &&
    q('[data-call-id="parent"] .tool-elapsed').textContent==="8 s" &&
    q('[data-call-id="parent"] .worker-preview').textContent==="All five focused tests passed."`));
  await evaluate('q(".helper-worker").style.width="250px"');
  assert.ok(await evaluate('q(".helper-worker").scrollWidth <= q(".helper-worker").clientWidth'));
  await evaluate('emit("finished",{code:0});finish()');
});
