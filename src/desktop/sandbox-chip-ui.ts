import type { RuntimeDescriptor, RuntimeId } from "./renderer-types.js";
import type { CockpitView } from "./run-cockpit-types.js";
import { resolveSandboxStatus, type SandboxInput, type SandboxStatus } from "./sandbox-status.js";

// The chip below the composer that says how far the agent of the open chat is confined. It stays hidden whenever the state does
// not say: an empty spot is better than a protection that may not be there.

export interface SandboxChipSources {
  chip: HTMLElement;
  /** What the next message uses. Null while that is not known, such as before boot. */
  next: () => (Pick<SandboxInput, "permission" | "trust"> & { runtime?: RuntimeDescriptor }) | null;
  runtime: (id: RuntimeId) => RuntimeDescriptor | undefined;
}

let sources: SandboxChipSources | undefined;
let view: CockpitView | undefined;

const DETAILS: Record<SandboxStatus["mode"], string> = {
  sandboxed: "Shell commands run in the OS sandbox and writes stay in the workspace.",
  "read-only": "The agent reads the workspace and writes nothing.",
  off: "Nothing confines the agent.",
  vendor: "applies its own limits.",
};

function read(): SandboxStatus | null {
  const next = sources?.next();
  if (!sources || !next) return null;
  // An active run keeps the policy and runtime it started with, whatever is selected now.
  const active = view?.running && !view.finished ? view : undefined;
  const runtime = active ? active.runtime ? sources.runtime(active.runtime) : undefined : next.runtime;
  if (!runtime) return null;
  return resolveSandboxStatus({ ...next, runtime, run: active ? { policy: active.runPolicy, runtime: runtime.id } : null });
}

function render(): void {
  if (!sources) return;
  const { chip } = sources;
  const status = read();
  chip.hidden = !status;
  if (!status) {
    delete chip.dataset.sandbox;
    chip.removeAttribute("title");
    return;
  }
  chip.dataset.sandbox = status.mode;
  chip.querySelector("span")!.textContent = status.label;
  const detail = status.runtime ? status.runtime + " " + DETAILS.vendor : DETAILS[status.mode];
  chip.title = (status.source === "run" ? "This run: " : "Next message: ") + detail;
}

export function bindSandboxChip(next: SandboxChipSources): void {
  sources = next;
  render();
}

/** Called when the permission, runtime or trust changes, and with the open chat whenever its run does. */
export function syncSandboxChip(open?: CockpitView): void {
  if (open) view = open;
  render();
}
