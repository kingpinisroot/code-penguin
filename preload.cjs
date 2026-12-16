const { contextBridge, ipcRenderer } = require("electron");
// Only the four numeric fields cross to the main process. Pass a plain object:
// a DOMRect reaches this isolated world without its fields.
const plainBounds = (bounds) => bounds === undefined ? undefined
  : { x: bounds?.x, y: bounds?.y, width: bounds?.width, height: bounds?.height };
const fileRequest = (request) => ({
  projectId: typeof request?.projectId === "string" ? request.projectId : "",
  path: typeof request?.path === "string" ? request.path : "",
});
contextBridge.exposeInMainWorld("penguinDesktop", {
  chooseWorkspace: () => ipcRenderer.invoke("choose-workspace"),
  chooseSources: (kind, multiple, defaultPath) => ipcRenderer.invoke("choose-sources", kind, multiple, defaultPath),
  openWorkspace: (workspace) => ipcRenderer.invoke("open-workspace", workspace),
  copyCode: (text) => ipcRenderer.invoke("copy-code", text),
  showContextMenu: (options) => ipcRenderer.invoke("show-context-menu", options),
  onContextMenuAction: (callback) => ipcRenderer.on("context-menu-action", (_event, actionId) => callback(actionId)),
  // A click on an OS notification (approval needed, run finished or failed):
  // { kind, runId, sessionId, projectId }. Returns an unsubscribe function.
  onFocusRun: (callback) => {
    const listener = (_event, target) => callback({
      kind: typeof target?.kind === "string" ? target.kind : "",
      runId: typeof target?.runId === "string" ? target.runId : "",
      sessionId: typeof target?.sessionId === "string" ? target.sessionId : null,
      projectId: typeof target?.projectId === "string" ? target.projectId : null,
    });
    ipcRenderer.on("desktop:focus-run", listener);
    return () => ipcRenderer.removeListener("desktop:focus-run", listener);
  },
  // Workbench file actions (src/desktop/WORKBENCH_CONTRACT.md). Only a
  // project ID and a workspace-relative path cross to the main process.
  workbench: {
    revealFile: (request) => ipcRenderer.invoke("workbench:reveal-file", fileRequest(request)),
    openFile: (request) => ipcRenderer.invoke("workbench:open-file", fileRequest(request)),
  },
  // Workbench browser (src/desktop/WORKBENCH_CONTRACT.md). Bounds are CSS
  // pixels relative to the renderer viewport, as getBoundingClientRect() reports.
  browser: {
    show: (bounds) => ipcRenderer.invoke("workbench-browser:show", plainBounds(bounds)),
    hide: () => ipcRenderer.invoke("workbench-browser:hide"),
    setBounds: (bounds) => ipcRenderer.invoke("workbench-browser:set-bounds", plainBounds(bounds)),
    navigate: (url) => ipcRenderer.invoke("workbench-browser:navigate", typeof url === "string" ? url : ""),
    back: () => ipcRenderer.invoke("workbench-browser:back"),
    forward: () => ipcRenderer.invoke("workbench-browser:forward"),
    reload: () => ipcRenderer.invoke("workbench-browser:reload"),
    getState: () => ipcRenderer.invoke("workbench-browser:get-state"),
    select: (slotId) => ipcRenderer.invoke("workbench-browser:select", typeof slotId === "string" ? slotId : ""),
    closeSlot: (slotId) => ipcRenderer.invoke("workbench-browser:close-slot", typeof slotId === "string" ? slotId : ""),
    onState: (callback) => {
      const listener = (_event, state) => callback(state);
      ipcRenderer.on("workbench-browser:state", listener);
      return () => ipcRenderer.removeListener("workbench-browser:state", listener);
    },
  },
});
