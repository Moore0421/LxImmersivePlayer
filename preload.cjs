const { contextBridge, ipcRenderer } = require("electron");

contextBridge.exposeInMainWorld("desktopLauncher", {
  openExternal: (url) => ipcRenderer.invoke("open-external", url)
});

contextBridge.exposeInMainWorld("desktopApp", {
  version: () => ipcRenderer.invoke("app:version"),
  checkUpdate: () => ipcRenderer.invoke("app:check-update")
});

contextBridge.exposeInMainWorld("desktopWindow", {
  minimize: () => ipcRenderer.send("win-minimize"),
  toggleMaximize: () => ipcRenderer.invoke("win-toggle-maximize"),
  getState: () => ipcRenderer.invoke("win-get-state"),
  setMiniMode: (enabled, size) => ipcRenderer.invoke("win-set-mini", enabled, size),
  setAlwaysOnTop: (enabled) => ipcRenderer.invoke("win-set-always-on-top", enabled),
  close: () => ipcRenderer.send("win-close"),
  onMaximized: (callback) => {
    const listener = (_event, value) => callback(!!value);
    ipcRenderer.on("win-maximized", listener);
    return () => ipcRenderer.removeListener("win-maximized", listener);
  },
  onMiniMode: (callback) => {
    const listener = (_event, value) => callback(!!value);
    ipcRenderer.on("win-mini-mode", listener);
    return () => ipcRenderer.removeListener("win-mini-mode", listener);
  }
});

contextBridge.exposeInMainWorld("desktopTray", {
  update: (status) => ipcRenderer.send("tray:status", status),
  onAction: (callback) => {
    const listener = (_event, action) => callback(String(action || ""));
    ipcRenderer.on("tray:action", listener);
    return () => ipcRenderer.removeListener("tray:action", listener);
  }
});

contextBridge.exposeInMainWorld("desktopLyrics", {
  setEnabled: (enabled) => ipcRenderer.invoke("desktop-lyrics:set-enabled", enabled),
  setLock: (locked) => ipcRenderer.invoke("desktop-lyrics:set-lock", locked),
  update: (payload) => ipcRenderer.send("desktop-lyrics:update", payload),
  onLockChanged: (callback) => {
    const listener = (_event, locked) => callback(!!locked);
    ipcRenderer.on("desktop-lyrics:lock-changed", listener);
    return () => ipcRenderer.removeListener("desktop-lyrics:lock-changed", listener);
  }
});

contextBridge.exposeInMainWorld("desktopExtensions", {
  list: () => ipcRenderer.invoke("extensions:list"),
  sources: () => ipcRenderer.invoke("extensions:sources"),
  search: (params) => ipcRenderer.invoke("extensions:search", params),
  resource: (action, params) => ipcRenderer.invoke("extensions:resource", action, params),
  setEnabled: (id, enabled) => ipcRenderer.invoke("extensions:set-enabled", id, enabled),
  import: () => ipcRenderer.invoke("extensions:import"),
  installStore: (id) => ipcRenderer.invoke("extensions:install-store", id),
  installSample: () => ipcRenderer.invoke("extensions:install-sample"),
  storeList: () => ipcRenderer.invoke("extensions:store-list"),
  openFolder: () => ipcRenderer.invoke("extensions:open-folder")
});

contextBridge.exposeInMainWorld("desktopSources", {
  list: () => ipcRenderer.invoke("sources:list"),
  import: () => ipcRenderer.invoke("sources:import"),
  setEnabled: (id, enabled) => ipcRenderer.invoke("sources:set-enabled", id, enabled),
  remove: (id) => ipcRenderer.invoke("sources:remove", id),
  resolve: (params) => ipcRenderer.invoke("sources:resolve", params),
  openFolder: () => ipcRenderer.invoke("sources:open-folder")
});

contextBridge.exposeInMainWorld("desktopBackground", {
  get: () => ipcRenderer.invoke("background:get"),
  pick: () => ipcRenderer.invoke("background:pick"),
  remove: () => ipcRenderer.invoke("background:remove")
});
