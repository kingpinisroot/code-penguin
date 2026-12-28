// PENGUIN: the code of workspace-scan-worker.ts for bundled builds.
//
// scripts/bundle-scan-worker.js replaces this module with the bundled worker as text. The worker is then part of
// penguin.mjs and server.mjs: no further file has to be installed, and an update that replaces the files of a running
// app cannot pair it with a newer worker. Without the bundler (tests through tsx) the worker loads from its source file.
export const scanWorkerSource: string | undefined = undefined;
