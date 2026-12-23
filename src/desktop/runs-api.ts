// PENGUIN: Run routes: approvals, active runs and their event streams, stop, pause and guidance, the preview, and the runs themselves.
//
//   POST   /api/approval                       decide an open approval, optionally denying with an instruction
//   GET    /api/runs                           the window's active runs
//   GET    /api/approvals                      open approvals of every run (redacted)
//   GET    /api/runs/:id                       one run; GET /api/runs/:id/events reattaches to its stream
//   POST   /api/stop                           stop a run; POST /api/subagent/stop stops one helper
//   POST   /api/pause                          pause a run at its next safe boundary
//   POST   /api/steer                          guide a run; POST /api/steer/cancel withdraws queued guidance
//   GET    /api/preview                        preview status; POST /api/preview/start and /api/preview/stop
//   POST   /api/run                            run a chat turn and stream its events
//   POST   /api/sessions/:id/regenerate        answer a message again, streamed like /api/run
//   POST   /api/tool                           run one tool; POST /api/tools lists them
//
// The server calls these handlers last: handleRunRoute answers every path no other module took with 404.
// See CONCURRENT_RUNS_CONTRACT.md and RUN_TURNS_CONTRACT.md.
//
// This module is the entry of the run routes and holds no logic. Each part imports only parts below it:
//   runs-api-run.ts          the life of a run: registration, event stream, turn, cleanup and outcome
//   runs-api-control.ts      routes for active runs: approvals, status, reattaching, stop, pause, guidance, preview
//   runs-api-tools.ts        what a run gives its agent: MCP servers, shell, delegation, desktop tools, Git
//   runs-api-request.ts      reads and validates a run request before anything starts
//   runs-api-interaction.ts  what a run asks its user: approvals, questions, secrets
//   runs-api-types.ts        contracts; emits no code
export { handleRunControlRoute, RUN_CONTROL_ROUTES } from "./runs-api-control.js";
export { redactedLabel } from "./runs-api-interaction.js";
export { handleRunRoute } from "./runs-api-run.js";
export type { RunRouteContext } from "./runs-api-types.js";
