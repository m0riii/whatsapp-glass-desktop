const { contextBridge, ipcRenderer } = require("electron");

contextBridge.exposeInMainWorld("waGlass", {
  getState: () => ipcRenderer.invoke("app:getState"),
  minimize: () => ipcRenderer.send("win:minimize"),
  maximize: () => ipcRenderer.send("win:maximize"),
  close: () => ipcRenderer.send("win:close"),
  toggleTheme: () => ipcRenderer.invoke("theme:toggle"),
  toggleHD: () => ipcRenderer.invoke("hd:toggle"),
  switchAccount: (id) => ipcRenderer.invoke("account:switch", id),
  addAccount: (name) => ipcRenderer.invoke("account:add", name),
  reloadAccount: () => ipcRenderer.invoke("account:reload"),
  setPin: (pin) => ipcRenderer.invoke("pin:set", pin),
  lock: () => ipcRenderer.invoke("pin:lock"),
  unlock: (pin) => ipcRenderer.invoke("pin:unlock", pin),
  onConfig: (cb) => ipcRenderer.on("state:config", (_e, cfg) => cb(cfg)),
  onUnread: (cb) => ipcRenderer.on("state:unread", (_e, data) => cb(data)),
  onLock: (cb) => ipcRenderer.on("state:lock", (_e, locked) => cb(locked))
});
