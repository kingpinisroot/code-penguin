// Compares the sandbox setup with the one before the scan moved to a worker thread (reference-linux-sandbox.ts).
import assert from "node:assert/strict";
import { SandboxManager } from "../../src/sandbox/manager.ts";
import { linuxSandboxArgs } from "../../src/sandbox/linux.ts";
import { referenceDenied, referenceSandboxArgs } from "./reference-linux-sandbox.ts";

/** Everything a launch depends on: the mounts in order, the file each descriptor pins, the mounted texts, or the error. */
async function outcome(setup) {
  const handles = [], data = [];
  try {
    const args = await setup(handles, data);
    const pinned = await Promise.all(handles.map(async (handle) => {
      const { dev, ino } = await handle.stat({ bigint: true });
      return `${dev}:${ino}`;
    }));
    return { args, pinned, data };
  } catch (error) {
    if (!(error instanceof Error)) return { thrown: error };
    // The two walks have different descriptor numbers open. In a folder that can be listed but not entered every entry
    // fails, and the old walk, which inspected 128 entries at once, named whichever answered first.
    const message = error.message.replaceAll(/\/proc\/self\/fd\/\d+/g, "/proc/self/fd/N")
      .replace(/^(EACCES: permission denied, lstat '\/proc\/self\/fd\/N\/).*'$/s, "$1<entry>'");
    return { error: message, ...(error.code ? { code: error.code, errno: error.errno, syscall: error.syscall } : {}) };
  } finally {
    await Promise.all(handles.map((handle) => handle.close()));
  }
}

export const sandboxFor = (workspace, { mode = "workspace-write", deny = [], stateDirectory, pluginReadRoots = [] } = {}) =>
  new SandboxManager(mode, deny, workspace, [], "blocked", stateDirectory, false, [], [], undefined, pluginReadRoots);

function optionsFor(workspace, options) {
  const { mode = "workspace-write", cwd = workspace, signal } = options;
  const { denyRules } = sandboxFor(workspace, options);
  return { denyRules, shared: { workspace, cwd, mode, network: "blocked", signal, denyPaths: denyRules.paths } };
}

export function referenceOutcome(workspace, options = {}) {
  const { denyRules, shared } = optionsFor(workspace, options);
  return outcome((handles, data) => referenceSandboxArgs({ ...shared, denied: referenceDenied(denyRules) }, handles, data));
}

export function currentOutcome(workspace, options = {}) {
  const { denyRules, shared } = optionsFor(workspace, options);
  return outcome((handles, data) => linuxSandboxArgs({ ...shared, denyRules }, handles, data, options.scanner));
}

/** Both setups of the same tree. Fails unless they agree; returns the common outcome. */
export async function compare(workspace, options = {}, label = "") {
  const expected = await referenceOutcome(workspace, options);
  assert.deepEqual(await currentOutcome(workspace, options), expected, label);
  return expected;
}
