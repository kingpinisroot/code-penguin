const { contextBridge, ipcRenderer } = require("electron");
// Only the four numeric fields cross to the main process. Pass a plain object:
// a DOMRect reaches this isolated world without its fields.
const plainBounds = (bounds) => bounds === undefined ? undefined
  : { x: bounds?.x, y: bounds?.y, width: bounds?.width, height: bounds?.height };
contextBridge.exposeInMainWorld("penguinDesktop", {
  chooseWorkspace: () => ipcRenderer.invoke("choose-workspace"),
  chooseSources: (kind, multiple, defaultPath) => ipcRenderer.invoke("choose-sources", kind, multiple, defaultPath),
  openWorkspace: (workspace) => ipcRenderer.invoke("open-workspace", workspace),
  copyCode: (text) => ipcRenderer.invoke("copy-code", text),
  showContextMenu: (options) => ipcRenderer.invoke("show-context-menu", options),
  onContextMenuAction: (callback) => ipcRenderer.on("context-menu-action", (_event, actionId) => callback(actionId)),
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
    onState: (callback) => {
      const listener = (_event, state) => callback(state);
      ipcRenderer.on("workbench-browser:state", listener);
      return () => ipcRenderer.removeListener("workbench-browser:state", listener);
    },
  },
});
