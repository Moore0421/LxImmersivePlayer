const { app, BrowserWindow, Menu, Tray, nativeImage, shell, dialog, screen, ipcMain, net } = require("electron");
const path = require("path");
const fs = require("fs");
const https = require("https");
const { execFile } = require("child_process");
const { pathToFileURL } = require("url");
const {
  LX_PROCESS,
  isProcessRunning,
  isLxApiReady,
  findLxMusicPath,
  launchLxMinimized,
  minimizeLxWindow,
  ensureFluentBar
} = require("./lx-detector.cjs");
const { ExtensionHost } = require("./extension-host.cjs");
const { LxSourceHost } = require("./lx-source-host.cjs");
const { MediaProxy } = require("./media-proxy.cjs");

if (process.env.LX_PLAYER_USER_DATA) {
  try {
    fs.mkdirSync(process.env.LX_PLAYER_USER_DATA, { recursive: true });
    app.setPath("userData", process.env.LX_PLAYER_USER_DATA);
  } catch (_) {}
}

app.setAppUserModelId("com.gigabyte.lximmersiveplayer");

const gotLock = app.requestSingleInstanceLock();

if (!gotLock) {
  app.quit();
} else {
  let mainWindow = null;
  let desktopLyricsWindow = null;
  let desktopLyricsPayload = null;
  let desktopLyricsEnabled = false;
  let desktopLyricsLocked = true;
  let miniState = null;
  let extensionHost = null;
  let lxSourceHost = null;
  let mediaProxy = null;
  let tray = null;
  let isQuitting = false;
  const trayStatus = { title: "", artist: "", playing: false };
  const thumbIcons = {
    prev: nativeImage.createFromBuffer(Buffer.from("iVBORw0KGgoAAAANSUhEUgAAABAAAAAQCAYAAAAf8/9hAAAARklEQVR42mNgGDRAQ8PgPzImRj3ZBmBVQ6wBONUQMgAmDgIkG4CsmSQDkPnIgCgDcGmmnwuoEgZUiwWqpAOqpUSceYFcAADVuM3idti2HQAAAABJRU5ErkJggg==", "base64")),
    play: nativeImage.createFromBuffer(Buffer.from("iVBORw0KGgoAAAANSUhEUgAAABAAAAAQCAYAAAAf8/9hAAAAPUlEQVR42mNgGH5AQ8PgPwhQZABFhsAMINsgdM0gAGJTZADMEKIMwmUA0QbRxAVkhwFFsUBROqAoJdIdAACItYsIiuCCYwAAAABJRU5ErkJggg==", "base64")),
    pause: nativeImage.createFromBuffer(Buffer.from("iVBORw0KGgoAAAANSUhEUgAAABAAAAAQCAYAAAAf8/9hAAAAH0lEQVR42mNgGFRAQ8PgPzrGJz5qwKgBowbgMIAcAABNyMJ/NPOVtwAAAABJRU5ErkJggg==", "base64")),
    next: nativeImage.createFromBuffer(Buffer.from("iVBORw0KGgoAAAANSUhEUgAAABAAAAAQCAYAAAAf8/9hAAAARUlEQVR42mNgGDRAQ8PgPzFqkDFWSYoNwGcIUQaAAC6DiDYAlyEkGYBsCEwxyQagG0JfF1AUBhTFAsXpgKKUSFFeIBcAAFIlzeK03TNPAAAAAElFTkSuQmCC", "base64"))
  };

  const configFile = () => path.join(app.getPath("userData"), "config.json");
  const logFile = () => path.join(app.getPath("userData"), "launcher.log");
  const desktopLyricsStateFile = () => path.join(app.getPath("userData"), "desktop-lyrics.json");

  function readDesktopLyricsPosition() {
    try {
      const data = JSON.parse(fs.readFileSync(desktopLyricsStateFile(), "utf8"));
      if (data && Number.isFinite(Number(data.x)) && Number.isFinite(Number(data.y))) {
        return { x: Math.round(Number(data.x)), y: Math.round(Number(data.y)) };
      }
    } catch (_) { }
    return null;
  }

  function saveDesktopLyricsPosition() {
    if (!desktopLyricsWindow || desktopLyricsWindow.isDestroyed()) return;
    try {
      const bounds = desktopLyricsWindow.getBounds();
      fs.writeFileSync(
        desktopLyricsStateFile(),
        JSON.stringify({ x: bounds.x, y: bounds.y }, null, 2)
      );
    } catch (_) { }
  }

  function log(message) {
    try {
      fs.appendFileSync(logFile(), `[${new Date().toISOString()}] ${message}\n`);
    } catch (_) {}
  }

  function readConfig() {
    try {
      return JSON.parse(fs.readFileSync(configFile(), "utf8"));
    } catch (_) {
      return {};
    }
  }

  function saveConfig(patch) {
    try {
      const config = { ...readConfig(), ...patch };
      fs.mkdirSync(path.dirname(configFile()), { recursive: true });
      fs.writeFileSync(configFile(), JSON.stringify(config, null, 2));
    } catch (error) {
      log("saveConfig: " + error.message);
    }
  }

  function applyRoundedCorners() {
    if (process.platform !== "win32" || !mainWindow) return;
    try {
      const handle = mainWindow.getNativeWindowHandle();
      const hwnd = handle.length >= 8
        ? handle.readBigUInt64LE(0).toString()
        : String(handle.readUInt32LE(0));
      const script =
        "$sig='[DllImport(\"dwmapi.dll\")] public static extern int DwmSetWindowAttribute(IntPtr hwnd, int attr, ref int attrValue, int attrSize);'; " +
        "$dwm=Add-Type -MemberDefinition $sig -Name 'DwmApi' -Namespace 'Rounded' -PassThru; " +
        "$pref=2; $dwm::DwmSetWindowAttribute([IntPtr]" + hwnd + ", 33, [ref]$pref, 4) | Out-Null; " +
        "$border=-2; $dwm::DwmSetWindowAttribute([IntPtr]" + hwnd + ", 34, [ref]$border, 4) | Out-Null";
      execFile(
        "powershell.exe",
        ["-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-Command", script],
        { windowsHide: true },
        () => {}
      );
    } catch (error) {
      log("applyRoundedCorners: " + error.message);
    }
  }

  async function ensureLxRunning() {
    try {
      if (await isProcessRunning(LX_PROCESS)) {
        log("LX Music already running");
        return;
      }
      if (await isLxApiReady()) {
        log("LX Music API already ready");
        return;
      }

      let exe = await findLxMusicPath(readConfig().lxPath || "");
      if (!exe) {
        const options = {
          title: "请选择洛雪音乐主程序（lx-music-desktop.exe）",
          properties: ["openFile"],
          filters: [{ name: "洛雪音乐", extensions: ["exe"] }]
        };
        const result = mainWindow
          ? await dialog.showOpenDialog(mainWindow, options)
          : await dialog.showOpenDialog(options);
        if (!result.canceled && result.filePaths[0]) {
          exe = result.filePaths[0];
          saveConfig({ lxPath: exe });
        }
      }

      if (!exe) {
        log("LX Music path not found; skipped launch");
        return;
      }

      saveConfig({ lxPath: exe });
      log("Launching LX Music minimized: " + exe);
      launchLxMinimized(exe);
      for (let i = 0; i < 8; i += 1) {
        setTimeout(() => minimizeLxWindow(), 1500 + i * 1200);
      }
    } catch (error) {
      log("ensureLxRunning: " + error.message);
    }
  }

  async function ensureBarRunning() {
    try {
      const launched = await ensureFluentBar();
      log(launched ? "LxFluentBar launched" : "LxFluentBar already running or not found");
    } catch (error) {
      log("ensureBarRunning: " + error.message);
    }
  }

  function createDesktopLyricsWindow() {
    if (desktopLyricsWindow && !desktopLyricsWindow.isDestroyed()) return desktopLyricsWindow;
    const area = screen.getPrimaryDisplay().workArea;
    const width = Math.min(1200, Math.max(480, area.width - 80));
    const height = 190;
    const savedPosition = readDesktopLyricsPosition();
    const positionValid = savedPosition && screen.getAllDisplays().some((display) => {
      const work = display.workArea;
      return savedPosition.x >= work.x && savedPosition.y >= work.y &&
        savedPosition.x < work.x + work.width && savedPosition.y < work.y + work.height;
    });
    desktopLyricsWindow = new BrowserWindow({
      width,
      height,
      x: positionValid ? savedPosition.x : area.x + Math.round((area.width - width) / 2),
      y: positionValid ? savedPosition.y : area.y + area.height - height - 24,
      frame: false,
      transparent: true,
      backgroundColor: "#00000000",
      hasShadow: false,
      resizable: false,
      movable: false,
      minimizable: false,
      maximizable: false,
      fullscreenable: false,
      skipTaskbar: true,
      alwaysOnTop: true,
      focusable: false,
      show: false,
      webPreferences: {
        contextIsolation: true,
        nodeIntegration: false,
        sandbox: true,
        backgroundThrottling: false,
        preload: path.join(__dirname, "desktop-lyrics-preload.cjs")
      }
    });
    desktopLyricsWindow.setAlwaysOnTop(true, "screen-saver");
    desktopLyricsWindow.setIgnoreMouseEvents(desktopLyricsLocked, { forward: true });
    desktopLyricsWindow.setMovable(!desktopLyricsLocked);
    if (typeof desktopLyricsWindow.setFocusable === "function") {
      desktopLyricsWindow.setFocusable(!desktopLyricsLocked);
    }
    desktopLyricsWindow.setVisibleOnAllWorkspaces(true, { visibleOnFullScreen: true });
    desktopLyricsWindow.loadFile(path.join(__dirname, "desktop-lyrics.html"));

    const pushLockState = () => {
      if (!desktopLyricsWindow || desktopLyricsWindow.isDestroyed()) return;
      desktopLyricsWindow.webContents.send("desktop-lyrics:locked", desktopLyricsLocked);
    };
    const pushPayload = () => {
      if (!desktopLyricsWindow || desktopLyricsWindow.isDestroyed()) return;
      pushLockState();
      if (!desktopLyricsPayload) return;
      desktopLyricsWindow.webContents.send("desktop-lyrics:render", desktopLyricsPayload);
    };
    desktopLyricsWindow.once("ready-to-show", () => {
      desktopLyricsWindow.showInactive();
      pushPayload();
    });
    desktopLyricsWindow.webContents.on("did-finish-load", () => {
      desktopLyricsWindow.showInactive();
      pushPayload();
    });
    desktopLyricsWindow.on("moved", saveDesktopLyricsPosition);
    desktopLyricsWindow.on("closed", () => {
      desktopLyricsWindow = null;
    });
    return desktopLyricsWindow;
  }

  function closeDesktopLyricsWindow() {
    desktopLyricsEnabled = false;
    if (desktopLyricsWindow && !desktopLyricsWindow.isDestroyed()) {
      desktopLyricsWindow.close();
    }
    desktopLyricsWindow = null;
  }

  function applyDesktopLyricsLock(locked, notifyMain) {
    desktopLyricsLocked = !!locked;
    if (desktopLyricsLocked) saveDesktopLyricsPosition();
    if (desktopLyricsWindow && !desktopLyricsWindow.isDestroyed()) {
      desktopLyricsWindow.setIgnoreMouseEvents(desktopLyricsLocked, { forward: true });
      desktopLyricsWindow.setMovable(!desktopLyricsLocked);
      if (typeof desktopLyricsWindow.setFocusable === "function") {
        desktopLyricsWindow.setFocusable(!desktopLyricsLocked);
      }
      desktopLyricsWindow.webContents.send("desktop-lyrics:locked", desktopLyricsLocked);
    }
    if (notifyMain && mainWindow && !mainWindow.isDestroyed()) {
      mainWindow.webContents.send("desktop-lyrics:lock-changed", desktopLyricsLocked);
    }
    return desktopLyricsLocked;
  }

  function setMiniMode(enabled, size) {
    const win = mainWindow;
    if (!win || win.isDestroyed()) return false;
    if (enabled) {
      if (miniState) return true;
      const bounds = win.getBounds();
      const wasMaximized = win.isMaximized();
      if (wasMaximized) win.unmaximize();
      miniState = { bounds, wasMaximized, pinned: false };
      const area = screen.getDisplayMatching(bounds).workArea;
      const width = Math.max(220, Math.min(420, Math.round(Number(size && size.width) || 270)));
      const height = Math.max(220, Math.min(520, Math.round(Number(size && size.height) || 300)));
      const x = Math.min(
        Math.max(area.x + 12, bounds.x + bounds.width - width - 24),
        area.x + area.width - width - 12
      );
      const y = Math.min(
        Math.max(area.y + 12, bounds.y + bounds.height - height - 24),
        area.y + area.height - height - 12
      );
      win.setMinimumSize(220, 220);
      win.setBounds({ x, y, width, height });
      win.setResizable(false);
      win.setAlwaysOnTop(false);
      if (typeof win.setMovable === "function") win.setMovable(true);
      win.webContents.send("win-mini-mode", true);
      return true;
    }

    if (!miniState) return false;
    win.setAlwaysOnTop(false);
    if (typeof win.setMovable === "function") win.setMovable(true);
    win.setResizable(true);
    win.setMinimumSize(1024, 680);
    win.setBounds(miniState.bounds);
    if (miniState.wasMaximized) win.maximize();
    miniState = null;
    win.webContents.send("win-mini-mode", false);
    return false;
  }

  function showMainWindow() {
    if (!mainWindow || mainWindow.isDestroyed()) {
      createWindow();
      return;
    }
    if (mainWindow.isMinimized()) mainWindow.restore();
    mainWindow.show();
    mainWindow.focus();
    updateTrayMenu();
  }

  function hideMainWindow() {
    if (mainWindow && !mainWindow.isDestroyed()) mainWindow.hide();
    updateTrayMenu();
  }

  function sendTrayAction(action) {
    if (!mainWindow || mainWindow.isDestroyed()) return;
    mainWindow.webContents.send("tray:action", action);
  }

  let thumbarLogged = false;
  function updateThumbarButtons() {
    if (process.platform !== "win32" || !mainWindow || mainWindow.isDestroyed()) return;
    if (typeof mainWindow.setThumbarButtons !== "function") return;
    try {
      const success = mainWindow.setThumbarButtons([
        { tooltip: "上一首", icon: thumbIcons.prev, click: () => sendTrayAction("prev") },
        {
          tooltip: trayStatus.playing ? "暂停" : "播放",
          icon: trayStatus.playing ? thumbIcons.pause : thumbIcons.play,
          click: () => sendTrayAction("toggle-play")
        },
        { tooltip: "下一首", icon: thumbIcons.next, click: () => sendTrayAction("next") }
      ]);
      if (!success) {
        log("setThumbarButtons returned false");
      } else if (!thumbarLogged) {
        thumbarLogged = true;
        log("thumbar buttons set");
      }
    } catch (error) {
      log("setThumbarButtons: " + error.message);
    }
  }

  function updateTrayMenu() {
    if (!tray) return;
    const visible = !!(mainWindow && !mainWindow.isDestroyed() && mainWindow.isVisible());
    const hasTrack = !!trayStatus.title;
    const trackLabel = hasTrack
      ? trayStatus.title + (trayStatus.artist ? " · " + trayStatus.artist : "")
      : "洛雪沉浸播放器";
    const menu = Menu.buildFromTemplate([
      { label: trackLabel, enabled: false },
      { type: "separator" },
      { label: visible ? "隐藏主窗口" : "显示主窗口", click: () => (visible ? hideMainWindow() : showMainWindow()) },
      { label: trayStatus.playing ? "暂停" : "播放", click: () => sendTrayAction("toggle-play") },
      { label: "上一首", click: () => sendTrayAction("prev") },
      { label: "下一首", click: () => sendTrayAction("next") },
      { type: "separator" },
      { label: "退出", click: () => { isQuitting = true; app.quit(); } }
    ]);
    tray.setContextMenu(menu);
    tray.setToolTip(hasTrack ? trackLabel : "洛雪沉浸播放器");
    updateThumbarButtons();
  }

  function createTray() {
    if (tray) return;
    try {
      let image = nativeImage.createFromPath(path.join(__dirname, "build", "icon.png"));
      if (!image.isEmpty()) image = image.resize({ width: 16, height: 16 });
      tray = new Tray(image);
      tray.setToolTip("洛雪沉浸播放器");
      tray.on("click", () => {
        if (!mainWindow || mainWindow.isDestroyed()) {
          createWindow();
          return;
        }
        if (mainWindow.isVisible() && !mainWindow.isMinimized()) hideMainWindow();
        else showMainWindow();
      });
      updateTrayMenu();
      log("tray created");
    } catch (error) {
      log("createTray: " + error.message);
    }
  }

  function createWindow() {
    const workArea = screen.getPrimaryDisplay().workAreaSize;
    mainWindow = new BrowserWindow({
      width: Math.min(1500, workArea.width - 40),
      height: Math.min(950, workArea.height - 40),
      minWidth: 1024,
      minHeight: 680,
      frame: false,
      thickFrame: true,
      hasShadow: true,
      backgroundColor: "#08080c",
      title: "洛雪沉浸播放器",
      autoHideMenuBar: true,
      webPreferences: {
        contextIsolation: true,
        nodeIntegration: false,
        sandbox: true,
        autoplayPolicy: "no-user-gesture-required",
        backgroundThrottling: false,
        preload: path.join(__dirname, "preload.cjs")
      }
    });

    const configuredApi = readConfig().api || process.env.LX_API || "";
    let startUrl = pathToFileURL(path.join(__dirname, "index.html")).toString();
    if (configuredApi) startUrl += "?api=" + encodeURIComponent(configuredApi);
    mainWindow.loadURL(startUrl);

    mainWindow.webContents.setWindowOpenHandler(({ url }) => {
      if (/^(https?:|mailto:)/i.test(url)) shell.openExternal(url);
      return { action: "deny" };
    });

    mainWindow.webContents.on("will-navigate", (event, url) => {
      if (url.startsWith("file://")) return;
      event.preventDefault();
      if (/^(https?:|lxmusic:)/i.test(url)) shell.openExternal(url);
    });

    mainWindow.webContents.on("did-finish-load", () => {
      mainWindow.webContents.send("win-maximized", mainWindow.isMaximized());
      applyRoundedCorners();
      setTimeout(applyRoundedCorners, 900);
      updateThumbarButtons();
    });

    mainWindow.once("ready-to-show", () => {
      mainWindow.show();
      applyRoundedCorners();
    });

    mainWindow.on("maximize", () => {
      if (mainWindow) mainWindow.webContents.send("win-maximized", true);
    });

    mainWindow.on("unmaximize", () => {
      if (mainWindow) mainWindow.webContents.send("win-maximized", false);
    });

    mainWindow.on("close", (event) => {
      if (!isQuitting && tray) {
        event.preventDefault();
        mainWindow.hide();
        updateTrayMenu();
      }
    });

    mainWindow.on("show", updateTrayMenu);
    mainWindow.on("hide", updateTrayMenu);
    mainWindow.on("minimize", updateTrayMenu);
    mainWindow.on("restore", updateTrayMenu);

    mainWindow.on("closed", () => {
      closeDesktopLyricsWindow();
      miniState = null;
      mainWindow = null;
      updateTrayMenu();
    });
  }

  ipcMain.handle("open-external", async (_event, url) => {
    if (typeof url === "string" && /^(https?:|lxmusic:)/i.test(url)) {
      await shell.openExternal(url);
      return true;
    }
    return false;
  });

  ipcMain.on("win-minimize", (event) => {
    const win = BrowserWindow.fromWebContents(event.sender);
    if (win) win.minimize();
  });

  ipcMain.handle("win-toggle-maximize", (event) => {
    const win = BrowserWindow.fromWebContents(event.sender);
    if (!win) return false;
    if (win.isMaximized()) win.unmaximize();
    else win.maximize();
    return win.isMaximized();
  });

  ipcMain.on("win-close", (event) => {
    const win = BrowserWindow.fromWebContents(event.sender);
    if (win) win.close();
  });

  ipcMain.handle("win-get-state", (event) => {
    const win = BrowserWindow.fromWebContents(event.sender);
    return win
      ? { maximized: win.isMaximized(), fullscreen: win.isFullScreen() }
      : { maximized: false, fullscreen: false };
  });

  ipcMain.handle("app:version", () => app.getVersion());

  let updateCache = null;
  let updateCacheAt = 0;

  function compareVersions(a, b) {
    const left = String(a || "").replace(/^v/i, "").split(/[.+-]/).map((part) => Number(part) || 0);
    const right = String(b || "").replace(/^v/i, "").split(/[.+-]/).map((part) => Number(part) || 0);
    const length = Math.max(left.length, right.length);
    for (let index = 0; index < length; index += 1) {
      const diff = (left[index] || 0) - (right[index] || 0);
      if (diff !== 0) return diff > 0 ? 1 : -1;
    }
    return 0;
  }

  function fetchLatestRelease() {
    return new Promise((resolve, reject) => {
      const request = https.get("https://api.github.com/repos/Moore0421/LxImmersivePlayer/releases/latest", {
        headers: {
          "User-Agent": "LxImmersivePlayer",
          "Accept": "application/vnd.github+json"
        }
      }, (response) => {
        const chunks = [];
        response.on("data", (chunk) => chunks.push(chunk));
        response.on("end", () => {
          const text = Buffer.concat(chunks).toString("utf8");
          if (response.statusCode >= 200 && response.statusCode < 300) {
            try { resolve(JSON.parse(text)); } catch (error) { reject(new Error("更新信息解析失败")); }
          } else {
            reject(new Error("检查更新失败（HTTP " + response.statusCode + "）"));
          }
        });
      });
      request.on("error", reject);
      request.setTimeout(15000, () => request.destroy(new Error("检查更新超时")));
    });
  }

  ipcMain.handle("app:check-update", async () => {
    const current = app.getVersion();
    if (updateCache && Date.now() - updateCacheAt < 10 * 60 * 1000) {
      return { ...updateCache, currentVersion: current };
    }
    const release = await fetchLatestRelease();
    const latest = String(release.tag_name || release.name || "").replace(/^v/i, "");
    const assets = Array.isArray(release.assets) ? release.assets : [];
    const preferred = assets.find((asset) => /\.exe$/i.test(asset.name)) || assets[0];
    const info = {
      currentVersion: current,
      latestVersion: latest,
      hasUpdate: latest ? compareVersions(latest, current) > 0 : false,
      name: String(release.name || ""),
      body: String(release.body || ""),
      htmlUrl: String(release.html_url || ""),
      downloadUrl: preferred ? String(preferred.browser_download_url || "") : "",
      publishedAt: String(release.published_at || "")
    };
    updateCache = info;
    updateCacheAt = Date.now();
    return info;
  });

  ipcMain.on("tray:status", (event, payload) => {
    if (!mainWindow || event.sender !== mainWindow.webContents) return;
    const data = payload && typeof payload === "object" ? payload : {};
    trayStatus.title = typeof data.title === "string" ? data.title.trim().slice(0, 80) : "";
    trayStatus.artist = typeof data.artist === "string" ? data.artist.trim().slice(0, 80) : "";
    trayStatus.playing = !!data.playing;
    updateTrayMenu();
  });

  ipcMain.handle("win-set-mini", (event, enabled, size) => {
    if (!mainWindow || event.sender !== mainWindow.webContents) return false;
    return setMiniMode(!!enabled, size);
  });

  ipcMain.handle("win-set-always-on-top", (event, enabled) => {
    if (!mainWindow || event.sender !== mainWindow.webContents || !miniState) return false;
    miniState.pinned = !!enabled;
    mainWindow.setAlwaysOnTop(!!enabled, "floating");
    // 置顶时固定位置，禁止拖动
    if (typeof mainWindow.setMovable === "function") mainWindow.setMovable(!enabled);
    return !!enabled;
  });

  ipcMain.handle("desktop-lyrics:set-enabled", (_event, enabled) => {
    desktopLyricsEnabled = !!enabled;
    if (desktopLyricsEnabled) {
      createDesktopLyricsWindow();
    } else {
      closeDesktopLyricsWindow();
    }
    return desktopLyricsEnabled;
  });

  ipcMain.handle("desktop-lyrics:set-lock", (_event, locked) => {
    return applyDesktopLyricsLock(!!locked, false);
  });

  ipcMain.on("desktop-lyrics:lock", () => {
    applyDesktopLyricsLock(true, true);
  });

  ipcMain.on("desktop-lyrics:update", (_event, payload) => {
    desktopLyricsPayload = payload && typeof payload === "object" ? payload : null;
    if (!desktopLyricsEnabled) return;
    if (!desktopLyricsWindow || desktopLyricsWindow.isDestroyed()) createDesktopLyricsWindow();
    if (desktopLyricsWindow && !desktopLyricsWindow.isDestroyed() && desktopLyricsPayload) {
      desktopLyricsWindow.webContents.send("desktop-lyrics:render", desktopLyricsPayload);
    }
  });

  app.whenReady().then(() => {
    Menu.setApplicationMenu(null);

    extensionHost = new ExtensionHost({
      userDataDir: app.getPath("userData"),
      storeFetch: (url, options) => net.fetch(url, options),
      locale: String(app.getLocale() || "zh-CN").toLowerCase(),
      log
    });
    extensionHost.ensureInit().catch((error) => {
      log("extensionHost init: " + error.message);
    });

    lxSourceHost = new LxSourceHost({
      userDataDir: app.getPath("userData"),
      log
    });
    lxSourceHost.ensureInit().catch((error) => {
      log("lxSourceHost init: " + error.message);
    });

    mediaProxy = new MediaProxy({ log });
    mediaProxy.start().catch((error) => {
      log("mediaProxy start: " + error.message);
    });

    ipcMain.handle("extensions:list", () => extensionHost.listExtensions());
    ipcMain.handle("extensions:sources", () => extensionHost.getSources());
    ipcMain.handle("extensions:search", (_event, params) => extensionHost.searchMusic(params || {}));
    ipcMain.handle("extensions:resource", (_event, action, params) => {
      if (typeof action !== "string") throw new Error("无效的扩展动作");
      return extensionHost.resourceAction(action, params || {});
    });
    ipcMain.handle("extensions:set-enabled", (_event, id, enabled) => {
      return extensionHost.setExtensionEnabled(String(id), !!enabled);
    });
    ipcMain.handle("extensions:import", async () => {
      const options = {
        title: "导入 Any Listen 扩展（.alix）",
        properties: ["openFile"],
        filters: [{ name: "Any Listen 扩展", extensions: ["alix"] }]
      };
      const result = mainWindow
        ? await dialog.showOpenDialog(mainWindow, options)
        : await dialog.showOpenDialog(options);
      if (result.canceled || !result.filePaths[0]) return { canceled: true };
      return extensionHost.installFromFile(result.filePaths[0]);
    });
    ipcMain.handle("extensions:install-store", (_event, id) => {
      return extensionHost.installFromStore(String(id));
    });
    ipcMain.handle("extensions:install-sample", () => {
      return extensionHost.installFromStore("online-metadata");
    });
    ipcMain.handle("extensions:store-list", async () => {
      const list = await extensionHost.getStoreList();
      return list.map((item) => ({
        id: item.id,
        name: item.name,
        description: item.description,
        version: item.version,
        author: item.author,
        homepage: item.homepage,
        license: item.license,
        icon: item.icon
      }));
    });
    ipcMain.handle("extensions:open-folder", async () => {
      const target = path.join(app.getPath("userData"), "extensions");
      fs.mkdirSync(target, { recursive: true });
      return shell.openPath(target);
    });

    ipcMain.handle("sources:list", () => lxSourceHost.listSources());
    ipcMain.handle("sources:import", async () => {
      const options = {
        title: "导入 LX 音源脚本（.js）",
        properties: ["openFile"],
        filters: [{ name: "LX 音源脚本", extensions: ["js"] }]
      };
      const result = mainWindow
        ? await dialog.showOpenDialog(mainWindow, options)
        : await dialog.showOpenDialog(options);
      if (result.canceled || !result.filePaths[0]) return { canceled: true };
      return lxSourceHost.importFromFile(result.filePaths[0]);
    });
    ipcMain.handle("sources:set-enabled", (_event, id, enabled) => {
      return lxSourceHost.setEnabled(String(id), !!enabled);
    });
    ipcMain.handle("sources:remove", (_event, id) => {
      return lxSourceHost.removeSource(String(id));
    });
    ipcMain.handle("sources:resolve", async (_event, params) => {
      const result = await lxSourceHost.resolveUrl(params || {});
      if (result && result.url && mediaProxy) {
        result.originalUrl = result.url;
        result.url = mediaProxy.wrap(result.url);
      }
      return result;
    });
    ipcMain.handle("sources:open-folder", async () => {
      const target = path.join(app.getPath("userData"), "lx-sources");
      fs.mkdirSync(target, { recursive: true });
      return shell.openPath(target);
    });

    const backgroundPrefix = "background-image-";
    const listBackgroundFiles = () => {
      try {
        const dir = app.getPath("userData");
        return fs.readdirSync(dir)
          .filter((name) => name.startsWith(backgroundPrefix))
          .map((name) => path.join(dir, name))
          .sort((a, b) => fs.statSync(b).mtimeMs - fs.statSync(a).mtimeMs);
      } catch (_) {
        return [];
      }
    };
    const readBackgroundFile = (file) => {
      const ext = path.extname(file).slice(1).toLowerCase();
      const mime = ext === "png" ? "image/png" : ext === "webp" ? "image/webp" : "image/jpeg";
      const buffer = fs.readFileSync(file);
      return {
        url: `data:${mime};base64,${buffer.toString("base64")}`,
        name: path.basename(file),
        size: buffer.length
      };
    };
    ipcMain.handle("background:get", () => {
      const file = listBackgroundFiles()[0];
      if (!file) return null;
      try {
        return readBackgroundFile(file);
      } catch (_) {
        return null;
      }
    });
    ipcMain.handle("background:pick", async () => {
      const options = {
        title: "选择主窗口背景图",
        properties: ["openFile"],
        filters: [{ name: "图片", extensions: ["png", "jpg", "jpeg", "webp"] }]
      };
      const result = mainWindow
        ? await dialog.showOpenDialog(mainWindow, options)
        : await dialog.showOpenDialog(options);
      if (result.canceled || !result.filePaths[0]) return null;
      const src = result.filePaths[0];
      const stat = fs.statSync(src);
      if (stat.size > 25 * 1024 * 1024) throw new Error("图片过大，请选择 25MB 以内的图片");
      const ext = path.extname(src).toLowerCase();
      if (![".png", ".jpg", ".jpeg", ".webp"].includes(ext)) {
        throw new Error("仅支持 PNG、JPG、WebP 图片");
      }
      for (const old of listBackgroundFiles()) {
        try { fs.rmSync(old, { force: true }); } catch (_) { }
      }
      const dest = path.join(app.getPath("userData"), `${backgroundPrefix}${Date.now()}${ext}`);
      fs.copyFileSync(src, dest);
      return readBackgroundFile(dest);
    });
    ipcMain.handle("background:remove", () => {
      for (const file of listBackgroundFiles()) {
        try { fs.rmSync(file, { force: true }); } catch (_) { }
      }
      return true;
    });

    createWindow();
    createTray();
    // 在线播放已由扩展音源接管，不再自动拉起 LX / LxFluentBar。
    // 如需继续使用洛雪，可手动启动；应用内播放不会依赖它。

    app.on("activate", () => {
      if (BrowserWindow.getAllWindows().length === 0) createWindow();
    });
  });

  app.on("before-quit", () => {
    isQuitting = true;
    if (tray) {
      tray.destroy();
      tray = null;
    }
    closeDesktopLyricsWindow();
    if (extensionHost) extensionHost.dispose();
    if (lxSourceHost) lxSourceHost.dispose();
    if (mediaProxy) mediaProxy.stop();
  });

  app.on("second-instance", () => {
    showMainWindow();
  });

  app.on("window-all-closed", () => {
    if (!tray) app.quit();
  });
}
