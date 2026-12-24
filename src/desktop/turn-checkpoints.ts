// PENGUIN: Turn checkpoint storage and recorder for native agent edits.
//
// A checkpoint keeps the files one conversation turn changed as they were before the turn, plus the state the turn left them in.
// See docs/ARCHITECTURE.md, "Turn checkpoints".
//
// This is the public face, which workbench.ts re-exports. Each part imports only parts above it in this list:
//   turn-checkpoints-data.ts      contracts, limits, and reading, comparing and writing files
//   turn-checkpoints-store.ts     TurnCheckpointStore: keeps, lists, diffs, restores and prunes the snapshots
//   turn-checkpoints-recorder.ts  TurnCheckpointRecorder: snapshots the files around each built-in edit of a native run
export { CHECKPOINT_LIMITS } from "./turn-checkpoints-data.js";
export type { CheckpointDiffFile, CheckpointFile, CheckpointFileStatus, CheckpointGap, CheckpointSkipReason,
  TurnCheckpoint } from "./turn-checkpoints-data.js";
export { TurnCheckpointRecorder } from "./turn-checkpoints-recorder.js";
export type { CheckpointTurn } from "./turn-checkpoints-recorder.js";
export { parseCheckpointRestore, TurnCheckpointStore } from "./turn-checkpoints-store.js";
export type { CheckpointRestoreResult } from "./turn-checkpoints-store.js";
