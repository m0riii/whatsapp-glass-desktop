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
  Notification,
  nativeTheme
} = require("electron");
const path = require("path");
const fs = require("fs");

const WA_URL = "https://web.whatsapp.com/";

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

const RAIL_WIDTH = 228;
const TOPBAR_HEIGHT = 44;

const DEFAULT_CONFIG = {
  theme: "light", // "light" = Sky-Blue CleanMyMac | "dark" = Emerald Glass
  hdMode: true,
  audioMuted: false,
  pinHash: "", // empty = disabled
  minimizeToTray: true,
  accounts: [
    { id: "acc1", name: "شخصی", partition: "persist:wa_acc1" },
    { id: "acc2", name: "شرکت", partition: "persist:wa_acc2" }
  ],
  activeAccountId: "acc1"
};

let mainWindow = null;
let tray = null;
let isQuitting = false;
let isLocked = false;
let views = new Map();
const themeQueues = new Map(); // per-account serialization queue for theme injection
let unreadByAcc = new Map();
let config = { ...DEFAULT_CONFIG };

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
  const hdCSS = config.hdMode
    ? `
        /* Highlight native HD button inside WhatsApp Web media viewer */
        button[aria-label*="HD" i],
        button[title*="HD" i],
        div[aria-label*="HD" i] {
          box-shadow: 0 0 0 2px ${mode === "dark" ? "#34d399" : "#0284c7"} !important;
          border-radius: 999px !important;
        }
      `
    : "";
  return `${cachedFontCSS}\n${themeCSS}\n${hdCSS}`;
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
    width: Math.max(0, w - RAIL_WIDTH),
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
  });

  view.webContents.on("did-finish-load", () => {
    injectThemeIntoView(acc.id);
    setTimeout(() => injectThemeIntoView(acc.id), 1500);
    setTimeout(() => injectThemeIntoView(acc.id), 4000);
  });

  view.webContents.on("page-title-updated", (_ev, title) => {
    const count = parseUnreadFromTitle(title);
    const prev = unreadByAcc.get(acc.id) || 0;
    unreadByAcc.set(acc.id, count);
    updateTrayAndBadges();
    if (count > prev && mainWindow && !mainWindow.isFocused()) {
      if (Notification.isSupported()) {
        new Notification({
          title: `WhatsApp Glass · ${acc.name}`,
          body: `${count} پیام خوانده‌نشده دارید`
        }).show();
      }
    }
  });

  views.set(acc.id, view);
  unreadByAcc.set(acc.id, 0);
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

  mainWindow.loadFile(path.join(__dirname, "shell", "index.html"));
  attachDevToolsShortcut(mainWindow.webContents);

  mainWindow.webContents.once("did-finish-load", () => {
    // While locked, create the views without ever attaching them to the window.
    if (isLocked) {
      config.accounts.forEach((acc) => createAccountView(acc));
      mainWindow.webContents.send("state:config", config);
      mainWindow.webContents.send("state:lock", true);
      detachAllViews();
      return;
    }
    config.accounts.forEach((acc) => createAccountView(acc));
    mainWindow.webContents.send("state:config", config);
    mainWindow.webContents.send("state:lock", isLocked);
    layoutActiveView();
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
  unread: Object.fromEntries(unreadByAcc)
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
  return config.theme;
});

ipcMain.handle("hd:toggle", () => {
  config.hdMode = !config.hdMode;
  saveConfig();
  views.forEach((_v, id) => injectThemeIntoView(id));
  return config.hdMode;
});

ipcMain.handle("account:switch", (_ev, accId) => {
  if (views.has(accId)) {
    config.activeAccountId = accId;
    saveConfig();
    scheduleLayout();
  }
  return config.activeAccountId;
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
