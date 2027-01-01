// WhatsApp Glass Desktop — v1.0.15
// Tiny preload for the floating Liquid Glass notification banner
// (shell/notify.html). Exposes only what the banner needs.
const { contextBridge, ipcRenderer } = require("electron");

contextBridge.exposeInMainWorld("waNotify", {
  click: () => ipcRenderer.send("notify:click"),
  dismiss: () => ipcRenderer.send("notify:dismiss"),
  onShow: (cb) => ipcRenderer.on("notify:show", (_e, data) => cb(data)),
  onHide: (cb) => ipcRenderer.on("notify:hide", () => cb()),
  onIcon: (cb) => ipcRenderer.on("notify:icon", (_e, data) => cb(data)),
  onConfig: (cb) => ipcRenderer.on("notify:config", (_e, data) => cb(data))
});
