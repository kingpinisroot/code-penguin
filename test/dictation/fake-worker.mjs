// Stand-in for the speech worker: "transcribes" by reporting what it received.
// The model file's text selects a behaviour.
import { readFileSync } from "node:fs";
let mode = "";
let device;
const cancelled = new Set();
process.on("message", (message) => {
  if (message.type === "load") {
    ({ device } = message);
    mode = readFileSync(message.model, "utf8");
    if (mode.includes("gpu-broken") && device === "gpu") return process.send({ type: "load_failed", reason: "device" });
    return process.send({ type: "loaded", backend: device === "cpu" ? "CPU" : "Vulkan0" });
  }
  if (message.type === "cancel") return cancelled.add(message.id);
  const { id, pcm, language, vocabulary, trimSilence } = message;
  if (mode.includes("crash-gpu") && device === "gpu") process.exit(1);
  if (mode.includes("stuck")) return;
  process.send({ type: "progress", id, done: 0, total: 1 });
  const finish = () => {
    if (cancelled.has(id)) return process.send({ type: "failed", id, reason: "cancelled" });
    const text = pcm.some((sample) => sample) ? (mode.includes("env") ? JSON.stringify(process.env)
      : mode.includes("echo") ? JSON.stringify({ samples: pcm.length, language, vocabulary, trimSilence, device })
        : "Ähm, öffne pen win.") : "";
    process.send({ type: "result", id, text, language: "de" });
  };
  setTimeout(finish, mode.includes("slow") ? 600 : 5);
});
process.on("disconnect", () => process.exit(0));
