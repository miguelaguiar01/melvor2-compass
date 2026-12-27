// Melvor Compass desktop app: runs the save listener + dashboard server inside the app and shows it in a window.
// The save is only ever read. Closing the window quits the app, which stops the listener (unless "Keep running when
// closed" is on in Settings: then it hides to the tray).
const { app, BrowserWindow, shell, nativeImage, Menu, dialog, session, screen, Tray, net } = require("electron");
const fs = require("fs");
const path = require("path");
const http = require("http");

// Two app IDs on purpose: one notification sent under an ID makes Windows file the sending program's icon
// (electron.exe: the Electron atom) as that ID's taskbar icon for good. So notifications go out under ALERT_ID (the
// process ID, registered with our name and icon by registerToastName) and the window carries WINDOW_ID
// (setAppDetails), which must never send a notification. Never reuse a burnt ID: MelvorPlanner, .App, .Desktop,
// .Planner, .Main. MelvorPlanner.Alerts was the alert ID before the rename to Melvor Compass. Shortcuts carry our icon but no ID (fixShortcuts).
// A test copy (MELVOR_PLANNER_TEST=1) gets its own IDs and settings folder and leaves the shortcuts and the
// registry alone: a shared ID can leave the taskbar pointing at a deleted copy's icon.
const NAME = "Melvor Compass";
const TEST = !!process.env.MELVOR_PLANNER_TEST;
const ALERT_ID = TEST ? "MelvorPlanner.Test" : "MelvorCompass.Alerts";
const WINDOW_ID = TEST ? "MelvorPlanner.TestWindow" : "MelvorPlanner.Window";
if (TEST) app.setPath("userData", path.join(app.getPath("temp"), "melvor-planner-test"));
app.setAppUserModelId(ALERT_ID);
if (!app.requestSingleInstanceLock()) { app.quit(); return; }
if (!TEST) registerToastName();

let win = null, port = null, tray = null, quitting = false, srv = null;

// The portable exe unpacks to a temporary folder that is deleted when the app closes. Windows keeps some paths for later
// (a pinned taskbar button, shortcut icons, the notification icon), so those must point at the exe itself and at a copy
// of our icons in the settings folder.
function keptFile(name) {
  const here = path.join(__dirname, name);
  if (!process.env.PORTABLE_EXECUTABLE_FILE || !fs.existsSync(here)) return here;
  try {
    const dir = path.join(app.getPath("userData"), "icons"), to = path.join(dir, name);
    fs.mkdirSync(dir, { recursive: true });
    if (!fs.existsSync(to) || fs.statSync(to).size !== fs.statSync(here).size) fs.copyFileSync(here, to);
    return to;
  } catch (e) { console.error("icon copy", e.message); return here; }
}
const startCommand = () => (process.env.PORTABLE_EXECUTABLE_FILE ? `"${process.env.PORTABLE_EXECUTABLE_FILE}"` : `"${process.execPath}" "${__dirname}"`);

const get = (url) => new Promise((resolve, reject) => {
  http.get(url, (r) => { const b = []; r.on("data", (c) => b.push(c)); r.on("end", () => (r.statusCode === 200 ? resolve(Buffer.concat(b)) : reject(new Error("HTTP " + r.statusCode)))); }).on("error", reject);
});
async function waitUp() {
  for (let i = 0; i < 100; i++) { try { await get(`http://127.0.0.1:${port}/api/state`); return; } catch { await new Promise((r) => setTimeout(r, 150)); } }
  throw new Error("its page didn't answer. Close it and start it again.");
}

// window size/position remembered between runs
const BOUNDS = path.join(app.getPath("userData"), "window.json");
const loadBounds = () => { try { return JSON.parse(fs.readFileSync(BOUNDS, "utf8")); } catch { return { width: 1320, height: 900 }; } };
// the saved spot only counts while a screen still shows it (a second monitor may be off or gone by now): enough of the
// title bar must be on one to grab. Otherwise the window opens centred, in its saved size
const onScreen = (b) => [b.x, b.y].every(Number.isFinite) && screen.getAllDisplays().some(({ workArea: a }) =>
  Math.min(b.x + (b.width || 1320), a.x + a.width) - Math.max(b.x, a.x) >= 100 && b.y >= a.y - 20 && b.y <= a.y + a.height - 50);
// (a window hidden in the tray saved its place when it was hidden)
const saveBounds = () => { try { if (win && win.isVisible() && !win.isMinimized()) fs.writeFileSync(BOUNDS, JSON.stringify({ ...win.getNormalBounds(), max: win.isMaximized() })); } catch {} };

// our own art (icon.svg, rendered by tools/make-icon.js), never the game's. Windows caches icons by path: a new icon needs a new file name
const APP_ICON = keptFile("melvor-compass.ico");
// a file path (not a nativeImage) lets Windows pick the right size from the .ico for the title bar AND the taskbar
const appIcon = () => (fs.existsSync(APP_ICON) ? APP_ICON : undefined);

// Windows names a notification after the name registered for the app's ID. Without one it falls back to the
// program's own name ("Electron"). Register our name and icon for this user only (HKCU; nothing system-wide).
// Synchronous on purpose: it must be in place before the first notification (see ALERT_ID above).
function registerToastName() {
  if (process.platform !== "win32") return;
  const { execFileSync } = require("child_process");
  const key = "HKCU\\Software\\Classes\\AppUserModelId\\" + ALERT_ID;
  const png = keptFile("melvor-compass.png");
  const add = (name, val) => { try { execFileSync("reg", ["add", key, "/v", name, "/t", "REG_SZ", "/d", val, "/f"], { windowsHide: true, stdio: "ignore" }); } catch (e) { console.error("toast name", name, e.message); } };
  add("DisplayName", NAME);
  if (fs.existsSync(png)) add("IconUri", png);
}

// The game is found through Steam. If it isn't (and there's no game data saved from before), ask: point at
// Melvor2.exe (remembered in game-path.txt), open the Steam page, or quit. False = quitting.
async function findGame() {
  const L = require("./locate"), picked = path.join(app.getPath("userData"), "game-path.txt");
  if (!process.env.MELVOR_EXE) try { const p = fs.readFileSync(picked, "utf8").trim(); if (p && fs.existsSync(p)) process.env.MELVOR_EXE = p; } catch {}
  for (;;) {
    try { L.gameExe(); return true; } catch (e) { if (e.code !== "NO_GAME") return true; }
    if (fs.existsSync(path.join(L.dataDir(), "cache", "MelvorBase.json"))) return true; // the last game data still works
    const r = await dialog.showMessageBox({ type: "warning", title: NAME, message: "Melvor Idle 2 wasn't found",
      detail: NAME + " reads the game's data from your install. Install Melvor Idle 2 from Steam, or show the app where Melvor2.exe is.",
      buttons: ["Find Melvor2.exe…", "Get it on Steam", "Quit"], defaultId: 0, cancelId: 2, noLink: true });
    if (r.response === 0) {
      const f = await dialog.showOpenDialog({ title: "Where is Melvor2.exe?", filters: [{ name: "Melvor2.exe", extensions: ["exe"] }], properties: ["openFile"] });
      const p = f.filePaths?.[0];
      // kept for next time only once the game's data has loaded from it (start()), so a wrong file asks again
      if (!f.canceled && p && /(^|[\\/])melvor2\.exe$/i.test(p)) { process.env.MELVOR_EXE = p; findGame.picked = { file: picked, p }; }
      continue;
    }
    if (r.response === 1) await shell.openExternal("https://store.steampowered.com/app/3218350/Melvor_Idle_2/");
    app.quit(); return false;
  }
}

async function start() {
  if (!process.env.PORT) process.env.PORT = "8765"; // the server moves up from here until it finds a free port
  // installed copies keep their own files (game-data cache, XP history) in the per-user app data folder
  if (app.isPackaged && !process.env.MELVOR_PLANNER_DATA) process.env.MELVOR_PLANNER_DATA = app.getPath("userData");
  if (!(await findGame())) return;
  try { srv = require("./server.js"); port = await srv.ready; await waitUp(); if (findGame.picked) try { fs.mkdirSync(path.dirname(findGame.picked.file), { recursive: true }); fs.writeFileSync(findGame.picked.file, findGame.picked.p); } catch {} } // starts the save listener, the workers and the local web server
  catch (e) { dialog.showErrorBox(NAME, (e.code === "NO_GAME" ? "" : NAME + " couldn't start:\n") + e.message); app.quit(); return; }
  fixShortcuts(); // before the window opens: the taskbar matches the window to its shortcut at creation
  // the page may ask for notifications (alerts) and nothing else: no camera, microphone, location, etc.
  session.defaultSession.setPermissionRequestHandler((wc, perm, cb) => cb(perm === "notifications"));
  session.defaultSession.setPermissionCheckHandler((wc, perm) => perm === "notifications");
  const b = loadBounds();
  win = new BrowserWindow({
    ...(onScreen(b) ? { x: b.x, y: b.y } : {}), width: b.width || 1320, height: b.height || 900, minWidth: 760, minHeight: 500,
    title: NAME, icon: appIcon(), backgroundColor: "#16181d", autoHideMenuBar: true, show: false,
    // backgroundThrottling off: alerts keep checking every 5 s while the window sits behind the game
    webPreferences: { contextIsolation: true, nodeIntegration: false, sandbox: true, backgroundThrottling: false },
  });
  // icon + app details FIRST, before anything can show the window (maximize() and the page load both do): a
  // taskbar button made before them keeps Electron's icon
  if (appIcon()) {
    win.setIcon(APP_ICON);
    // the taskbar button takes its icon from the window's app details, not from setIcon
    if (process.platform === "win32") win.setAppDetails({ appId: WINDOW_ID, appIconPath: APP_ICON, appIconIndex: 0, relaunchCommand: startCommand(), relaunchDisplayName: NAME });
  }
  Menu.setApplicationMenu(null);
  // started by Windows at sign-in with "Keep running when closed" on: stay in the tray until you open it
  const hidden = process.argv.includes("--hidden") && srv.settings().app.keepRunning;
  // maximize() also shows the window, so in the tray it waits until you open it
  if (b.max) { if (hidden) win.once("show", () => win.maximize()); else win.maximize(); }
  win.once("ready-to-show", () => { if (!hidden) win.show(); });
  // settings that need Electron: folders, Windows start-up, the tray
  srv.hooks.openPath = (p) => shell.openPath(p);
  srv.hooks.onSettings = (now) => { applyApp(now); };
  srv.hooks.checkUpdate = checkUpdates;
  srv.hooks.installUpdate = installUpdate;
  applyApp(srv.settings());
  await win.loadURL(`http://127.0.0.1:${port}/`);
  // links outside the dashboard open in your normal browser, but only to the sites the page links to (GitHub for
  // reports and releases, Steam for the game), so a slip in the page can never send data anywhere else
  const outside = (url) => { try { const u = new URL(url); if (u.protocol === "https:" && /^(github\.com|store\.steampowered\.com)$/.test(u.hostname)) shell.openExternal(u.href); } catch {} };
  win.webContents.setWindowOpenHandler(({ url }) => { outside(url); return { action: "deny" }; });
  win.webContents.on("will-navigate", (e, url) => { if (!url.startsWith(`http://127.0.0.1:${port}/`)) { e.preventDefault(); outside(url); } });
  // F5 reload, Ctrl +/- zoom, F12 dev tools
  win.webContents.on("before-input-event", (e, i) => {
    if (i.type !== "keyDown") return;
    if (i.key === "F5") win.webContents.reload();
    else if (i.key === "F12") win.webContents.toggleDevTools();
    else if (i.control && (i.key === "=" || i.key === "+")) win.webContents.setZoomLevel(win.webContents.getZoomLevel() + 0.5);
    else if (i.control && i.key === "-") win.webContents.setZoomLevel(win.webContents.getZoomLevel() - 0.5);
    else if (i.control && i.key === "0") win.webContents.setZoomLevel(0);
  });
  win.on("close", (e) => {
    saveBounds();
    // "Keep running when closed": hide to the tray, so alerts keep coming; Quit in the tray menu really quits
    if (!quitting && srv?.settings().app.keepRunning) { e.preventDefault(); win.hide(); }
  });
  win.on("closed", () => { win = null; });
}

// ---- Settings that need Electron ----
function showWin(hash) {
  if (!win) return;
  if (win.isMinimized()) win.restore();
  win.show(); win.focus();
  if (hash) win.webContents.executeJavaScript("location.hash = " + JSON.stringify(hash)).catch(() => {});
}
// Start with Windows: the same command as the shortcuts (the portable exe, the installed exe, or electron + this folder)
function loginItem(on) {
  if (process.platform !== "win32" || TEST) return;
  const exe = process.env.PORTABLE_EXECUTABLE_FILE || process.execPath;
  const args = [...(process.env.PORTABLE_EXECUTABLE_FILE || app.isPackaged ? [] : [__dirname]), "--hidden"];
  try { if (app.getLoginItemSettings({ path: exe, args }).openAtLogin !== on) app.setLoginItemSettings({ openAtLogin: on, path: exe, args }); } catch (e) { console.error("login item", e.message); }
}
// the tray icon (only while "Keep running when closed" is on): a click opens the window, the menu switches characters
const label = (s) => (s.name ? s.name + (s.slot ? " (" + s.slot + ")" : "") : "Save " + s.id.replace(/^save_/, "").slice(0, 8)) + (s.level ? " · total level " + s.level.toLocaleString("en-GB") : "");
function trayMenu() {
  const st = srv.settings(), sv = srv.saves().list;
  const go = (label, hash) => ({ label, click: () => showWin(hash) });
  return Menu.buildFromTemplate([
    go("Open " + NAME),
    { type: "separator" },
    { label: "Character", enabled: false },
    { label: "Follow the game", type: "radio", checked: !st.char, click: () => srv.setSettings({ char: null }) },
    ...sv.map((s) => ({ label: label(s), type: "radio", checked: st.char === s.id, click: () => srv.setSettings({ char: s.id }) })),
    { label: "Look for saves again", click: () => srv.act("rescan") },
    { type: "separator" },
    { label: "Go to", submenu: [go("Plan", "#/plan"), go("Skills", "#/skills"), go("Combat", "#/combat"), go("Guild", "#/guild"), go("Quests", "#/quests"), go("Farming", "#/farming"), go("Ranching", "#/ranching"), go("Upgrades", "#/upgrades"), go("Overnight", "#/away"), { type: "separator" }, go("Settings", "#/settings")] },
    { label: "Alerts", type: "checkbox", checked: st.alerts.on, click: (m) => srv.setSettings({ alerts: { on: m.checked } }) },
    { type: "separator" },
    { label: "Report a problem", click: () => showWin("#/report") },
    { label: "Quit", click: () => { quitting = true; app.quit(); } },
  ]);
}
function applyApp(s) {
  loginItem(s.app.startWithWindows);
  applyUpdates(s.app.autoUpdate);
  if (s.app.keepRunning && !tray) {
    tray = new Tray(appIcon() || keptFile("melvor-compass.png"));
    tray.setToolTip(NAME);
    tray.on("click", () => showWin());
    tray.on("right-click", () => tray.popUpContextMenu(trayMenu()));
  } else if (!s.app.keepRunning && tray) { tray.destroy(); tray = null; if (win && !win.isVisible()) win.show(); }
}
app.on("before-quit", () => { quitting = true; });

// ---- New versions ----
// The installed app updates itself from GitHub Releases (electron-updater: downloads in the background, installs on
// restart or quit). The portable exe and a copy run from the source can't, so they only say a new version is out.
// This is the only time the app goes online, and only while "Check for updates" is on.
const RELEASES = "https://api.github.com/repos/miguelaguiar01/melvor2-compass/releases/latest";
const PORTABLE = !!process.env.PORTABLE_EXECUTABLE_FILE;
let updater = null, updTimer = null, updOn = null, updVer = null, updState = null;
const setUpd = (u) => { updState = u?.state || null; try { srv?.setUpdate(u); } catch {} };
const newer = (a, b) => { const x = String(a).split(".").map(Number), y = String(b).split(".").map(Number); for (let i = 0; i < 3; i++) if ((x[i] || 0) !== (y[i] || 0)) return (x[i] || 0) > (y[i] || 0); return false; };
function getUpdater() {
  if (updater || !app.isPackaged || PORTABLE || TEST) return updater;
  try { updater = require("electron-updater").autoUpdater; } catch (e) { console.error("updater", e.message); return null; }
  updater.autoDownload = true; updater.autoInstallOnAppQuit = true;
  updater.on("checking-for-update", () => setUpd({ state: "checking" }));
  updater.on("update-not-available", () => setUpd({ state: "none" }));
  updater.on("update-available", (i) => { updVer = i.version; setUpd({ state: "downloading", version: i.version }); });
  updater.on("download-progress", (p) => setUpd({ state: "downloading", version: updVer, pct: Math.round(p.percent || 0) }));
  updater.on("update-downloaded", (i) => setUpd({ state: "ready", version: i.version }));
  updater.on("error", (e) => setUpd({ state: "error", msg: String(e?.message || e).split("\n")[0] }));
  return updater;
}
// portable and source copies: ask GitHub for the latest published release and say if it's newer
async function checkNotice() {
  setUpd({ state: "checking" });
  try {
    const r = await net.fetch(RELEASES, { headers: { accept: "application/vnd.github+json" } });
    if (r.status === 404) return setUpd({ state: "none" }); // nothing published yet
    if (!r.ok) throw new Error("GitHub answered " + r.status);
    const j = await r.json(), v = String(j.tag_name || "").replace(/^v/, "");
    const url = /^https:\/\/github\.com\//.test(j.html_url || "") ? j.html_url : "https://github.com/miguelaguiar01/melvor2-compass/releases";
    setUpd(newer(v, app.getVersion()) ? { state: "available", version: v, url } : { state: "none" });
  } catch (e) { setUpd({ state: "error", msg: String(e?.message || e).split("\n")[0] }); }
}
function checkUpdates() {
  if (updState === "checking" || updState === "downloading" || updState === "ready") return;
  const u = getUpdater();
  if (u) u.checkForUpdates().catch((e) => setUpd({ state: "error", msg: String(e?.message || e).split("\n")[0] }));
  else checkNotice();
}
function installUpdate() {
  const u = getUpdater();
  if (!u || updState !== "ready") return;
  quitting = true; // "Keep running when closed" must not stop the restart
  u.quitAndInstall(true, true);
}
// a check soon after start (not during it: the planners are busy), then every 6 hours
function applyUpdates(on) {
  if (on === updOn) return;
  updOn = on; clearTimeout(updTimer); clearInterval(updTimer); updTimer = null;
  if (!on || TEST) return;
  updTimer = setTimeout(() => { checkUpdates(); updTimer = setInterval(checkUpdates, 6 * 3600e3); }, 20000);
}

// The shortcuts carry our icon but NOT the app ID: when a Start-menu shortcut carries the window's ID, the taskbar
// takes the icon from Windows' own record of that shortcut, which for an electron.exe target is the Electron atom.
function fixShortcuts() {
  if (process.platform !== "win32" || TEST) return;
  const lnks = [
    path.join(app.getPath("appData"), "Microsoft", "Windows", "Start Menu", "Programs", NAME + ".lnk"),
    path.join(app.getPath("desktop"), NAME + ".lnk"),
    path.join(__dirname, NAME + ".lnk"),
  ];
  for (const p of lnks) {
    try {
      if (!fs.existsSync(p)) continue;
      const l = shell.readShortcutLink(p);
      // only shortcuts that start THIS copy (a test copy or a portable exe must not re-point the user's shortcuts)
      const norm = (s) => path.resolve(String(s || "")).toLowerCase();
      const exes = [process.execPath, process.env.PORTABLE_EXECUTABLE_FILE].filter(Boolean).map(norm);
      const mine = /\.cmd$/i.test(l.target || "") ? norm(path.dirname(l.target)) === norm(__dirname)
        : exes.includes(norm(l.target)) && (app.isPackaged || norm(String(l.args || "").replace(/"/g, "").trim() || ".") === norm(__dirname));
      if (!mine) continue;
      const icon = fs.existsSync(APP_ICON) ? APP_ICON : l.icon;
      if (!l.appUserModelId && l.icon === icon) continue;
      // "replace" writes a fresh link: same target, arguments and folder, our icon, and no app ID
      shell.writeShortcutLink(p, "replace", { target: l.target, args: l.args, cwd: l.cwd, description: l.description || NAME, icon, iconIndex: 0 });
    } catch (e) { console.error("shortcut", p, e.message); }
  }
}

// starting it again brings the window back, also from a screen that was unplugged while it was open
app.on("second-instance", () => { if (win) { if (win.isMinimized()) win.restore(); win.show(); if (!win.isMaximized() && !onScreen(win.getBounds())) win.center(); win.focus(); } });
app.on("window-all-closed", () => app.quit()); // closing the window stops the listener too (with Keep running on it only hides)
app.whenReady().then(start).catch((e) => { console.error(e); app.quit(); });
