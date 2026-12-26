// QNAP Music for the PC: the web player in its own window, with the pages
// packed in, two NAS addresses, media keys, and music that goes on in the tray.
const { app, BrowserWindow, Menu, Tray, dialog, ipcMain, nativeImage, net, protocol, session, shell } = require("electron");
const fs = require("node:fs");
const path = require("node:path");
const { LocalFiles, MUSIC } = require("./local.js");
const { Network, findScreens } = require("./network.js");
const { Updater } = require("./update.js");

// Reserved name that exists only inside this app. An https address makes the
// page behave as on a normal website (saved songs, media controls).
const ORIGIN = "https://qnap-music.invalid";
const PACKED = path.join(__dirname, "web");
const PAGES = fs.existsSync(PACKED) ? PACKED : path.join(__dirname, "..", "web");
const TYPES = {
  ".html": "text/html; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".svg": "image/svg+xml",
  ".png": "image/png",
  ".webmanifest": "application/manifest+json"
};

const shellInfo = global.qnapShell; // see start.js
app.commandLine.appendSwitch("autoplay-policy", "no-user-gesture-required");
Menu.setApplicationMenu(null);

let window;
let tray;
let quitting = false;
let network;
let local; // music folders of this PC

const show = () => {
  window.show();
  if (window.isMinimized()) window.restore();
  window.focus();
};

async function fromApp(pathname) {
  const file = path.normalize(path.join(PAGES, decodeURIComponent(pathname === "/" ? "/index.html" : pathname)));
  const type = TYPES[path.extname(file)];
  if (!file.startsWith(PAGES + path.sep) || !type) return new Response("", { status: 404 });
  try {
    return new Response(await fs.promises.readFile(file), {
      headers: { "Content-Type": type, "Cache-Control": "no-cache" }
    });
  } catch {
    return new Response("", { status: 404 });
  }
}

async function fromNas(request, url) {
  const headers = {};
  for (const name of ["accept", "range", "if-range"]) {
    const value = request.headers.get(name);
    if (value) headers[name] = value;
  }
  try {
    return await network.request(url.pathname + url.search, { headers, signal: request.signal });
  } catch {
    return new Response("NAS unreachable", { status: 504 });
  }
}

function createWindow() {
  window = new BrowserWindow({
    width: 1200,
    height: 780,
    minWidth: 380,
    minHeight: 480,
    backgroundColor: "#121411",
    icon: path.join(__dirname, "icon.ico"),
    webPreferences: {
      preload: path.join(__dirname, "preload.js"),
      backgroundThrottling: false // the next song starts on time while hidden
    }
  });
  window.loadURL(`${ORIGIN}/index.html`);
  // Only the packed pages may run here.
  window.webContents.on("will-navigate", (event, url) => {
    if (!url.startsWith(`${ORIGIN}/`)) event.preventDefault();
  });
  window.webContents.setWindowOpenHandler(() => ({ action: "deny" }));
  // Closing the window keeps the music; "退出" in the tray stops it.
  window.on("close", (event) => {
    if (quitting || !tray) return;
    event.preventDefault();
    window.hide();
  });
}

function createTray() {
  try {
    tray = new Tray(nativeImage.createFromPath(path.join(__dirname, "icon.ico")));
  } catch {
    return; // no tray on this system: closing the window quits
  }
  tray.setToolTip("QNAP Music");
  tray.on("click", show);
  tray.setContextMenu(
    Menu.buildFromTemplate([
      { label: "打开 QNAP Music", click: show },
      { label: "退出", click: () => app.quit() }
    ])
  );
}

function openTailscale() {
  const windowsApp = path.join(process.env.ProgramFiles || "C:\\Program Files", "Tailscale", "tailscale-ipn.exe");
  if (process.platform === "win32" && fs.existsSync(windowsApp)) shell.openPath(windowsApp);
  else shell.openExternal("https://tailscale.com/download");
}

if (!app.requestSingleInstanceLock()) {
  app.quit();
} else {
  app.on("second-instance", show);
  app.on("before-quit", () => (quitting = true));
  app.on("window-all-closed", () => app.quit());
  app.whenReady().then(() => {
    app.setAppUserModelId("dev.qnapmusic");
    const outside = (url, options) => net.fetch(url, { ...options, credentials: "omit", bypassCustomProtocolHandlers: true });
    const send = () => window?.webContents.send("network", JSON.stringify(network.state()));
    network = new Network(path.join(app.getPath("userData"), "nas.json"), outside, send);

    local = new LocalFiles(path.join(app.getPath("userData"), "local.json"));

    protocol.handle("https", (request) => {
      const url = new URL(request.url);
      if (url.origin !== ORIGIN) return new Response("", { status: 403 });
      if (url.pathname.startsWith("/local/")) return local.answer(request, url);
      return url.pathname.startsWith("/rest/") ? fromNas(request, url) : fromApp(url.pathname);
    });
    session.defaultSession.setPermissionRequestHandler((_contents, permission, allow) =>
      allow(permission === "persistent-storage")
    );

    ipcMain.on("network", (event) => (event.returnValue = JSON.stringify(network.state())));
    ipcMain.on("setAddresses", (event, home, away) => {
      event.returnValue = JSON.stringify(network.setAddresses(home, away));
    });
    ipcMain.on("recheck", () => network.check().then(send));
    ipcMain.handle("find", () => network.find());
    ipcMain.handle("findScreens", () => findScreens());
    const updater = new Updater(shellInfo, (address, options) => network.request(address, options));
    ipcMain.on("version", (event) => (event.returnValue = shellInfo.version));
    ipcMain.handle("upgrade", (_event, address) => updater.fetch(address).catch((error) => ({ status: "failed", problem: error.message })));
    ipcMain.on("restart", () => {
      app.relaunch();
      app.quit();
    });
    ipcMain.on("openTailscale", openTailscale);
    ipcMain.handle("localRoots", () => local.shown());
    ipcMain.handle("localDrop", (_event, id) => local.drop(id));
    ipcMain.handle("localDropped", (_event, paths) => local.add(paths.map(String)));
    ipcMain.handle("localPick", async (_event, kind) => {
      const folder = kind === "folder";
      const { filePaths } = await dialog.showOpenDialog(window, {
        properties: [folder ? "openDirectory" : "openFile", "multiSelections"],
        filters: folder ? [] : [{ name: "音乐", extensions: [...MUSIC, "lrc"] }]
      });
      return local.add(filePaths);
    });

    createTray();
    createWindow();
    window.webContents.once("did-finish-load", () => setTimeout(shellInfo.settled, 5000));
    network.check().then(send);
    // Notices a move between home and elsewhere, or Tailscale being switched on.
    setInterval(() => network.check(), 30_000);
  });
}
