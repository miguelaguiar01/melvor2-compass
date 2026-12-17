// Finds Melvor Idle 2 and its saves on any Windows PC (read-only: it only looks).
//  - the game: MELVOR_EXE if set, else every Steam library listed in libraryfolders.vdf (Steam's own list),
//    using the game's app manifest (app 3218350) for its install folder
//  - the saves: %APPDATA%\Games By Malcs\Melvor Idle 2\steam\<steam id>\saves (MELVOR_SAVES overrides the root)
//  - the app's own files (game-data cache, XP history, checks): MELVOR_PLANNER_DATA, set by main.js to the
//    per-user app data folder when installed; the app folder when run from source
const fs = require("fs");
const path = require("path");
const { execFileSync } = require("child_process");

const APP_ID = "3218350";
const EXE_NAME = "Melvor2.exe";

function steamRoots() {
  const roots = [];
  for (const [key, val] of [["HKCU\\Software\\Valve\\Steam", "SteamPath"], ["HKLM\\SOFTWARE\\WOW6432Node\\Valve\\Steam", "InstallPath"], ["HKLM\\SOFTWARE\\Valve\\Steam", "InstallPath"]]) {
    try {
      // reg.exe writes in the PC's old code page (850, 936...), which mangles accents: ask for UTF-8 first
      const out = execFileSync(process.env.ComSpec || "cmd.exe", ["/d", "/s", "/c", `"chcp 65001>nul & reg query "${key}" /v ${val}"`], { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"], windowsHide: true, windowsVerbatimArguments: true });
      const m = out.match(/REG_SZ\s+(.+)/);
      if (m) roots.push(path.normalize(m[1].trim()));
    } catch {}
  }
  roots.push(path.join(process.env["ProgramFiles(x86)"] || "C:\\Program Files (x86)", "Steam"));
  return [...new Set(roots.map((r) => r.toLowerCase()))].map((r) => roots.find((x) => x.toLowerCase() === r));
}

function libraries() {
  const libs = [];
  for (const root of steamRoots()) {
    libs.push(root);
    try {
      const vdf = fs.readFileSync(path.join(root, "steamapps", "libraryfolders.vdf"), "utf8");
      for (const m of vdf.matchAll(/"path"\s+"([^"]+)"/g)) libs.push(path.normalize(m[1].replace(/\\\\/g, "\\")));
    } catch {}
  }
  return [...new Set(libs)];
}

// found once per run: the planner threads get a copy of the app's environment, so they needn't ask Windows again
const FOUND = "MELVOR_PLANNER_FOUND", found = (exe) => { process.env[FOUND] = process.pid + "|" + exe; return (exeCache = exe); };
let exeCache = null;
function gameExe() {
  if (exeCache && fs.existsSync(exeCache)) return exeCache;
  const tried = [];
  if (process.env.MELVOR_EXE) { tried.push(process.env.MELVOR_EXE); if (fs.existsSync(process.env.MELVOR_EXE)) return (exeCache = process.env.MELVOR_EXE); }
  const [pid, ...was] = (process.env[FOUND] || "").split("|"); if (pid === String(process.pid) && fs.existsSync(was.join("|"))) return (exeCache = was.join("|"));
  for (const lib of libraries()) {
    const apps = path.join(lib, "steamapps");
    let dir = "Melvor Idle 2";
    try { const acf = fs.readFileSync(path.join(apps, `appmanifest_${APP_ID}.acf`), "utf8"); dir = acf.match(/"installdir"\s+"([^"]+)"/)?.[1] || dir; } catch {}
    const exe = path.join(apps, "common", dir, EXE_NAME);
    tried.push(exe);
    if (fs.existsSync(exe)) return found(exe);
  }
  const err = new Error("Couldn't find Melvor Idle 2 (" + EXE_NAME + "). Looked in:\n" + tried.join("\n") + "\nIf it's installed somewhere else, set the MELVOR_EXE environment variable to the full path of " + EXE_NAME + ".");
  err.code = "NO_GAME";
  throw err;
}

const saveRoot = () => process.env.MELVOR_SAVES || path.join(process.env.APPDATA || "", "Games By Malcs", "Melvor Idle 2", "steam");

const dataDir = () => {
  const d = process.env.MELVOR_PLANNER_DATA || __dirname;
  try { fs.mkdirSync(d, { recursive: true }); } catch {}
  return d;
};

// Steam's build number of the installed game (the appmanifest in the same steamapps folder), or null
function steamBuild() {
  try {
    const apps = path.dirname(path.dirname(path.dirname(gameExe())));
    return fs.readFileSync(path.join(apps, `appmanifest_${APP_ID}.acf`), "utf8").match(/"buildid"\s+"([0-9]+)"/)?.[1] || null;
  } catch { return null; }
}

module.exports = { gameExe, saveRoot, dataDir, libraries, APP_ID, steamBuild };
