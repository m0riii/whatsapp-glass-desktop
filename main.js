const {
  app,
  BrowserWindow,
  BrowserView,
  Tray,
  Menu,
  ipcMain,
  nativeImage,
  shell,
  session,
  screen,
  nativeTheme
} = require("electron");
const path = require("path");
const fs = require("fs");
const https = require("https");

const WA_URL = "https://web.whatsapp.com/";

// v1.0.15 — Windows taskbar / notification identity. Without this Windows shows
// the ugly "electron.app.WhatsApp Glass" name everywhere (tray, toasts, AUMID).
const APP_USER_MODEL_ID = "com.mori.whatsappglass";
try {
  if (app && typeof app.setAppUserModelId === "function") {
    app.setAppUserModelId(APP_USER_MODEL_ID);
  }
} catch (e) {}

// v1.0.13 — official release feed for the in-app updater (electron-updater)
const RELEASES_REPO = "m0riii/whatsapp-glass-desktop";
const RELEASE_PAGE_URL = `https://github.com/${RELEASES_REPO}/releases/latest`;

// v1.0.14 — SVG paint servers for the two-tone read receipts (✓✓).
// WhatsApp renders [data-icon="msg-dblcheck-ack"] as ONE combined <path>, so a
// plain fill cannot split the two ticks. These gradients are injected once per
// page and referenced from the theme CSS via fill: url(#id).
//
// v1.0.13 ROOT CAUSE: the old gradient used objectBoundingBox coordinates
// (0.2361,0.3080 → 1.1670,1.4464) whose projection never reached the 0.509
// switch across the real 16×15 glyph — Chromium painted the whole path at the
// first stop (solid fallback colour), so BOTH ticks stayed one colour.
// v1.0.14 fixes it with userSpaceOnUse coordinates in the icon's own 16×15
// viewBox space: axis along n=(1,1)/√2 (perpendicular to the tick strokes),
// from s=6.2 → s=14.6 through (s/√2, s/√2). Measured on the real combined
// path, the gap between tick 1 and tick 2 is s≈11.47→11.88, so the colour
// switch sits at offset 0.645→0.665 (s≈11.7) — exactly in the empty gap.
//
// The host <svg id="wg-tick-defs"> is a 0x0 rendered element (NEVER
// display:none — Chromium ignores paint servers inside a display:none SVG).
// Colours (approved by Mori): light = vivid orange #ea580c + vivid green
// #16a34a; dark = bright orange #fb923c + bright lime-green #86efac.
const TICK_GRADIENT_DEFS_VERSION = "1014";
const TICK_GRADIENT_DEFS =
  "<defs>" +
  '<linearGradient id="wg-tick-grad-light" gradientUnits="userSpaceOnUse" x1="4.384" y1="4.384" x2="10.324" y2="10.324">' +
  '<stop offset="0" stop-color="#ea580c"/><stop offset="0.645" stop-color="#ea580c"/><stop offset="0.665" stop-color="#16a34a"/><stop offset="1" stop-color="#16a34a"/>' +
  "</linearGradient>" +
  '<linearGradient id="wg-tick-grad-dark" gradientUnits="userSpaceOnUse" x1="4.384" y1="4.384" x2="10.324" y2="10.324">' +
  '<stop offset="0" stop-color="#fb923c"/><stop offset="0.645" stop-color="#fb923c"/><stop offset="0.665" stop-color="#86efac"/><stop offset="1" stop-color="#86efac"/>' +
  "</linearGradient>" +
  "</defs>";

// v1.0.12 — build the Chrome UA from the Chromium that actually ships with the
// bundled Electron, so the UA string and Client Hints (Sec-CH-UA) always agree
// instead of a hardcoded version that goes stale on every Electron bump.
const CHROME_MAJOR =
  String((process.versions && process.versions.chrome) || "130.0.0.0").split(".")[0] ||
  "130";
const CHROME_UA = `Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/${CHROME_MAJOR}.0.0.0 Safari/537.36`;

// v1.0.12 — single source of truth for the permissions WhatsApp Web is allowed
// to use. "persistent-storage" (Blink DURABLE_STORAGE) was missing before, so
// storage-bucket persistence requests were denied by this app and WhatsApp Web
// logged: [storage] storage bucket persistence denied (aquire-persistent-storage-denied)
const ALLOWED_PERMISSIONS = new Set([
  "notifications",
  "media",
  "audioCapture",
  "videoCapture",
  "clipboard-read",
  "clipboard-sanitized-write",
  "fullscreen",
  "persistent-storage",
  "storage-access"
]);

function isWhatsAppOrigin(value) {
  if (!value) return false;
  try {
    const u = new URL(String(value));
    return (
      u.protocol === "https:" &&
      (u.hostname === "web.whatsapp.com" || u.hostname.endsWith(".whatsapp.com"))
    );
  } catch (e) {
    return false;
  }
}

// v1.0.12 — allow an allowlisted permission only for WhatsApp's own pages.
// Chromium sometimes runs internal permission checks (storage-persistence,
// notifications, ...) with no origin at all or with a null webContents; those
// belong to this WhatsApp-only session and must stay allowed.
function isTrustedPermissionSource(webContents, origins) {
  const explicit = (origins || []).filter(
    (o) => typeof o === "string" && o.trim().length > 0
  );
  if (explicit.length === 0) return true;
  if (explicit.some((o) => isWhatsAppOrigin(o))) return true;
  try {
    if (webContents && !webContents.isDestroyed() && isWhatsAppOrigin(webContents.getURL())) {
      return true;
    }
  } catch (e) {}
  return false;
}

const RAIL_WIDTH = 228; // expanded glass rail
const RAIL_WIDTH_COMPACT = 64; // v1.0.13 — collapsed icon-only rail
const TOPBAR_HEIGHT = 44;

const DEFAULT_CONFIG = {
  theme: "light", // "light" = Sky-Blue CleanMyMac | "dark" = Emerald Glass
  alwaysOnTop: false, // v1.0.15 — real «روی همه پنجره‌ها» pin toggle (replaces decorative HD Send)
  audioMuted: false,
  pinHash: "", // empty = disabled
  minimizeToTray: true,
  accounts: [
    { id: "acc1", name: "شخصی", partition: "persist:wa_acc1" },
    { id: "acc2", name: "شرکت", partition: "persist:wa_acc2" }
  ],
  activeAccountId: "acc1",
  sidebarCollapsed: true // v1.0.14 — 228px ↔ 64px collapsible rail (starts compact; saved config.json overrides)
};

let mainWindow = null;
let tray = null;
let isQuitting = false;
let isLocked = false;
let views = new Map();
const themeQueues = new Map(); // per-account serialization queue for theme injection
let unreadByAcc = new Map();
let config = { ...DEFAULT_CONFIG };

// v1.0.13 — live connection status per account view ("connecting" | "connected" | "offline")
const connectionByAcc = new Map();
let connectionProbeTimer = null;

// v1.0.13 — in-app auto-updater state pushed to the shell via state:update
let updater = null;
let updateState = {
  status: "idle", // idle | checking | available | downloading | downloaded | error | portable | portable-available
  version: "",
  percent: 0,
  dismissed: false,
  portable: false
};

function getRailWidth() {
  return config && config.sidebarCollapsed ? RAIL_WIDTH_COMPACT : RAIL_WIDTH;
}

function getConfigPath() {
  return path.join(app.getPath("userData"), "config.json");
}

function loadConfig() {
  try {
    const p = getConfigPath();
    if (fs.existsSync(p)) {
      const parsed = JSON.parse(fs.readFileSync(p, "utf8"));
      config = { ...DEFAULT_CONFIG, ...parsed };
      if (!Array.isArray(config.accounts) || config.accounts.length === 0) {
        config.accounts = [...DEFAULT_CONFIG.accounts];
      }
    }
  } catch (e) {
    config = { ...DEFAULT_CONFIG };
  }
}

function saveConfig() {
  try {
    fs.writeFileSync(getConfigPath(), JSON.stringify(config, null, 2), "utf8");
  } catch (e) {}
}

function readThemeCSS(themeName) {
  const file =
    themeName === "dark" ? "whatsapp-dark-emerald.css" : "whatsapp-light-blue.css";
  try {
    return fs.readFileSync(path.join(__dirname, "themes", file), "utf8");
  } catch (e) {
    return "";
  }
}

function buildFontFaceCSS() {
  const fontUrl = (name) => {
    const p = path.join(__dirname, "assets", "fonts", name);
    if (!fs.existsSync(p)) return "";
    const b64 = fs.readFileSync(p).toString("base64");
    return `data:font/ttf;base64,${b64}`;
  };
  const r = fontUrl("Vazirmatn-Regular.ttf");
  const b = fontUrl("Vazirmatn-Bold.ttf");
  if (!r) return "";
  return `
    @font-face {
      font-family: "VazirmatnGlass";
      src: url("${r}") format("truetype");
      font-weight: 400 500;
      font-style: normal;
      font-display: swap;
    }
    ${b ? `@font-face {
      font-family: "VazirmatnGlass";
      src: url("${b}") format("truetype");
      font-weight: 600 900;
      font-style: normal;
      font-display: swap;
    }` : ""}
  `;
}

let cachedFontCSS = null;

function getThemeMode() {
  return config.theme === "dark" ? "dark" : "light";
}

function buildThemeCSS(mode) {
  if (cachedFontCSS === null) cachedFontCSS = buildFontFaceCSS();
  const themeCSS = readThemeCSS(mode);
  // v1.0.15 — the decorative HD highlight CSS is gone: the HD Send button was
  // replaced by the real Always on Top pin toggle. Any legacy config.hdMode
  // value is simply ignored.
  return `${cachedFontCSS}\n${themeCSS}`;
}

/**
 * Deterministic theme injection: a single <style id="wg-theme-style"> tag is
 * created (or reused) as the LAST stylesheet of the document and its
 * textContent is atomically overwritten with the full CSS for the active mode.
 * Because only one tag ever exists, dark and light CSS can never coexist or
 * bleed into each other. Calls are serialized per account so concurrent
 * dom-ready / did-finish-load / timer / toggle events cannot interleave.
 */
function injectThemeIntoView(accId) {
  const prev = themeQueues.get(accId) || Promise.resolve();
  const run = async () => {
    const view = views.get(accId);
    if (!view || view.webContents.isDestroyed()) return;
    try {
      const mode = getThemeMode();
      // Keep Electron / Chromium in sync on startup and on every toggle
      nativeTheme.themeSource = mode;
      const fullCSS = buildThemeCSS(mode);
      await view.webContents.executeJavaScript(
        `(() => {
          const mode = ${JSON.stringify(mode)};
          const css = ${JSON.stringify(fullCSS)};
          const root = document.documentElement;
          if (!root) return;
          try {
            root.setAttribute("data-wg-theme", mode);
            root.setAttribute("data-theme", mode);
            root.style.colorScheme = mode;
            if (mode === "dark") root.classList.add("dark");
            else root.classList.remove("dark");
          } catch (e) {}
          try {
            if (document.body) {
              document.body.setAttribute("data-wg-theme", mode);
              if (mode === "dark") document.body.classList.add("dark");
              else document.body.classList.remove("dark");
            }
          } catch (e) {}
          try {
            localStorage.setItem("theme", JSON.stringify(mode));
          } catch (e) {}
          try {
            // Defensive: drop duplicate theme tags left by any older build
            const dupes = document.querySelectorAll("style#wg-theme-style");
            for (let i = 1; i < dupes.length; i++) dupes[i].remove();
            let styleEl = document.getElementById("wg-theme-style");
            if (!styleEl) {
              styleEl = document.createElement("style");
              styleEl.id = "wg-theme-style";
            }
            const host = document.head || document.documentElement;
            if (styleEl.parentNode !== host || host.lastElementChild !== styleEl) {
              host.appendChild(styleEl);
            }
            if (styleEl.textContent !== css) styleEl.textContent = css;
          } catch (e) {}
          // v1.0.14 — paint servers for the two-tone read receipts (single-path svg)
          const tickVer = ${JSON.stringify(TICK_GRADIENT_DEFS_VERSION)};
          const tickDefs = ${JSON.stringify(TICK_GRADIENT_DEFS)};
          const ensureTickDefs = () => {
            try {
              let defs = document.getElementById("wg-tick-defs");
              if (!defs) {
                defs = document.createElementNS("http://www.w3.org/2000/svg", "svg");
                defs.id = "wg-tick-defs";
                defs.setAttribute("width", "0");
                defs.setAttribute("height", "0");
                defs.setAttribute("aria-hidden", "true");
                defs.setAttribute("focusable", "false");
                defs.style.position = "absolute";
                defs.style.top = "-9999px";
                defs.style.left = "-9999px";
                defs.style.width = "0";
                defs.style.height = "0";
                defs.style.overflow = "hidden";
                defs.style.pointerEvents = "none";
                (document.body || document.documentElement).appendChild(defs);
              }
              if (defs.getAttribute("data-wg-ver") !== tickVer) {
                defs.innerHTML = tickDefs;
                defs.setAttribute("data-wg-ver", tickVer);
              }
            } catch (e) {}
          };
          // v1.0.14 — keep our stylesheet as the LAST child of <head> (so no
          // WhatsApp style appended later can win an equal-specificity tie)
          // and keep the tick paint-server SVG alive. Zero-overhead guarded
          // observer: one rAF-throttled pass per mutation burst; re-appending
          // our own <style> cannot loop because the next pass is a no-op.
          const ensureHeadOrder = () => {
            try {
              const st = document.getElementById("wg-theme-style");
              const host = document.head || document.documentElement;
              if (st && host && host.lastElementChild !== st) host.appendChild(st);
              ensureTickDefs();
            } catch (e) {}
          };
          ensureHeadOrder();
          try {
            if (!window.__wgHeadGuard && document.head) {
              window.__wgHeadGuard = true;
              let wgScheduled = false;
              const obs = new MutationObserver(() => {
                if (wgScheduled) return;
                wgScheduled = true;
                const run = () => {
                  wgScheduled = false;
                  ensureHeadOrder();
                };
                if (typeof requestAnimationFrame === "function") requestAnimationFrame(run);
                else setTimeout(run, 60);
              });
              obs.observe(document.head, { childList: true });
            }
          } catch (e) {}
        })();`,
        true
      );
    } catch (e) {}
  };
  const next = prev.catch(() => {}).then(run);
  themeQueues.set(accId, next.catch(() => {}));
  return next.catch(() => {});
}

function getAttachedViews() {
  if (!mainWindow || mainWindow.isDestroyed()) return [];
  try {
    return typeof mainWindow.getBrowserViews === "function"
      ? mainWindow.getBrowserViews()
      : [];
  } catch (e) {
    return [];
  }
}

// v1.0.7 — F12 / Ctrl+Shift+I toggles DevTools on the shell window AND on every
// WhatsApp BrowserView, so any stubborn DOM element can be inspected in seconds.
const devToolsBound = new WeakSet();
function attachDevToolsShortcut(wc) {
  if (!wc || wc.isDestroyed()) return;
  if (devToolsBound.has(wc)) return;
  devToolsBound.add(wc);
  try {
    wc.on("before-input-event", (event, input) => {
      if (!input || input.type !== "keyDown") return;
      const key = String(input.key || "");
      const isF12 = key === "F12";
      const isCtrlShiftI =
        (key === "i" || key === "I") && input.control && input.shift;
      // v1.0.10 — Ctrl+2 toggles DevTools on the active view / shell
      const isCtrl2 =
        Boolean(input.control) &&
        !input.alt &&
        (key === "2" ||
          input.code === "Digit2" ||
          input.code === "Numpad2");
      if (!isF12 && !isCtrlShiftI && !isCtrl2) return;
      try {
        event.preventDefault();
      } catch (e) {}
      try {
        if (wc.isDevToolsOpened()) wc.closeDevTools();
        else wc.openDevTools({ mode: "detach" });
      } catch (e) {}
    });
  } catch (e) {}
}

/**
 * Full-window lock: Electron paints a BrowserView ABOVE every DOM node of its
 * BrowserWindow, so a lock screen inside shell/index.html can never cover
 * WhatsApp Web on its own.
 *
 * v1.0.7 — "bulletproof" detach for Windows/Electron 33: moving a view offscreen
 * AND shrinking it to 1x1, removing it through every available API (contentView,
 * removeBrowserView, setBrowserView(null)), and running the whole detach a second
 * time 60 ms later (in case a resize/layout handler re-attached it mid-repaint).
 */
function detachAllViewsNow() {
  if (!mainWindow || mainWindow.isDestroyed()) return;

  // Any child view still parented on the window's root contentView (newer Electron
  // represents BrowserView / WebContentsView as contentView children on Windows).
  try {
    const cv = mainWindow.contentView;
    const kids = cv && cv.children ? Array.from(cv.children) : [];
    kids.forEach((child) => {
      try {
        const wc = child && child.webContents;
        const isOurs =
          wc && Array.from(views.values()).some((v) => v.webContents === wc);
        if (isOurs && typeof cv.removeChildView === "function") {
          cv.removeChildView(child);
        }
      } catch (e) {}
    });
  } catch (e) {}

  views.forEach((v) => {
    try {
      if (!v.webContents.isDestroyed()) {
        v.setAutoResize({ width: false, height: false });
        v.setBounds({ x: -20000, y: -20000, width: 1, height: 1 });
        v.webContents.setBackgroundThrottling(true);
      }
    } catch (e) {}
    // 1) contentView.removeChildView (if the view is a contentView child)
    try {
      if (
        mainWindow.contentView &&
        typeof mainWindow.contentView.removeChildView === "function"
      ) {
        mainWindow.contentView.removeChildView(v);
      }
    } catch (e) {}
    // 2) classic removeBrowserView
    try {
      if (typeof mainWindow.removeBrowserView === "function") {
        mainWindow.removeBrowserView(v);
      }
    } catch (e) {}
  });
  // 3) clear any "single" browserView slot
  try {
    if (typeof mainWindow.setBrowserView === "function") {
      mainWindow.setBrowserView(null);
    }
  } catch (e) {}
}

function detachAllViews() {
  detachAllViewsNow();
  // Second pass after the current IPC/render tick: catches a view that was
  // re-attached by a resize/layout handler while Windows was still repainting.
  setTimeout(() => {
    if (isLocked) detachAllViewsNow();
  }, 60);
}

function lockApp() {
  if (!config.pinHash) return false;
  isLocked = true;
  detachAllViews();
  if (mainWindow && !mainWindow.isDestroyed()) {
    try {
      mainWindow.webContents.send("state:lock", true);
      mainWindow.webContents.focus();
    } catch (e) {}
  }
  return true;
}

function layoutActiveView() {
  if (!mainWindow || mainWindow.isDestroyed()) return;
  const activeView = views.get(config.activeAccountId);

  // While locked, never re-attach any view (also covers resize / account:switch).
  if (isLocked) {
    detachAllViewsNow();
    return;
  }

  const attached = getAttachedViews();
  views.forEach((v, id) => {
    if (id !== config.activeAccountId) {
      try {
        if (attached.includes(v)) mainWindow.removeBrowserView(v);
      } catch (e) {}
    }
  });
  if (!activeView) return;

  try {
    if (!getAttachedViews().includes(activeView)) {
      mainWindow.addBrowserView(activeView);
    } else if (typeof mainWindow.setTopBrowserView === "function") {
      mainWindow.setTopBrowserView(activeView);
    }
    if (!activeView.webContents.isDestroyed()) {
      activeView.webContents.setBackgroundThrottling(false);
    }
  } catch (e) {}

  const [w, h] = mainWindow.getContentSize();
  // RTL layout: Mac glass rail sits on the right side
  activeView.setBounds({
    x: 0,
    y: TOPBAR_HEIGHT,
    width: Math.max(0, w - getRailWidth()),
    height: Math.max(0, h - TOPBAR_HEIGHT)
  });
  // v1.0.8 — CRITICAL: manual bounds only. Auto-resize made the view stretch
  // over the 228px sidebar on maximize and collapse to ~300px on unmaximize.
  activeView.setAutoResize({ width: false, height: false });
}

// v1.0.8 — relayout helper: immediate pass + a 60 ms follow-up pass so Windows
// finish-maximize / finish-restore / snap transitions always end with exact bounds.
let relayoutTimer = null;
function scheduleLayout() {
  if (!mainWindow || mainWindow.isDestroyed()) return;
  layoutActiveView();
  if (relayoutTimer) clearTimeout(relayoutTimer);
  relayoutTimer = setTimeout(() => {
    relayoutTimer = null;
    if (!isLocked) layoutActiveView();
  }, 60);
}

function updateTrayAndBadges() {
  let total = 0;
  unreadByAcc.forEach((n) => (total += Number(n) || 0));
  if (tray) {
    tray.setToolTip(
      total > 0 ? `WhatsApp Glass — ${total} پیام خوانده‌نشده` : "WhatsApp Glass"
    );
  }
  if (mainWindow && !mainWindow.isDestroyed()) {
    mainWindow.webContents.send("state:unread", Object.fromEntries(unreadByAcc));
  }
}

function parseUnreadFromTitle(title) {
  const m = String(title || "").match(/\((\d+)\)/);
  return m ? parseInt(m[1], 10) : 0;
}

// ---------------------------------------------------------------------------
// v1.0.13 — live connection status (Connected / Connecting… / Offline)
// ---------------------------------------------------------------------------
function activeConnectionStatus() {
  return connectionByAcc.get(config.activeAccountId) || "connecting";
}

function pushConnectionStatus() {
  if (!mainWindow || mainWindow.isDestroyed()) return;
  try {
    mainWindow.webContents.send("state:connection", {
      accId: config.activeAccountId,
      status: activeConnectionStatus()
    });
  } catch (e) {}
}

function setConnectionStatus(accId, status) {
  if (!accId) return;
  if (connectionByAcc.get(accId) === status) return;
  connectionByAcc.set(accId, status);
  if (accId === config.activeAccountId) pushConnectionStatus();
}

// Every 12 s ask the ACTIVE WhatsApp view for navigator.onLine so a dropped
// Wi-Fi or a dead tunnel turns the dot red without a reload, and recovers
// back to green when the network returns.
function startConnectionProbe() {
  if (connectionProbeTimer) clearInterval(connectionProbeTimer);
  connectionProbeTimer = setInterval(async () => {
    const accId = config.activeAccountId;
    const view = views.get(accId);
    if (!view || view.webContents.isDestroyed()) return;
    if (isLocked) return;
    try {
      const online = await view.webContents.executeJavaScript(
        "navigator.onLine !== false",
        true
      );
      const cur = connectionByAcc.get(accId) || "connecting";
      if (online === false) {
        setConnectionStatus(accId, "offline");
      } else if (cur === "offline") {
        setConnectionStatus(accId, "connected");
      }
    } catch (e) {}
  }, 12000);
  // Never keep the process alive on its own (headless tests / shutdown)
  if (connectionProbeTimer && typeof connectionProbeTimer.unref === "function") {
    connectionProbeTimer.unref();
  }
}

// ---------------------------------------------------------------------------
// v1.0.13 — in-app auto-updater (electron-updater + latest.yml on GitHub Releases)
// OCR by Mori style UX: silent check, silent download, then a compact glass
// card inside the shell with «راه‌اندازی مجدد» / «بعداً».
// ---------------------------------------------------------------------------
function isPortableBuild() {
  return Boolean(process.env.PORTABLE_EXECUTABLE_FILE);
}

function pushUpdateState(patch) {
  updateState = { ...updateState, ...(patch || {}) };
  if (mainWindow && !mainWindow.isDestroyed()) {
    try {
      mainWindow.webContents.send("state:update", updateState);
    } catch (e) {}
  }
}

function compareVersions(a, b) {
  const pa = String(a || "")
    .replace(/^v/i, "")
    .split(".")
    .map((n) => parseInt(n, 10) || 0);
  const pb = String(b || "")
    .replace(/^v/i, "")
    .split(".")
    .map((n) => parseInt(n, 10) || 0);
  const len = Math.max(pa.length, pb.length);
  for (let i = 0; i < len; i++) {
    const x = pa[i] || 0;
    const y = pb[i] || 0;
    if (x > y) return 1;
    if (x < y) return -1;
  }
  return 0;
}

// Portable .exe cannot replace itself — quietly ask GitHub for the latest
// release tag and only offer a link when a newer version exists.
function checkPortableRelease() {
  try {
    const req = https.get(
      {
        hostname: "api.github.com",
        path: `/repos/${RELEASES_REPO}/releases/latest`,
        headers: {
          "User-Agent": `WhatsAppGlass/${app.getVersion()}`,
          Accept: "application/vnd.github+json"
        }
      },
      (res) => {
        if (res.statusCode !== 200) {
          res.resume();
          return;
        }
        let body = "";
        res.setEncoding("utf8");
        res.on("data", (chunk) => {
          body += chunk;
          if (body.length > 200000) {
            try {
              req.destroy();
            } catch (e) {}
          }
        });
        res.on("end", () => {
          try {
            const json = JSON.parse(body);
            const latest = String(json.tag_name || "").replace(/^v/i, "");
            if (latest && compareVersions(latest, app.getVersion()) > 0) {
              pushUpdateState({ status: "portable-available", version: latest });
            }
          } catch (e) {}
        });
      }
    );
    req.on("error", () => {});
    req.setTimeout(8000, () => {
      try {
        req.destroy();
      } catch (e) {}
    });
  } catch (e) {}
}

function initAutoUpdater() {
  try {
    if (!app.isPackaged) return; // never touch the network in dev
    const portable = isPortableBuild();
    pushUpdateState({ portable });
    if (portable) {
      // Show the release-page notice only when there really is a newer build.
      setTimeout(checkPortableRelease, 3500);
      return;
    }
    const { autoUpdater } = require("electron-updater");
    updater = autoUpdater;
    updater.autoDownload = true;
    updater.autoInstallOnAppQuit = true;
    // Errors are handled quietly: offline / rate-limit / 404 must never crash
    // the app or annoy the user on startup.
    updater.on("checking-for-update", () => pushUpdateState({ status: "checking", error: "" }));
    updater.on("update-available", (info) =>
      pushUpdateState({
        status: "available",
        version: (info && info.version) || "",
        percent: 0,
        dismissed: false
      })
    );
    updater.on("update-not-available", () => pushUpdateState({ status: "idle" }));
    updater.on("download-progress", (p) =>
      pushUpdateState({
        status: "downloading",
        percent: Math.max(0, Math.min(100, Math.round((p && p.percent) || 0)))
      })
    );
    updater.on("update-downloaded", (info) =>
      pushUpdateState({
        status: "downloaded",
        version: (info && info.version) || updateState.version || "",
        percent: 100,
        dismissed: false
      })
    );
    updater.on("error", () => pushUpdateState({ status: "error", error: "update-check-failed" }));
    // Silent check a few seconds after the window is ready.
    setTimeout(() => {
      try {
        const p = updater.checkForUpdates();
        if (p && typeof p.catch === "function") p.catch(() => {});
      } catch (e) {}
    }, 4500);
  } catch (e) {
    // electron-updater missing or failed to load — stay silent, app still works
  }
}

// ---------------------------------------------------------------------------
// v1.0.15 — top-right floating Liquid Glass notification banner
// Replaces the generic «N پیام خوانده‌نشده دارید» Windows toast with a compact
// re-usable transparent BrowserWindow (shell/notify.html) that shows the real
// sender name, message preview and avatar captured from WhatsApp's own
// window.Notification (see wa-preload.js).
// ---------------------------------------------------------------------------
const BANNER_WIDTH = 372;
const BANNER_HEIGHT = 104;
const BANNER_MARGIN = 12;
const BANNER_AUTO_DISMISS_MS = 5200;

let notifyWin = null;
let bannerTimer = null;
let bannerHideTimer = null;
let currentBanner = null;

function getAccIdByWebContents(wc) {
  for (const [id, view] of views.entries()) {
    try {
      if (view && view.webContents === wc) return id;
    } catch (e) {}
  }
  return "";
}

function sanitizeNotifyPayload(data) {
  const d = data && typeof data === "object" ? data : {};
  return {
    id: String(d.id || "").slice(0, 80),
    sender: String(d.title || "").trim().slice(0, 140),
    body: String(d.body || "").trim().slice(0, 500),
    tag: String(d.tag || "").slice(0, 140)
  };
}

function ensureNotifyWindow() {
  if (notifyWin && !notifyWin.isDestroyed()) return notifyWin;
  let wa = { x: 0, y: 0, width: 1280, height: 800 };
  try {
    const display = screen && typeof screen.getPrimaryDisplay === "function"
      ? screen.getPrimaryDisplay()
      : null;
    if (display && display.workArea) wa = display.workArea;
  } catch (e) {}
  const x = Math.round(wa.x + wa.width - BANNER_WIDTH - BANNER_MARGIN);
  const y = Math.round(wa.y + BANNER_MARGIN);
  notifyWin = new BrowserWindow({
    width: BANNER_WIDTH,
    height: BANNER_HEIGHT,
    x,
    y,
    frame: false,
    transparent: true,
    backgroundColor: "#00000000",
    alwaysOnTop: true,
    skipTaskbar: true,
    focusable: false,
    resizable: false,
    movable: false,
    minimizable: false,
    maximizable: false,
    fullscreenable: false,
    hasShadow: false,
    show: false,
    webPreferences: {
      preload: path.join(__dirname, "notify-preload.js"),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true
    }
  });
  try {
    notifyWin.setAlwaysOnTop(true, "screen-saver");
  } catch (e) {}
  try {
    notifyWin.setVisibleOnAllWorkspaces(true, { visibleOnFullScreen: true });
  } catch (e) {}
  try {
    notifyWin.loadFile(path.join(__dirname, "shell", "notify.html"));
  } catch (e) {}
  notifyWin.on("closed", () => {
    notifyWin = null;
  });
  return notifyWin;
}

function sendToNotifyWindow(channel, payload) {
  const w = ensureNotifyWindow();
  if (!w || w.isDestroyed()) return;
  const deliver = () => {
    try {
      if (!w.isDestroyed()) w.webContents.send(channel, payload);
    } catch (e) {}
  };
  try {
    if (typeof w.webContents.isLoading === "function" && w.webContents.isLoading()) {
      w.webContents.once("did-finish-load", deliver);
      return;
    }
  } catch (e) {}
  deliver();
}

function pushThemeToBanner() {
  try {
    if (notifyWin && !notifyWin.isDestroyed()) {
      notifyWin.webContents.send("notify:config", { theme: getThemeMode() });
    }
  } catch (e) {}
}

function dismissBanner() {
  if (bannerTimer) {
    clearTimeout(bannerTimer);
    bannerTimer = null;
  }
  currentBanner = null;
  if (notifyWin && !notifyWin.isDestroyed()) {
    try {
      notifyWin.webContents.send("notify:hide");
    } catch (e) {}
    if (bannerHideTimer) clearTimeout(bannerHideTimer);
    bannerHideTimer = setTimeout(() => {
      bannerHideTimer = null;
      if (notifyWin && !notifyWin.isDestroyed()) {
        try {
          notifyWin.hide();
        } catch (e) {}
      }
    }, 240);
    if (bannerHideTimer && typeof bannerHideTimer.unref === "function") {
      bannerHideTimer.unref();
    }
  }
}

function shouldShowBanner() {
  if (isLocked) return false;
  if (!mainWindow || mainWindow.isDestroyed()) return false;
  try {
    const focused =
      typeof mainWindow.isFocused === "function" ? mainWindow.isFocused() : false;
    const visible =
      typeof mainWindow.isVisible === "function" ? mainWindow.isVisible() : true;
    // Only when the app is not focused or not visible (hidden to tray / minimized)
    if (focused && visible) return false;
  } catch (e) {}
  return true;
}

function showBanner(payload) {
  if (!payload || !shouldShowBanner()) return false;
  const acc = (config.accounts || []).find((a) => a.id === payload.accId) || null;
  const bannerWin = ensureNotifyWindow();
  if (!bannerWin) return false;
  const now = new Date();
  const time = `${String(now.getHours()).padStart(2, "0")}:${String(
    now.getMinutes()
  ).padStart(2, "0")}`;
  currentBanner = {
    id: payload.id,
    accId: payload.accId,
    accName: acc ? acc.name : "",
    sender: payload.sender || (acc ? acc.name : ""),
    body: payload.body,
    icon: payload.icon || "",
    theme: getThemeMode(),
    time
  };
  sendToNotifyWindow("notify:show", currentBanner);
  try {
    if (typeof bannerWin.showInactive === "function") bannerWin.showInactive();
    else bannerWin.show();
  } catch (e) {}
  if (bannerTimer) clearTimeout(bannerTimer);
  bannerTimer = setTimeout(() => dismissBanner(), BANNER_AUTO_DISMISS_MS);
  if (bannerTimer && typeof bannerTimer.unref === "function") {
    bannerTimer.unref();
  }
  return true;
}

// WhatsApp's own window.Notification (captured by wa-preload.js) → glass banner
ipcMain.on("wa:notify", (event, data) => {
  const accId = getAccIdByWebContents(event && event.sender);
  if (!accId) return;
  const n = sanitizeNotifyPayload(data);
  if (!n.sender && !n.body) return;
  showBanner({ ...n, accId, icon: "" });
});

// Avatar resolved asynchronously inside the WhatsApp page (blob/https → data:)
ipcMain.on("wa:notify-icon", (event, data) => {
  const accId = getAccIdByWebContents(event && event.sender);
  if (!accId || !currentBanner || currentBanner.accId !== accId) return;
  const d = data && typeof data === "object" ? data : {};
  const id = String(d.id || "");
  const icon = String(d.icon || "");
  if (!id || id !== currentBanner.id) return;
  if (!/^data:image\//i.test(icon) || icon.length > 220000) return;
  currentBanner.icon = icon;
  try {
    if (notifyWin && !notifyWin.isDestroyed()) {
      notifyWin.webContents.send("notify:icon", { id, icon });
    }
  } catch (e) {}
});

ipcMain.on("notify:dismiss", () => {
  dismissBanner();
});

ipcMain.on("notify:click", () => {
  const banner = currentBanner;
  dismissBanner();
  if (!mainWindow || mainWindow.isDestroyed()) return;
  try {
    if (typeof mainWindow.isVisible === "function" && !mainWindow.isVisible()) {
      mainWindow.show();
    }
    mainWindow.focus();
  } catch (e) {}
  if (
    banner &&
    banner.accId &&
    views.has(banner.accId) &&
    config.activeAccountId !== banner.accId
  ) {
    config.activeAccountId = banner.accId;
    saveConfig();
    injectThemeIntoView(banner.accId);
    scheduleLayout();
    pushConnectionStatus();
    if (mainWindow && !mainWindow.isDestroyed()) {
      try {
        mainWindow.webContents.send("state:config", config);
      } catch (e) {}
    }
  }
});

// v1.0.15 — ask wa-preload.js to re-assert the main-world Notification wrapper
// (idempotent; safe to call on every load / in-page navigation).
function reinjectNotifyPatch(view) {
  try {
    if (view && view.webContents && !view.webContents.isDestroyed()) {
      view.webContents.send("wa:reinject-notify");
    }
  } catch (e) {}
}

function createAccountView(acc) {
  if (views.has(acc.id)) return views.get(acc.id);

  const ses = session.fromPartition(acc.partition);
  ses.setUserAgent(CHROME_UA);
  ses.setPermissionRequestHandler((webContents, permission, callback, details) => {
    const requestingUrl =
      details && typeof details.requestingUrl === "string" ? details.requestingUrl : "";
    const granted =
      ALLOWED_PERMISSIONS.has(permission) &&
      isTrustedPermissionSource(webContents, [requestingUrl]);
    callback(granted);
  });
  ses.setPermissionCheckHandler((webContents, permission, requestingOrigin, details) => {
    if (!ALLOWED_PERMISSIONS.has(permission)) return false;
    const origins = [requestingOrigin];
    if (details && typeof details.requestingUrl === "string") {
      origins.push(details.requestingUrl);
    }
    return isTrustedPermissionSource(webContents, origins);
  });

  const view = new BrowserView({
    webPreferences: {
      partition: acc.partition,
      // v1.0.15 — sandboxed preload that bridges WhatsApp's own
      // window.Notification events (sender name + message preview + avatar)
      // to the top-right Liquid Glass banner.
      preload: path.join(__dirname, "wa-preload.js"),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
      spellcheck: true
    }
  });

  view.webContents.setUserAgent(CHROME_UA);
  try {
    view.webContents.setAudioMuted(Boolean(config.audioMuted));
  } catch (e) {}
  attachDevToolsShortcut(view.webContents);
  view.webContents.setWindowOpenHandler(({ url }) => {
    if (url.startsWith("https://") || url.startsWith("http://")) {
      shell.openExternal(url);
    }
    return { action: "deny" };
  });

  view.webContents.on("dom-ready", () => {
    injectThemeIntoView(acc.id);
    reinjectNotifyPatch(view);
  });

  // v1.0.13 — connection status: loading → Connecting…, finished → Connected,
  // main-frame failure / crashed renderer → Offline.
  connectionByAcc.set(acc.id, "connecting");
  view.webContents.on("did-start-loading", () => {
    setConnectionStatus(acc.id, "connecting");
  });
  view.webContents.on("did-stop-loading", () => {
    // A stop without a fail is a finished load; real failures arrive as
    // did-fail-load (handled below) and dominate via the later event order.
    if (connectionByAcc.get(acc.id) === "connecting") {
      setConnectionStatus(acc.id, "connected");
    }
  });
  view.webContents.on("did-fail-load", (_ev, errorCode, _errorDesc, _url, isMainFrame) => {
    if (errorCode === -3) return; // ERR_ABORTED — redirects / in-page navigation
    if (isMainFrame === false) return; // ignore sub-frame / image failures
    setConnectionStatus(acc.id, "offline");
  });
  view.webContents.on("render-process-gone", () => {
    setConnectionStatus(acc.id, "offline");
  });

  view.webContents.on("did-finish-load", () => {
    setConnectionStatus(acc.id, "connected");
    injectThemeIntoView(acc.id);
    reinjectNotifyPatch(view);
    setTimeout(() => injectThemeIntoView(acc.id), 1500);
    setTimeout(() => injectThemeIntoView(acc.id), 4000);
    setTimeout(() => reinjectNotifyPatch(view), 2500);
  });

  // v1.0.13 — WhatsApp Web is an SPA: opening / switching a chat fires an
  // in-page navigation, not a full load. Re-inject the theme there so a chat
  // never renders unstyled (bright native bubble / wrong ticks).
  view.webContents.on("did-navigate-in-page", () => {
    injectThemeIntoView(acc.id);
    reinjectNotifyPatch(view);
  });

  view.webContents.on("page-title-updated", (_ev, title) => {
    // v1.0.15 — only the unread count is read from the title now (tray tooltip
    // + red badges). The old generic «N پیام خوانده‌نشده دارید» Windows toast
    // is gone; real notifications arrive through wa:notify → glass banner.
    const count = parseUnreadFromTitle(title);
    unreadByAcc.set(acc.id, count);
    updateTrayAndBadges();
  });

  views.set(acc.id, view);
  unreadByAcc.set(acc.id, 0);
  if (!connectionByAcc.has(acc.id)) connectionByAcc.set(acc.id, "connecting");
  // While locked the view is deliberately NEVER attached or shown: keep it
  // offscreen until the user unlocks.
  if (isLocked) {
    try {
      view.setAutoResize({ width: false, height: false });
      view.setBounds({ x: -20000, y: -20000, width: 1, height: 1 });
      view.webContents.setBackgroundThrottling(true);
    } catch (e) {}
  }
  view.webContents.loadURL(WA_URL);
  return view;
}

function createTray() {
  const iconPath = path.join(__dirname, "assets", "icon.png");
  const icon = fs.existsSync(iconPath)
    ? nativeImage.createFromPath(iconPath).resize({ width: 20, height: 20 })
    : nativeImage.createEmpty();
  tray = new Tray(icon);
  const menu = Menu.buildFromTemplate([
    {
      label: "باز کردن WhatsApp Glass",
      click: () => {
        if (mainWindow) {
          mainWindow.show();
          mainWindow.focus();
        }
      }
    },
    { type: "separator" },
    {
      label: "تغییر تم روز / شب",
      click: () => {
        config.theme = config.theme === "dark" ? "light" : "dark";
        saveConfig();
        views.forEach((_v, id) => injectThemeIntoView(id));
        pushThemeToBanner();
        if (mainWindow) mainWindow.webContents.send("state:config", config);
      }
    },
    {
      label: "قفل کردن برنامه",
      enabled: Boolean(config.pinHash),
      click: () => {
        lockApp();
      }
    },
    { type: "separator" },
    {
      label: "خروج کامل",
      click: () => {
        isQuitting = true;
        app.quit();
      }
    }
  ]);
  tray.setContextMenu(menu);
  tray.setToolTip("WhatsApp Glass");
  tray.on("click", () => {
    if (!mainWindow) return;
    if (mainWindow.isVisible()) {
      mainWindow.focus();
    } else {
      mainWindow.show();
    }
  });
}

function createWindow() {
  mainWindow = new BrowserWindow({
    width: 1280,
    height: 820,
    minWidth: 920,
    minHeight: 620,
    frame: false,
    transparent: false,
    backgroundColor: config.theme === "dark" ? "#030a08" : "#e3f1f9",
    titleBarStyle: "hidden",
    icon: path.join(__dirname, "assets", "icon.png"),
    webPreferences: {
      preload: path.join(__dirname, "preload.js"),
      contextIsolation: true,
      nodeIntegration: false
    }
  });

  // v1.0.15 — real Always on Top state restored from config.json
  try {
    if (typeof mainWindow.setAlwaysOnTop === "function") {
      mainWindow.setAlwaysOnTop(Boolean(config.alwaysOnTop));
    }
  } catch (e) {}

  mainWindow.loadFile(path.join(__dirname, "shell", "index.html"));
  attachDevToolsShortcut(mainWindow.webContents);

  mainWindow.webContents.once("did-finish-load", () => {
    // While locked, create the views without ever attaching them to the window.
    if (isLocked) {
      config.accounts.forEach((acc) => createAccountView(acc));
      mainWindow.webContents.send("state:config", config);
      mainWindow.webContents.send("state:lock", true);
      mainWindow.webContents.send("state:update", updateState);
      pushConnectionStatus();
      detachAllViews();
      startConnectionProbe();
      initAutoUpdater();
      return;
    }
    config.accounts.forEach((acc) => createAccountView(acc));
    mainWindow.webContents.send("state:config", config);
    mainWindow.webContents.send("state:lock", isLocked);
    mainWindow.webContents.send("state:update", updateState);
    pushConnectionStatus();
    layoutActiveView();
    startConnectionProbe();
    initAutoUpdater();
  });

  // v1.0.8 — every window geometry event re-applies the manual BrowserView bounds
  [
    "resize",
    "resized",
    "maximize",
    "unmaximize",
    "restore",
    "enter-full-screen",
    "leave-full-screen"
  ].forEach((ev) => mainWindow.on(ev, scheduleLayout));
  mainWindow.on("show", () => {
    if (isLocked) detachAllViews();
    else scheduleLayout();
  });
  mainWindow.on("close", (ev) => {
    if (!isQuitting && config.minimizeToTray) {
      ev.preventDefault();
      mainWindow.hide();
    }
  });
}

// IPC Handlers
ipcMain.handle("app:getState", () => ({
  config,
  isLocked,
  unread: Object.fromEntries(unreadByAcc),
  connection: { accId: config.activeAccountId, status: activeConnectionStatus() },
  update: updateState
}));

ipcMain.on("win:minimize", () => mainWindow && mainWindow.minimize());
ipcMain.on("win:maximize", () => {
  if (!mainWindow) return;
  if (mainWindow.isMaximized()) mainWindow.unmaximize();
  else mainWindow.maximize();
});
ipcMain.on("win:close", () => mainWindow && mainWindow.close());

ipcMain.handle("theme:toggle", () => {
  config.theme = config.theme === "dark" ? "light" : "dark";
  saveConfig();
  views.forEach((_v, id) => injectThemeIntoView(id));
  pushThemeToBanner();
  return config.theme;
});

// v1.0.15 — real Always on Top pin (replaces the decorative HD Send toggle)
ipcMain.handle("window:toggleAlwaysOnTop", () => {
  config.alwaysOnTop = !config.alwaysOnTop;
  saveConfig();
  if (mainWindow && !mainWindow.isDestroyed()) {
    try {
      if (typeof mainWindow.setAlwaysOnTop === "function") {
        mainWindow.setAlwaysOnTop(Boolean(config.alwaysOnTop));
      }
    } catch (e) {}
  }
  return Boolean(config.alwaysOnTop);
});

ipcMain.handle("account:switch", (_ev, accId) => {
  if (views.has(accId)) {
    config.activeAccountId = accId;
    saveConfig();
    // v1.0.13 — re-apply the active theme to the newly shown view right away
    // (serialized per account by themeQueues) so a tab switch never shows an
    // unstyled native bubble.
    injectThemeIntoView(accId);
    scheduleLayout();
    pushConnectionStatus();
  }
  return config.activeAccountId;
});

// v1.0.13 — collapsible sidebar: persist + relayout the BrowserView cleanly.
ipcMain.handle("sidebar:toggle", () => {
  config.sidebarCollapsed = !config.sidebarCollapsed;
  saveConfig();
  scheduleLayout();
  return Boolean(config.sidebarCollapsed);
});

ipcMain.handle("connection:get", () => ({
  accId: config.activeAccountId,
  status: activeConnectionStatus()
}));

// v1.0.13 — auto-updater actions from the rail's glass update card
ipcMain.handle("update:install", () => {
  if (!updater) return false;
  try {
    isQuitting = true;
    updater.quitAndInstall(false, true);
    return true;
  } catch (e) {
    isQuitting = false;
    return false;
  }
});

ipcMain.handle("update:dismiss", () => {
  // Hide the card for this session only; the update stays staged and the
  // version badge keeps its dot. Next launch reminds again.
  pushUpdateState({ dismissed: true });
  return true;
});

ipcMain.handle("update:openRelease", () => {
  try {
    shell.openExternal(RELEASE_PAGE_URL);
  } catch (e) {}
  return true;
});

ipcMain.handle("account:add", (_ev, name) => {
  const cleanName = String(name || "").trim() || `اکانت ${config.accounts.length + 1}`;
  const id = `acc_${Date.now()}`;
  const acc = { id, name: cleanName, partition: `persist:wa_${id}` };
  config.accounts.push(acc);
  config.activeAccountId = id;
  saveConfig();
  createAccountView(acc);
  scheduleLayout();
  return config;
});

ipcMain.handle("account:reload", () => {
  if (isLocked) return;
  const v = views.get(config.activeAccountId);
  if (v && !v.webContents.isDestroyed()) {
    v.webContents.reload();
  }
});

// ---------------------------------------------------------------------------
// v1.0.10 — real Electron cache & audio controls for the glass sidebar
// ---------------------------------------------------------------------------
async function readTotalCacheSize() {
  let total = 0;
  for (const acc of config.accounts || []) {
    try {
      const ses = session.fromPartition(acc.partition);
      const bytes = await ses.getCacheSize();
      total += Number(bytes) || 0;
    } catch (e) {}
  }
  return total;
}

ipcMain.handle("cache:size", async () => {
  try {
    return await readTotalCacheSize();
  } catch (e) {
    return 0;
  }
});

ipcMain.handle("cache:clear", async () => {
  for (const acc of config.accounts || []) {
    try {
      const ses = session.fromPartition(acc.partition);
      await ses.clearCache();
    } catch (e) {}
  }
  try {
    return await readTotalCacheSize();
  } catch (e) {
    return 0;
  }
});

ipcMain.handle("audio:toggleMute", () => {
  const active = views.get(config.activeAccountId);
  let current = Boolean(config.audioMuted);
  try {
    if (active && !active.webContents.isDestroyed()) {
      current = active.webContents.isAudioMuted();
    }
  } catch (e) {}
  config.audioMuted = !current;
  saveConfig();
  views.forEach((v) => {
    try {
      if (!v.webContents.isDestroyed()) {
        v.webContents.setAudioMuted(Boolean(config.audioMuted));
      }
    } catch (e) {}
  });
  return { muted: Boolean(config.audioMuted) };
});

ipcMain.handle("audio:state", () => ({ muted: Boolean(config.audioMuted) }));

ipcMain.handle("pin:set", (_ev, pin) => {
  config.pinHash = String(pin || "").trim();
  saveConfig();
  return Boolean(config.pinHash);
});

ipcMain.handle("pin:lock", () => {
  return lockApp();
});

ipcMain.handle("pin:unlock", (_ev, pin) => {
  if (!config.pinHash || String(pin || "").trim() === config.pinHash) {
    isLocked = false;
    scheduleLayout();
    if (mainWindow && !mainWindow.isDestroyed()) {
      try {
        mainWindow.webContents.send("state:lock", false);
      } catch (e) {}
    }
    return true;
  }
  return false;
});

app.whenReady().then(() => {
  loadConfig();
  nativeTheme.themeSource = config.theme === "dark" ? "dark" : "light";
  isLocked = Boolean(config.pinHash);
  createWindow();
  createTray();
});

app.on("before-quit", () => {
  isQuitting = true;
});

app.on("window-all-closed", () => {
  if (process.platform !== "darwin") app.quit();
});
