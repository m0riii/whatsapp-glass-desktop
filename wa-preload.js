// WhatsApp Glass Desktop — v1.0.15
// Sandboxed preload for the WhatsApp Web BrowserView (contextIsolation + sandbox,
// no Node APIs exposed to the page).
//
// It exposes a tiny write-only bridge (window.__wgNotifyBridge) for one-way
// notification data, then patches `window.Notification` (and
// ServiceWorkerRegistration.showNotification) inside the page's MAIN world via
// webFrame.executeJavaScript, which bypasses WhatsApp's CSP.
//
// When WhatsApp Web creates `new Notification(senderName, { body, icon, tag })`
// the wrapper:
//   • captures the exact sender name, message preview, avatar and tag,
//   • forwards them to main.js (`wa:notify` / `wa:notify-icon`) which paints the
//     top-right Liquid Glass banner,
//   • never creates a second native Windows toast,
//   • still answers Notification.permission === "granted" and
//     Notification.requestPermission() → "granted" so WhatsApp keeps sending,
//   • returns a harmless mock instance (.close(), .onclick, addEventListener…)
//     so WhatsApp Web never throws.
const { contextBridge, ipcRenderer, webFrame } = require("electron");

contextBridge.exposeInMainWorld("__wgNotifyBridge", {
  send: (payload) => {
    try {
      if (!payload || typeof payload !== "object") return;
      ipcRenderer.send("wa:notify", {
        id: String(payload.id || ""),
        title: String(payload.title || "").slice(0, 200),
        body: String(payload.body || "").slice(0, 600),
        icon: String(payload.icon || "").slice(0, 4096),
        tag: String(payload.tag || "").slice(0, 200)
      });
    } catch (e) {}
  },
  sendIcon: (payload) => {
    try {
      if (!payload || typeof payload !== "object") return;
      const icon = String(payload.icon || "");
      if (!/^data:image\//i.test(icon) || icon.length > 200000) return;
      ipcRenderer.send("wa:notify-icon", {
        id: String(payload.id || ""),
        icon
      });
    } catch (e) {}
  }
});

// Runs in the page's MAIN world (window === the page window).
const PATCH_SOURCE = `(() => {
  if (window.__wgNotifyPatched) return;
  const bridge = window.__wgNotifyBridge;
  if (!bridge || typeof bridge.send !== "function") return;
  window.__wgNotifyPatched = true;

  const NativeNotification = window.Notification;
  let seq = 0;

  async function resolveIcon(src) {
    try {
      if (!src) return "";
      if (/^data:image\\//i.test(src)) {
        return src.length <= 200000 ? src : "";
      }
      if (!/^(https?:|blob:)/i.test(src)) return "";
      const ctrl = typeof AbortController === "function" ? new AbortController() : null;
      const timer = setTimeout(() => {
        try { ctrl && ctrl.abort(); } catch (e) {}
      }, 1400);
      let res;
      try {
        res = await fetch(src, {
          credentials: "include",
          signal: ctrl ? ctrl.signal : undefined
        });
      } finally {
        clearTimeout(timer);
      }
      if (!res || !res.ok) return "";
      const blob = await res.blob();
      if (!blob || !/^image\\//.test(blob.type || "") || blob.size > 180000) return "";
      return await new Promise((resolve) => {
        try {
          const fr = new FileReader();
          fr.onload = () => resolve(typeof fr.result === "string" ? fr.result : "");
          fr.onerror = () => resolve("");
          fr.readAsDataURL(blob);
        } catch (e) {
          resolve("");
        }
      });
    } catch (e) {
      return "";
    }
  }

  function forward(title, options, extraTag) {
    const opts = options && typeof options === "object" ? options : {};
    const icon = opts.icon == null ? "" : String(opts.icon);
    const id = "wg" + Date.now().toString(36) + "_" + (++seq);
    try {
      bridge.send({
        id,
        title: String(title == null ? "" : title),
        body: opts.body == null ? "" : String(opts.body),
        icon: /^data:image\\//i.test(icon) ? icon : "",
        tag: String(opts.tag || extraTag || "")
      });
    } catch (e) {}
    if (icon && !/^data:image\\//i.test(icon)) {
      resolveIcon(icon).then((data) => {
        if (!data) return;
        try { bridge.sendIcon({ id, icon: data }); } catch (e) {}
      });
    }
    return id;
  }

  function emit(target, type, prop) {
    try {
      const ev = typeof Event === "function" ? new Event(type) : { type };
      target.dispatchEvent(ev);
      if (typeof target[prop] === "function") target[prop](ev);
    } catch (e) {}
  }

  class WgNotification extends EventTarget {
    constructor(title, options) {
      super();
      const opts = options && typeof options === "object" ? options : {};
      this.title = String(title == null ? "" : title);
      this.body = opts.body == null ? "" : String(opts.body);
      this.icon = opts.icon == null ? "" : String(opts.icon);
      this.tag = opts.tag == null ? "" : String(opts.tag);
      this.silent = Boolean(opts.silent);
      this.requireInteraction = Boolean(opts.requireInteraction);
      this.dir = opts.dir || "auto";
      this.lang = opts.lang || "";
      this.data = opts.data == null ? null : opts.data;
      this.timestamp = Date.now();
      this.onclick = null;
      this.onclose = null;
      this.onerror = null;
      this.onshow = null;
      this._closed = false;
      this._id = forward(this.title, opts);
      setTimeout(() => {
        if (!this._closed) emit(this, "show", "onshow");
      }, 0);
    }
    close() {
      if (this._closed) return;
      this._closed = true;
      emit(this, "close", "onclose");
    }
  }

  try {
    Object.defineProperty(WgNotification, "permission", {
      get: () => "granted",
      configurable: true
    });
    Object.defineProperty(WgNotification, "maxActions", {
      get: () => 2,
      configurable: true
    });
    WgNotification.requestPermission = function (cb) {
      try {
        if (typeof cb === "function") cb("granted");
      } catch (e) {}
      return Promise.resolve("granted");
    };
  } catch (e) {}
  try { WgNotification.__native = NativeNotification; } catch (e) {}

  try {
    Object.defineProperty(window, "Notification", {
      value: WgNotification,
      configurable: true,
      enumerable: false,
      writable: true
    });
  } catch (e) {
    try { window.Notification = WgNotification; } catch (e2) {}
  }

  // Some WhatsApp builds route notifications through the service worker
  // registration while the page is alive — forward those too.
  try {
    const SWR = window.ServiceWorkerRegistration;
    if (SWR && SWR.prototype && typeof SWR.prototype.showNotification === "function" && !SWR.prototype.__wgPatched) {
      SWR.prototype.showNotification = function (title, options) {
        try { forward(title, options); } catch (e) {}
        return Promise.resolve();
      };
      SWR.prototype.__wgPatched = true;
    }
  } catch (e) {}
})();`;

function installNotifyPatch() {
  try {
    if (
      typeof webFrame !== "undefined" &&
      webFrame &&
      typeof webFrame.executeJavaScript === "function"
    ) {
      const p = webFrame.executeJavaScript(PATCH_SOURCE, true);
      if (p && typeof p.catch === "function") p.catch(() => {});
    }
  } catch (e) {}
}

installNotifyPatch();

// WhatsApp Web is an SPA and could re-create globals during boot — re-assert
// the wrapper once the document exists and whenever main.js asks (did-finish-load
// / in-page navigation). The patch itself is idempotent.
try {
  window.addEventListener("DOMContentLoaded", installNotifyPatch);
  window.addEventListener("load", installNotifyPatch);
  ipcRenderer.on("wa:reinject-notify", () => installNotifyPatch());
} catch (e) {}
