const { contextBridge, ipcRenderer } = require("electron");

contextBridge.exposeInMainWorld("desktopLyrics", {
  onRender: (callback) => {
    const listener = (_event, payload) => callback(payload);
    ipcRenderer.on("desktop-lyrics:render", listener);
    return () => ipcRenderer.removeListener("desktop-lyrics:render", listener);
  },
  lock: () => ipcRenderer.send("desktop-lyrics:lock"),
  onLockChanged: (callback) => {
    const listener = (_event, locked) => callback(!!locked);
    ipcRenderer.on("desktop-lyrics:locked", listener);
    return () => ipcRenderer.removeListener("desktop-lyrics:locked", listener);
  }
});
