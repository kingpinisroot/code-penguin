// PENGUIN: The desktop server's public face: what Electron, the browser launcher and the tests import, the static files it
// serves, and its start and stop.
//
// startDesktop wires the parts, each importing only parts above it in this list:
//   server-types.ts          contracts with the host (types only)
//   server-window.ts         state, trust, configuration, guards and stores of the window
//   server-workbench.ts      run folders, file lists, Git write order, event streams and the preview
//   server-integrations.ts   MCP sign-ins, capabilities, commands
//   server-request.ts        preferences, projects and views of one request
//   server-conversations.ts  chat payloads, models, forks and native commands
//   server-routes.ts         the request listener: checks, route order, error replies
import { createServer } from "node:http";
import { createIntegrations } from "./server-integrations.js";
import { createRequestListener } from "./server-routes.js";
import type { DesktopOptions } from "./server-types.js";
import { createDesktopWindow } from "./server-window.js";
import { createWorkbench } from "./server-workbench.js";

export { BrowserAgent } from "../browser/agent.js";
export { BROWSER_POOL_LIMITS, BrowserPool, PRIMARY_SLOT_ID, browserNavigationContext, browserSlotLabel } from "../browser/pool.js";
export type { BrowserNavigationContext, BrowserPoolBindOptions, BrowserPoolOptions, BrowserPoolRunHost, BrowserPoolState, BrowserSlotAdapter, BrowserSlotContext,
  BrowserSlotKind, BrowserSlotSummary } from "../browser/pool.js";
export { isMcpCallLimit } from "../mcp/limits.js";
export { iconKind, isPngIcon, isSafeSvgIcon, isValidIcon } from "../plugins/icon.js";
export { isReservedOrchestratorName } from "../runtime/orchestrator-tools.js";
export { migrateSkillActivation, readSkillActivation } from "../skills/activation.js";
export { discoverCodexSkills } from "../skills/codex.js";
export { ARTIFACT_LIMITS, ArtifactStore } from "./artifacts.js";
export { browserProxy } from "./browser-network.js";
export { acceptsLayout, parseLayoutToken, reprojectBounds } from "./browser-layout.js";
export { BROWSER_PARTITION, isAllowedBrowserRequest, isAllowedBrowserUrl, normalizeBrowserBounds, normalizeBrowserUrl } from "./browser-policy.js";
export { performFileAction } from "./file-actions.js";
export { updateGlobalHooks } from "./hooks-api.js";
export { STREAM_BUFFER_LIMIT } from "./http-core.js";
export { desktopMcpServers, grantMcpServers, mcpServerScope, migrateMcpPreferences, storedMcpOAuth } from "./mcp-preferences.js";
export { MEMORY_DRAFT_LIMITS, MemoryDraftStore } from "./memory-drafts.js";
export { allowsMicrophone } from "./microphone.js";
export { PASTED_IMAGE_LIMITS, PastedImageError, discardPastedImage, pastedImageDirectory, pngDimensions, prunePastedImages, savePastedImage } from "./pasted-images.js";
export { cleanProviderSelections, migrateProviderPreferences, updateModelPreferences, updateProviderProfile } from "./providers.js";
export { RequestError } from "./request.js";
export type { DesktopBrowser, DesktopBrowserHost, DesktopNotification, DesktopOptions, DesktopPreferences } from "./server-types.js";
export { buildSkillCatalog, desktopSkills, migrateSkillPreferences } from "./skill-catalog.js";
export { DEFAULT_ACCENT, normalizePalette } from "./theme.js";

/** Static files by request path. A logo is registered here and in build.js; the catalog tests look for its line in this file. */
const assets = new Map([
  ["/", ["index.html", "text/html; charset=utf-8"]],
  ["/app.mjs", ["app.mjs", "text/javascript; charset=utf-8"]],
  ["/dictation-recorder.mjs", ["dictation-recorder.mjs", "text/javascript; charset=utf-8"]],
  ["/style.css", ["style.css", "text/css; charset=utf-8"]],
  ["/code-penguin.png", ["256.png", "image/png"]],
  ["/provider-logos/brave.svg", ["brave.svg", "image/svg+xml"]],
  ["/provider-logos/github.svg", ["provider-logos/github.svg", "image/svg+xml"]],
  ["/provider-logos/googledrive.svg", ["provider-logos/googledrive.svg", "image/svg+xml"]],
  ["/provider-logos/postgresql.svg", ["provider-logos/postgresql.svg", "image/svg+xml"]],
  ["/provider-logos/linear.svg", ["provider-logos/linear.svg", "image/svg+xml"]],
  ["/provider-logos/notion.svg", ["provider-logos/notion.svg", "image/svg+xml"]],
  ["/provider-logos/sentry.svg", ["provider-logos/sentry.svg", "image/svg+xml"]],
  ["/provider-logos/googlechrome.svg", ["provider-logos/googlechrome.svg", "image/svg+xml"]],
  ["/provider-logos/filesystem.svg", ["provider-logos/filesystem.svg", "image/svg+xml"]],
  ["/provider-logos/playwright.svg", ["provider-logos/playwright.svg", "image/svg+xml"]],
  ["/provider-logos/slack.svg", ["provider-logos/slack.svg", "image/svg+xml"]],
  ["/provider-logos/memory.svg", ["provider-logos/memory.svg", "image/svg+xml"]],
  ["/provider-logos/sequential-thinking.svg", ["provider-logos/sequential-thinking.svg", "image/svg+xml"]],
  ["/provider-logos/higgsfield.svg", ["provider-logos/higgsfield.svg", "image/svg+xml"]],
  ["/provider-logos/elevenlabs.svg", ["provider-logos/elevenlabs.svg", "image/svg+xml"]],
  ["/provider-logos/figma.svg", ["provider-logos/figma.svg", "image/svg+xml"]],
  ["/provider-logos/cloudflare.svg", ["provider-logos/cloudflare.svg", "image/svg+xml"]],
  ["/provider-logos/vercel.svg", ["provider-logos/vercel.svg", "image/svg+xml"]],
  ["/provider-logos/firecrawl.svg", ["provider-logos/firecrawl.svg", "image/svg+xml"]],
  ["/provider-logos/exa.svg", ["provider-logos/exa.svg", "image/svg+xml"]],
  ["/provider-logos/tavily.svg", ["provider-logos/tavily.svg", "image/svg+xml"]],
  ["/provider-logos/context7.svg", ["provider-logos/context7.svg", "image/svg+xml"]],
  ["/provider-logos/stripe.svg", ["provider-logos/stripe.svg", "image/svg+xml"]],
  ["/provider-logos/posthog.svg", ["provider-logos/posthog.svg", "image/svg+xml"]],
  ["/provider-logos/supabase.svg", ["provider-logos/supabase.svg", "image/svg+xml"]],
  ["/provider-logos/neon.svg", ["provider-logos/neon.svg", "image/svg+xml"]],
  ["/provider-logos/huggingface.svg", ["provider-logos/huggingface.svg", "image/svg+xml"]],
  ["/provider-logos/atlassian.svg", ["provider-logos/atlassian.svg", "image/svg+xml"]],
  ["/plugin-logos/egm.svg", ["plugin-logos/egm.svg", "image/svg+xml"]],
  ["/plugin-logos/superpowers.svg", ["plugin-logos/superpowers.svg", "image/svg+xml"]],
  ["/plugin-logos/git-commit.svg", ["plugin-logos/git-commit.svg", "image/svg+xml"]],
  ["/plugin-logos/code-review.svg", ["plugin-logos/code-review.svg", "image/svg+xml"]],
  ["/plugin-logos/pr-review.svg", ["plugin-logos/pr-review.svg", "image/svg+xml"]],
  ["/plugin-logos/feature-dev.svg", ["plugin-logos/feature-dev.svg", "image/svg+xml"]],
  ["/plugin-logos/security.svg", ["plugin-logos/security.svg", "image/svg+xml"]],
  ["/plugin-logos/claude-security.svg", ["plugin-logos/claude-security.svg", "image/svg+xml"]],
  ["/plugin-logos/code-simplifier.svg", ["plugin-logos/code-simplifier.svg", "image/svg+xml"]],
  ["/plugin-logos/claude-md.svg", ["plugin-logos/claude-md.svg", "image/svg+xml"]],
  ["/plugin-logos/code-setup.svg", ["plugin-logos/code-setup.svg", "image/svg+xml"]],
  ["/plugin-logos/hookify.svg", ["plugin-logos/hookify.svg", "image/svg+xml"]],
  ["/plugin-logos/mcp-dev.svg", ["plugin-logos/mcp-dev.svg", "image/svg+xml"]],
  ["/plugin-logos/frontend-design.svg", ["plugin-logos/frontend-design.svg", "image/svg+xml"]],
  ["/plugin-logos/playground.svg", ["plugin-logos/playground.svg", "image/svg+xml"]],
  ["/plugin-logos/ralph-loop.svg", ["plugin-logos/ralph-loop.svg", "image/svg+xml"]],
  ["/plugin-logos/modernize.svg", ["plugin-logos/modernize.svg", "image/svg+xml"]],
  ["/plugin-logos/plugin-dev.svg", ["plugin-logos/plugin-dev.svg", "image/svg+xml"]],
  ["/plugin-logos/web-apps.svg", ["plugin-logos/web-apps.svg", "image/svg+xml"]],
  ["/plugin-logos/data-viz.svg", ["plugin-logos/data-viz.svg", "image/svg+xml"]],
  ["/plugin-logos/game-studio.svg", ["plugin-logos/game-studio.svg", "image/svg+xml"]],
  ["/plugin-logos/skill-creator.svg", ["plugin-logos/skill-creator.svg", "image/svg+xml"]],
  ["/plugin-logos/math-olympiad.svg", ["plugin-logos/math-olympiad.svg", "image/svg+xml"]],
  ["/plugin-logos/remotion.svg", ["plugin-logos/remotion.svg", "image/svg+xml"]],
  ["/plugin-logos/hyperframes.svg", ["plugin-logos/hyperframes.svg", "image/svg+xml"]],
  ["/plugin-logos/mobile-apps.svg", ["plugin-logos/mobile-apps.svg", "image/svg+xml"]],
  ["/plugin-logos/claude-plugin.svg", ["plugin-logos/claude-plugin.svg", "image/svg+xml"]],
  ["/geist.woff2", ["geist.woff2", "font/woff2"]],
  ["/geist-mono.woff2", ["geist-mono.woff2", "font/woff2"]],
]);

/** A running desktop server as its host controls it. */
export type DesktopServer = Awaited<ReturnType<typeof startDesktop>>;

export async function startDesktop(settings: DesktopOptions = {}) {
  const desktop = await createDesktopWindow(settings);
  const workbench = createWorkbench(desktop);
  const { token, runs, sidechats, stdioMcpProxies, dictation, terminals } = desktop;
  const { watchers, streams, preview, stopPreview, resolveFileAction } = workbench;
  const server = createServer(createRequestListener(desktop, workbench, createIntegrations(desktop), assets));
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => {
      server.off("error", reject);
      resolve();
    });
  });
  const address = server.address();
  if (!address || typeof address === "string") throw new Error("Cannot determine the desktop address.");
  const host = `127.0.0.1:${address.port}`;
  desktop.state.host = host;
  // End event streams (and their watchers) when the server is closed, so
  // close() is not held open by long-lived streams.
  const closeServer = server.close.bind(server);
  server.close = ((callback?: (error?: Error) => void) => {
    for (const stream of [...streams]) stream.end("shutdown");
    // Every run of the window stops; each writes its final events, denies open
    // approvals and releases its lease through its own cleanup.
    runs.abortAll();
    void watchers.closeAll("shutdown");
    void stopPreview();
    void sidechats.shutdown();
    void stdioMcpProxies.closeAll();
    void dictation.shutdown();
    return closeServer(callback);
  }) as typeof server.close;
  // Terminals end with the server, also when a test closes it without a shutdown.
  server.once("close", () => terminals.closeAll());
  let shuttingDown: Promise<{ runsStopped: boolean }> | undefined;
  /**
   * Stop everything this window started before the app quits: abort every run
   * and wait (bounded) for its cleanup, which ends host commands and MCP
   * servers, then stop proxied stdio MCP servers, side chats and the preview,
   * and close the HTTP server. Idempotent; never rejects.
   */
  const shutdown = (timeoutMs = 10_000) => shuttingDown ??= (async () => {
    for (const stream of [...streams]) stream.end("shutdown");
    terminals.closeAll();
    const bounded = <T>(work: Promise<T>, fallback: T) => Promise.race([work.catch(() => fallback),
      new Promise<T>((resolve) => { setTimeout(() => resolve(fallback), timeoutMs).unref?.(); })]);
    const [runsStopped] = await Promise.all([
      runs.stopAll(timeoutMs),
      bounded(stdioMcpProxies.closeAll(), undefined),
      bounded(Promise.resolve().then(() => sidechats.shutdown()), undefined),
      bounded(stopPreview(), undefined),
      bounded(dictation.shutdown(), undefined),
      bounded(watchers.closeAll("shutdown"), undefined),
    ]);
    server.closeAllConnections();
    await new Promise<void>((resolve) => { server.close(() => resolve()); });
    return { runsStopped };
  })();
  return {
    url: `http://${host}/#${token}`, server,
    /** Main-process only: stop every run and child process before quitting (see shutdown above). */
    shutdown,
    /** Main-process only: the window's active runs, for example to confirm quitting. */
    runs: {
      list: () => runs.list(),
      /** Open approvals of every run, oldest first (redacted), for tray counts and focus targets. */
      pendingApprovals: () => runs.pendingApprovals(),
      /** Ask every run to stop; each ends through its own cleanup. Returns how many were asked. */
      stopAll: () => { const count = runs.size; runs.abortAll(); return count; },
      /** Ask only the listed runs to stop (for example those a confirmation named). Returns how many were asked. */
      stop: (ids: Iterable<unknown>) => runs.abortRuns(ids),
    },
    /** Main-process only: validated real paths for reveal/open. Never exposed over HTTP. */
    workbench: { resolveFileAction, previewOrigin: () => preview.status().origin },
  };
}
