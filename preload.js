const { contextBridge, ipcRenderer } = require("electron");

contextBridge.exposeInMainWorld("waGlass", {
  getState: () => ipcRenderer.invoke("app:getState"),
  minimize: () => ipcRenderer.send("win:minimize"),
  maximize: () => ipcRenderer.send("win:maximize"),
  close: () => ipcRenderer.send("win:close"),
  toggleTheme: () => ipcRenderer.invoke("theme:toggle"),
  // v1.0.15 — real Always on Top pin (replaces decorative HD Send toggle)
  toggleAlwaysOnTop: () => ipcRenderer.invoke("window:toggleAlwaysOnTop"),
  switchAccount: (id) => ipcRenderer.invoke("account:switch", id),
  addAccount: (name) => ipcRenderer.invoke("account:add", name),
  reloadAccount: () => ipcRenderer.invoke("account:reload"),
  getCacheSize: () => ipcRenderer.invoke("cache:size"),
  clearCache: () => ipcRenderer.invoke("cache:clear"),
  toggleMute: () => ipcRenderer.invoke("audio:toggleMute"),
  getAudioState: () => ipcRenderer.invoke("audio:state"),
  setPin: (pin) => ipcRenderer.invoke("pin:set", pin),
  lock: () => ipcRenderer.invoke("pin:lock"),
  unlock: (pin) => ipcRenderer.invoke("pin:unlock", pin),
  // v1.0.13 — collapsible sidebar (228px ↔ 64px), real connection status,
  // and OCR-by-Mori-style in-app auto-updater.
  toggleSidebar: () => ipcRenderer.invoke("sidebar:toggle"),
  getConnection: () => ipcRenderer.invoke("connection:get"),
  installUpdate: () => ipcRenderer.invoke("update:install"),
  dismissUpdate: () => ipcRenderer.invoke("update:dismiss"),
  openReleasePage: () => ipcRenderer.invoke("update:openRelease"),
  onConfig: (cb) => ipcRenderer.on("state:config", (_e, cfg) => cb(cfg)),
  onUnread: (cb) => ipcRenderer.on("state:unread", (_e, data) => cb(data)),
  onLock: (cb) => ipcRenderer.on("state:lock", (_e, locked) => cb(locked)),
  onConnection: (cb) => ipcRenderer.on("state:connection", (_e, data) => cb(data)),
  onUpdate: (cb) => ipcRenderer.on("state:update", (_e, data) => cb(data))
});
