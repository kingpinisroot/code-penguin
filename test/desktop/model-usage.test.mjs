import assert from "node:assert/strict";
import test from "node:test";
import { chatTokenUsage, contextUsage, latestModel, responseIdentity, savedResponseModels } from "../../src/desktop/model-usage.js";

test("saved responses retain their own models and only the last older response uses run metadata", () => {
  const first = { role: "assistant", responseModel: { providerId: "compatible", providerName: "Local", actualModel: "served-a" } };
  const second = { role: "assistant", responseModel: { providerId: "compatible", providerName: "Local", requestedModel: "default" } };
  const legacyFirst = { role: "assistant" };
  const legacyLast = { role: "assistant" };
  const metadata = { runUsage: {}, provider: "compatible", actualModel: "served-b" };
  const models = savedResponseModels([first, second, metadata, { role: "user" }, legacyFirst, legacyLast, metadata]);
  assert.equal(responseIdentity(models.get(first)), "Local / served-a");
  assert.equal(responseIdentity(models.get(second)), "Local / default (requested)");
  assert.equal(models.has(legacyFirst), false);
  assert.equal(responseIdentity(models.get(legacyLast)), "compatible / served-b");
});

test("chat usage keeps live, saved, and legacy counts without counting a saved run twice", () => {
  const events = [
    { role: "user", content: "Hello" },
    { runUsage: { promptTokens: 7 } },
    {
      runUsage: { promptTokens: 15, completionTokens: 0 },
      runUsageDetails: { reported: { promptTokens: 15 }, estimated: { completionTokens: 3 } },
    },
  ];
  const live = { usage: { reported: { promptTokens: 14, completionTokens: 0, totalTokens: 14 } } };
  assert.deepEqual(chatTokenUsage(events, live), {
    legacy: { promptTokens: 7 },
    reported: { promptTokens: 29, completionTokens: 0, totalTokens: 14 },
    estimated: { completionTokens: 3 },
    availability: "available",
  });
  assert.deepEqual(chatTokenUsage(events), {
    legacy: { promptTokens: 7 },
    reported: { promptTokens: 15 },
    estimated: { completionTokens: 3 },
    availability: "available",
  });
  assert.equal(chatTokenUsage([{ role: "user", content: "no usage metadata" }]).availability, "unavailable");
});

test("normalized session totals take precedence over events and live usage is added once", () => {
  const saved = { reported: { promptTokens: 0 }, estimated: {}, legacy: { totalTokens: 25 }, availability: "available" };
  const events = [{ runUsage: { totalTokens: 25 } }, { runUsageDetails: { reported: { promptTokens: 40 } } }];
  const live = { usage: { reported: { promptTokens: 3 }, estimated: { completionTokens: 0 } } };
  assert.deepEqual(chatTokenUsage(events, live, saved), {
    reported: { promptTokens: 3 }, estimated: { completionTokens: 0 }, legacy: { totalTokens: 25 }, availability: "available",
  });
  assert.deepEqual(chatTokenUsage(events, undefined, saved), saved);
  assert.equal(saved.reported.promptTokens, 0);
  const empty = { reported: {}, estimated: {}, legacy: {}, availability: "unavailable" };
  assert.deepEqual(chatTokenUsage(events, undefined, empty), empty);
});

test("context utilization uses the latest response and requires a window and token provenance", () => {
  const events = [{
    runUsage: { promptTokens: 37 },
    provider: "example",
    model: "requested",
    actualModel: "served",
    modelSource: "reported",
    contextWindow: 100,
    contextTokens: 25,
    contextTokensSource: "estimated",
  }, { role: "user" }];
  const saved = latestModel(events);
  assert.equal(saved.actualModel, "served");
  assert.equal(saved.modelSource, "reported");
  assert.deepEqual(contextUsage(saved), { window: 100, tokens: 25, source: "estimated", utilization: 0.25 });
  const live = { contextTokens: 0, contextTokensSource: "reported", contextWindow: 128 };
  assert.deepEqual(contextUsage(latestModel(events, live)), { window: 128, tokens: 0, source: "reported", utilization: 0 });
  assert.equal(contextUsage({ ...live, contextWindow: null }), null);
  assert.equal(contextUsage({ ...live, contextTokensSource: undefined }), null);
});

test("older chats recover the context count source when their prompt usage has one provenance", () => {
  const saved = {
    contextWindow: 200,
    contextTokens: 10,
    contextTokensSource: "[redacted]",
    runUsageDetails: { reported: { promptTokens: 30 }, estimated: { completionTokens: 4 } },
  };
  assert.equal(contextUsage(latestModel([saved])).source, "reported");
  saved.runUsageDetails.estimated.promptTokens = 10;
  assert.equal(contextUsage(latestModel([saved])), null);
});

test("latest response keeps model, tool and sandbox timings separate", () => {
  const runTiming = { providerMs: 1200, toolMs: 500, sandboxSetupMs: 100 };
  const last = latestModel([{ runUsage: {}, firstTokenMs: 450, runTiming }]);
  assert.deepEqual(last.runTiming, runTiming);
  assert.equal(last.firstTokenMs, 450);
  assert.equal(latestModel([{ runUsage: {} }]).runTiming, undefined);
});
