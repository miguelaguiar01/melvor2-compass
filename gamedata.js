// Extracts Data/Packages/MelvorBase.json from the Godot data pack embedded in Melvor2.exe.
// Read-only; the result is cached in ./cache and refreshed when the game updates.
const fs = require("fs");
const path = require("path");

const { gameExe, dataDir, steamBuild } = require("./locate");
const CACHE_DIR = path.join(dataDir(), "cache");
const CACHE = path.join(CACHE_DIR, "MelvorBase.json");
const STAMP = path.join(CACHE_DIR, "MelvorBase.stamp");
const SUMMARY = path.join(CACHE_DIR, "MelvorBase.summary.json"); // what the last game data held (to diff on update)
const UPDATE = path.join(CACHE_DIR, "game-update.json");          // what changed at the last game update

function findPack(fd, size) {
  const CH = 64 << 20, buf = Buffer.alloc(CH + 64);
  for (let pos = 0; pos < size; pos += CH) {
    const n = fs.readSync(fd, buf, 0, CH + 64, pos);
    let i = -1;
    while ((i = buf.indexOf("GDPC", i + 1)) !== -1 && i < n) {
      if (i + 40 > n) continue;
      const fmt = buf.readUInt32LE(i + 4), major = buf.readUInt32LE(i + 8);
      if (fmt >= 2 && fmt <= 5 && major === 4) {
        // header: magic, format, version x3, flags (+20), file base (+24), directory offset (+32)
        return { base: pos + i, flags: buf.readUInt32LE(i + 20), fileBase: Number(buf.readBigUInt64LE(i + 24)), dirOfs: Number(buf.readBigUInt64LE(i + 32)) };
      }
    }
  }
  throw new Error("Godot data pack not found in Melvor2.exe");
}

function extract(wanted = "Data/Packages/MelvorBase.json") {
  const fd = fs.openSync(gameExe(), "r");
  try {
    const { size } = fs.fstatSync(fd);
    const pack = findPack(fd, size);
    if (pack.flags & 1) throw new Error("Data pack directory is encrypted (game update changed the format)");
    const head = Buffer.alloc(4);
    fs.readSync(fd, head, 0, 4, pack.base + pack.dirOfs);
    const count = head.readUInt32LE(0);
    const dir = Buffer.alloc(Math.min(64 << 20, size - (pack.base + pack.dirOfs)));
    fs.readSync(fd, dir, 0, dir.length, pack.base + pack.dirOfs + 4);
    let q = 0;
    for (let i = 0; i < count; i++) {
      const l = dir.readUInt32LE(q); q += 4;
      const p = dir.toString("utf8", q, q + l).replace(/\0+$/, ""); q += l;
      const off = Number(dir.readBigUInt64LE(q)); q += 8;
      const len = Number(dir.readBigUInt64LE(q)); q += 8 + 16;
      const fl = dir.readUInt32LE(q); q += 4;
      if (p === wanted) {
        if (fl & 1) throw new Error(wanted + " is encrypted");
        const out = Buffer.alloc(len);
        fs.readSync(fd, out, 0, len, pack.base + (pack.fileBase || 112) + off); // files are relative to the pack's file base (112 today)
        return out;
      }
    }
    throw new Error(wanted + " not found in data pack");
  } finally {
    fs.closeSync(fd);
  }
}

// The game's data, from the cache when the exe hasn't changed. Never leaves the app without data it already had:
// a damaged cache is extracted again; if extracting fails (game moved or not found, a new pack format), the last good
// copy is used and marked `_stale` with the reason, so the page can say so. A new copy replaces the old one only once it
// reads correctly, and is written to a temp file first (a crash mid-write can't leave a half file behind).
function readJson(p) { return JSON.parse(fs.readFileSync(p, "utf8").replace(/^\uFEFF/, "")); }
function writeSafe(p, data) { const tmp = p + ".tmp"; fs.writeFileSync(tmp, data); fs.renameSync(tmp, p); }
function loadGameData() {
  let stamp = null, why = null, noGame = null;
  try { stamp = String(fs.statSync(gameExe()).mtimeMs); } catch (e) { why = "Melvor Idle 2 wasn't found (" + e.message + ")"; if (e.code === "NO_GAME") noGame = e; }
  const cached = fs.existsSync(CACHE);
  if (cached && stamp && fs.existsSync(STAMP) && fs.readFileSync(STAMP, "utf8") === stamp) {
    try {
      const g = readJson(CACHE);
      if (!fs.existsSync(SUMMARY)) try { fs.writeFileSync(SUMMARY, JSON.stringify(summarize(g, stamp))); } catch {} // baseline for the next update
      return withCategoryLocks(g);
    } catch (e) { /* damaged cache: extract it again below */ }
  }
  if (stamp) {
    try {
      const buf = extract();
      const g = JSON.parse(buf.toString("utf8").replace(/^\uFEFF/, "")); // check it reads before replacing anything
      fs.mkdirSync(CACHE_DIR, { recursive: true });
      writeSafe(CACHE, buf);
      writeSafe(STAMP, stamp);
      try { noteGameUpdate(g, stamp); } catch (e) { console.error("game update notes:", e.message); }
      return withCategoryLocks(g);
    } catch (e) { why = "couldn't read the game's data (" + e.message + ")"; }
  }
  if (cached) {
    try { const g = withCategoryLocks(readJson(CACHE)); g._stale = why || "unknown"; return g; } catch (e) { why += "; the saved copy is damaged too"; }
  }
  throw noGame || new Error(why || "no game data"); // NO_GAME keeps locate.js's own message for the start-up dialog
}

// ---- "the game was updated": what's new in its data, so the planner can say what it picked up by itself and
// what it doesn't read yet. Per object type: its ids and the fields its objects use.
function summarize(g, stamp) {
  const types = {};
  for (const [k, arr] of Object.entries(g.Objects || {})) {
    if (!Array.isArray(arr)) continue;
    const fields = new Set();
    for (const o of arr) if (o && typeof o === "object") for (const f of Object.keys(o)) fields.add(f);
    types[k] = { ids: arr.map((o) => o?.Id).filter(Boolean), fields: [...fields].sort() };
  }
  return { stamp, version: gameVersion(), build: steamBuild(), types };
}
const displayName = (o) => (typeof o?.DisplayName === "string" ? o.DisplayName : o?.DisplayName?.Singular) || null;
function noteGameUpdate(g, stamp) {
  const now = summarize(g, stamp);
  let old = null; try { old = JSON.parse(fs.readFileSync(SUMMARY, "utf8")); } catch {}
  writeSafe(SUMMARY, JSON.stringify(now));
  if (!old?.types) return; // first run: nothing to compare with
  const byId = (k) => new Map((g.Objects[k] || []).map((o) => [o?.Id, o]));
  const added = {}, removed = {}, newFields = {}, newTypes = [], goneTypes = [];
  for (const [k, cur] of Object.entries(now.types)) {
    const was = old.types[k];
    if (!was) { newTypes.push({ type: k, count: cur.ids.length, names: cur.ids.slice(0, 8).map((id) => displayName(byId(k).get(id)) || id) }); continue; }
    const wasIds = new Set(was.ids), curIds = new Set(cur.ids), m = byId(k);
    const a = cur.ids.filter((id) => !wasIds.has(id)), r = was.ids.filter((id) => !curIds.has(id));
    if (a.length) added[k] = a.map((id) => ({ id, name: displayName(m.get(id)) }));
    if (r.length) removed[k] = r;
    const f = cur.fields.filter((x) => !was.fields.includes(x));
    if (f.length) newFields[k] = f;
  }
  for (const k of Object.keys(old.types)) if (!now.types[k]) goneTypes.push(k);
  // the exe can get a new date with nothing new in it (Steam "verify files", a re-download): no notice for that
  const same = old.version === now.version && old.build === now.build;
  if (same && ![added, removed, newFields].some((o) => Object.keys(o).length) && !newTypes.length && !goneTypes.length) return;
  const out = { id: stamp, at: Date.now(), from: { version: old.version, build: old.build }, to: { version: now.version, build: now.build }, added, removed, newFields, newTypes, goneTypes };
  writeSafe(UPDATE, JSON.stringify(out));
}
const gameUpdateInfo = () => { try { return JSON.parse(fs.readFileSync(UPDATE, "utf8")); } catch { return null; } };

// The game's version, from the exe's version resource ("ProductVersion" = e.g. 0.11.8.0). Read once per exe.
let verCache = null;
function gameVersion() {
  try {
    const exe = gameExe(), st = String(fs.statSync(exe).mtimeMs);
    if (verCache?.st === st) return verCache.v;
    const key = Buffer.from("ProductVersion\0", "utf16le"), fd = fs.openSync(exe, "r"), size = fs.fstatSync(fd).size, CH = 16 << 20;
    let v = null;
    try {
      // the resource section sits near the end of a PE file: scan backwards in overlapping chunks
      for (let end = size; end > 0 && !v; end -= CH - 256) {
        const start = Math.max(0, end - CH), b = Buffer.alloc(end - start); fs.readSync(fd, b, 0, b.length, start);
        const i = b.lastIndexOf(key);
        if (i >= 0) { let p = i + key.length; while (p < b.length - 1 && b.readUInt16LE(p) === 0) p += 2; let s = ""; while (p < b.length - 1) { const c = b.readUInt16LE(p); if (!c) break; s += String.fromCharCode(c); p += 2; } if (/^[0-9.]+$/.test(s)) v = s; }
        if (start === 0) break;
      }
    } finally { fs.closeSync(fd); }
    verCache = { st, v };
    return v;
  } catch { return null; }
}

// A recipe is only open when its category (and subcategory) is too: e.g. Astral Jewellery needs an Astrology
// major node, Ironsteel/Dragonrune gear another, super potions a shop research. The game keeps those locks on the
// category, so copy them onto each recipe; every model, route and guild check then sees them.
// A level lock on the same skill keeps the higher of the two (the recipe's own is usually higher).
// "A or B" locks: a condition marked IsOr belongs with the one before it (ConditionGroup..ctor, OrConditionGroup). Gives a
// plain all-of list where each such pair is one { Type: AnyOf, Data: { Any: [...] } }
function anyOf(reqs) {
  const out = [];
  for (const q of reqs || []) if (q.Data?.IsOr && out.length) {
    const last = out[out.length - 1];
    out[out.length - 1] = { Type: "MelvorBase:AnyOf", Data: { Any: [...(last.Type === "MelvorBase:AnyOf" ? last.Data.Any : [last]), q] } };
  } else out.push(q);
  return out;
}
function withCategoryLocks(g) {
  const O = g?.Objects; if (!O) return g;
  require("./names").fill(O);
  // which stones and essences the special pickaxes give (Mining's own settings)
  try { const E = g.EntityConfig?.["MelvorBase:Mining"] || {}, find = (o, k) => (!o || typeof o !== "object" ? null : Array.isArray(o[k]) ? o[k] : Object.values(o).reduce((a, v) => a || find(v, k), null)), ids = (k) => (find(E, k) || []).map((x) => x.Id || x);
    Object.assign(require("./models").MINING_SIDE, { stone: ids("StoneItems"), essence: ids("EssenceItems") }); } catch {}
  // a constellation's second lock ("Mining 8 or Strength 8": AstrologyActionComponent.AreConstellationRequirementsMet needs both)
  for (const c of O.AstrologyConstellation || []) if (c.SecondaryRequirements?.length) c.Requirements = [...(c.Requirements || []), ...anyOf(c.SecondaryRequirements)];
  const byList = (k) => new Map((O[k] || []).filter((c) => c?.Id && c.Requirements?.length).map((c) => [c.Id, c]));
  const recipeCat = byList("RecipeCategory"), recipeSub = byList("RecipeSubcategory"), farmCat = byList("FarmingCategory"), huntLoc = byList("HuntingLocation"), thiefLoc = byList("ThievingLocation");
  const short = (s) => String(s || "").replace(/^MelvorBase:/, "");
  // the game only offers the recipes its skills list (EntityConfig; ArtisanActionComponent.PopulateActiveRecipes): a few are in
  // the data but nowhere in the game (Bone Arrows in Beastcrafting)
  const offered = new Set(Object.values(g.EntityConfig || {}).flatMap((e) => [...(e?.Recipes || []), ...(e?.GrainMillRecipes || [])]).map((r) => short(r?.Id || r)));
  for (const k of Object.keys(O)) if (/Recipe$/.test(k) && Array.isArray(O[k]) && O[k].some((r) => offered.has(r?.Id))) O[k] = O[k].filter((r) => !r?.Id || offered.has(r.Id));
  // some recipes point to a picture that isn't in the game (Illness Cure I since 0.11.9, Mullet Stew): show the item's own
  const pic = new Map((O.Item || []).filter((i) => i.Icon).map((i) => [i.Id, i.Icon]));
  for (const k of ["HerbloreRecipe", "CookingRecipe"]) for (const r of O[k] || []) if (pic.has(r.Id)) r.Icon = pic.get(r.Id);
  const key = (q) => q.Type === "MelvorBase:Level" ? "L|" + q.Data?.Component?.Entity : q.Type + "|" + JSON.stringify(q.Data);
  for (const k of Object.keys(O)) {
    if (!Array.isArray(O[k]) || !/Recipe$|PotionGroup$|Animal$/.test(k)) continue;
    // a Hunting area has locks of its own too (the Torag Grounds, the Moonlit Hills: ActiveHuntingAnimal checks both), and so
    // has a Thieving one (the Mage Tower wants a wizard hat and robes on your toolbelt, the Gol Camp Hunting 80)
    const cats = k === "FarmingRecipe" ? [farmCat] : k === "ThievingRecipe" ? [thiefLoc] : k === "HuntingAnimal" ? [huntLoc] : [recipeCat, recipeSub];
    for (const r of O[k]) {
      if (!r || typeof r !== "object") continue;
      const extra = [];
      for (const f of k === "HuntingAnimal" ? ["Location"] : ["Category", "Subcategory"]) {
        const id = short(r[f]); if (!id) continue;
        const c = cats.map((m) => m.get(id)).find(Boolean);
        if (c) for (const q of c.Requirements) extra.push({ ...q, FromCategory: c.DisplayName || c.Id });
      }
      if (!extra.length) continue;
      const reqs = [...(r.Requirements || [])];
      for (const q of extra) {
        const i = reqs.findIndex((x) => key(x) === key(q));
        if (i < 0) reqs.push(q);
        else if (q.Type === "MelvorBase:Level" && (q.Data?.Level || 0) > (reqs[i].Data?.Level || 0)) reqs[i] = q;
      }
      r.Requirements = reqs;
    }
  }
  return g;
}

// ---- icons: res://... .png -> its .import -> .ctex -> embedded WebP (read-only, cached in memory) ----
let PACK = null;
function pack() {
  if (PACK) return PACK;
  const fd = fs.openSync(gameExe(), "r");
  const { size } = fs.fstatSync(fd);
  const p = findPack(fd, size);
  const head = Buffer.alloc(4);
  fs.readSync(fd, head, 0, 4, p.base + p.dirOfs);
  const count = head.readUInt32LE(0);
  const dir = Buffer.alloc(Math.min(64 << 20, size - (p.base + p.dirOfs)));
  fs.readSync(fd, dir, 0, dir.length, p.base + p.dirOfs + 4);
  const files = new Map();
  let q = 0;
  for (let i = 0; i < count; i++) {
    const l = dir.readUInt32LE(q); q += 4;
    const name = dir.toString("utf8", q, q + l).replace(/\0+$/, ""); q += l;
    const off = Number(dir.readBigUInt64LE(q)); q += 8;
    const len = Number(dir.readBigUInt64LE(q)); q += 8 + 16 + 4;
    files.set(name, { off, len });
  }
  PACK = { fd, base: p.base, files };
  return PACK;
}
function readPacked(name) {
  // (the data spells a few pictures with other capitals than the pack: GroundDreamLeaf.png)
  const P = pack(), f = P.files.get(name) || P.files.get((P.byLower = P.byLower || new Map([...P.files.keys()].map((k) => [k.toLowerCase(), k]))).get(name.toLowerCase()));
  if (!f) return null;
  const b = Buffer.alloc(f.len);
  fs.readSync(P.fd, b, 0, f.len, P.base + 112 + f.off);
  return b;
}
const ICONS = new Map();
function icon(resPath) {
  const name = String(resPath || "").replace(/^res:\/\//, "");
  if (!/^Assets\/[\w\/ .()'-]+\.(png|svg)$/.test(name) || /missing_artwork/.test(name)) return null;
  if (ICONS.has(name)) return ICONS.get(name);
  let out = null;
  try {
    const imp = readPacked(name + ".import");
    const m = imp && imp.toString("utf8").match(/path(?:\.s3tc|\.etc2)?="res:\/\/(.+?\.ctex)"/);
    const c = m && readPacked(m[1]);
    const i = c ? c.indexOf("WEBP") : -1;
    if (i >= 8) out = { type: "image/webp", body: c.subarray(i - 8, i - 8 + 8 + c.readUInt32LE(i - 4)) };
    else if (c) { const k = c.indexOf(Buffer.from([0x89, 0x50, 0x4e, 0x47])); if (k >= 0) out = { type: "image/png", body: c.subarray(k) }; }
  } catch { out = null; }
  if (out || ICONS.size < 5000) ICONS.set(name, out); // icons that don't exist are remembered only up to a point (bounded memory)
  return out;
}

// the game's install stamp, and forgetting the old pack after a game update
const exeStamp = () => { try { return String(fs.statSync(gameExe()).mtimeMs); } catch { return null; } };
function resetPack() { try { if (PACK) fs.closeSync(PACK.fd); } catch {} PACK = null; ICONS.clear(); }
module.exports = { loadGameData, anyOf, icon, exeStamp, resetPack, gameUpdateInfo, gameVersion };
