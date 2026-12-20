import assert from "node:assert/strict";
import test from "node:test";
import { allowsMicrophone } from "../../src/desktop/microphone.ts";

test("only the app's own page gets the microphone, and never the camera", () => {
  const allowed = { permission: "media", own: true, origin: "http://127.0.0.1:4000", url: "http://127.0.0.1:4000/", isMainFrame: true, mediaTypes: ["audio"] };
  assert.equal(allowsMicrophone(allowed), true);
  for (const change of [{ permission: "geolocation" }, { own: false }, { origin: undefined }, { url: undefined }, { url: "nonsense" },
    { url: "http://127.0.0.1:4001/" }, { url: "https://example.com/" }, { isMainFrame: false }, { mediaTypes: ["audio", "video"] },
    { mediaTypes: ["video"] }, { mediaTypes: ["unknown"] }, { mediaTypes: [] }, { mediaTypes: undefined }]) {
    assert.equal(allowsMicrophone({ ...allowed, ...change }), false, JSON.stringify(change));
  }
});
