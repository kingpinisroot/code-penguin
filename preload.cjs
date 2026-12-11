const { contextBridge, ipcRenderer } = require("electron");
contextBridge.exposeInMainWorld("penguinDesktop", {
  chooseWorkspace: () => ipcRenderer.invoke("choose-workspace"),
  chooseSources: (kind, multiple, defaultPath) => ipcRenderer.invoke("choose-sources", kind, multiple, defaultPath),
  openWorkspace: (workspace) => ipcRenderer.invoke("open-workspace", workspace),
  copyCode: (text) => ipcRenderer.invoke("copy-code", text),
  showContextMenu: (options) => ipcRenderer.invoke("show-context-menu", options),
  onContextMenuAction: (callback) => ipcRenderer.on("context-menu-action", (_event, actionId) => callback(actionId)),
});
