// A Node child that can be ended by a signal must run without V8 coverage. Node creates coverage-*.json when a process
// exits and fills it afterwards, so a signal in between leaves an empty file, and a single empty file fails the whole
// `--experimental-test-coverage` run. This includes children that the code under test starts and stops itself.

/**
 * Environment for a child process that may be killed. NODE_V8_COVERAGE must stay an own property: child_process copies
 * it from this process into every environment that does not define it, so deleting the key has no effect.
 */
export const killableEnv = (env = process.env) => ({ ...env, NODE_V8_COVERAGE: undefined });

/** The same for a server in a JSON configuration, which cannot hold undefined. Node ignores the empty value. */
export const killableServerEnv = Object.freeze({ NODE_V8_COVERAGE: "" });

/** Source of an executable that stands in for an external program: runs `script` with Node, `args` before its own. */
export const nodeLauncher = (script, ...args) => {
  const command = [process.execPath, script, ...args].map((part) => `"${part}"`).join(" ");
  return `#!/bin/sh\nunset NODE_V8_COVERAGE\nexec ${command} "$@"\n`;
};
