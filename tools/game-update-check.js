// After a game update: what changed that the app's maths depends on.
//   node tools/game-update-check.js          compare the installed game with the saved baseline (the first run saves one)
//   node tools/game-update-check.js --save   accept the installed game as the new baseline (after reading the report)
// 1. Game code: every game method this project cites ("PrayerStats.ModifyCost" in a comment or a doc) is read from the
//    game's DLL and fingerprinted by its IL listing with names (raw bytes move on every rebuild; the listing only moves
//    when the code does). Changed or missing methods are listed with the files that cite them.
// 2. Game data: every object in MelvorBase.json, field by field: what was added, removed or changed, per type, with the
//    files that read that type.
// Then run `npm test`: the fixture save shows what the changes do to the plans.
const fs = require("fs"), path = require("path"), crypto = require("crypto"), { execFileSync } = require("child_process");
const ROOT = path.join(__dirname, "..");
const L = require(path.join(ROOT, "locate"));
const save = process.argv.includes("--save");
const hash = (s) => crypto.createHash("sha1").update(s).digest("hex").slice(0, 12);

// ---- where things are ----
const exe = L.gameExe();
const dll = path.join(path.dirname(exe), "data_GamesByMalcs.Melvor2_windows_x86_64", "GamesByMalcs.Melvor2.dll");
const dataFile = path.join(L.dataDir(), "cache", "MelvorBase.json");
const baseFile = path.join(L.dataDir(), "cache", "update-baseline.json");
if (!fs.existsSync(dll)) { console.error("Game code not found: " + dll); process.exit(2); }
if (!fs.existsSync(dataFile)) { console.error("No game data yet: start the app once so it extracts " + dataFile); process.exit(2); }
let game = {};
try { const G = require(path.join(ROOT, "gamedata")); game = { version: G.gameVersion?.() || null, build: L.steamBuild?.() || null }; } catch {}

// ---- what this project cites ----
const files = fs.readdirSync(ROOT).filter((f) => /\.(js|md)$/.test(f) && !/^(UX-AUDIT|REVIEW|REDESIGN|TODO)/.test(f)).concat(fs.readdirSync(path.join(ROOT, "tools")).filter((f) => f.endsWith(".js") && f !== "game-update-check.js").map((f) => "tools/" + f));
const cites = new Map(); // "Type.Method" -> Set(files)
for (const f of files) {
  const txt = fs.readFileSync(path.join(ROOT, f), "utf8");
  for (const m of txt.matchAll(/\b([A-Z][A-Za-z0-9]+)(?:\.|::)([A-Z][A-Za-z0-9]+)\b/g)) {
    const k = m[1] + "." + m[2];
    if (!cites.has(k)) cites.set(k, new Set());
    cites.get(k).add(f);
  }
}

// ---- the game's code: one il-dump run for every cited type and method ----
const types = [...new Set([...cites.keys()].map((k) => k.split(".")[0]))], meths = [...new Set([...cites.keys()].map((k) => k.split(".")[1]))];
const out = execFileSync(process.execPath, [path.join(__dirname, "il-dump.js"), dll, types.join("|"), meths.join("|")], { maxBuffer: 256 << 20, encoding: "utf8" });
const code = {}; // "Type.Method" -> listing (overloads and same-named nested types joined)
let curT = null, curK = null;
for (const line of out.split("\n")) {
  if (line.startsWith("type ")) { const full = line.slice(5).split(" fields:")[0]; curT = full.split(/[./]/).pop(); curK = null; continue; }
  if (line.startsWith("method ")) { curK = curT + "." + line.slice(7).trim(); if (cites.has(curK)) code[curK] = (code[curK] || "") + "\n--\n"; else curK = null; continue; }
  if (curK) code[curK] += line.replace(/\s+$/, "") + "\n";
}
const codeHash = Object.fromEntries(Object.entries(code).map(([k, v]) => [k, hash(v)]));

// ---- the game's data, field by field ----
const D = JSON.parse(fs.readFileSync(dataFile, "utf8"));
const dataHash = {};
for (const [type, list] of Object.entries(D.Objects || {})) {
  if (!Array.isArray(list)) continue;
  const m = (dataHash[type] = {});
  for (const o of list) { if (!o || o.Id == null) continue; m[o.Id] = Object.fromEntries(Object.entries(o).filter(([k]) => k !== "Id").map(([k, v]) => [k, hash(JSON.stringify(v))])); }
}
// which files read each object type (O.Item, O.MagicSpell…)
const readers = (type) => files.filter((f) => f.endsWith(".js") && new RegExp("\\bO\\??\\.(" + type + ")\\b|\"" + type + "\"").test(fs.readFileSync(path.join(ROOT, f), "utf8")));

const now = { at: new Date().toISOString(), game, code: codeHash, data: dataHash };
if (!fs.existsSync(baseFile) || save) {
  fs.writeFileSync(baseFile, JSON.stringify(now));
  console.log(`Baseline saved: ${Object.keys(codeHash).length} cited game methods, ${Object.values(dataHash).reduce((a, m) => a + Object.keys(m).length, 0).toLocaleString("en-GB")} data objects` + (game.version ? ` (game ${game.version}${game.build ? ", build " + game.build : ""})` : "") + ".");
  process.exit(0);
}
const B = JSON.parse(fs.readFileSync(baseFile, "utf8"));
const list = (s) => [...s].sort().join(", ");
let changes = 0;
console.log(`Game ${B.game?.version || "?"} (build ${B.game?.build || "?"}, baseline from ${String(B.at).slice(0, 10)}) → ${game.version || "?"} (build ${game.build || "?"})\n`);

// code
const gone = Object.keys(B.code).filter((k) => !(k in codeHash));
const moved = Object.keys(B.code).filter((k) => k in codeHash && B.code[k] !== codeHash[k]);
const fresh = Object.keys(codeHash).filter((k) => !(k in B.code));
console.log(`GAME CODE: ${Object.keys(codeHash).length} cited methods · ${moved.length} changed · ${gone.length} gone`);
for (const k of moved) console.log(`  changed  ${k}  (cited in ${list(cites.get(k) || [])})`);
for (const k of gone) console.log(`  GONE     ${k}  (cited in ${list(cites.get(k) || [])}): renamed or removed, find what replaced it`);
if (fresh.length) console.log(`  ${fresh.length} newly cited since the baseline (not compared): ${fresh.slice(0, 8).join(", ")}${fresh.length > 8 ? "…" : ""}`);
if (moved.length) console.log(`  Read one with: node tools/il-dump.js "${dll}" <Type> <Method>`);
changes += moved.length + gone.length;

// data
console.log(`\nGAME DATA:`);
const allTypes = [...new Set([...Object.keys(B.data), ...Object.keys(dataHash)])].sort();
for (const t of allTypes) {
  const a = B.data[t] || {}, b = dataHash[t] || {};
  const added = Object.keys(b).filter((id) => !(id in a)), removed = Object.keys(a).filter((id) => !(id in b));
  const fields = new Map(); let changed = 0;
  for (const id of Object.keys(b)) if (id in a) {
    const fa = a[id], fb = b[id], ks = new Set([...Object.keys(fa), ...Object.keys(fb)]); let hit = false;
    for (const k of ks) if (fa[k] !== fb[k]) { hit = true; if (!fields.has(k)) fields.set(k, []); fields.get(k).push(id); }
    if (hit) changed++;
  }
  if (!added.length && !removed.length && !changed) continue;
  changes++;
  const rd = readers(t);
  console.log(`  ${t}: ${[added.length && `+${added.length} new`, removed.length && `−${removed.length} gone`, changed && `${changed} changed`].filter(Boolean).join(", ")}${rd.length ? `  (read by ${rd.join(", ")})` : "  (the app doesn't read this type)"}`);
  for (const [k, ids] of [...fields].sort((x, y) => y[1].length - x[1].length).slice(0, 6)) console.log(`      ${k}: ${ids.length} (${ids.slice(0, 4).join(", ")}${ids.length > 4 ? "…" : ""})`);
  if (added.length) console.log(`      new: ${added.slice(0, 6).join(", ")}${added.length > 6 ? "…" : ""}`);
  if (removed.length) console.log(`      gone: ${removed.slice(0, 6).join(", ")}${removed.length > 6 ? "…" : ""}`);
}
if (!changes) console.log("  nothing changed");
console.log(changes ? `\nNext: read the changed methods, fix what they change, run npm test, then save the new baseline with --save.` : "\nNothing the app depends on changed.");
process.exit(changes ? 1 : 0);
