// Runs the real scan and the real scanner in the test's own thread, so a test can change the tree between two system calls.
import { EventEmitter } from "node:events";
import { closeSync } from "node:fs";
import { checkLaunch } from "../../src/sandbox/launch-check.ts";
import { scanWorkspace } from "../../src/sandbox/workspace-scan.ts";
import { WorkspaceScanner } from "../../src/sandbox/workspace-scanner.ts";

class InlineWorker extends EventEmitter {
  held = [];
  postMessage(message) {
    this.release();
    if (message === "release") return;
    const request = structuredClone(message);
    setImmediate(() => this.emit("message", structuredClone("check" in request ? checkLaunch(request) : scanWorkspace(request, this.held))));
  }
  release() { for (const fd of this.held.splice(0)) closeSync(fd); }
  ref() {}
  unref() {}
  async terminate() { this.release(); this.emit("exit", 1); }
}

export const inlineScanner = () => new WorkspaceScanner(() => new InlineWorker());
