// Melvor Idle 2 live dashboard server. Reads the save the game writes every 10 s (read-only)
// and serves http://127.0.0.1:8765
const fs = require("fs");
const path = require("path");
const http = require("http");
const { parseSave } = require("./melvor-save");
const { loadGameData, icon, exeStamp, resetPack, gameUpdateInfo, gameVersion } = require("./gamedata");
const { allModels, price } = require("./models");
const { upgradePlan, wallet, rareGpHr, goldRate } = require("./upgrades");
const { hoursToLevel } = require("./starnodes");
const { combatState, quiver, currentTask } = require("./combatstate");
const { Worker } = require("worker_threads");
const M = require("./mechanics");
const { combatModel } = require("./combat");
const { guildModel, decodeGuild, liveDone } = require("./guild");
const { extraModels, bankItems, stockItems, opensOf } = require("./skills2");
const { autoEatShare, eatHeal, foodOf, killRisk, rowRisk, safeHpLevel } = require("./danger");
const { combatUse, slayerFor, prayerFor, makingHours } = require("./supply");
const { isSet, setsOf } = require("./clothes");
const { craftOf, nextCraft } = require("./craft");
const belt = require("./belt");
const { questModel, decodeQuests } = require("./quests");
const { completion } = require("./completion");
const { spare } = require("./spare");
const { saveSeen, track: trackSession, gained, watch, goldCheck, dropSpread, expectedRate, between, clocks, addSnap, runStart, liveRate } = require("./session");

let PORT = Number(process.env.PORT) || 8765; // moves up by one while another program holds it (see the end of this file)
const { saveRoot, dataDir, steamBuild } = require("./locate");
const SAVE_ROOT = saveRoot();
const HISTORY = path.join(dataDir(), "history.jsonl");
// your settings (settings.js): the Settings page changes them through POST /api/settings; main.js reads them for the
// tray and Windows start-up (exports.settings / exports.setSettings / exports.hooks)
const SET = require("./settings");
const REPORT = require("./report");
const SETTINGS_FILE = path.join(dataDir(), "settings.json");
let settings = SET.load(SETTINGS_FILE);
// "Use less CPU": planner threads only (no helpers). An env value set by hand always wins.
const ENV_THREADS = process.env.MELVOR_PLANNER_THREADS;
const applyCpu = () => { if (ENV_THREADS == null || ENV_THREADS === "") { if (settings.app.lessCpu) process.env.MELVOR_PLANNER_THREADS = "0"; else delete process.env.MELVOR_PLANNER_THREADS; } };
applyCpu();
let ranksRead = null; // the save that was read again because its guild ranks were new
let lastGuildRanks = null, lastGuildEarned = null; // ranks you have + guild points per skill (the Guild page's numbers)
// what the current activity gave you since you started it (session.js); kept on disk so a restart doesn't lose the start
const SESSION = path.join(dataDir(), "session.json");
let session = null, sessionWrite = 0; try { session = JSON.parse(fs.readFileSync(SESSION, "utf8")); if (!session?.base?.items) session = null; } catch { session = null; }
const LIVE_WINDOW_MS = 15 * 60 * 1000;
const CHECKS = path.join(dataDir(), "checks.json");
// ---- versions: the planner's own (with its changelog), the game's, and the save format the decoder knows
const APP = (() => { let changelog = []; try { changelog = JSON.parse(fs.readFileSync(path.join(__dirname, "changelog.json"), "utf8")); } catch {} return { version: require("./package.json").version, changelog }; })();
const KNOWN_SAVE_VERSION = 34, OLDEST_SAVE_VERSION = 33; // the save formats melvor-save.js knows (34 = game 0.11.9: only the pet records got longer)
const SHAPE = path.join(dataDir(), "cache", "save-shape.json"); // the save's parts (components) when first seen
let shape = null; try { shape = JSON.parse(fs.readFileSync(SHAPE, "utf8")); } catch {}
let saveFormat = null;
function checkSaveFormat(parsed) {
  const names = Object.keys(parsed.components || {}).sort();
  if (!shape) { shape = { version: parsed.version, components: names }; try { fs.mkdirSync(path.dirname(SHAPE), { recursive: true }); fs.writeFileSync(SHAPE, JSON.stringify(shape)); } catch {} }
  const newParts = names.filter((n) => !shape.components.includes(n)).map((n) => n.replace(/^MelvorBase:/, ""));
  saveFormat = { version: parsed.version, known: KNOWN_SAVE_VERSION, ok: parsed.version >= OLDEST_SAVE_VERSION && parsed.version <= KNOWN_SAVE_VERSION, newParts };
}
let gameInfo = null;
let dataWarning = null; // set when the game's data couldn't be read and the last good copy is in use (gamedata.js _stale)
const readGameInfo = () => { try { gameInfo = { version: gameVersion(), build: steamBuild(), update: gameUpdateInfo() }; } catch (e) { gameInfo = { error: String(e) }; } };
let checks = {}; try { checks = JSON.parse(fs.readFileSync(CHECKS, "utf8")); } catch {}
// gold checks saved before gpV 2 measured gold another way: drop their numbers
for (const k of Object.values(checks)) if (k && k.gpV !== 2) { k.gpMeasured = null; k.gpPredicted = null; }

// ---- XP curve (confirmed from game code: 0.25 * sum floor(L + 300 * 2^(L/7))) ----
const XP_TABLE = [0, 0]; // XP_TABLE[L] = XP needed to reach level L
{ let pts = 0; for (let l = 1; l < 120; l++) { pts += Math.floor(l + 300 * Math.pow(2, l / 7)); XP_TABLE[l + 1] = Math.floor(pts / 4); } }
const levelOf = (xp) => { let l = 1; while (l < 99 && XP_TABLE[l + 1] <= xp) l++; return l; };

// every save in the saves folders, newest first: { p, m, id, folder } (it only looks; it never touches them)
function scanSaves() {
  const out = [];
  let folders = []; try { folders = fs.readdirSync(SAVE_ROOT); } catch { return out; }
  for (const folder of folders) {
    const dir = path.join(SAVE_ROOT, folder, "saves");
    let files; try { files = fs.readdirSync(dir); } catch { continue; }
    for (const f of files) {
      if (!/^save_.*\.sav$/.test(f)) continue;
      const p = path.join(dir, f);
      try { out.push({ p, m: fs.statSync(p).mtimeMs, id: path.basename(f, ".sav"), folder }); } catch {} // deleted meanwhile
    }
  }
  return out.sort((a, b) => b.m - a.m);
}
let lastScan = [], pinMissing = false;
// The game writes a save by moving the old one away first, so for a few milliseconds there is none. A look in that moment
// must not switch to another character: a save counts as gone only after 8 seconds
const lastSeen = new Map(); // id -> { s: what scanSaves said of it, at }
function lookForSaves() {
  const now = Date.now(), all = scanSaves(), have = new Set(all.map((s) => s.id));
  for (const s of all) lastSeen.set(s.id, { s, at: now });
  for (const [id, x] of lastSeen) if (!have.has(id)) { if (now - x.at >= 0 && now - x.at < 8000) all.push(x.s); else lastSeen.delete(id); }
  return all.sort((a, b) => b.m - a.m);
}
// the save to plan: the one picked in Settings (while it exists), else the one written last (the character you play)
function findSave() {
  // no save yet: say so instead of "starting" forever
  const none = () => { if (state.status !== "ok") state = { status: "nosave", message: "No Melvor Idle 2 save yet. Start the game and load your character: the app picks it up within a few seconds.", where: SAVE_ROOT }; return null; };
  const all = lastScan = lookForSaves();
  const pin = settings.char ? all.find((s) => s.id === settings.char) : null;
  pinMissing = !!settings.char && !pin;
  return pin || all[0] || none();
}
// the character switcher's list: name, total level and what each save was doing. The save being planned is filled in by
// refresh(); the others are read once per change of their file (they don't change while you play someone else)
const saveInfo = new Map(); let infoBusy = false;
// which path of the course you are running ("Simple" or "Advanced"): Agility.Action starts with the ids of the training
// spot, the course and the path (Evade3, Evade3SimplePath). null when the start of the blob doesn't name the course
function agilityPath(c, action) {
  const raw = c?.["MelvorBase:Agility"]?.Action?._raw, course = String(action || "").replace(/\s+/g, "");
  if (!raw || !course) return null;
  const b = Buffer.from(raw.slice(0, 400), "hex"), ids = [];
  for (let p = 0; p < b.length && ids.length < 3; p++) {
    const l = b[p]; if (l < 4 || p + 1 + l > b.length) continue;
    const s = b.toString("latin1", p + 1, p + 1 + l); if (/^MelvorBase:\w+$/.test(s)) { ids.push(s); p += l; }
  }
  const m = ids.map((s) => s.match(/^MelvorBase:(\w+?)(Simple|Advanced)Path$/)).find((x) => x && x[1].toLowerCase() === course.toLowerCase());
  return m ? m[2] : null;
}
// is bait on for the animal you're hunting? Hunting.Action holds a record per animal (ActiveHuntingAnimal.WriteTo): tracks,
// step and steps (int32 each), the trap (a flag, then its id), a flag, the species the same way, the state (int32), then
// "use bait". null when it can't be read
function huntBait(c, action) {
  const raw = c?.["MelvorBase:Hunting"]?.Action?._raw, want = String(action || "").replace(/[^A-Za-z0-9]/g, "").toLowerCase();
  if (!raw || !want) return null;
  const b = Buffer.from(raw, "hex");
  for (let p = 0; p < b.length; p++) {
    const l = b[p]; if (l < 12 || p + 5 + l > b.length) continue;
    const m = /^MelvorBase:(\w+)$/.exec(b.toString("latin1", p + 1, p + 1 + l)); if (!m || m[1].toLowerCase() !== want) continue;
    const at = p + 5 + l, end = at + b.readInt32LE(p + 1 + l); if (end > b.length || end < at + 29) return null;
    let q = at + 12;
    if (b[q++]) q += 1 + b[q]; // the trap
    q++;
    if (b[q++]) q += 1 + b[q]; // the species
    q += 4;
    return q < end && b[q] < 2 && end - q === 11 ? !!b[q] : null;
  }
  return null;
}
const infoOf = (r) => { let level = 0; for (const v of Object.values(r.components || {})) if (v && typeof v.Experience === "number") level += levelOf(v.Experience); return { name: r.who?.name || null, slot: r.who?.slot || null, level, skill: r.header?.skill || null, action: r.header?.action || null }; };
async function readSaveInfo(force) {
  if (infoBusy) return; infoBusy = true;
  try {
    for (const s of lastScan) {
      const k = saveInfo.get(s.id);
      if (s.id === state.char || (!force && k && k.m === s.m && (k.ok || k.fails >= 3))) continue;
      try { saveInfo.set(s.id, { m: s.m, ok: true, ...infoOf(await parseSave(s.p)) }); }
      catch { saveInfo.set(s.id, { ...(k?.m === s.m ? k : {}), m: s.m, ok: false, fails: (k?.m === s.m ? k.fails || 0 : 0) + 1 }); } // mid-write: tried again next time
    }
  } finally { infoBusy = false; }
}
const savesList = () => ({
  where: SAVE_ROOT, pinMissing,
  list: lastScan.map((s) => { const i = saveInfo.get(s.id) || {}; return { id: s.id, at: s.m, name: i.name || null, slot: i.slot || null, level: i.level || null, skill: i.skill || null, action: i.action || null, current: s.id === state.char, pinned: s.id === settings.char }; }),
});

let game = loadGameData(), gameStamp = game._stale ? null : exeStamp(), gameLoadedAt = Date.now(), lastStampCheck = 0;
dataWarning = game._stale || null;
const short = (id) => (id || "").replace(/^MelvorBase:/, "");

// ---- icon lookup: game object Id -> its res:// image (recipe/enemy/etc first, items last) ----
const ICON_OF = new Map(), ITEM_ICON = new Map(), ITEM_NAME = new Map(), FOOD_HEAL = new Map(), ITEM_GEAR = new Set();
let SKILL_ICON = {};
function indexGame() {
  ICON_OF.clear(); ITEM_ICON.clear(); ITEM_NAME.clear(); FOOD_HEAL.clear();
  const pick = (o) => [o.Icon, o.Media, o.Sprite].find((p) => typeof p === "string" && !/missing_artwork/.test(p));
  for (const [type, arr] of Object.entries(game.Objects)) {
    if (!Array.isArray(arr)) continue;
    for (const o of arr) {
      const p = o && o.Id && pick(o);
      if (!p) continue;
      if (type === "Item") ITEM_ICON.set(o.Id, p);
      else if (!ICON_OF.has(o.Id)) ICON_OF.set(o.Id, p);
    }
  }
  for (const i of game.Objects.Item) {
    if (i.Capabilities?.["MelvorBase:Equipment"]) ITEM_GEAR.add("MelvorBase:" + i.Id);
    ITEM_NAME.set("MelvorBase:" + i.Id, i.DisplayName?.Singular || i.DisplayName || i.Id);
    const h = i.Capabilities?.["MelvorBase:Food"]?.BaseHealing; if (h > 0) FOOD_HEAL.set("MelvorBase:" + i.Id, h);
  }
  SKILL_ICON = Object.fromEntries((game.Objects.SkillNavigationOption || []).map((n) => [n.Id, n.Icon]));
}
indexGame(); readGameInfo();
// a game update replaces Melvor2.exe: re-read its data, icons and the planners' copies (checked once a minute)
function checkGameUpdate() {
  if (Date.now() - lastStampCheck < 60e3) return;
  lastStampCheck = Date.now();
  const st = exeStamp(); if (!st || st === gameStamp || st === badStamp) return;
  try {
    const g2 = loadGameData();
    if (g2._stale) { dataWarning = g2._stale; badStamp = st; return; } // keep what we have and try again in a minute
    game = g2; gameStamp = st; gameLoadedAt = Date.now(); dataWarning = null; spreads.clear(); WEAPON_TYPES = STANCES = null;
    resetPack(); indexGame();
    resetPlans();
    lastMtime = null; // recompute everything with the new data
    readGameInfo(); // the "game updated" notice: what's new in its data
    console.log("Game updated: data reloaded");
  } catch (e) { noteErr("game update", e); }
}
const toUrl = (p) => (p ? "/icon?p=" + encodeURIComponent(p.replace(/^res:\/\//, "")) : null);
const skillIcon = (name) => toUrl(SKILL_ICON[name] || (name === "Defence" ? "res://Assets/Icons/Defence_64.png" : "res://Assets/Icons/" + name + ".png"));
function rowIcon(r) {
  const own = ICON_OF.get(r.id) || ITEM_ICON.get(r.id);
  if (own) return toUrl(own);
  const first = Object.keys(r.items || {})[0];
  return first ? toUrl(ITEM_ICON.get(short(first))) : null;
}

// ---- state ----
let snapshots = [], histChar = null; // {t, c: save id, xp:{skill:xp}, g and w: the game's own clocks (session.js)}
let otherSnaps = []; const otherSessions = {}; // the other characters' last day, for when you switch back
let state = { status: "starting" };
// the last problem, kept outside `state` (which is rebuilt on every refresh) and served with it; a refresh that reads the
// save clears it again, so it only shows while something is still wrong
let lastErr = null, lastStack = null, saveFails = 0, badStamp = null;
// lastStack goes only into a bug report (Report a problem), never into the state
const noteErr = (where, e) => { lastErr = { where, msg: String(e?.message || e).split("\n")[0], at: Date.now() }; lastStack = e?.stack ? String(e.stack) : null; console.error(where + ":", e?.stack || e); };
// a planner that fails keeps its last good plan (marked `failed`), so one bad re-plan never wipes the page
const keepOk = (prev, err, key) => prev?.status === "ok" ? { ...prev, computing: false, key: key ?? prev.key, failed: { error: String(err), at: Date.now() } } : { status: "error", key: key ?? null, error: String(err), at: Date.now() };

// ---- Agility route planner: runs in a worker, re-run only when levels, gear or food change ----
let agility = { status: "waiting" }, agBusy = false, agPart = false, agPending = null, agWorker = null;
// every item that can go on the Agility toolbelt ("MelvorBase:<id>")
let agiGearMemo = null;
const agiGear = () => {
  if (agiGearMemo?.O !== game.Objects) agiGearMemo = { O: game.Objects, ids: game.Objects.Item.filter((i) => /^MelvorBase:Agility/.test(i.Capabilities?.["MelvorBase:Toolbelt"]?.FitsInSlot || "")).map((i) => "MelvorBase:" + i.Id) };
  return agiGearMemo.ids;
};
let agiSeen = { v: null, at: 0 }; // Arena tokens and XP when the plan was last made for them: looked at again after 30 minutes, if they moved
function agilityKey(c) {
  const A = c["MelvorBase:Agility"]; if (!A) return null;
  const tl = Object.values(A.Techniques || {}).map((x) => M.levelFrom(M.techniqueXp, x, 40)).join(",");
  const raws = (o) => Object.values(o || {}).map((v) => (v && v._raw) || "").join("");
  let nodes = ""; try { nodes = Object.values(M.astrologyState(game.Objects, c)).flatMap((a) => [...a.minors, ...a.majors]).join(); } catch {}
  // the rest of what its plan starts from: set pieces and Arena tokens in the bank, guild rank
  let bank = ""; try {
    const b = bankItems(c), v = (b["MelvorBase:ArenaRewardToken"] || 0) + "|" + Math.floor(A.Experience || 0);
    if (v !== agiSeen.v && Date.now() - agiSeen.at > 1800e3) agiSeen = { v, at: Date.now() };
    bank = agiGear().filter((id) => b[id] > 0).length + "," + agiSeen.at;
  } catch {}
  const rank = [...(lastGuildRanks || [])].filter((id) => /^Agility/.test(id)).sort().join();
  return bank + "|" + rank + "|" + levelOf(A.Experience || 0) + "|" + tl + "|" + raws(A.Toolbelt) + "|" + ((A.Food && A.Food._raw) || "") + "|" + raws(A.Pets) + "|" + nodes;
}
// Careful: the biggest hit auto-eat covers at today's Hitpoints (safe courses come first while Hitpoints is low)
const agSafeHit = () => (SET.planOpts(settings).careful !== false && health ? health.eatAt : null);
// and what it covers once the fights in the plan are done (a stance gives Hitpoints about a third of its own XP: counted a little low, so it's never a level they don't reach), then at
// Hitpoints 99: the Agility route only uses courses that are safe by then (agility.js `laterHits`)
const agLaterHits = (c) => {
  const xp = (s) => c["MelvorBase:" + s]?.Experience || 0, skip = SET.skipped(settings), of = { Melee: ["Attack", "Strength", "Defence"], Ranged: ["Ranged"], Magic: ["Magic"] };
  let hp = xp("Hitpoints"); for (const [st, sks] of Object.entries(of)) if (![...skip].includes(st)) for (const s of sks) hp += 0.32 * Math.max(0, XP_TABLE[99] - xp(s));
  return [...new Set([Math.min(99, levelOf(hp)), 99])].map((l) => Math.round(health.share * 10 * l));
};
function kickAgility(c) {
  const k0 = agilityKey(c), safe = agSafeHit(), later = safe == null ? [] : agLaterHits(c), key = k0 && k0 + "|safe " + [safe, ...later].join();
  if (!key || key === agility.key || (agBusy && key === agBusy)) return;
  if (agBusy) { agPending = c; return; }
  if (!agWorker) {
    const w = agWorker = new Worker(path.join(__dirname, "agility-worker.js"));
    w.on("message", (m) => {
      if (w !== agWorker) return; // stopped meanwhile: its answer is about another character or older data
      agility = m.ok ? { status: "ok", key: m.key, at: Date.now(), ...(m.part ? { computing: true } : {}), ...m.r } : keepOk(agility, m.error, m.key);
      markAgility();
      state.agility = agility;
      agPart = !!m.part;
      if (m.part) { if (!agPending) kickMaster(); return; } // the Plan's own route is in: its other variants are still on their way
      agBusy = false;
      if (agPending) { const p = agPending; agPending = null; kickAgility(p); }
      kickMaster(); // the whole-game plan may be waiting for this, or was made with hours that are off by now
    });
    w.on("error", (e) => { if (w !== agWorker) return; agility = keepOk(agility, e, agBusy || null); state.agility = agility; agBusy = false; agWorker = null; kickMaster(); });
  }
  agBusy = key; agPart = false; busySince.ag = Date.now();
  agility = { ...agility, computing: true };
  agWorker.postMessage({ components: c, key, budgetMs: 12000, safeHit: safe, laterHits: later });
}

// ---- per-skill routes to 99 + Mastery Guild: run in a worker, re-run when levels, shop, ranks, gear or nodes
// change (and every 30 minutes, so bank changes count) ----
let rtAgHours = null, rtAgGate = 0; // the Agility hours and Hitpoints wait the newest whole-game plan was made with
// Agility's own plan has hours it didn't have then (off by over 5%), or waits for another Hitpoints level
const agMoved = () => { const h = agHoursOf(agility); return h > 0 && (rtAgHours == null || Math.abs(h - rtAgHours) > Math.max(1, 0.05 * rtAgHours) || agGateOf(agility) !== rtAgGate); };
const agHoursOf = (a) => a?.scenarios?.find((x) => x.key === "light-fast")?.hours ?? null;
// the biggest hit of each step of the Agility route, and the Hitpoints level the whole-game plan waits for because of
// them (master.js; only levels up to 99 count): a new level re-runs the plan
const agHitsOf = (a) => (a?.scenarios?.find((x) => x.key === "light-fast")?.steps || []).filter((s) => !s.buy && s.maxHit > 0).map((s) => s.maxHit);
// Careful with Hitpoints low: safe courses now (to safeTo), then the rest of the route, whose hits are the ones that wait
const agSplitOf = (a) => { const sc = a?.scenarios?.find((x) => x.key === "light-fast"); return sc?.safeTo ? { safeTo: sc.safeTo, safeHours: sc.safeHours, restHours: sc.hours - sc.safeHours, restHits: sc.steps.filter((s) => !s.buy && !s.safeNow && s.maxHit > 0).map((s) => s.maxHit) } : null; };
// the technique XP the Agility route ends with: phase 2 starts from it, not from the save
const agTechsOf = (a) => { const st = (a?.scenarios?.find((x) => x.key === "light-fast")?.steps || []).filter((s) => !s.buy && s.endTxp); return st.length ? st[st.length - 1].endTxp : null; };
// the Agility Marks that route earns on the way: they buy the clothes in the plan (clothes.js)
const agMarksOf = (a) => { const L = (a?.scenarios?.find((x) => x.key === "light-fast")?.steps || []).filter((s) => !s.buy), sum = (l) => Math.floor(l.reduce((x, s) => x + (s.marks || 0), 0)); return { all: sum(L), safe: sum(L.filter((s) => s.safeNow)), rest: sum(L.filter((s) => !s.safeNow)) }; };
const agGateOf = (a) => { let g = 0; if (health) for (const h of agHitsOf(a)) { const l = safeHpLevel(h, health.share); if (l && l <= 99) g = Math.max(g, l); } const sp = agSplitOf(a); return g + (sp ? "|" + sp.safeTo + ":" + Math.round(sp.safeHours) : ""); };
let routes = { status: "waiting" }, rtBusy = false, rtPending = null, rtWorker = null, master = { status: "waiting" };
// The whole-game plan needs the routes, the fights (runes and arrows) and the Agility course. They are worked out side by
// side, so it waits until all are in and is made once, instead of again for each. MAX_HOLD: then it goes with what's there.
// mDue: plans on their way from the worker; rtRun: which set of routes the worker has (0 = none yet)
let mDue = 0, rtRun = 0, mHeld = 0, mTimer = null;
const MAX_HOLD = 25e3;
// what the fights need, without the styles you left out in Settings (all of them when combat is off)
const useOf = (cp) => (cp?.status === "ok" ? combatUse(cp, SET.skipped(settings)) : null);
function kickMaster() {
  if (!rtWorker || rtBusy || !rtRun) return; // new routes are on their way: they ask again when they're in
  const use = useOf(combatPlanS), sig = rtRun + "|" + (use ? use.sig : "");
  if (mAsked === sig && !agMoved()) { // the plan made, or being made, already has these numbers
    if (mHeld) { noHold(); if (!mDue) { master = { ...master, computing: false }; state.master = master; } }
    return;
  }
  settling(); master = { ...master, computing: true }; state.master = master;
  if (cpBusy || (agBusy && !agPart)) {
    mHeld = mHeld || Date.now(); const wait = MAX_HOLD - (Date.now() - mHeld);
    clearTimeout(mTimer); if (wait > 0) { mTimer = setTimeout(kickMaster, wait); return; }
  }
  noHold(); mAsked = sig; mDue++; busySince.rt = Date.now(); rtAgHours = agHoursOf(agility); rtAgGate = agGateOf(agility);
  rtWorker.postMessage({ masterOnly: true, combatUse: use, agi: { agilityHours: rtAgHours || null, agilityHits: agHitsOf(agility), agilitySplit: agSplitOf(agility), agilityTechs: agTechsOf(agility), agilityMarks: agMarksOf(agility) } });
}
const noHold = () => { clearTimeout(mTimer); mTimer = null; mHeld = 0; };
let mAsked = null; // which routes and combat numbers the newest whole-game plan was asked to use
function routesKey(c, BON) {
  const lv = Object.entries(c).filter(([, v]) => v && typeof v.Experience === "number").map(([k, v]) => short(k) + levelOf(v.Experience)).join(",");
  const set = (x) => [...(x || [])].sort().join(","), bankNow = bankItems(c);
  // finished guild tasks too: what's left of a guild changes with each one
  let done = 0; for (const [cid, comp] of Object.entries(c)) if (comp?.MasteryGuild?._raw) try { for (const [id, r] of Object.entries(decodeGuild(comp.MasteryGuild._raw))) if (liveDone(game.Objects, id, r)) done++; } catch {}
  return [lv, done, set(BON.ownedShop), set(BON.ranks), set(BON.equipped), [...setsOf(game.Objects).flatMap((s) => s.pieces.map((p) => p.id)), ...belt.piecesOf(game.Objects).map((p) => p.item)].filter((id) => bankNow["MelvorBase:" + id] > 0).join(","), set(BON.nodes), set(BON.pets), SET.planSig(settings), Math.floor(Date.now() / 1800e3)].join("|");
}
// materials a step uses: their icons, and names for what each gathered item is made from
function decoUse(list) {
  const ic = (id) => toUrl(ITEM_ICON.get(short(id)) || ICON_OF.get(short(id)));
  for (const u of list || []) { u.icon = ic(u.id); for (const x of u.from || []) { x.item = ITEM_NAME.get(x.id) || short(x.id); x.icon = ic(x.id); } }
}
// clothes and gloves for Agility Marks (clothes.js): the picture of the shirt, or the gloves. Toolbelt gear (belt.js): its own
const setIcon = (id) => (belt.isGear(id) ? toUrl(ITEM_ICON.get(belt.itemOf(id))) : isSet(id) ? toUrl(ITEM_ICON.get(short(id).slice(4) + "Body") || ITEM_ICON.get(short(id).slice(4))) : null);
// the things to get before a step (a skill's gathering, a fight's food, runes and ammo) show the item's own picture
function decoGather(st) {
  const L = [...(st.segments || []).flatMap((sg) => sg.gather || []), ...(st.supply || []).flatMap((q) => [q?.main, ...(q?.stops || [])]).flatMap((q) => q?.rows || [])];
  for (const g of L) if (g.id && g.item) g.icon = toUrl(ITEM_ICON.get(short(g.id)) || ICON_OF.get(short(g.id)));
}
// the Guild page's task materials get the same icons
// (every fight that would do is only for guild.js itself: a megabyte the page never reads)
function decoGuild(g) { for (const t of g?.tasks || []) { decoUse(t.matUse); delete t.cands; } for (const t of g?.combatGuild?.tasks || []) delete t.cands; return g; }
function decorateRoutes(r) {
  const iconOf = new Map();
  for (const m of [...(state.models || []), ...(state.extras || [])]) for (const row of m.rows || []) iconOf.set(m.skill + "|" + (row.pathId || row.id), row.icon);
  const ic = (id) => toUrl(ITEM_ICON.get(short(id)) || ICON_OF.get(short(id)));
  for (const [sk, rt] of Object.entries(r.routes || {})) {
    rt.icon = skillIcon(sk);
    for (const sg of rt.segments || []) {
      sg.icon = iconOf.get(sk + "|" + sg.actionId) || null; for (const b of sg.buys || []) { b.icon = setIcon(b.id) || ic(b.id); decoUse(b.mats); }
      decoUse(sg.use); for (const u of sg.unlocks || []) decoUse(u.use); for (const x of sg.tasks || []) decoUse(x.use);
    }
  }
  return r;
}
function kickRoutes(c, BON, bestGpHr) {
  const key = routesKey(c, BON);
  if (key === routes.key || (rtBusy && key === rtBusy)) return;
  if (rtBusy) { rtPending = { c, BON, bestGpHr }; return; }
  if (!rtWorker) {
    const w = rtWorker = new Worker(path.join(__dirname, "routes-worker.js"));
    w.on("message", (m) => {
      if (w !== rtWorker) return; // stopped meanwhile: its answer is about another character or older data
      if (m.kind === "master") {
        mDue = Math.max(0, mDue - 1);
        master = m.ok ? { status: "ok", key: m.key, at: Date.now(), ...m.m } : keepOk(master, m.error, m.key);
        if (mDue) master.computing = true;
        // the Plan page lists each step's materials with their icons, like the skill routes
        if (master.steps) for (const st of master.steps) { decoGather(st); for (const b of st.early || []) { b.icon = setIcon(b.id); decoUse(b.mats); } if (!st.combat) st.icon = skillIcon(st.skill); for (const sg of st.segments || []) { decoUse(sg.use); for (const b of sg.buys || []) { b.icon = setIcon(b.id); decoUse(b.mats); } for (const u of sg.unlocks || []) decoUse(u.use); for (const x of sg.tasks || []) decoUse(x.use); } }
        decoRest(master.rest);
        state.master = master; markAgility(); state.spare = spareNow();
        try { recraft(); } catch (e) { noteErr("combat gear", e); }
        return;
      }
      routes = m.ok ? { status: "ok", key: m.key, at: Date.now(), ...decorateRoutes(m.r) } : keepOk(routes, m.error, m.key);
      state.routes = routes; if (m.ok) rtRun++;
      if (m.ok && state.upgrades) state.upgrades = upgradesNow();
      rtBusy = false;
      if (rtPending) { const p = rtPending; rtPending = null; kickRoutes(p.c, p.BON, p.bestGpHr); }
      else kickMaster();
    });
    w.on("error", (e) => { if (w !== rtWorker) return; routes = keepOk(routes, e, rtBusy || null); master = master?.computing ? keepOk(master, e) : master; state.master = master; state.routes = routes; rtBusy = false; rtWorker = null; mDue = 0; mAsked = null; rtRun = 0; noHold(); });
  }
  rtBusy = key; busySince.rt = Date.now(); settling();
  routes = { ...routes, computing: true };
  rtWorker.postMessage({ components: c, key, guildRanks: [...(lastGuildRanks || [])], bestGpHr, xpTable: XP_TABLE, plan: SET.planOpts(settings) });
}

// ---- combat plan (gear, where to fight, when to switch; Slayer, Prayer): a worker, re-run when combat levels,
// gear, the bank's gear, the slayer task or bonuses change (and every 30 minutes) ----
let gpArgs = null, guildArgs = null, questArgs = null, upArgs = null;
// the upgrades, again whenever new routes or fights land: star nodes use both (the hours to a level, what a node adds to your fights)
function upgradesNow() {
  if (!upArgs) return null;
  const c = upArgs.components, fights = combatPlanS.status === "ok" ? combatPlanS : null;
  const hoursTo = hoursToLevel({ routes: routes.status === "ok" ? routes.routes : null, combatPlan: fights, xpOf: (s) => c["MelvorBase:" + s]?.Experience || 0, XP: XP_TABLE });
  try {
    // toolbelt gear the Plan gets early: the Upgrades page gives the same time for it
    const planned = new Map(); for (const s of (master?.status === "ok" && master.steps) || []) for (const b of s.early || []) if (b.item && !b.wear) planned.set(b.item, { hours: b.hours, how: b.how });
    const upgrades = upgradePlan({ ...upArgs, fights: fights?.nodeGains, gear: fights?.gear, planned, hoursTo });
    const ic = (id) => toUrl(ITEM_ICON.get(short(id)) || ICON_OF.get(short(id)));
    for (const u of Object.values(upgrades.bySkill).flat()) { u.skillIcon = u.skill === "Bank" ? toUrl("res://Assets/Icons/Bank_64.png") : u.skill === "General" ? toUrl("res://Assets/Icons/Shop.png") : skillIcon(u.skill === "Combat" ? "Attack" : u.skill); if (u.item) u.icon = ic(u.item); for (const m of [...u.mats, ...(u.tiers || []).flatMap((t) => t.mats)]) { m.icon = ic(m.id); for (const s2 of m.steps) s2.icon = ic(s2.item); } }
    for (const n of upgrades.nodes || []) { n.skillIcon = skillIcon(n.skill === "Melee" ? "Attack" : n.skill); n.starIcon = skillIcon("Astrology"); for (const t of n.train) t.icon = skillIcon(t.skill); }
    for (const e of [...upgrades.equipFree, ...(upgrades.equipLocked || [])]) { e.icon = ic(e.id); e.skillIcon = skillIcon(e.skill); }
    for (const b of upgrades.brew || []) { b.icon = ic(b.id); b.skillIcon = skillIcon(b.skill); }
    return upgrades;
  } catch (e) { return { error: String((e && e.stack) || e) }; }
}
// Agility courses and steps whose failed obstacles can kill you at your HP now (again on every refresh: HP levels change it).
// Steps also get `riskPlan`: the same at the Hitpoints the whole-game plan has when Agility's turn comes
let health = null;
function markAgility() {
  if (!health) return;
  const risk = (x, hpHr, maxHp) => (x.maxHit > 0 ? killRisk({ maxHit: x.maxHit, hitsHr: hpHr / ((1 + x.maxHit) / 2), maxHp, share: health.share, heal: health.healAgility }) : null);
  const mark = (x, hpHr) => { if (x.maxHit > 0) x.risk = risk(x, hpHr, health.max); };
  const hpAg = master?.status === "ok" ? master.steps?.find((s) => s.skill === "Agility" && s.phase === 1 && s.hp)?.hp : null;
  for (const sc of agility?.scenarios || []) for (const s of sc.steps || []) if (!s.buy) {
    mark(s, s.hours > 0 ? s.hp / s.hours : 0);
    s.riskPlan = hpAg && !s.safeNow ? risk(s, s.hours > 0 ? s.hp / s.hours : 0, Math.max(health.max, 10 * hpAg)) : undefined;
  }
  for (const c of agility?.courses || []) mark(c, c.hpHr || 0);
}
// quests: each quest's steps with live progress, and the time to do or gather the rest (quests.js); icons added here
// the game's own 100% (completion.js), from every save
function completionNow(c, guild) {
  try { return completion({ O: game.Objects, components: c, levelOf, guild: guild?.summary, quests: decodeQuests(c["MelvorBase:Quests"]?.Quests?._raw) }); } catch (e) { noteErr("completion", e); return null; }
}
// what in the bank nothing needs (spare.js), at the bank as it is now. Again when a whole-game plan lands: the game may be closed
let spareArgs = null;
function spareNow(upgrades = state.upgrades) {
  if (!master?.low || !spareArgs) return null;
  const [c, complete, farm, bestGpHr] = spareArgs;
  try {
    const best = (farm?.categories || []).filter((x) => x.id === "Flowers").flatMap((x) => (x.rows || []).filter((r) => r.bestXp || r.bestGp || r.growing).map((r) => r.id));
    const x = spare({ O: game.Objects, low: master.low, bank: bankItems(c), stock: stockItems(c), quests: decodeQuests(c["MelvorBase:Quests"]?.Quests?._raw) || {}, missing: complete?.left?.items || [], upgrades: upgrades?.best || [],
      flowers: (game.Objects.FarmingRecipe || []).filter((r) => best.includes(r.Id)).flatMap((r) => (r.Ingredients?.Items || []).map((i) => short(i.Item))) });
    for (const i of x.rows) i.icon = toUrl(ITEM_ICON.get(short(i.id)) || ICON_OF.get(short(i.id))) || undefined;
    return { ...x, hours: bestGpHr > 0 ? x.total / bestGpHr : null };
  } catch (e) { noteErr("spare items", e); return null; }
}
// what the plan does after the guilds (master.js `rest`): pictures for its items, enemies and pets
function decoRest(R) {
  if (!R || R.error) return;
  const ic = (id) => toUrl(ITEM_ICON.get(short(id)) || ICON_OF.get(short(id))) || undefined, L = (x) => { for (const i of x || []) i.icon = ic(i.id); };
  for (const s of R.steps || []) { L(s.items); L(s.gets); for (const f of s.foes || []) { f.icon = ic(f.enemy || f.items?.[0]?.id || ""); L(f.items); if (f.lamp) f.lamp.icon = ic(f.lamp.id); } }
  for (const o of R.out || []) L(o.items); for (const o of R.foesOut || []) L(o.foes); L(R.pets);
}
function questsNow(cpGuild) {
  if (!questArgs) return null;
  let q;
  try { q = questModel({ ...questArgs, cpGuild }); } catch (e) { return { error: String((e && e.stack) || e) }; }
  const ic = (id) => toUrl(ITEM_ICON.get(short(id)) || ICON_OF.get(short(id)));
  const walk = (o) => {
    if (Array.isArray(o)) { for (const x of o) walk(x); return; }
    if (!o || typeof o !== "object") return;
    if (!o.icon) o.icon = o.item && o.gp !== true ? ic(o.item) : o.enemy ? toUrl(ICON_OF.get(o.enemy)) : o.match?.skill && o.match.skill !== "Combat" ? skillIcon(o.match.skill) : o.skill && typeof o.skill === "string" && o.skill !== "Combat" && o.skill !== "Shop" ? skillIcon(o.skill) : undefined;
    if (o.icon === undefined) delete o.icon;
    for (const [k, v] of Object.entries(o)) if (v && typeof v === "object" && k !== "match" && k !== "risky") walk(v);
  };
  walk(q.quests || []);
  q.gpIcon = ic("GoldPieces") || toUrl("res://Assets/Icons/GoldPieces.png");
  q.questIcon = toUrl("res://Assets/Quests/MainQuest.png");
  return q;
}
let combatPlanS = { status: "waiting" }, cpBusy = false, cpPending = null, cpWorker = null;
let WEAPON_TYPES = null, STANCES = null;
function combatPlanKey(c, BON) {
  const idSet = (L) => new Set((L || []).map((w) => "MelvorBase:" + String(w.Id).replace(/^MelvorBase:/, "")));
  WEAPON_TYPES ??= idSet(game.Objects.WeaponType); STANCES ??= idSet(game.Objects.AttackStance);
  const lv = ["Attack", "Strength", "Defence", "Ranged", "Magic", "Hitpoints", "Prayer", "Slayer", "Smithing", "Fletching", "Crafting", "Runecrafting"].map((k) => levelOf(c["MelvorBase:" + k]?.Experience || 0)).join(",");
  const cb = c["MelvorBase:Combat"] || {};
  const raw = (v) => (v && v._raw) || JSON.stringify(v || "");
  // ids only (no HP, timers or kill counts, which change every second of a fight)
  const idList = (v) => [...Buffer.from((v && v._raw) || "", "hex").toString("latin1").matchAll(/MelvorBase:[A-Za-z0-9_]+/g)].map((m) => m[0]);
  // a raw blob: its ids only (timers and counters in it move every second); a decoded one: without numbers or raw bytes
  const ids = (v) => (v && typeof v._raw === "string" ? idList(v).join(",") : JSON.stringify(v || "").replace(/"(_raw|hex)":"[0-9a-f]*"/g, "").replace(/[0-9.]+/g, ""));
  // the player record also lists the stances that hit you (it changes as the enemy attacks): only the stance chosen
  // for each weapon type counts
  const stances = (v) => { const L = idList(v), out = []; for (let i = L.length - 2; i >= 0 && WEAPON_TYPES.has(L[i]) && STANCES.has(L[i + 1]); i -= 2) out.push(L[i] + ">" + L[i + 1]); return out.join(","); };
  const bank = bankItems(c), gearCount = Object.keys(bank).filter((id) => ITEM_GEAR.has(id)).sort().join(",");
  const set = (x) => [...(x || [])].sort().join(",");
  // finished combat guild tasks: the route must drop them (and re-plan) as soon as one completes
  const gdone = ["Attack", "Strength", "Defence", "Hitpoints", "Ranged", "Magic", "Prayer", "Slayer"].map((k) => { try { const r = c["MelvorBase:" + k]?.MasteryGuild?._raw; return r ? Object.entries(decodeGuild(r)).filter(([id, x]) => liveDone(game.Objects, id, x)).length : 0; } catch { return 0; } }).join("."); // equip tasks count too, so finishing one re-plans combat
  return [lv, gdone, Object.values(cb.Equipment || {}).map(raw).join(""), ids(cb.Areas), stances(cb.Player), ids(cb.Prayer), ids(cb.MagicSpells), gearCount, set(BON.ownedShop), set(BON.nodes), String(cb.Food?._raw || "").slice(0, 2 + 2 * (1 + parseInt(String(cb.Food?._raw || "").slice(2, 4) || "0", 16))), M.rareEvents(game.Objects, c).filter((e) => e.skill === "Combat").map((e) => e.id + e.on).join(), Math.floor(Date.now() / 1800e3)].join("|"); // the food you have selected: what it heals and gives
}
function decorateCombatPlan(r) {
  const icons = {}, eicons = {}, names = {};
  const walk = (o) => {
    if (!o || typeof o !== "object") return;
    for (const [k, v] of Object.entries(o)) {
      // the runes and ammo a fight uses: the game's own names ("Mithril 2H Throw Hammer"), the page can't guess them from the id
      if (k === "uses" && Array.isArray(v)) for (const u of v) if (u?.id && !names[u.id]) names[u.id] = ITEM_NAME.get(u.id) || ITEM_NAME.get(short(u.id)) || short(u.id);
      if (typeof v === "string" && k === "enemy" && !eicons[v]) { const p = ICON_OF.get(v); if (p) eicons[v] = toUrl(p); }
      else if (typeof v === "string" && (k === "id" || k === "item") && !icons[v]) { const p = ITEM_ICON.get(v) || ICON_OF.get(v); if (p) icons[v] = toUrl(p); }
      else if (typeof v === "object") walk(v);
    }
  };
  walk(r);
  r.icons = icons; r.enemyIcons = eicons; r.names = names;
  r.skillIcons = Object.fromEntries(["Attack", "Strength", "Defence", "Ranged", "Magic", "Hitpoints", "Prayer", "Slayer"].map((k) => [k, skillIcon(k)]));
  return r;
}
// The gear on each style's route counts on the levels you have when its turn comes in the whole-game plan, and that plan
// is made from the combat plan. So: plan, look at the order, and plan the fights again only if a style's levels open
// (or close) some gear. After the first try levels only go down, so it always settles.
let cpCraft = null, cpTries = 0, cpArgs = null;
// the craft sets tried since the last new key, with the whole-game hours each gave: a set that comes round again means
// the passes bounce between two answers, so the quicker one is kept (the same answer every time)
// The same set can come back with slightly different hours (the plan around it moved), so a set keeps the hours of its
// first pass, and after the one last pass the passes stop whatever comes next: comparing fresh hours each time made
// two sets take turns being "quicker" and the passes never ended (the plan flipped every few minutes).
let cpSeen = new Map(), cpFinal = false;
const craftSig = (cr) => JSON.stringify(Object.keys(cr || {}).sort().map((st) => [st, Object.entries(cr[st] || {}).sort()]).filter(([, l]) => l.length));
// ---- what the page sees while the plans settle ----
// A new level re-runs the plans, and recraft() may then re-run the combat and whole-game plans up to 4 more times
// until the crafted gear each style uses stops changing. Each pass used to reach the page, so the step numbers and
// hours jumped about. Meanwhile the page keeps the last settled pair, marked as settling (at most 5 minutes).
let shown = null, settlingSince = 0, idleSince = 0;
function settling() { if (!settlingSince) settlingSince = Date.now(); }
function settled() { settlingSince = 0; shown = master?.status === "ok" && combatPlanS?.status === "ok" && !master.failed && !combatPlanS.failed ? { master, combatPlan: combatPlanS } : null; }
// the table of every enemy's drops is only for master.js: the page never reads it
const noHunt = (v) => { const cp = v.combatPlan || combatPlanS; return cp?.hunt ? { ...v, combatPlan: { ...cp, hunt: undefined } } : v; };
function planView() {
  // nothing settled yet (first start): the first whole plan holds until the passes settle
  if (settlingSince && !shown && master?.status === "ok" && combatPlanS?.status === "ok" && !master.cached && master.useSig === combatPlanS.useSig) shown = { master, combatPlan: combatPlanS };
  // every planner idle for a few seconds: nothing more is coming (a re-plan that didn't need the gear passes)
  const busy = cpBusy || mDue || rtBusy || master?.computing || combatPlanS?.computing;
  if (settlingSince && !busy) { if (!idleSince) idleSince = Date.now(); else if (Date.now() - idleSince > 3000) { settled(); idleSince = 0; } } else idleSince = 0;
  if (!settlingSince || !shown || Date.now() - settlingSince > 5 * 60e3) return {};
  return { master: { ...shown.master, settling: true, settlingAt: settlingSince }, combatPlan: { ...shown.combatPlan, settling: true, settlingAt: settlingSince } };
}
function recraft() {
  if (cpBusy || mDue || rtBusy || master?.computing || !cpArgs || combatPlanS.status !== "ok" || master.status !== "ok" || master.useSig !== combatPlanS.useSig || combatPlanS.key !== cpArgs.key) return;
  const at = {}; for (const st of master.steps || []) if (st.combat && st.levels && ["Melee", "Ranged", "Magic"].includes(st.skill)) at[st.skill] = { levels: st.levels, lvAt: st.lvAt };
  const today = craftOf(combatPlanS.craftMarks, { now: cpArgs.lv }).now || {}, had = combatPlanS.craft || {};
  const { next, change } = nextCraft(combatPlanS.craftMarks, had, at, today, !cpTries);
  if (!cpSeen.has(craftSig(had))) cpSeen.set(craftSig(had), { craft: had, h: (master.steps || []).reduce((t, x) => t + (x.hours || 0), 0) });
  if (cpFinal) { settled(); return; }
  if (change && cpSeen.has(craftSig(next))) {
    const best = [...cpSeen.values()].sort((x, y) => x.h - y.h)[0];
    if (craftSig(best.craft) === craftSig(had)) { settled(); return; }
    cpTries = 4; cpCraft = best.craft; cpFinal = true; // one last pass with the quicker set, then it settles
    const a = cpArgs; combatPlanS.key = null;
    kickCombatPlan(a.c, a.BON, a.rows, a.key);
    return;
  }
  if (!change || cpTries >= 4) { settled(); return; }
  cpTries++; cpCraft = next;
  const a = cpArgs; combatPlanS.key = null;
  kickCombatPlan(a.c, a.BON, a.rows, a.key);
}
function kickCombatPlan(c, BON, rows, again) {
  const key = again || combatPlanKey(c, BON);
  if (key === combatPlanS.key || (cpBusy && key === cpBusy)) return;
  if (cpBusy) { cpPending = { c, BON, rows }; return; }
  if (!again) { cpTries = 0; cpSeen = new Map(); cpFinal = false; }
  cpArgs = { c, BON, rows, key, lv: Object.fromEntries(Object.entries(c).filter(([, v]) => v && typeof v.Experience === "number").map(([k, v]) => [short(k), levelOf(v.Experience)])) };
  cpCraft = cpCraft || combatPlanS.craft || null; // what the last plan settled on (saved plans keep it too)
  if (!cpWorker) {
    const w = cpWorker = new Worker(path.join(__dirname, "combat-worker.js"));
    w.on("message", (m) => {
      if (w !== cpWorker) return; // stopped meanwhile: its answer is about another character or older data
      combatPlanS = m.ok ? { status: "ok", key: m.key, at: Date.now(), ...decorateCombatPlan(m.r) } : keepOk(combatPlanS, m.error, m.key);
      if (m.ok) combatPlanS.slayer = slayerFor(combatPlanS.slayer, SET.skipped(settings)), combatPlanS.prayer = prayerFor(combatPlanS.prayer, SET.skipped(settings)); // the page and the whole-game plan use the same Slayer and Prayer routes
      if (m.ok) combatPlanS.useSig = useOf(combatPlanS).sig; // which numbers a whole-game plan must be made with to match it
      state.combatPlan = combatPlanS;
      // the GP list uses the plan's per-enemy rates: refresh it as soon as a new plan lands
      if (gpArgs && state.gpBoard) { try { state.gpBoard = gpTop(gpBoard(...gpArgs)); } catch (e) { noteErr("gp list", e); } }
      if (guildArgs && state.guild && m.ok) { try { state.guild = decoGuild(guildModel(...guildArgs.slice(0, 7), { ...guildArgs[7], cpGuild: combatPlanS.guild, gearDrops: combatPlanS.gear?.drops })); } catch (e) { noteErr("guild", e); } }
      if (questArgs && m.ok) state.quests = questsNow(combatPlanS.guild);
      if (m.ok && state.upgrades) state.upgrades = upgradesNow();
      cpBusy = false;
      if (cpPending) { const p = cpPending; cpPending = null; kickCombatPlan(p.c, p.BON, p.rows); }
      else { kickMaster(); try { recraft(); } catch (e) { noteErr("combat gear", e); } } // recraft: the whole-game plan may already match these numbers
    });
    w.on("error", (e) => { if (w !== cpWorker) return; combatPlanS = keepOk(combatPlanS, e, cpBusy || null); state.combatPlan = combatPlanS; cpBusy = false; cpWorker = null; kickMaster(); });
  }
  cpBusy = key; busySince.cp = Date.now(); settling();
  combatPlanS = { ...combatPlanS, computing: true };
  cpWorker.postMessage({ components: c, key, guildRanks: [...(lastGuildRanks || [])], guildEarned: lastGuildEarned, making: makingHours(game.Objects, rows.models, rows.extras), craft: cpCraft });
}

// ---- last plans on disk: opening the app shows them at once ----
// At start-up saved plans come back marked `cached` with no key, so every planner still re-runs while the old plan
// shows. Only kept for the same planner code, app version and game build.
const PLANS = path.join(dataDir(), "cache", "plans.json");
const planStamp = (() => {
  let m = 0; try { for (const f of fs.readdirSync(__dirname)) if (f.endsWith(".js")) m = Math.max(m, fs.statSync(path.join(__dirname, f)).mtimeMs); } catch {}
  return [APP.version, Math.round(m), gameStamp].join("|");
})();
const savedParts = {}; // what plans.json holds now, part by part
let savedPlans = null, planChar = null; // the file as it was at start-up, until the first save is read; whose plans these are
try { const P = JSON.parse(fs.readFileSync(PLANS, "utf8")); if (P.stamp === planStamp) savedPlans = P; } catch {} // no file yet, or unreadable: plan from scratch
// everything planned so far belongs to other data (a game update) or another character: stop the planners and start over
function resetPlans() {
  for (const w of [agWorker, rtWorker, cpWorker]) try { w?.terminate(); } catch {}
  agWorker = rtWorker = cpWorker = null; agBusy = rtBusy = cpBusy = false; agPending = rtPending = cpPending = null;
  mDue = 0; mAsked = null; rtRun = 0; noHold(); rtAgHours = null; rtAgGate = 0; cpCraft = null; cpTries = 0; cpSeen = new Map(); cpFinal = false; cpArgs = null; shown = null; settlingSince = 0;
  agility = { status: "waiting" }; routes = { status: "waiting" }; master = { status: "waiting" }; combatPlanS = { status: "waiting" };
  for (const k of Object.keys(savedParts)) delete savedParts[k];
}
// the plans are one character's (the save file's id): saved ones only come back for the character they were made for
function plansFor(charId) {
  if (planChar != null && charId !== planChar) resetPlans();
  const P = savedPlans; savedPlans = null; planChar = charId;
  if (!P || P.char !== charId) return;
  for (const k of ["routes", "master", "combatPlan", "agility"]) if (P[k]?.status === "ok") savedParts[k] = P[k];
  const back = (x) => (x && x.status === "ok" ? { ...x, key: null, computing: false, cached: true } : null);
  routes = back(P.routes) || routes; master = back(P.master) || master; combatPlanS = back(P.combatPlan) || combatPlanS; agility = back(P.agility) || agility;
  if (master.cached && combatPlanS.cached) shown = { master, combatPlan: combatPlanS }; // the saved pair shows until the new one settles
}
// each part is saved as soon as it is fresh (finished, not a cached copy, not mid re-plan, not failed); a part that
// isn't keeps its last saved copy, so one slow planner never holds back the others
let plansSaved = "", plansWriting = false;
setInterval(() => {
  if (plansWriting) return;
  const now = { routes, master, combatPlan: combatPlanS, agility };
  for (const [k, x] of Object.entries(now)) if (x?.status === "ok" && !x.cached && !x.computing && !x.failed) savedParts[k] = x;
  const sig = Object.values(savedParts).map((x) => x.at).join(",");
  if (!Object.keys(savedParts).length || sig === plansSaved) return;
  plansWriting = true;
  const tmp = PLANS + ".tmp";
  fs.promises.writeFile(tmp, JSON.stringify({ stamp: planStamp, char: planChar, at: Date.now(), ...savedParts })).then(() => fs.promises.rename(tmp, PLANS)).then(() => { plansSaved = sig; }, () => {}).finally(() => { plansWriting = false; });
}, 5000);

// ---- overnight GP/hr across every skill: product value minus the sell value of what it uses up ----
// what the page gets of the gold list: the top 40, and the best 15 your bank can keep going for a night (at higher levels
// the top 40 all need materials you don't have)
const gpTop = (all) => { const ok = new Set(all.filter((x) => x.supplyHr == null || x.supplyHr >= 8).slice(0, 15)); return all.filter((x, i) => i < 40 || ok.has(x)); };
function gpBoard(models, extras, combat, BON) {
  const P = (i) => price(game.Objects, i);
  const out = [];
  for (const m of [...models, ...extras]) {
    if (m.passive) continue; // farming / ranching run alongside anything
    for (const r of m.rows || []) {
      if (!r.perHr) continue;
      const att = r.perHr / (r.successRate || 1);
      // materials as the model uses them (your preservation is already in it), and no rare drops you'd see less than once a night
      const cost = (r.inputs || []).reduce((a, i) => a + att * i.Quantity * P(i.Item), 0);
      const rare = rareGpHr(game.Objects, r);
      r.rareGpPerHr = rare;
      r.netGpPerHr = (r.gpPerHr || 0) - rare - cost;
      // a target that can kill you stops by itself: not something to leave running
      if (r.unlocked && !r.risk && r.netGpPerHr > 0) out.push({ skill: m.skill, name: r.name, icon: r.icon, net: r.netGpPerHr, gross: (r.gpPerHr || 0) - rare, cost, rare, supplyHr: r.inputs?.length ? (r.supplyHr ?? 0) : null, ...(r.cantStock ? { cantStock: true } : {}), needs: (r.inputs || []).map((i) => game.Objects.Item.find((x) => "MelvorBase:" + x.Id === i.Item)?.DisplayName?.Singular || i.Item.replace(/^MelvorBase:/, "")) });
    }
  }
  // combat: the planner's GP/hr per enemy with your current gear (only fights it rates safe); older history-based rows until it has run
  const gt = Array.isArray(combatPlanS.gpTable) ? combatPlanS.gpTable : null;
  if (gt) for (const r of gt) {
    if (!r.safe || !r.foodLight || !(r.gpHr > 0)) continue;
    const icon = combatPlanS.enemyIcons?.[r.enemy] || null;
    out.push({ skill: "Combat", name: r.name, icon, net: r.gpHr, gross: r.lootHr, cost: r.foodCostHr + r.useCostHr, supplyHr: null, hpHr: r.hpHr, combat: true, style: r.style, area: r.areaName });
  }
  else for (const r of combat?.rows || []) {
    const drops = Object.entries(r.items || {}).reduce((a, [i, q]) => a + q * P(i), 0) * (r.killsPerHr || 0);
    r.netGpPerHr = (r.gpPerHr || 0) + drops;
    if (r.netGpPerHr > 0) out.push({ skill: "Combat", name: r.name, icon: r.icon, net: r.netGpPerHr, gross: r.netGpPerHr, cost: 0, supplyHr: null, hpHr: (r.takenPerKill || 0) * (r.killsPerHr || 0), combat: true });
  }
  return out.sort((a, b) => b.net - a.net); // the page shows the top 40; goldRate() reads the whole list
}
let lastMtime = 0, seen = null; // seen: when this save was first noticed (session.js saveSeen)

// ---- prediction check: the action you're on, its predicted XP/hr vs what the save shows over an unbroken stretch ----
const CHECK_MIN_MS = 5 * 60e3;
// how uneven an action's loot is (session.js dropSpread), from the game's own drop tables
const FULL = (id) => "MelvorBase:" + id, spreads = new Map();
function spreadOf(kind, id) {
  const k = kind + "|" + id; if (spreads.has(k)) return spreads.get(k);
  let s = null; const O = game.Objects, GOLD = "MelvorBase:GoldPieces";
  if (kind === "Thieving") {
    const r = (O.ThievingRecipe || []).find((x) => x.Id === id), c = r?.CurrencyReward;
    if (r) s = dropSpread([{ chance: r.BaseCommonLootChance || 0, rows: r.CommonDropTable }, { chance: r.BaseRareLootChance || 0, rows: r.RareDropTable }, { chance: 1, rows: r.CompletionDropTable }], c ? [{ chance: r.BaseCurrencyLootChance || 0, min: c.MinQuantity, max: c.MaxQuantity }] : []);
  } else {
    const D = (O.Enemy || []).find((x) => x.Id === id || FULL(x.Id) === id)?.Drops;
    if (D) s = dropSpread([...(D.FixedItems || []).map((x) => ({ chance: 1, rows: [x] })), ...(D.ItemTables || []).map((t) => ({ chance: t.Chance ?? 1, rows: t.Table }))], (D.FixedCurrencies || []).filter((c) => c.Currency === GOLD).map((c) => ({ min: c.MinQuantity, max: c.MaxQuantity })));
  }
  spreads.set(k, s); return s;
}
function matchRow(act, models, extras, combat, prayers) {
  if (!act?.skill || !act.action) return null;
  const a = String(act.action).toLowerCase().trim();
  const m = [...models, ...extras].find((x) => x.skill === act.skill && x.rows?.length);
  if (m) {
    const rows = m.rows.filter((r) => r.xpPerHr > 0);
    // whole names only; the save names an Agility course without its path (agilityPath reads that)
    const hit = rows.find((r) => String(r.name).toLowerCase() === a || (act.path && String(r.name).toLowerCase() === a + " " + act.path.toLowerCase()));
    return hit ? { name: hit.name, xpPerHr: hit.xpPerHr, gold: { perHr: hit.perHr || 0, items: hit.items || {}, gold: hit.gold || 0, spread: act.skill === "Thieving" ? spreadOf("Thieving", hit.id) : null }, uses: !!hit.inputs?.length, msPer: hit.msPer || (hit.perHr ? 3600e3 / hit.perHr : null), unlocked: hit.unlocked } : null;
  }
  // combat: the combat planner's model of your exact fight (gear, stance, prayers), checked on the skills that stance trains
  // your prayers run out of points and come back by themselves: take the fight as it is now
  const c0 = combatPlanS?.current, same = (x) => [...(x || [])].sort().join() === [...(prayers || [])].sort().join();
  const cur = c0?.other && !same(c0.prayers) && same(c0.other.prayers) ? { ...c0, ...c0.other } : c0;
  if (act.skill === "Combat" && cur?.fight && String(cur.enemyName).toLowerCase() === a) {
    const sk = (cur.trains || []).filter((k) => k !== "Hitpoints");
    // GP: the planner's loot per kill (drop tables at sell price) x its kill rate for your gear
    return { name: cur.enemyName, xpPerHr: sk.reduce((t, k) => t + (cur.fight.xpHr?.[k] || 0), 0), xpSkills: sk, gold: cur.loot ? { perHr: cur.fight.killsHr || 0, ...cur.loot, spread: spreadOf("Combat", cur.enemy) } : null, msPer: cur.fight.killsHr ? 3600e3 / cur.fight.killsHr : null, combat: true };
  }
  const c = (combat?.rows || []).find((r) => String(r.name).toLowerCase() === a);
  if (c) return { name: c.name, xpPerHr: act.skill === "Hitpoints" ? c.hpXpPerHr : c.xpPerHr, combat: true, rough: true };
  return null;
}
// Rare events (mechanics.js rareEvents): the ones you have, started or waiting, with what each adds to the XP/hr of what you do
// (or of that skill's best action). `rows` = the same rankings with them counted: the live rate of a skill whose event is running
// reads those. Guild hours, rankings and the Plan stay at your steady rates: 3 hours of +6% must not move a plan of years.
let evMemo = null;
function eventsNow(c, models, extras, act) {
  const list = M.rareEvents(game.Objects, c); if (!list.length) { evMemo = null; return { list: [], on: null }; }
  const on = list.find((e) => e.on && e.skill === act?.skill && e.skill !== "Combat") || null;
  const key = JSON.stringify([list.map((e) => [e.id, e.on]), act?.skill, act?.action, act?.path, [...models, ...extras].map((m) => m.level)]);
  // nothing running where you train: what they would add hardly moves, so it's worked out once a minute
  if (on || evMemo?.key !== key || Date.now() - evMemo.at > 60e3) {
    const B = M.bonusEngine(game.Objects, c, M.astrologyState(game.Objects, c), { guildRanks: lastGuildRanks || new Set(), bait: true, events: list });
    const m2 = allModels(game, c, levelOf, B), x2 = extraModels(game, c, levelOf, B), gain = {};
    for (const e of list) {
      const rows = [...models, ...extras].find((m) => m.skill === e.skill)?.rows || [], name = e.skill === act?.skill ? matchRow(act, models, extras, null)?.name : null;
      const r = rows.find((x) => x.name === name) || rows.filter((x) => x.unlocked && !x.risk && x.xpPerHr > 0).sort((a, b) => b.xpPerHr - a.xpPerHr)[0];
      const w = r && [...m2, ...x2].find((m) => m.skill === e.skill)?.rows?.find((x) => x.id === r.id && x.name === r.name);
      gain[e.id] = w && r.xpPerHr > 0 ? w.xpPerHr / r.xpPerHr - 1 : null;
    }
    evMemo = { key, at: Date.now(), gain, rows: on ? [m2, x2] : null };
  }
  const cur = combatPlanS?.current?.event;
  return { on, rows: evMemo.rows, list: list.map((e) => ({ skill: e.skill, id: e.id, name: e.ev.DisplayName?.Singular || e.id, icon: toUrl(e.ev.Icon), on: e.on, left: e.left, total: e.total, gain: e.skill === "Combat" ? (cur?.id === e.id ? cur.gain : null) : evMemo.gain[e.id] })) };
}
let goldWatch = null; // session.js watch(): what the maths expected of the current activity so far, in gold and items
function updateCheck(act, row, now, comps) {
  goldWatch = row?.gold ? watch(goldWatch, { ses: session, comps, now, rate: row.gold }) : null;
  if (!act?.skill || !row) return null;
  const tag = act.skill + "|" + act.action;
  // each save remembers what the maths said at that moment (not the rough past-fights rate used until the combat plan is in)
  if (!row.rough) snapshots[snapshots.length - 1].p = Math.round(row.xpPerHr * 10) / 10;
  // the unbroken run of saves on this action, newest backwards
  const i = runStart(snapshots, tag), b = snapshots[snapshots.length - 1], a = snapshots[i];
  if (!a || a === b || a.act !== tag) return null;
  const dt = between(a, b), dxp = (row.xpSkills || [act.skill]).reduce((t, k) => t + (b.xp[k] || 0) - (a.xp[k] || 0), 0);
  // GP: what the game says you got, against what the maths expected meanwhile (food, sales and shopping don't matter)
  const g = goldCheck(goldWatch, { ses: session, comps, price: (id) => price(game.Objects, id) }), gOk = g && g.ms >= CHECK_MIN_MS;
  const run = { gpV: 2, skill: act.skill, xpSkills: row.xpSkills || null, action: act.action, row: row.name, predicted: expectedRate(snapshots.slice(i), row.xpPerHr), predictedNow: row.xpPerHr, measured: dt > 0 ? (dxp / dt) * 3600e3 : null, gpPredicted: gOk ? g.expected : null, gpMeasured: gOk ? g.made : null, gpSwing: gOk ? g.swing : null, gpMinutes: goldWatch ? (g?.ms || 0) / 60e3 : null, gpLuck: gOk ? g.luck.slice(0, 3).map((id) => ITEM_NAME.get(id) || short(id)) : [], uses: !!row.uses, msPer: row.msPer ?? null, minutes: dt / 60e3, at: now, since: a.t, combat: !!row.combat };
  if (dt >= CHECK_MIN_MS && run.measured > 0) {
    const old = checks[tag];
    // a newer stretch replaces the stored one once it's at least as long, or when the stored one is from an older stretch
    if (!old || old.since !== run.since || run.minutes >= old.minutes) { checks[tag] = run.gpMeasured == null && old?.since === run.since ? { ...run, gpPredicted: old.gpPredicted, gpMeasured: old.gpMeasured, gpSwing: old.gpSwing, gpMinutes: old.gpMinutes, gpLuck: old.gpLuck } : run; try { fs.writeFileSync(CHECKS + ".tmp", JSON.stringify(checks)); fs.renameSync(CHECKS + ".tmp", CHECKS); } catch {} } // via a temp file: a crash mid-write can't wipe the checks
  }
  return run;
}

try {
  const cutoff = Date.now() - 24 * 3600e3;
  // only the last day is used: read the file's end (8 MB is ~9 days), each line on its own so a damaged one (a crash
  // mid-write) is skipped instead of losing everything after it; past 30 MB the file is cut back to that end
  const size = fs.statSync(HISTORY).size, n = Math.min(size, 8 << 20), buf = Buffer.alloc(n), fd = fs.openSync(HISTORY, "r");
  try { fs.readSync(fd, buf, 0, n, size - n); } finally { fs.closeSync(fd); }
  const lines = buf.toString("utf8").split("\n");
  if (n < size) lines.shift(); // the first line was cut in half
  for (const line of lines) {
    if (!line.trim()) continue;
    try { const s = JSON.parse(line); if (s && s.t >= cutoff && s.t <= Date.now()) addSnap(snapshots, s); } catch {}
  }
  if (size > 30 << 20) try { const tmp = HISTORY + ".tmp"; fs.writeFileSync(tmp, lines.filter((l) => l.trim().startsWith("{")).join("\n") + "\n"); fs.renameSync(tmp, HISTORY); } catch {}
} catch {}
let lastHistoryWrite = snapshots.length ? snapshots[snapshots.length - 1].t : 0;

const rateFor = (skill, now) => liveRate(snapshots, skill, now, LIVE_WINDOW_MS);

// a planner thread that never answers (stuck in a loop) would freeze its plan for good: after 5 minutes it is
// stopped, its last good plan is kept with a note, and the next change to your save starts a fresh thread
const busySince = {}; let lastLook = Date.now();
function watchdog() {
  // the PC slept (or its clock was changed): that time isn't the planners' work
  const slept = Date.now() - lastLook; lastLook = Date.now();
  if (slept > 60e3 || slept < 0) { for (const k of Object.keys(busySince)) busySince[k] += slept; if (settlingSince) settlingSince += slept; if (mHeld) mHeld += slept; }
  const LIMIT = 5 * 60e3, now = Date.now(), slow = (k, busy) => busy && now - (busySince[k] || now) > LIMIT;
  const why = "the app took over 5 minutes and was stopped";
  if (slow("ag", agBusy)) { try { agWorker?.terminate(); } catch {} agWorker = null; agility = keepOk(agility, why, agBusy); state.agility = agility; agBusy = false; agPending = null; }
  if (slow("rt", rtBusy || mDue)) { try { rtWorker?.terminate(); } catch {} rtWorker = null; mDue = 0; mAsked = null; rtRun = 0; noHold(); if (rtBusy) routes = keepOk(routes, why, rtBusy); master = master?.status === "ok" && !master.failed ? { ...master, computing: false } : keepOk(master, why); state.routes = routes; state.master = master; rtBusy = false; rtPending = null; }
  if (slow("cp", cpBusy)) { try { cpWorker?.terminate(); } catch {} cpWorker = null; combatPlanS = keepOk(combatPlanS, why, cpBusy); state.combatPlan = combatPlanS; cpBusy = false; cpPending = null; }
}
async function refresh() {
  checkGameUpdate(); watchdog();
  const save = findSave();
  if (!save) return;
  seen = saveSeen(seen, save, Date.now());
  if (save.m === lastMtime) return;
  const perf = {}, pt0 = Date.now(); let pt = pt0; const mark = (k) => { const n = Date.now(); perf[k] = n - pt; pt = n; }; // where a refresh spends its time (state.perf)
  let parsed; const charId = path.basename(save.p, ".sav");
  // one failed read is normal (the game was mid-write: retry next tick); three in a row means something is wrong
  try { parsed = await parseSave(save.p); } catch (e) { if (++saveFails >= 3) noteErr("save", e); return; }
  saveFails = 0; if (lastErr && lastErr.where !== "game update") lastErr = null;
  { const odd = bankItems(parsed.components)._problem; if (odd && !lastErr) noteErr("bank", odd); } // a bank layout we don't know: never lose items quietly
  lastMtime = save.m;
  plansFor(charId);
  saveInfo.set(charId, { m: save.m, ok: true, ...infoOf(parsed) }); // the switcher shows this save from the same read
  try { checkSaveFormat(parsed); } catch {}
  const c = parsed.components, now = Date.now();
  const xp = {};
  for (const [k, v] of Object.entries(c)) if (v && typeof v.Experience === "number") xp[short(k)] = v.Experience;
  const actTag = parsed.header?.skill ? parsed.header.skill + "|" + parsed.header.action : null;
  let cst = null; try { cst = combatState(game.Objects, c); } catch {}
  const activity = parsed.header?.skill === "Agility" ? { ...parsed.header, path: agilityPath(c, parsed.header.action) } : parsed.header?.skill === "Hunting" ? { ...parsed.header, bait: huntBait(c, parsed.header.action) } : parsed.header;
  // a fight's rate depends on stance, weapon and prayers too: the rate check starts over when one of them changes
  const setup = parsed.header?.skill === "Combat" ? [cst?.stance?.stance, cst?.equipment?.Weapon?.item, ...[...(cst?.prayers?.active || []), ...(cst?.prayers?.idle || [])].sort()].join("|") : activity?.path || undefined; // (an Agility course: its two paths have their own rates)

  // each character keeps its own history: snapshots carry the save's id (save_<guid>.sav); older lines have none and
  // count for whoever is played first, until another character's save shows up
  if (charId !== histChar) {
    const all = [...otherSnaps, ...snapshots], own = (s) => (histChar == null && !s.c) || s.c === charId;
    if (session && session.char !== charId) { otherSessions[session.char] = session; session = otherSessions[charId] || session; }
    snapshots = all.filter(own); otherSnaps = all.filter((s) => !own(s) && now - s.t <= 24 * 3600e3); histChar = charId;
  }
  addSnap(snapshots, { t: now, c: charId, xp, act: actTag, setup, ...clocks(c, parsed.header?.skill) });
  if (lastHistoryWrite > now) lastHistoryWrite = 0; // the PC clock was put back
  snapshots = snapshots.filter((s) => now - s.t <= 24 * 3600e3);

  let gains = null;
  try {
    const old = session; session = trackSession(session, { char: charId, act: parsed.header, comps: c, now });
    if (parsed.header?.skill) gains = gained(session, c, (id) => price(game.Objects, id));
    if (gains) gains.items = gains.items.map((x) => ({ ...x, name: ITEM_NAME.get(x.id) || short(x.id), icon: toUrl(ITEM_ICON.get(short(x.id)) || ICON_OF.get(short(x.id))) }));
    if (gains) gains.pets = gains.pets.map((id) => { const p = game.Objects.Pet?.find((x) => x.Id === short(id)); return { id, name: p?.DisplayName || short(id), icon: toUrl(p?.Icon) }; });
    if (session && (session.since !== old?.since || now - sessionWrite >= 60e3)) { sessionWrite = now; fs.writeFileSync(SESSION + ".tmp", JSON.stringify(session)); fs.renameSync(SESSION + ".tmp", SESSION); }
  } catch {} // a small extra: it must never stop a refresh

  const csRaw = c["MelvorBase:CharacterStatistics"]?.Statistics || {};
  const cs = csRaw._seq ? Object.assign({}, ...csRaw._seq) : csRaw;
  const skills = Object.entries(xp).map(([name, x]) => {
    const comp = c["MelvorBase:" + name];
    const st = comp.Statistics?._seq?.[0] || comp.Statistics || {};
    const lifeMs = st[`MelvorBase:${name}TotalTimeSpent`] ?? null;
    const lvl = levelOf(x);
    return {
      name, xp: x, level: lvl,
      lifetimeMs: typeof lifeMs === "number" ? lifeMs : null,
      lifetimeRate: typeof lifeMs === "number" && lifeMs > 60e3 ? (x / lifeMs) * 3600e3 : null,
      live: rateFor(name, now),
    };
  });
  // every bonus you own/equip right now (guild rank rewards use the ranks from the previous read)
  const BON = M.bonusEngine(game.Objects, c, M.astrologyState(game.Objects, c), { guildRanks: lastGuildRanks || new Set(), bait: true });
  mark("save");
  const models = allModels(game, c, levelOf, BON);
  mark("models");
  let combat = null, guild = null, extras = [], newRanks = false; // newRanks: read again at once, the planners wait for that
  try {
    extras = extraModels(game, c, levelOf, BON);
    const bank = stockItems(c); // the bank, plus lockpicks and sightings logs on your toolbelts
    for (const m of [...extras, ...models.filter((x) => x.rows?.some((r) => r.inputs?.length))]) for (const r of m.rows || []) {
      if (!r.inputs?.length || !r.perHr) { r.supplyHr = null; continue; }
      const att = r.perHr / (r.successRate || 1);
      r.supplyHr = Math.min(...r.inputs.map((i) => (bank[i.Item] || 0) / (i.Quantity * att)));
      // what it uses per hour and what the bank has, for the overnight planner's shopping list
      r.mats = r.inputs.map((i) => ({ id: i.Item, name: ITEM_NAME.get(i.Item) || short(i.Item), perHr: i.Quantity * att, have: bank[i.Item] || 0 }));
    }
    // `cantStock`: what's missing for a night can't reasonably be gathered (over 5 hours of it for each hour it lasts, like
    // the Damaged Stoners Pickaxe, 1 in 47 geodes), so "stock up first" never suggests it
    const makes = new Map();
    for (const m of [...models, ...extras]) if (!m.passive) for (const r of m.rows || []) if (r.unlocked && r.perHr > 0 && (r.supplyHr == null || r.supplyHr >= 8)) for (const [id, q] of Object.entries(r.items || {})) makes.set(id, Math.max(makes.get(id) || 0, q * r.perHr));
    for (const m of [...models, ...extras]) for (const r of m.rows || []) if (r.supplyHr != null && r.supplyHr < 8 && r.mats) {
      const h = r.mats.reduce((a, i) => { const miss = i.perHr * 8 - i.have; return miss > 0 ? a + miss / (makes.get(i.id) || 0) : a; }, 0);
      r.cantStock = h > 40;
    }
    // Thieving targets whose hits can kill you through auto-eat (danger.js)
    const maxHp = 10 * levelOf(c["MelvorBase:Hitpoints"]?.Experience || 0), share = autoEatShare(game.Objects, BON);
    health = { max: maxHp, share, eatAt: Math.round(share * maxHp), healThieving: eatHeal(game.Objects, BON, c, "Thieving"), healAgility: eatHeal(game.Objects, BON, c, "Agility") };
    // the food each of them eats: with none left (or none picked) nothing heals you
    { const bank = bankItems(c); health.food = Object.fromEntries(["Thieving", "Agility"].map((sk) => { const id = foodOf(c, sk); return [sk, { name: id ? ITEM_NAME.get(id) || short(id) : null, have: id ? Math.floor(bank[id] || 0) : 0 }]; })); }
    const risk = rowRisk(game.Objects, BON, c, maxHp);
    for (const m of extras) for (const r of m.rows || []) if (r.maxHit) r.risk = risk(r);
    markAgility();
  } catch (e) { noteErr("refresh", e); }
  mark("extras");
  try { combat = combatModel(game.Objects, c, BON); } catch (e) { combat = { error: String(e) }; }
  // food: how long the healing in your bank covers the damage each enemy does to you (healing bonuses not counted)
  try {
    const bank = bankItems(c);
    const foods = [...FOOD_HEAL.entries()].filter(([id]) => bank[id] > 0).map(([id, h]) => ({ id, name: ITEM_NAME.get(id) || short(id), qty: bank[id], heal: h })).sort((a, b) => b.heal - a.heal);
    const heal = foods.reduce((a, f) => a + f.qty * f.heal, 0);
    if (combat && !combat.error) {
      combat.food = { heal, foods: foods.slice(0, 8) };
      for (const r of [...(combat.rows || []), ...(combat.estimates || [])]) {
        const lootGp = Object.entries(r.items || {}).reduce((a, [i, q]) => a + q * price(game.Objects, i), 0) * (r.killsPerHr || 0);
        r.lootGpPerHr = lootGp; r.netGpPerHr = (r.gpPerHr || 0) + lootGp;
        r.hpLostHr = r.takenPerKill != null ? r.takenPerKill * r.killsPerHr : null;
        r.foodHr = r.hpLostHr == null ? null : r.hpLostHr <= 0 ? 1e9 : heal / r.hpLostHr;
      }
      // each combat skill to 99 on its best enemy (20+ kills), with the food and loot that takes
      const avgHeal = foods.length ? heal / foods.reduce((a, f) => a + f.qty, 0) : null;
      combat.to99 = ["Attack", "Strength", "Defence", "Ranged", "Magic", "Hitpoints"].map((sk) => {
        const x = c["MelvorBase:" + sk]?.Experience; if (x == null) return null;
        const key = sk === "Hitpoints" ? "hpXpPerHr" : "xpPerHr";
        const best = (combat.rows || []).filter((r) => !r.few && r[key] > 0).sort((a, b) => b[key] - a[key])[0];
        const left = Math.max(0, XP_TABLE[99] - x), hours = best ? left / best[key] : null;
        const hpLost = best && hours != null && best.hpLostHr != null ? best.hpLostHr * hours : null;
        return { skill: sk, level: levelOf(x), xp: x, enemy: best?.name || null, icon: best ? toUrl(ICON_OF.get(best.id)) : null, xpPerHr: best?.[key] || null, hours,
          hpLost, foodNeeded: hpLost != null && avgHeal ? hpLost / avgHeal : null, healHave: heal, loot: best && hours != null ? (best.gpPerHr + (best.lootGpPerHr || 0)) * hours : null,
          guessed: sk === "Ranged" || sk === "Magic" };
      }).filter(Boolean);
    }
  } catch (e) { noteErr("refresh", e); }
  // combat tasks use the combat planner's fight rates (your gear now, every style and stance, dungeons) once it has run
  guildArgs = [game.Objects, c, [...models, ...extras], combat?.rows ? combat : null, skills, levelOf, XP_TABLE, { bank: bankItems(c), stock: stockItems(c), playtimeMs: cs["MelvorBase:TotalPlaytime"], BON, careful: SET.planOpts(settings).careful !== false, slayerEnemies: (cst?.slayer?.tasks || []).map((t) => t.enemy), prayerPoints: cst?.prayerPoints }];
  mark("combat+gp");
  try { guild = decoGuild(guildModel(...guildArgs.slice(0, 7), { ...guildArgs[7], cpGuild: combatPlanS.status === "ok" ? combatPlanS.guild : null, gearDrops: combatPlanS.status === "ok" ? combatPlanS.gear?.drops : null })); } catch (e) { guild = { error: String(e) }; }
  if (guild?.summary) {
    const ranksNow = new Set(guild.summary.flatMap((g) => g.rankIds || []));
    const changed = !lastGuildRanks || ranksNow.size !== lastGuildRanks.size || [...ranksNow].some((r) => !lastGuildRanks.has(r));
    lastGuildRanks = ranksNow;
    lastGuildEarned = Object.fromEntries(guild.summary.map((g) => [g.skill, g.earned]));
    // ranks changed: recompute once so rank rewards count (at once, but never twice for the same save)
    if (changed) { lastMtime = null; if (ranksRead !== save.m) { ranksRead = save.m; newRanks = true; setTimeout(() => refresh().catch((e) => noteErr("refresh", e)), 20); } }
  }
  questArgs = { O: game.Objects, components: c, BON, levelOf, XP_TABLE, models: [...models, ...extras], combat: combat?.rows ? combat : null, skills, bank: bankItems(c), playtimeMs: cs["MelvorBase:TotalPlaytime"], careful: SET.planOpts(settings).careful !== false };
  mark("guild");
  const quests = questsNow(combatPlanS.status === "ok" ? combatPlanS.guild : null);
  mark("quests");
  const complete = completionNow(c, guild);
  for (const m of [...models, ...extras]) for (const r of m.rows || []) r.icon = rowIcon(r);
  for (const r of [...(combat?.rows || []), ...(combat?.estimates || [])]) r.icon = toUrl(ICON_OF.get(r.id));
  for (const k of skills) k.icon = skillIcon(k.name);
  let gp = [], goldHr = null;
  try { const all = gpBoard(models, extras, combat, BON); gp = gpTop(all); goldHr = goldRate(all); gpArgs = [models, extras, combat, BON]; } catch (e) { noteErr("gp list", e); }
  let check = null, ev = { list: [], on: null };
  try { ev = eventsNow(c, models, extras, activity); } catch (e) { noteErr("rare events", e); }
  try { check = updateCheck(parsed.header, matchRow(activity, ev.on ? ev.rows[0] : models, ev.on ? ev.rows[1] : extras, combat, cst?.prayers?.active), now, c); } catch (e) { noteErr("rate check", e); }
  // (after the rate check, so the line carries what the maths said: p)
  if (now - lastHistoryWrite >= 60e3) { lastHistoryWrite = now; try { fs.appendFileSync(HISTORY, JSON.stringify(snapshots[snapshots.length - 1]) + "\n"); } catch {} } // a locked or full disk must not stop the page updating
  if (!newRanks) try { kickAgility(c); } catch (e) { agility = keepOk(agility, e); }
  mark("gpBoard");
  upArgs = { O: game.Objects, components: c, BON, models, extras, levelOf, gpBoard: gp, bestGpHr: goldHr };
  const upgrades = upgradesNow();
  mark("upgrades");
  let farm = null;
  try {
    farm = require("./farmplan").farmPlan({ O: game.Objects, components: c, BON, levelOf, bank: bankItems(c), models: [...models, ...extras] });
    const ic = (id) => toUrl(ITEM_ICON.get(short(id)) || ICON_OF.get(short(id)));
    for (const cat of farm.categories) for (const r of cat.rows) { r.icon = toUrl(r.icon) || ic(r.id); for (const sd of r.seeds) sd.icon = toUrl(sd.icon) || ic(sd.id); }
    for (const p of farm.plots) p.icon = p.icon ? toUrl(p.icon) : null;
    for (const t of farm.tips) t.icon = t.icon ? toUrl(t.icon) : null;
    if (farm.mill) { farm.mill.icon = toUrl(farm.mill.icon); for (const r of farm.mill.recipes) { r.icon = toUrl(r.icon); for (const i of r.inputs) i.icon = toUrl(i.icon); } for (const i of farm.mill.storageItems) i.icon = toUrl(i.icon); }
    for (const cat of farm.categories) for (const r of cat.rows) r.productIcon = r.productIcon ? toUrl(r.productIcon) : null;
    farm.upgrades = upgrades?.bySkill?.Farming || [];
  } catch (e) { farm = { error: String((e && e.stack) || e) }; }
  mark("farm");
  let ranch = null;
  try {
    // the Grain Mill feeds animals too: offer its best Grain recipe as a source
    const millSrc = farm?.mill?.owned ? Object.fromEntries([...(farm.mill.recipes || []).filter((r) => r.unlocked).reduce((m, r) => { if (!m.has(r.out.id) || m.get(r.out.id).perHr < r.outHr) m.set(r.out.id, { how: "Grain Mill: " + r.name, perHr: r.outHr }); return m; }, new Map())].map(([k, v]) => [k, [v]])) : {};
    ranch = require("./ranchplan").ranchPlan({ O: game.Objects, components: c, BON, levelOf, bank: bankItems(c), models: [...models, ...extras], extraSources: millSrc });
    if (ranch) {
      const ic = (id) => toUrl(ITEM_ICON.get(short(id)) || ICON_OF.get(short(id)));
      for (const l of ranch.lands) { if (l.enclosure) l.enclosure.icon = toUrl(l.enclosure.icon); for (const g of l.animals || []) g.icon = toUrl(g.icon); }
      for (const a of ranch.animals) { a.icon = toUrl(a.icon); for (const i of a.items) i.icon = ic(i.id); for (const t of a.treats) t.icon = ic(t.id); }
      for (const x of [...ranch.products, ...ranch.food, ...ranch.treats]) x.icon = ic(x.id);
      for (const t of ranch.tips) t.icon = t.icon ? toUrl(t.icon) : null;
      ranch.upgrades = upgrades?.bySkill?.Ranching || [];
    }
  } catch (e) { ranch = { error: String((e && e.stack) || e) }; }
  // goldHr, not upgrades?.bestGpHr: routes must still get a gold rate when the upgrade list fails
  if (!newRanks) try { kickRoutes(c, BON, goldHr); } catch (e) { routes = keepOk(routes, e); }
  if (!newRanks) try { kickCombatPlan(c, BON, { models, extras }); } catch (e) { combatPlanS = keepOk(combatPlanS, e); }
  // what changes every second of a fight (task progress, HP, points), read straight from each save
  let combatLive = null;
  try { const st = cst; combatLive = { task: currentTask(st.slayer, st.area?.enemy), enemy: st.area?.enemy || null, stance: st.stance?.stance || null, prayers: st.prayers?.active || [], prayersIdle: st.prayers?.idle || [], hp: st.hp, prayerPoints: st.prayerPoints, foodQty: st.food?.inBank ?? null, quiver: quiver(st) }; } catch {}
  // recent XP history (5-min buckets, last 24 h) for the overview chart
  const BUCKET = 5 * 60e3, buckets = new Map();
  for (const sn of snapshots) { const b = Math.floor(sn.t / BUCKET) * BUCKET; buckets.set(b, sn); }
  const hist = [...buckets.entries()].sort((a, b) => a[0] - b[0]).map(([t, sn]) => ({ t, xp: sn.xp, w: sn.w }));
  spareArgs = [c, complete, farm, goldHr];
  state = {
    history: hist,
    status: "ok", char: charId, updatedAt: now, saveWrittenAt: save.m, saveSeenAt: seen.at, perf: (mark("ranch+rest"), { ...perf, total: Date.now() - pt0 }),
    activity, gains, rareEvents: ev.list,
    playtimeMs: cs["MelvorBase:TotalPlaytime"], trainingMs: cs["MelvorBase:TotalTrainingTime"], idleMs: cs["MelvorBase:TotalNothingTime"],
    skills, xpTable: XP_TABLE,
    models, extras, combat, guild, quests, completion: complete, spare: spareNow(upgrades), gpBoard: gp, agility, upgrades, farm, ranch, routes, master, combatPlan: combatPlanS, combatLive,
    check, checks: Object.values(checks).sort((a, b) => b.at - a.at), gameDataAt: gameLoadedAt,
    health, // max HP and where auto-eat starts, for the "can kill you" warnings
    opens: Object.fromEntries([...opensOf(game.Objects)].map(([id, L]) => [id, L.map((x) => ({ ...x, name: game.Objects.Item.find((i) => "MelvorBase:" + i.Id === x.id)?.DisplayName?.Plural || short(x.id) }))])), // what you get by opening something (100 Seaweed in a Seaweed Clump)
    belt: [...BON.equipped], // what's on your toolbelts
    bank: stockItems(c), // live counts (bank, plus lockpicks and sightings logs on your toolbelts), for the route materials tracker
    // [progress, done] for every task; a condition task has no progress of its own in the save, so it gets the guild page's: [have, done, target]
    guildLive: (() => { const o = {}; for (const [cid, comp] of Object.entries(c)) { if (!comp?.MasteryGuild?._raw) continue; try { for (const [id, r] of Object.entries(decodeGuild(comp.MasteryGuild._raw))) o[id] = [r.progress ?? null, liveDone(game.Objects, id, r)]; } catch {} }
      for (const g of guild?.summary || []) { for (const id of g.doneIds || []) if (o[id]) o[id][1] = true; for (const [id, need] of Object.entries(g.needs || {})) if (o[id] && !o[id][1]) o[id] = [g.have[id], false, need]; }
      return o; })(), // trigger tasks (equip, own animals) included
  };
}

setInterval(() => refresh().catch((e) => noteErr("refresh", e)).finally(() => readSaveInfo().catch(() => {})), 2000);
refresh().finally(() => readSaveInfo().catch(() => {}));

// ---- settings: what a change does right away ----
// hooks main.js fills in (they need Electron): open a folder, start with Windows, keep running in the tray
const hooks = { openPath: null, onSettings: null, checkUpdate: null, installUpdate: null };
// new versions (main.js fills it in): {state: "checking" | "none" | "downloading" | "ready" | "available" | "error", version, url, msg, at}
let appUpdate = null;
// planner threads restart (the env they start with changes): the plans on screen stay, marked as updating
function restartWorkers() {
  for (const w of [agWorker, rtWorker, cpWorker]) try { w?.terminate(); } catch {}
  agWorker = rtWorker = cpWorker = null; agBusy = rtBusy = cpBusy = false; agPending = rtPending = cpPending = null;
  mDue = 0; mAsked = null; rtRun = 0; noHold();
  const back = (x) => (x?.status === "ok" ? { ...x, key: null, computing: false, cached: true } : { status: "waiting" });
  routes = back(routes); master = back(master); combatPlanS = back(combatPlanS); agility = back(agility);
  Object.assign(state, { routes, master, combatPlan: combatPlanS, agility });
  lastMtime = null;
}
function setSettings(patch) {
  const old = settings, now = SET.merge(old, patch);
  settings = now;
  try { SET.save(SETTINGS_FILE, now); } catch (e) { noteErr("settings", e); }
  if (now.char !== old.char) lastMtime = null; // read the picked save now
  if (SET.planSig(now) !== SET.planSig(old)) { routes = { ...routes, key: null }; lastMtime = null; } // re-plan with them
  const sk = (s) => [...SET.skipped(s)].sort().join();
  if (sk(now) !== sk(old)) lastMtime = null; // the Agility route counts on the Hitpoints these fights give: a new one, even with the game closed
  if (sk(now) !== sk(old) && combatPlanS.status === "ok") { combatPlanS.slayer = slayerFor(combatPlanS.slayer, SET.skipped(now)); combatPlanS.prayer = prayerFor(combatPlanS.prayer, SET.skipped(now)); combatPlanS.useSig = useOf(combatPlanS).sig; state.combatPlan = combatPlanS; kickMaster(); }
  if (now.app.lessCpu !== old.app.lessCpu) { applyCpu(); restartWorkers(); }
  try { hooks.onSettings?.(now, old); } catch (e) { noteErr("settings", e); }
  return now;
}
// buttons on the Settings page
const ACTIONS = {
  rescan: () => { lastSeen.clear(); lastScan = lookForSaves(); readSaveInfo(true).catch(() => {}); lastMtime = null; return { saves: lastScan.length }; },
  clearPlans: () => { try { fs.rmSync(PLANS, { force: true }); } catch {} resetPlans(); Object.assign(state, { routes, master, combatPlan: combatPlanS, agility }); lastMtime = null; return {}; },
  // extract the game's data again (as after a game update); done after the answer is sent, it takes a while
  rereadGame: () => { setTimeout(() => { try { fs.rmSync(path.join(dataDir(), "cache", "MelvorBase.stamp"), { force: true }); gameStamp = null; badStamp = null; lastStampCheck = 0; checkGameUpdate(); } catch (e) { noteErr("game data", e); } }, 50); return {}; },
  openData: () => { if (!hooks.openPath) throw new Error("only in the app"); hooks.openPath(dataDir()); return {}; },
  openSaves: () => { if (!hooks.openPath) throw new Error("only in the app"); hooks.openPath(SAVE_ROOT); return {}; },
  checkUpdate: () => { if (!hooks.checkUpdate) throw new Error("only in the app"); hooks.checkUpdate(); return {}; },
  installUpdate: () => { if (!hooks.installUpdate) throw new Error("only in the app"); setTimeout(() => hooks.installUpdate(), 200); return {}; },
};
// a change must come from this app's own page: JSON with our header (a plain form on another site can send neither,
// and a script on another site is stopped by the browser before it can), and no other site's Origin
const postOk = (req) => req.method === "POST" && req.headers["x-planner"] === "1" && /^application\/json\b/i.test(String(req.headers["content-type"] || ""))
  && (!req.headers.origin || [`http://127.0.0.1:${PORT}`, `http://localhost:${PORT}`].includes(String(req.headers.origin).toLowerCase()));
function readJson(req, cb) {
  let n = 0; const parts = [];
  req.on("data", (c) => { n += c.length; if (n > 65536) { req.destroy(); return; } parts.push(c); });
  req.on("end", () => { let v; try { v = JSON.parse(Buffer.concat(parts).toString("utf8") || "{}"); } catch { return cb(null); } cb(v && typeof v === "object" && !Array.isArray(v) ? v : null); });
}
const sendJson = (res, code, v) => { res.writeHead(code, { "content-type": "application/json; charset=utf-8", "cache-control": "no-store" }); res.end(JSON.stringify(v)); };

// Only this app's own page may talk to the server: a web page in a normal browser could otherwise reach
// 127.0.0.1 through a DNS name pointed at it (DNS rebinding) and read your save data. Its Host header gives it away.
const hostOk = (h) => h === `127.0.0.1:${PORT}` || h === `localhost:${PORT}`;
// the page loads nothing from outside the app, and may not be framed by another page
const CSP = "default-src 'self'; img-src 'self' data:; style-src 'self' 'unsafe-inline'; script-src 'self' 'unsafe-inline'; connect-src 'self'; font-src 'self'; frame-ancestors 'none'; base-uri 'none'; form-action 'none'";
let pageHtml = null; // the last copy of dashboard.html that could be read
const web = http.createServer((req, res) => {
  if (!hostOk(String(req.headers.host || "").toLowerCase())) { res.writeHead(403, { "content-type": "text/plain" }); return res.end("Melvor Compass only answers its own window."); }
  res.setHeader("x-content-type-options", "nosniff");
  if (req.url.startsWith("/icon?")) {
    const p = new URL(req.url, "http://x").searchParams.get("p");
    const img = icon(p);
    if (!img) { res.writeHead(404); return res.end(); }
    res.writeHead(200, { "content-type": img.type, "cache-control": "public, max-age=604800, immutable" });
    return res.end(img.body);
  }
  // bundled UI fonts (Barlow), only plain file names from the fonts folder
  const fm = /^\/fonts\/([a-z0-9-]+\.woff2)$/.exec(req.url);
  if (fm) {
    const fp = path.join(__dirname, "fonts", fm[1]);
    if (!fs.existsSync(fp)) { res.writeHead(404); return res.end(); }
    res.writeHead(200, { "content-type": "font/woff2", "cache-control": "public, max-age=604800, immutable" });
    return res.end(fs.readFileSync(fp));
  }
  if (req.url === "/fonts/OFL.txt") { // the font's licence, shown on the About page
    let txt; try { txt = fs.readFileSync(path.join(__dirname, "fonts", "OFL.txt")); } catch { res.writeHead(404); return res.end(); }
    res.writeHead(200, { "content-type": "text/plain; charset=utf-8" });
    return res.end(txt);
  }
  if (req.url.startsWith("/api/state")) {
    res.writeHead(200, { "content-type": "application/json", "cache-control": "no-store" });
    return res.end(JSON.stringify({ ...state, ...noHunt(planView()), lastError: lastErr?.msg || null, problem: lastErr, app: { ...APP, update: appUpdate }, game: gameInfo && { ...gameInfo, save: saveFormat, dataWarning }, settings, saves: savesList() }));
  }
  if (req.url === "/api/report") {
    const det = REPORT.details({ state, app: APP, game: gameInfo && { ...gameInfo, save: saveFormat, dataWarning }, problem: lastErr, stack: lastErr ? lastStack : null, settings, saves: savesList().list || [] });
    return sendJson(res, 200, { repo: REPORT.REPO, details: det });
  }
  if (req.url === "/api/settings" || req.url === "/api/do") {
    if (req.method === "GET" && req.url === "/api/settings") return sendJson(res, 200, { settings });
    if (!postOk(req)) return sendJson(res, 403, { error: "Only the app's own page can change settings." });
    return readJson(req, (body) => {
      if (!body) return sendJson(res, 400, { error: "That wasn't valid JSON." });
      if (req.url === "/api/settings") return sendJson(res, 200, { settings: setSettings(body) });
      const fn = typeof body.what === "string" && Object.hasOwn(ACTIONS, body.what) ? ACTIONS[body.what] : null;
      if (!fn) return sendJson(res, 400, { error: "Unknown action." });
      try { return sendJson(res, 200, { ok: true, ...fn() }); } catch (e) { return sendJson(res, 501, { error: String(e.message || e) }); }
    });
  }
  // read fresh each time (so an edit shows on reload); if the file can't be read, the last good copy keeps the app working
  try { pageHtml = fs.readFileSync(path.join(__dirname, "dashboard.html")); } catch (e) { noteErr("page", e); if (!pageHtml) { res.writeHead(500, { "content-type": "text/plain; charset=utf-8" }); return res.end("Melvor Compass's page is missing. Close the app and start it again."); } }
  res.writeHead(200, { "content-type": "text/html; charset=utf-8", "cache-control": "no-cache", "content-security-policy": CSP, "x-frame-options": "DENY", "referrer-policy": "no-referrer" });
  res.end(pageHtml);
});
// take the first free port from PORT up and tell main.js which one (exports.ready): finding a free port first and
// opening it later leaves a gap where another program can take it
// for main.js (tray, Windows start-up) and the tests
module.exports.settings = () => settings;
module.exports.setSettings = setSettings;
module.exports.saves = savesList;
module.exports.hooks = hooks;
module.exports.setUpdate = (u) => { appUpdate = u ? { ...u, at: Date.now() } : null; };
module.exports.act = (what) => (Object.hasOwn(ACTIONS, what) ? ACTIONS[what]() : undefined);
module.exports.ready = new Promise((resolve, reject) => {
  let tries = 0;
  web.on("error", (e) => {
    if (web.listening) return noteErr("web server", e);
    if (!/^(EADDRINUSE|EACCES)$/.test(e.code) || ++tries > 100) return reject(new Error(`it couldn't open its own page on this PC (${e.message})`));
    PORT++; web.listen(PORT, "127.0.0.1");
  });
  web.on("listening", () => { console.log(`Melvor dashboard on http://127.0.0.1:${PORT}`); resolve(PORT); });
  web.listen(PORT, "127.0.0.1");
});
