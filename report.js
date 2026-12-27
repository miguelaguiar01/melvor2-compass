// "Report a problem": the app details added to a GitHub issue. Reports are public, so anything personal is taken out:
// folder paths, Steam ids, save ids, email addresses and the names of your characters.
const os = require("os");
const path = require("path");

const REPO = "https://github.com/miguelaguiar01/melvor2-compass";
const reEsc = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

function scrubber({ names = [], appDir = path.join(__dirname), home = os.homedir() } = {}) {
  // longest first, so the app folder (inside your user folder) is caught before the user folder itself
  const dirs = [[appDir, "<app>"], [home, "~"]].filter(([d]) => d && d.length > 3).sort((a, b) => b[0].length - a[0].length)
    .flatMap(([d, to]) => [d, d.replace(/\\/g, "/"), d.replace(/\\/g, "\\\\")].map((x) => [new RegExp(reEsc(x) + "(?=[\\\\/\"'`):;,\\]\\n]|$)", "gi"), to])); // as written, with /, and JSON-escaped
  const who = [...new Set(names.filter((n) => typeof n === "string" && n.trim().length >= 3).map((n) => n.trim()))]
    .sort((a, b) => b.length - a.length).map((n) => new RegExp(`(?<![\\p{L}\\p{N}])${reEsc(n)}(?![\\p{L}\\p{N}])`, "giu"));
  return (text) => {
    let t = String(text ?? "");
    for (const [re, to] of dirs) t = t.replace(re, to);
    // your own folders and network drives, the same way as below: only the file name. AppData stays, it says which app
    t = t.replace(/~(?!(?:\\\\|[\\/])AppData(?:\\\\|[\\/]))(?:(?:\\\\|[\\/])[^\\/:*?"<>|\n]+){2,}/gi, (m) => "~\\<path>\\" + m.split(/\\\\|[\\/]/).pop())
      .replace(/(?<![\w:>~\\])(?:\\\\\\\\|\\\\)[^\\/:*?"<>|\n]+(?:(?:\\\\|[\\/])[^\\/:*?"<>|\n]+)+/g, (m) => "<path>\\" + m.split(/\\\\|[\\/]/).pop());
    // whatever folder a path is in: only the file name is kept, so "D:\OneDrive - Company\Jane\x.sav" says nothing
    // about you; then any other user folder (names with spaces too, and JSON-escaped paths) loses its name
    t = t.replace(/(?:\b[A-Z]:|\\Device\\\w+)(?:(?:\\\\|[\\/])[^\\/:*?"<>|\n]+)+/gi, (m) => (/^[A-Z]:(?:\\\\|[\\/])Users(?:\\\\|[\\/])/i.test(m) ? m : "<path>\\" + m.split(/\\\\|[\\/]/).pop()))
      .replace(/\b([A-Z]:(?:\\\\|[\\/])Users(?:\\\\|[\\/]))[^\\/"'`\n]+?(?=\\|\/|["'`]|$)/gim, "$1<user>")
      .replace(/<user>(?!(?:\\\\|[\\/])AppData(?:\\\\|[\\/]))(?:(?:\\\\|[\\/])[^\\/:*?"<>|\n]+){2,}/gi, (m) => "<user>\\<path>\\" + m.split(/\\\\|[\\/]/).pop())
      .replace(/\b7656119\d{10}\b/g, "<steam id>")
      .replace(/([\\/]steam[\\/])\d{5,}(?=[\\/])/gi, "$1<steam id>")
      .replace(/save_[0-9a-f-]{8,64}/gi, "save_<id>")
      .replace(/[\w.+-]+@[\w-]+(\.[\w-]+)+/g, "<email>");
    for (const re of who) t = t.replace(re, "<character>");
    return t;
  };
}

const PLANS = [["routes", "skill routes"], ["master", "plan order"], ["combatPlan", "combat plan"], ["agility", "Agility course"]];
const lines = (s, n) => String(s || "").split("\n").map((x) => x.trimEnd()).filter(Boolean).slice(0, n);
const ago = (at, now) => { const m = Math.round((now - at) / 60000); return m < 1 ? "just now" : m < 120 ? m + " min ago" : Math.round(m / 60) + " h ago"; };

// The details block of a report, as plain text. `info` is what server.js knows: state, last error and its stack,
// game info and settings.
function details(info, now = Date.now()) {
  const { state = {}, app = {}, game = null, problem = null, stack = null, settings = null, saves = [] } = info || {};
  const clean = scrubber({ names: saves.flatMap((s) => [s.name, s.slot]), appDir: info?.appDir, home: info?.home });
  const out = [];
  const ver = (v) => String(v || "?").replace(/(\.0)+$/, "");
  out.push(`Melvor Compass ${app.version || "?"} · ${info?.osName || os.type().replace("Windows_NT", "Windows")} ${info?.osRelease || os.release()} (${info?.arch || process.arch})${info?.electron || process.versions.electron ? " · Electron " + (info?.electron || process.versions.electron) : ""}`);
  if (game) out.push(`Melvor Idle 2 ${ver(game.version)}${game.build ? " · Steam build " + game.build : ""} · save format ${game.save?.version ?? "?"}${game.save && !game.save.ok ? ` (built for ${game.save.known})` : ""}${game.save?.newParts?.length ? " · new save parts: " + game.save.newParts.join(", ") : ""}`);
  else out.push("Melvor Idle 2: game not found");
  out.push("Status: " + (state.status || "?") + " · " + PLANS.map(([k, n]) => `${n} ${state[k]?.status || "?"}${state[k]?.failed ? " (failed)" : ""}${state[k]?.cached ? " (saved copy)" : ""}`).join(" · "));
  const P = settings?.plan, A = settings?.app;
  if (P) out.push(`Settings: shop ${P.shop ? "on" : "off"} · keep ${P.keepGold || 0} GP · combat ${P.combat ? "on" : "off"}${P.skipStyles?.length ? " (skip " + P.skipStyles.join(", ") + ")" : ""} · avoid what can kill you ${P.careful ? "on" : "off"}${A?.lessCpu ? " · less CPU" : ""}`);
  if (problem) out.push(`Problem (${ago(problem.at, now)}): ${problem.where}: ${problem.msg}`);
  for (const [k, n] of PLANS) {
    const F = state[k]?.failed || (state[k]?.status === "error" ? { error: state[k].error } : null);
    if (F) out.push(`${n} failed: ${lines(F.error, 1)[0] || "unknown"}`);
  }
  if (game?.dataWarning) out.push("Game data: " + lines(game.dataWarning, 1)[0]);
  // the live rate check (what you made on this action against the maths): the first thing to look at when a number is wrong
  const C = state.check, n = (x) => Math.round(x).toLocaleString("en-GB");
  if (C && C.minutes >= 5 && C.predicted) out.push(`Rate check: ${C.row} (${C.skill}): ${n(C.measured)} XP/hr real vs ${n(C.predicted)} predicted over ${Math.round(C.minutes)} min${C.gpPredicted && C.gpMeasured != null ? ` · ${n(C.gpMeasured)} GP/hr vs ${n(C.gpPredicted)}` : ""}`);
  const st = lines(stack, 8);
  if (st.length) out.push("", "Last error:", ...st);
  for (const [k, n] of PLANS) {
    const e = lines(state[k]?.failed?.error || (state[k]?.status === "error" ? state[k].error : ""), 8);
    if (e.length > 1) out.push("", n + " error:", ...e);
  }
  return clean(out.join("\n"));
}

module.exports = { REPO, details, scrubber };
