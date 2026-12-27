// Mastery Guild planner: reads each skill's guild task progress from the save, estimates how long every
// unfinished task takes at the best rate the other models know, and ranks tasks by time to the next points.
const { stats, short, keptGp } = require("./models");
const { enemyLevel, enemyStyle } = require("./combat");
const M = require("./mechanics");
const { skipTicks, firstN } = require("./gearskills");
const { leastDeadly } = require("./danger");

// ---- lookups by id (guildModel runs once per level in every route) ----
const IDX = new WeakMap();
function byId(O, list) { // "MelvorBase:<Id>" -> object, first one wins (like .find)
  let m = IDX.get(O); if (!m) IDX.set(O, (m = {}));
  if (!m[list]) { const mm = new Map(); for (const x of O[list] || []) { const k = "MelvorBase:" + x.Id; if (!mm.has(k)) mm.set(k, x); } m[list] = mm; }
  return m[list];
}
function tasksOf(O, skill) { // a skill's guild tasks, in data order
  let m = IDX.get(O); if (!m) IDX.set(O, (m = {}));
  if (!m.tasks) { m.tasks = new Map(); for (const t of O.MasteryGuildTask || []) { const s = t.Id.replace(/(Pet)?Task[0-9]+$/, ""); if (!m.tasks.has(s)) m.tasks.set(s, []); m.tasks.get(s).push(t); } }
  return m.tasks.get(skill) || [];
}
// a rare species' collectable extra products (HuntingJournalComponent.OnDataLoaded: Animals -> RareSpecies -> ExtraProducts.IsCollectable)
function huntingCollectables(O) {
  let m = IDX.get(O); if (!m) IDX.set(O, (m = {}));
  if (!m.coll) {
    const sp = byId(O, "HuntingAnimalSpecies"), out = new Set();
    for (const a of O.HuntingAnimal || []) for (const w of a.RareSpecies?.Items || a.RareSpecies || []) { const s = sp.get(w.Species || w.Item || w); for (const p of s?.ExtraProducts || []) if (p.IsCollectable) out.add(p.Item); }
    m.coll = [...out];
  }
  return m.coll;
}
// ---- save blob: 01 + category, int32 n, n x (id, int32 size, data) ----
const GUILD_DEC = new Map(); // memoised per blob: the result is shared, never mutate it
// "Collect 100 Normal Bows": only words that count (never Silk, Ashes, Wool…), and only when it isn't one
const PLURAL = { Box: "Boxes", Ruby: "Rubies", Strawberry: "Strawberries", Knife: "Knives", Topaz: "Topazes" };
const COUNTS = new Set("Seed Crossbow Herb Rune Bow Bone Boomerang Net Javelin Log Kit Ring Box Necklace Nest Catcher Trap Hide Amulet Token Snare Chest Cinder Jadestone Cabbage Cauliflower Mealworm Antler Mark Egg Emerald Diamond Carrot Pumpkin Watermelon Wand Circlet Splint Fragment Dagger Topaz Ruby Sapphire Clam Stick Vambrace Strawberry Geode Tiara Book Grimoire Quiver Helmet Lantern Top Scimitar Knife Monocle Hat Raincoat Armband Pestle Belt Lemon Axe Glowstone Medallion Bar Ore Arrowhead Shaft Sword Shield Staff Gem Potion Key Feather Pickaxe Hatchet Rod Lockpick".split(" "));
function plural(name, n) {
  if (Number(n) === 1 || !name) return name;
  const w = name.split(" "), last = w.pop();
  if (!COUNTS.has(last)) return name;
  return [...w, PLURAL[last] || last + "s"].join(" ");
}
function decodeGuild(hex) {
  let r = GUILD_DEC.get(hex);
  if (!r) { r = decodeGuild0(hex); if (GUILD_DEC.size > 200) GUILD_DEC.clear(); GUILD_DEC.set(hex, r); }
  return r;
}
function decodeGuild0(hex) {
  const b = Buffer.from(hex, "hex");
  let q = 0;
  if (b[q++]) q += 1 + b[q];
  const n = b.readInt32LE(q); q += 4;
  const out = {};
  for (let i = 0; i < n && q < b.length; i++) {
    const l = b[q++], id = b.toString("utf8", q, q + l); q += l;
    const sz = b.readInt32LE(q); q += 4;
    const d = b.subarray(q, q + sz); q += sz;
    let rec = { raw: d };
    if (sz > 2 && d[0] === 1) { // goal task: 01, string goal id, int32, f64 progress, completed flag
      let p = 1; p += 1 + d[p]; p += 4;
      rec = { progress: d.readDoubleLE(p), done: d[p + 8] === 1 };
    } else if (sz === 2) rec = { flag: d[1] === 1 };
    out[short(id)] = rec;
  }
  return out;
}

// Is a task done, from its saved record alone? (ActiveMasteryGuildTask.WriteTo / CheckIfMet in the game code)
// Each record is: bool hasGoal, [goal id + goal region], bool TriggerGoalMet. Every task has exactly ONE part:
//  - goal tasks: the goal's own "completed" byte;
//  - trigger tasks (equip an item / a tool, own N of an animal): TriggerGoalMet, set when the trigger fires;
//  - condition tasks: that last byte is set on all of them, done or not, so it means nothing. They are
//    checked against your stats in guildModel; here they count as not done.
const trigIds = new WeakMap();
function liveDone(O, id, r) {
  if (r.done) return true;
  if (!r.flag) return false;
  let s = trigIds.get(O);
  if (!s) { s = new Set((O.MasteryGuildTask || []).filter((t) => t.TriggerGoal).map((t) => t.Id)); trigIds.set(O, s); }
  return s.has(id);
}

function allStats(components) {
  const s = {};
  for (const c of Object.values(components)) if (c && c.Statistics) Object.assign(s, stats(c));
  return s;
}

// which rows make an item, worked out once per list of rows (a route asks about the same lists at every level)
const MAKERS = new WeakMap();
const makersOf = (rows, it) => {
  let ix = MAKERS.get(rows);
  if (!ix) { MAKERS.set(rows, (ix = new Map())); for (const r of rows) for (const i of Object.keys(r.items || {})) { const l = ix.get(i); if (l) l.push(r); else ix.set(i, [r]); } }
  return ix.get(it) || [];
};
// rows that use an item as a material
const USERS = new WeakMap();
const usersOf = (rows, it) => {
  let ix = USERS.get(rows);
  if (!ix) { USERS.set(rows, (ix = new Map())); for (const r of rows) for (const i of new Set((r.inputsRaw || []).map((x) => x.Item))) { const l = ix.get(i); if (l) l.push(r); else ix.set(i, [r]); } }
  return ix.get(it) || [];
};
const ENEMIES = new WeakMap(), WORDS = new Map();
const { nameOf, recipeName, needList, andList } = require("./names");
const words = (s) => { let v = WORDS.get(s); if (v === undefined) WORDS.set(s, (v = s.replace(/([a-z])([A-Z])/g, "$1 $2"))); return v; }; // "FishingFishRecipe" -> "Fishing Fish Recipe"
const EFFECT_SRC = {};
const TABLES = new WeakMap();
const tablesOf = (O) => TABLES.get(O) || TABLES.set(O, {
  BP: Object.fromEntries(O.MasteryGuildCategory.map((c) => ["MelvorBase:" + c.Id, c.BasePoints])),
  COURSE: Object.fromEntries((O.AgilityCourse || []).map((x) => [x.Id, x])),
  CPATH: Object.fromEntries((O.AgilityCoursePath || []).map((x) => [x.Id, x])),
}).get(O);
// what a goal counts, whatever its size: tiers of one task share it
const GOAL_KEY = new WeakMap();
const goalKey = (g) => GOAL_KEY.get(g) || GOAL_KEY.set(g, g.Type + JSON.stringify({ ...g.Data, MaxProgress: 0 })).get(g);
function guildModel(O, components, models, combat, skills, levelOf, XP_TABLE, opts = {}) {
  const S = allStats(components);
  const { BP, COURSE, CPATH } = tablesOf(O);
  const name = (list, id) => byId(O, list).get(id)?.DisplayName || short(id);
  const itemName = (id) => { const it = byId(O, "Item").get(id); return it ? (it.DisplayName?.Singular || it.DisplayName) : short(id); };
  const enemyNameOf = (id) => name("Enemy", "MelvorBase:" + id);
  const bySkill = Object.fromEntries(models.filter((m) => !m.error).map((m) => [m.skill, m]));
  const lvl = Object.fromEntries(skills.map((k) => [k.name, k]));
  const bank = opts.bank || {}, stock = opts.stock || bank;
  const enemies = ENEMIES.get(O) || ENEMIES.set(O, Object.fromEntries(O.Enemy.map((e) => [e.Id, e]))).get(O);
  const CG = opts.cpGuild && !opts.cpGuild.error && opts.cpGuild.rows ? opts.cpGuild : null;
  const hpOf = (id) => ((enemies[id]?.Levels || []).find((x) => x.Key === "MelvorBase:Hitpoints")?.Value || 1) * 10;
  let fought = (combat?.rows || []).map((r) => ({ ...r, e: enemies[r.id] }));
  let pool = [...fought, ...(combat?.estimates || []).filter((r) => !r.areaLocked)];
  const combatHr = (S["MelvorBase:CombatTotalTimeSpent"] || 0) / 3600e3;
  const sum = (o) => Object.values(o || {}).reduce((a, b) => a + (typeof b === "number" ? b : 0), 0);
  const gp = (n) => Math.round(n).toLocaleString("en-GB");

  // hours of work your bank can supply for a recipe (Infinity if it needs no materials)
  const supplyHr = (r) => {
    if (opts.ignoreMats || !r.inputs?.length || !r.perHr) return Infinity;
    const attemptsHr = r.perHr / (r.successRate || 1);
    return Math.min(...r.inputs.map((i) => (stock[i.Item] || 0) / (i.Quantity * attemptsHr)));
  };
  const matNote = (r) => {
    if (!r.inputs?.length) return "";
    const h = supplyHr(r);
    return h >= 1 ? "" : h > 0 ? " (your bank has materials for " + Math.max(1, Math.round(h * 60)) + " min)" : " (needs " + r.inputs.map((i) => itemName(i.Item)).join(" + ") + ")";
  };
  // what a task eats in all at this pace (same sum as supplyHr), against your bank: the Guild page lists it as rows
  const useOf = (rate, hours) => {
    const rid = rate.row || rate.matRow, rsk = rate.rowSkill || rate.matSkill;
    if (opts.ignoreMats || !rid || !rsk || !(hours > 0) || hours === Infinity) return undefined;
    const r = bySkill[rsk]?.rows.find((x) => x.id === rid);
    if (!r?.inputs?.length && !rate.bait) return undefined;
    // a bait task counts its tries (one bait each); traps go per catch, like the row's own inputs
    const per = rate.bait ? rate.bait.need / (rate.bait.tries || 1) : ((r?.perHr || 0) / (r?.successRate || 1)) * hours;
    const out = (r?.inputs || []).map((i) => ({ id: i.Item, need: Math.ceil(i.Quantity * per) }));
    if (rate.bait) out.push({ id: rate.bait.item, need: rate.bait.need });
    const list = out.filter((u) => u.need > 0).map((u) => ({ id: u.id, item: itemName(u.id), need: u.need, have: Math.floor(stock[u.id] || 0) }));
    return list.length ? list : undefined;
  };
  // best row of a skill matching pred; prefers rows your bank can supply for 15+ minutes. Careful: one that can kill you
  // (`risk`, danger.js) only when nothing else counts or everything safe takes over 3 times as long (like quests), and the task carries the danger
  const bestRow = (skill, pred, val, among) => {
    const m = bySkill[skill];
    if (!m) return null;
    let best = null, bestAny = null; const deadly = [];
    for (const r of among || m.rows) {
      if (!r.unlocked || !pred(r)) continue;
      const v = val(r); if (!(v > 0)) continue;
      if (opts.careful && r.risk) { deadly.push({ v, r }); continue; }
      if (!bestAny || v > bestAny.v) bestAny = { v, r };
      if (supplyHr(r) >= 0.25 && (!best || v > best.v)) best = { v, r };
    }
    const safe = best || bestAny, bad = leastDeadly(deadly);
    return safe && !(bad && bad.v > 3 * bestAny.v) ? safe : bad;
  };
  // the danger of the action a task uses (several at once: the worst of them, set where they are picked)
  const riskOf = (rate) => { const id = rate.row || rate.matRow, sk = rate.rowSkill || rate.matSkill; return rate.risk || (id && (bySkill[sk]?.rows || []).find((r) => r.pathId === id || r.id === id)?.risk) || null; };
  const worstRisk = (list) => list.reduce((a, p) => (p.risk && (!a || p.risk.hit > a.hit) ? p.risk : a), null);
  // one course asked for by name: its quickest open path, a safe one first
  const courseRow = (pred) => { const L = (bySkill.Agility?.rows || []).filter(pred); return L.find((r) => r.unlocked && !(opts.careful && r.risk)) || leastDeadly(L.filter((r) => r.unlocked).map((r) => ({ v: r.perHr, r })))?.r || L[0]; };
  // items only: a pickpocket's stolen coins aren't items (ActiveGainItemValueGoal counts quantity x SellsFor)
  const itemGp = (r) => r.gpPerHr - r.perHr * (r.gold || 0) + keptGp(O, r);
  // what still stops you wearing an item (EquipmentComponent.TryEquipItem refuses it)
  const cantWear = (id) => {
    const cap = byId(O, "Item").get(id)?.Capabilities || {};
    return needList(missingReqs(cap["MelvorBase:Equipment"]?.Requirements || cap["MelvorBase:Toolbelt"]?.Requirements).filter((m) => !m.unknown));
  };
  // the Prayer level where your prayers can cost `min` points together (TotalPrayerCostActiveCondition sums the base costs
  // of the ones that are on: one, or two from the level that opens the second slot)
  const prayerLv = levelOf(components["MelvorBase:Prayer"]?.Experience || 0);
  const lvReq = (reqs) => Math.max(1, ...(reqs || []).filter((q) => short(q.Type) === "Level").map((q) => q.Data.Level));
  const prayerLevelFor = (min) => {
    const P = (O.Prayer || []).filter((p) => short(p.FitsInSlot) === "CombatPrayer" && (p.UnlockRequirements || []).every((q) => short(q.Type) === "Level")).map((p) => ({ l: lvReq(p.UnlockRequirements), c: p.Cost?.Quantity || 0 }));
    const slots = (O.PrayerSlot || []).filter((s) => short(s.FitsType) === "CombatPrayer").map((s) => lvReq(s.UnlockRequirements));
    for (let l = 1; l <= 99; l++) if (P.filter((p) => p.l <= l).map((p) => p.c).sort((a, b) => b - a).slice(0, slots.filter((s) => s <= l).length).reduce((a, b) => a + b, 0) >= min) return l;
    return 100;
  };
  // hits of at least N per kill: the game counts the HP a hit really takes (CharacterHealth.Damage caps it at what's left),
  // so a hit only counts while the enemy still has N HP. Each hit is a whole number from min to max.
  const bigHits = new Map();
  const bigHitsPerKill = (hp, lo, hi, N) => {
    if (hp < N || hi < N) return 0;
    const k = hp + "|" + lo + "|" + hi + "|" + N; if (bigHits.has(k)) return bigHits.get(k);
    lo = Math.max(1, Math.min(lo, hi)); const n = hi - lo + 1, p = (hi - Math.max(N, lo) + 1) / n;
    const pre = new Float64Array(hp + 2); // pre[i] = sum of E(0..i-1), E(h) = hits of N+ still to come with h HP left
    let E = 0;
    for (let h = 1; h <= hp; h++) { const a = Math.max(0, h - hi), b = h - lo; E = h < N ? 0 : p + (b >= 0 ? (pre[b + 1] - pre[a]) / n : 0); pre[h + 1] = pre[h] + E; }
    bigHits.set(k, E); return E;
  };
  // what a course still needs: a level, or a map and who drops it
  const courseLock = (id) => {
    const c = byId(O, "AgilityCourse").get(id), lv = levelOf(components["MelvorBase:Agility"]?.Experience || 0), L = [];
    for (const q of c?.Requirements || []) {
      const D = q.Data || {}, ty = short(q.Type);
      if (ty === "Level" && short(D.Component?.Entity || "") === "Agility" && D.Level > lv) L.push("Agility " + D.Level);
      else if (ty === "ItemStatistic" && D.Item && ((S[D.Statistic] || {})[D.Item] || 0) < (D.Value || 1) && !(bank[D.Item] > 0)) { const by = require("./routes").droppedBy(O, D.Item); L.push("a " + itemName(D.Item) + (by ? " (dropped by " + by + ")" : (makersOf(bySkill.Thieving?.rows || [], D.Item)[0] ? " (from the " + makersOf(bySkill.Thieving.rows, D.Item)[0].name + ")" : ""))); }
    }
    return L.length ? "needs " + L.join(" and ") : lockedWhy("Agility", (r) => "MelvorBase:" + r.id === id) || "course locked";
  };
  // the lowest-level locked recipe that would count, as "locked: X needs Skill N"
  const lockedWhy = (skill, pred) => {
    const r = (bySkill[skill]?.rows || []).filter((x) => !x.unlocked && pred(x)).sort((a, b) => (a.level || 0) - (b.level || 0))[0];
    if (!r) return null;
    const lv = levelOf(components["MelvorBase:" + skill]?.Experience || 0);
        const open = (r.otherReqs || []).filter((x) => { const m = /^([A-Z][a-z]+) ([0-9]+)$/.exec(x); return !m || (m[1] !== skill && levelOf(components["MelvorBase:" + m[1]]?.Experience || 0) < +m[2]); }); // a level you have is no reason, and the skill's own is said first
    // "Trap a Tame Elk" and the like are things to do, not things to have: they get their own words
    const todo = open.filter((x) => /^(Trap|Kill|Finish|Clear) /.test(x)), then = todo.length ? ["you to " + andList(todo.map((x) => x[0].toLowerCase() + x.slice(1)))] : [];
    const worn = open.filter((x) => / on your toolbelt$/.test(x)), wear = worn.length ? "the " + worn.map((x) => x.replace(/ on your toolbelt$/, "")).join(" and ") + " on your toolbelt" : null;
    const other = [...(wear ? [wear] : []), ...new Set(open.filter((x) => !todo.includes(x) && !worn.includes(x)).map((x) => (/ /.test(x) ? x : /^Quest/.test(x) ? "a quest" : words(x).toLowerCase())))];
    return "locked: " + r.name + " needs " + (r.level > lv ? andList([skill + " " + r.level, ...other, ...then]) : andList([...other, ...then]) || "an unlock");
  };
  // the materials you don't have enough of for one more
  const shortOf = (r) => { const L = (r.inputs || []).filter((i) => (bank[i.Item] || 0) < i.Quantity); return "needs " + andList((L.length ? L : r.inputs || []).map((i) => itemName(i.Item))) + " (not enough in your bank)"; };
  const noMats = (b) => b && b.r.inputs?.length && supplyHr(b.r) === 0;
  // how fast a row gives one item; a fish you can set as the spot's priority fish comes faster (Skilled Angler rank)
  const prioK = (r, it) => (r.prioOk && r.prio?.[it] > 1 ? r.prio[it] : 1);
  const itemHr = (r, it) => r.perHr * r.items[it] * prioK(r, it);
  const astro = M.astrologyState(O, components);
  const BON = opts.BON || M.bonusEngine(O, components, astro);
  const missingReqs = (reqs) => M.reqStatus(reqs, components, levelOf, S, O).filter((m) => !(m.shop && (BON.ownedShop.has(short(m.shop)) || opts.owned?.has(short(m.shop)))));
  // your chance of something, with what a route has bought or ranked up to by then (opts.extra)
  const extraBy = new Map(), keptBy = new Map();
  const chanceOf = (type, nm, ctx) => {
    let v = BON.chance(type, nm, ctx);
    const n = type + "|" + nm; let ex = extraBy.get(n); if (!ex) extraBy.set(n, (ex = (opts.extra || []).filter((b) => b.type === type && b.name === nm)));
    for (const b of ex) if (BON.applies(b, type, nm, ctx)) v += b.value;
    return v;
  };
  if (CG) {
    const asRow = (r, extra = {}) => ({ id: r.enemy, name: enemyNameOf(r.enemy), e: enemies[r.enemy], level: enemyLevel(O, enemies[r.enemy]), style: enemyStyle(O, enemies[r.enemy]),
      pStyle: r.style, stance: r.stance, area: r.area, stanceName: r.stanceName, fromPlan: r.fromPlan, safe: r.hitSafe ?? r.safe, eats: r.hitSafe && !r.safe ? r.eatHr : 0, foodK: r.foodK || 1, killsPerHr: r.killsHr, dmgPerHr: r.dmgHr,
      evadesPerKill: r.killsHr > 0 ? r.evadesHr / r.killsHr : 0, hitsHr: r.hitsHr, takenHr: r.takenHr, prayHr: r.prayHr, prayPaid: r.prayPaid, prayNames: r.prayNames, minHit: r.minHit, maxHit: r.maxHit, secPerKill: r.secPerKill, items: CG.drops[r.enemy] || {}, ...extra });
    fought = CG.rows.filter((r) => enemies[r.enemy]).map((r) => asRow(r));
    // dungeon-only enemies (bosses): one run of the dungeon per kill
    const inPool = new Set(fought.map((r) => r.id));
    for (const d of CG.dungeons || []) {
      const dg = (O.Dungeon || []).find((x) => x.Id === d.id);
      if (!dg || missingReqs(dg.UnlockRequirements).length) continue;
      for (const [id, n] of Object.entries(d.counts)) {
        if (inPool.has(id) || !enemies[id]) continue;
        fought.push(asRow({ enemy: id, style: d.style, stance: d.stance, fromPlan: d.fromPlan, safe: d.safe, hitSafe: d.hitSafe, eatHr: d.eatHr, foodK: d.foodK, killsHr: d.runsHr * n, dmgHr: d.runsHr * n * hpOf(id), evadesHr: 0, hitsHr: 0, secPerKill: d.secPerKill[id] }, { dungeon: d.name, runsHr: d.runsHr }));
      }
    }
    pool = fought;
  }
  const pctS = (x) => (x * 100).toFixed(x < 0.1 ? 1 : 0) + "%";
  const secS = (x) => x >= 90 ? Math.floor(x / 60) + "m " + String(Math.round(x % 60)).padStart(2, "0") + "s" : x.toFixed(1) + "s";
  const maxFought = Math.max(0, ...fought.map((r) => r.level));
  // a chance-based task: events/hr that can trigger it x your current chance; if you have no chance yet,
  // assume the cheapest shop upgrade you can buy now, else say what would unlock it
  // eventsHr can be a function of the chance (skipping steps leaves fewer steps to roll on)
  function chanceRate(type, nm, ctx, events, baseHow) {
    const ch = chanceOf(type, nm, ctx), evAt = (c) => (typeof events === "function" ? events(c) : events), eventsHr = evAt(ch);
    if (!(eventsHr > 0)) return { why: "no rate for the action that triggers it" };
    if (ch > 0) return { perHr: eventsHr * ch, how: baseHow + " (" + pctS(ch) + " chance" + (nm === "SkipStepChance" ? " to skip a step" : /^Preservation/.test(nm) ? " to keep the item" : " each time") + ")" };
    const opts = BON.options(type, nm, ctx);
    const chain = (sp, depth = 0) => {
      if (!sp || depth > 4) return null;
      const out = [];
      for (const m of missingReqs(sp.Requirements)) {
        if (!m.shop) return null;
        const pre = chain(byId(O, "ShopPurchase").get(m.shop), depth + 1);
        if (!pre) return null; out.push(...pre);
      }
      return [...out, sp];
    };
    for (const o of opts.filter((x) => x.kind === "shop")) {
      const c = chain(o.obj); if (!c) continue;
      const g = c.reduce((a, sp) => a + ((sp.Costs?.Currencies || []).find((x) => x.Currency === "MelvorBase:GoldPieces")?.Quantity || 0), 0);
      const matsMap = {}; for (const sp of c) for (const i of sp.Costs?.Items || []) matsMap[i.Item] = (matsMap[i.Item] || 0) + i.Quantity;
      const mats = Object.entries(matsMap).map(([k, q]) => q + " " + itemName(k)).join(", ");
      return { perHr: evAt(o.value) * o.value, how: "buy " + c.map((sp) => sp.DisplayName).join(" then ") + " in the shop (" + gp(g) + " GP" + (mats ? " + " + mats : "") + ") for a " + pctS(o.value) + " chance, then " + baseHow, needsBuy: c.map((sp) => sp.Id) };
    }
    return { why: "needs a bonus you don't have" + (opts.length ? ": e.g. " + opts.slice(0, 2).map((o) => o.name + (o.kind === "node" ? " (astrology node)" : o.kind === "shop" ? " (shop, " + missingReqs(o.obj.Requirements).map((m) => m.text).join(", ") + ")" : "")).join(" or ") : "") };
  }
  function astroPlan(K, minorsNeeded, major) {
    const a = astro[K.Id];
    if (!a) return { why: "not modelled" };
    const got = new Set(a.minors);
    const nodes = K.MinorNodes.map((id) => byId(O, "AstrologyNode").get(id)).filter(Boolean);
    const eligible = nodes.filter((nd) => got.has("MelvorBase:" + nd.Id) || !missingReqs(nd.UnlockRequirements).length);
    const cMiss = missingReqs(K.Requirements);
    if (cMiss.length) return { why: "locked: " + K.DisplayName + " needs " + needList(cMiss) };
    if (minorsNeeded > K.MinorNodes.length) return { why: "locked: not enough nodes" };
    if (eligible.length < minorsNeeded) {
      const nextReq = nodes.filter((nd) => !eligible.includes(nd)).map((nd) => missingReqs(nd.UnlockRequirements).map((m) => m.text).join(", ")).sort((x, y) => (parseInt(x.replace(/\D+/, "")) || 0) - (parseInt(y.replace(/\D+/, "")) || 0))[0];
      return { why: "locked: more " + K.DisplayName + " nodes need " + nextReq };
    }
    if (a.minors.length >= minorsNeeded) return { hours: 0, how: "unlock a " + (major ? "major" : "minor") + " node in " + K.DisplayName + " (you have enough " + (major ? "minor nodes" : "knowledge") + ")" };
    const T = K.MinorNodeUnlockKnowledge[minorsNeeded - 1];
    const more = minorsNeeded - a.minors.length;
    if (a.knowledge >= T) return { hours: 0, how: "unlock " + more + " more minor node" + (more > 1 ? "s" : "") + " in " + K.DisplayName + (major ? ", then the major node" : "") + " (you have the knowledge)" };
    const row = bySkill.Astrology?.rows.find((r) => r.id === K.Id);
    if (!row?.unlocked) return { why: lockedWhy("Astrology", (r) => r.id === K.Id) || "locked" };
    // knowledge per hour from your gear and nodes; each minor node on the way adds its own bonus from then on
    let hours = 0, at = a.knowledge;
    for (let n = a.minors.length; n < minorsNeeded; n++) {
      const next = K.MinorNodeUnlockKnowledge[n]; if (next <= at) continue;
      hours += (next - at) / (row.knowledgeHr + (n - a.minors.length) * (row.nodeKnowledgeHr || 0)); at = next;
    }
    if (!(hours > 0) || !isFinite(hours)) return { why: "no knowledge per study to count with" };
    const perHr = (T - a.knowledge) / hours, kps = perHr / row.perHr;
    return { hours, perHr, have: a.knowledge, need: T, how: "study " + K.DisplayName + (major ? ", then unlock its major node" : "") + " (" + gp(T - a.knowledge) + " knowledge to go at " + kps.toFixed(2) + " per study)" };
  }
  // chance per study to see an event (AstrologyActionStats.GetAllEvents + ComputeChance): the sightings every constellation
  // can show (the game's GlobalEvents: the AstrologyItemEvents), its own events, and the ones its observation table rolls
  const evDef = (id) => byId(O, "AstrologyItemEvent").get(id) || byId(O, "AstrologyTableEvent").get(id) || byId(O, "AstrologyObservationEvent").get(id) || byId(O, "AstrologyBonusesEvent").get(id);
  const evOpen = (e) => e && !missingReqs((e.Requirements || []).filter((q) => !/Quest/.test(q.Type))).length;
  function eventChance(cid, want) {
    const K = byId(O, "AstrologyConstellation").get("MelvorBase:" + cid); let p = 0;
    for (const id of [...(O.AstrologyItemEvent || []).map((e) => "MelvorBase:" + e.Id), ...(K?.Events || [])]) {
      const e = evDef(id); if (!evOpen(e)) continue;
      const tw = (e.Events || []).reduce((a, x) => a + x.Weight, 0);
      const share = id === want ? 1 : tw && evOpen(evDef(want)) ? (e.Events.find((x) => x.Event === want)?.Weight || 0) / tw : 0;
      if (!share) continue;
      const c = { skill: "Astrology", Recipe: cid, Constellation: cid, Event: id };
      p += share * Math.min(1, Math.max(0, (e.Chance || 0) * (1 + BON.chance("AstrologyAction", "PercentEventChance", c)) + BON.chance("AstrologyAction", "FlatEventChance", c)));
    }
    return p;
  }
  // a goal any action of a skill moves, each at its own pace (val per hour): the best one, and how the others compare
  function anyRow(skill, val, how) {
    const b = bestRow(skill, () => true, val);
    if (!b) return { why: "nothing unlocked that counts" };
    return { perHr: b.v, how: how(b), row: b.r.id, rowSkill: skill, rowFrac: fracOf(skill, () => true, val, b.v) };
  }
  // the pace of every action that counts, next to the quickest one
  function fracOf(skill, pred, val, top) { const f = {}; for (const r of bySkill[skill].rows) { const v = r.unlocked && pred(r) ? val(r) : 0; if (v > 0) f[r.id] = v / top; } return f; }
  // agility techniques
  const TECH = components["MelvorBase:Agility"]?.Techniques || {};
  function techniquePlan(tid, level) {
    const t = (O.AgilityTechnique || []).find((x) => x.Id === short(tid));
    if (!t) return { why: "unknown technique" };
    const xp = TECH["MelvorBase:" + t.Id] || 0, target = M.techniqueXp(Math.min(level, t.LevelCap || 40));
    if (xp >= target) return { hours: 0, xp, target, name: t.DisplayName };
    const miss = missingReqs(t.UnlockRequirements);
    if (miss.length) return { why: t.DisplayName + " is locked (needs " + needList(miss) + ")", xp, target, name: t.DisplayName };
    const rowFrac = {}, safe = [], deadly = [];
    for (const r of bySkill.Agility?.rows || []) {
      const c = COURSE[r.id]; if (!r.unlocked || !c?.GivesTechniqueXP || c.Location !== t.TrainingLocation) continue;
      const v = r.perHr * (CPATH[short(c.Paths?.[0])]?.BaseTechniqueExperience || 0);
      if (v > 0) { rowFrac[r.id] = v; if (r.pathId) rowFrac[r.pathId] = v; }
      if (v > 0) (opts.careful && r.risk ? deadly : safe).push({ v, r });
    }
    const best = safe.reduce((a, x) => (!a || x.v > a.v ? x : a), null) || leastDeadly(deadly);
    if (best) for (const k in rowFrac) rowFrac[k] /= best.v;
    if (!best) return { why: "no " + t.DisplayName + " course unlocked", xp, target, name: t.DisplayName };
    // only courses that train this technique move it
    return { hours: (target - xp) / best.v, perHr: best.v, how: "run " + best.r.name, xp, target, name: t.DisplayName, row: best.r.pathId || best.r.id, rowFrac, risk: best.r.risk || null };
  }
  // hunting journal
  const JOURNAL = M.journal(components);
  function journalPlan(aid, level) {
    const a = (O.HuntingAnimal || []).find((x) => x.Id === aid);
    const xp = JOURNAL[aid] || 0, target = M.journalXp(level);
    if (xp >= target) return { hours: 0 };
    const row = bySkill.Hunting?.rows.find((r) => r.id === aid);
    if (!row?.unlocked || !(row.perHr > 0) || !a?.LogToJournal) return null;
    if (!(row.journalPerCatch > 0)) return null;
    return { hours: (target - xp) / (row.perHr * row.journalPerCatch), amt: target - xp, how: "trap " + row.name, row: aid };
  }
  const rowHow = (b) => b.r.name + (b.r.base ? " (base rate: no history yet)" : "") + matNote(b.r);

  // seeds for a day in the bank, or an open action that gives them in at most a quarter of your time (routes.js sown)
  let gives = null; // item -> the most an hour any open action gives
  const giveHr = (id) => {
    if (!gives) { gives = new Map(); for (const m of models) if (!m.error && m.skill !== "Farming") for (const x of m.rows) if (x.unlocked && x.items) for (const i in x.items) { const v = x.perHr * x.items[i]; if (v > (gives.get(i) || 0)) gives.set(i, v); } }
    return gives.get(id) || 0;
  };
  const canSow = (r) => short(r.category) !== "CompostBins" && (r.inputs || []).every((i) => { const hr = r.perHr * i.Quantity; return (stock[i.Item] || 0) >= hr * 24 || giveHr(i.Item) * 0.25 >= hr; });
  function xpRate(skill) {
    const m = bySkill[skill];
    if (m?.passive) {
      // passive skills: everything you own produces at once
      const per = {}; for (const r of m.rows) if (r.unlocked && r.xpPerHr > 0 && (skill !== "Farming" || canSow(r))) { const k = r.category || r.id; if (!per[k] || r.xpPerHr > per[k]) per[k] = r.xpPerHr; }
      const tot = sum(per);
      if (tot > 0) return { perHr: tot + (m.mill?.xpHr || 0), how: skill === "Ranching" ? "your current animals" : "best crop you can get seeds for in every plot" };
    } else {
      const b = bestRow(skill, () => true, (r) => r.xpPerHr);
      if (b) return { perHr: b.v, how: rowHow(b), matRow: b.r.id, matSkill: skill };
    }
    if (CG?.xp?.[skill]?.xpHr > 0) return { perHr: CG.xp[skill].xpHr, how: CG.xp[skill].how };
    if (pool.length && ["Attack", "Strength", "Defence", "Ranged", "Magic"].includes(skill)) {
      const b = fought.filter((r) => !r.few)[0] || fought[0];
      return { perHr: b.xpPerHr, how: "fight " + b.name + " training " + skill + (skill === "Ranged" || skill === "Magic" ? " (guessed from your melee fights)" : "") };
    }
    if (skill === "Hitpoints" && fought.length) { const b = [...fought].sort((x, y) => y.hpXpPerHr - x.hpXpPerHr)[0]; return { perHr: b.hpXpPerHr, how: "fight " + b.name }; }
    const k = lvl[skill];
    if (k?.live?.perHr > 0) return { perHr: k.live.perHr, how: skill + " at your current pace" };
    if (k?.lifetimeRate) return { perHr: k.lifetimeRate, how: skill + " at your lifetime pace" };
    if (k?.xp > 0 && opts.playtimeMs > 0) return { perHr: k.xp / (opts.playtimeMs / 3600e3), how: skill + " at your average pace over all playtime" };
    return null;
  }
  const skillTimeHr = (skill) => (S["MelvorBase:" + skill + "TotalTimeSpent"] || 0) / 3600e3;

  const candOf = (r, v) => ({ id: r.id, name: r.name, pStyle: r.pStyle || null, stance: r.stance || null, stanceName: r.stanceName || null, dungeon: r.dungeon || null, perHr: v, fromPlan: r.fromPlan || null, safe: r.safe !== false });
  const candsOf = (list, val) => { const seen = new Set(), out = []; for (const r of [...list].sort((x, y) => val(y) - val(x))) { const k = r.id + "|" + r.pStyle + "|" + r.stance; if (seen.has(k) || !(val(r) > 0)) continue; seen.add(k); out.push(candOf(r, val(r))); if (out.length >= 200) break; } return out; };
  // more words on a how text, and one more note: all notes share one bracket, the last thing in the text
  const addHow = (how, words, note) => { const m = how.match(/^(.*?)(?: \(([^()]*)\))?$/), n = [m[2], /rough: /.test(m[2] || "") ? note?.replace(/^rough: /, "") : note].filter(Boolean); return m[1] + words + (n.length ? " (" + n.join(", ") + ")" : ""); };
  const fightNote = (r) => { const n = [r.fromPlan && "needs gear first", r.eats > 0 && "eats about " + gp(Math.ceil(r.eats)) + " " + (CG?.food || "food") + " an hour", r.estimate && "rough estimate: never fought"].filter(Boolean); return n.length ? " (" + n.join(", ") + ")" : ""; };
  // combat: per-hour rates for enemies in a level band / style, from your fights, else rough estimates
  function combatRate(D, val) {
    let min = 1, max = 999, style = null, stance = D.PlayerStance ? short(D.PlayerStance) : null, other = [], notes = [], armour = null, ward = null, pStyleC = null, prayMin = 0;
    for (const c of D.Conditions || []) {
      const t = short(c.Type);
      if (t === "EnemyCombatLevelCondition") { min = c.Data.MinCombatLevel ?? 1; max = c.Data.MaxCombatLevel ?? 999; }
      else if (t === "CharacterUsingCombatStyle" && c.Data.Component?.Component === "Enemy") style = short(c.Data.Style);
      else if (t === "CharacterUsingCombatStyle" && c.Data.Component?.Component === "Player") pStyleC = short(c.Data.Style);
      else if (t === "CharacterUsingStance" && c.Data.Component?.Component === "Player") stance = short(c.Data.Stance);
      else if (t === "FightingSlayerTask") notes.push("while it's your Slayer task");
      else if (t === "TotalPrayerCostActive") { notes.push("with prayers costing " + c.Data.MinBaseTotalCost + "+ points active"); prayMin = c.Data.MinBaseTotalCost; }
      else if (t === "CharacterHasArmour") armour = c.Data;
      else if (t === "CharacterHasWard") ward = c.Data;
      else other.push(t.replace(/([a-z])([A-Z])/g, "$1 $2").toLowerCase());
    }
    const band = min > 1 && max >= 999 ? "level " + min + "+" : max < 999 ? "level " + min + "-" + max : ""; // "level 10+", never "level 10-999"
    if (other.length) return { why: "depends on " + other.join(", ") };
    if (prayMin > 0) { const l = prayerLevelFor(prayMin); if (l > prayerLv) return { why: "needs Prayer " + l + " to have prayers costing " + prayMin + "+ points on" }; }
    const playerStyle = (D.PlayerCombatStyle ? short(D.PlayerCombatStyle) : null) || pStyleC;
    // why a named enemy can't be fought: its dungeon or area is still locked
    const lockOf = (eid) => {
      const dg = (O.Dungeon || []).find((x) => JSON.stringify(x.Enemies || []).includes(eid));
      const miss = dg ? missingReqs(dg.UnlockRequirements) : [];
      return miss.length ? "dungeon locked: " + dg.DisplayName + " needs " + needList(miss) : "you can't reach " + name("Enemy", eid) + " yet";
    };
    if (CG) {
      const fit2 = (r) => r.level >= min && r.level <= max && (!style || r.style === style) && (!D.Enemy || "MelvorBase:" + r.id === D.Enemy) &&
        (!armour || inRange(enemyStat(r.id, "Armour"), armour.MinArmour, armour.MaxArmour)) && (!ward || inRange(enemyStat(r.id, "MaximumWard"), ward.MinWard, ward.MaxWard)) &&
        (!playerStyle || r.pStyle === playerStyle) && (!stance || r.stance === stance);
      const all = fought.filter(fit2), ok = all.filter((r) => r.safe && val(r) > 0);
      const stN = stance && (O.AttackStance.find((x) => x.Id === stance)?.DisplayName || stance);
      if (!ok.length) return { why: all.length ? "only enemies that hit too hard for you right now" + (D.Enemy || !band ? "" : " (" + band + ")") : D.Enemy ? (stance ? "no weapon you own has the " + stN + " stance" : lockOf(D.Enemy)) : stance && !fought.some((r) => r.stance === stance) ? "no weapon you own has the " + stN + " stance" : "you can't beat any " + (band ? band + " " : "") + (style ? style + " " : "") + (armour ? "armoured " : ward ? "warded " : "") + "enemies" + (playerStyle ? " with " + playerStyle : "") };
      // a Slayer task's kills only count on your task's enemy: that one first, so the time is for a fight you can start
      const mine = notes.includes("while it's your Slayer task") ? ok.filter((r) => (opts.slayerEnemies || []).includes(r.id)) : [];
      const b = (mine.length ? mine : ok).sort((x, y) => val(y) / y.foodK - val(x) / x.foodK)[0]; // catching the food is time too
      return { cands: candsOf(ok, val), perHr: val(b), best: b, how: (b.dungeon ? "run " + b.dungeon + " and kill " : "fight ") + b.name + " with " + b.pStyle + (stance ? " in " + stN + " stance" : "") + (notes.length ? " " + notes.join(", ") : "") + fightNote(b) };
    }
    const fits = (r) => r.level >= min && r.level <= max && (!style || r.style === style) && (!D.Enemy || "MelvorBase:" + r.id === D.Enemy) &&
      (!armour || inRange(enemyStat(r.id, "Armour"), armour.MinArmour, armour.MaxArmour)) && (!ward || inRange(enemyStat(r.id, "MaximumWard"), ward.MinWard, ward.MaxWard));
    let ok = fought.filter(fits), rough = false;
    if (!ok.length) { ok = pool.filter(fits); rough = true; }
    if (!ok.length) return { why: D.Enemy ? "never fought " + name("Enemy", D.Enemy) : "you can't beat any " + (band ? band + " " : "") + (style ? style + " " : "") + (armour ? "armoured " : ward ? "warded " : "") + "enemies to estimate" };
    const b = ok.sort((x, y) => val(y) - val(x))[0];
    if (!(val(b) > 0)) return { why: "no " + "progress seen in your fights" };
    const candsRough = candsOf(ok, val);
    const st = stance && O.AttackStance.find((x) => x.Id === stance);
    const usesStyle = playerStyle || (st ? short(st.CombatStyle) : null);
    const guess = usesStyle && usesStyle !== "Melee" ? " (guessed from your melee fights)" : "";
    return { cands: candsRough, perHr: val(b), best: b, how: addHow("fight " + b.name + (notes.length ? " " + notes.join(", ") : "") + (stance ? " in " + (st?.DisplayName || stance) + " stance" : playerStyle ? " with " + playerStyle : "") + guess, "", rough && b.estimate ? "rough estimate: never fought" : "") };
  }
  const enemyStat = (id, st) => ((enemies[id]?.Stats?.Stats || []).find((x) => x.Stat === "MelvorBase:" + st) || {}).Value || 0;
  const inRange = (v, lo, hi) => v >= (lo ?? -Infinity) && v <= (hi ?? Infinity);
  const recipeFilter = (D) => (r) =>
    (!D.Recipe || "MelvorBase:" + r.id === D.Recipe) && (!D.Category || r.category === D.Category) && (!D.Subcategory || r.subcategory === D.Subcategory);
  const skillPre = /^(Cooking|Smithing|Crafting|Fletching|Runecrafting|Beastcrafting)/;
  const catName = (x) => nameOf("RecipeCategory", x).replace(skillPre, "").trim(), subName = (x) => nameOf("RecipeSubcategory", x).replace(skillPre, "").trim();
  // a category AND a subcategory ("RuneGear" + "SmithingWeapons") is "Rune Weapons": both matter, the tiers are separate tasks
  const recipeTarget = (D) => D.Recipe ? recipeName(D.Recipe) : D.Category && D.Subcategory ? catName(D.Category).replace(/ ?Gear$/, "") + " " + subName(D.Subcategory) : D.Subcategory ? subName(D.Subcategory) : D.Category ? catName(D.Category) : "anything";
  const aPlural = (id) => (O.RanchingAnimal || []).find((a) => "MelvorBase:" + a.Id === id)?.DisplayName?.Plural || short(id) + "s"; // Cows, Sheep, Wolves
  const plotKind = (c) => short(c).replace(/([a-z])([A-Z])/g, "$1 $2").replace(/s$/, "").toLowerCase(); // "herb", "mill farm"
  const ownedAnimal = (id) => bySkill.Ranching?.rows.find((r) => "MelvorBase:" + r.id === id);

  const rows = [], summary = [];
  const groups = [];
  if (!opts.extraOnly) for (const [cid, comp] of Object.entries(components)) {
    if (!comp?.MasteryGuild?._raw) continue;
    const skill = short(cid);
    if (opts.only && skill !== opts.only) continue;
    const state = decodeGuild(comp.MasteryGuild._raw);
    // only tasks the game has live for you (the save holds one entry per live task; others are "coming soon")
    groups.push({ skill, state, tasks: tasksOf(O, skill).filter((t) => state[t.Id]) });
  }
  // quest goals (quests.js): the same goal types, rated the same way; each { Id, Goal | ConditionGoal, state: { progress, done } }
  if (opts.extraTasks) groups.push({ skill: "Quests", extra: true, state: Object.fromEntries(opts.extraTasks.map((t) => [t.Id, t.state || {}])), tasks: opts.extraTasks });
  // what a combat goal asks of the fight, in words: the enemy's level, style, armour and ward, and how you fight
  const condOf = (D, type, who) => (D.Conditions || []).find((c) => short(c.Type) === type && (!who || c.Data.Component?.Component === who))?.Data;
  const span = (a, b) => (b == null ? a + "+" : a + "-" + b);
  const foesOf = (D) => {
    const band = condOf(D, "EnemyCombatLevelCondition"), sty = condOf(D, "CharacterUsingCombatStyle", "Enemy")?.Style, arm = condOf(D, "CharacterHasArmour", "Enemy"), ward = condOf(D, "CharacterHasWard", "Enemy");
    return (band ? (band.MaxCombatLevel == null && (band.MinCombatLevel ?? 1) <= 1 ? "any " : "level " + span(band.MinCombatLevel ?? 1, band.MaxCombatLevel) + " ") : "") + (sty ? short(sty) + " " : "") + "enemies" + (arm ? " with " + span(arm.MinArmour ?? 0, arm.MaxArmour) + " armour" : "") + (ward ? " with " + span(ward.MinWard ?? 0, ward.MaxWard) + " ward" : "");
  };
  const against = (D) => { const f = D.Enemy ? name("Enemy", D.Enemy) : foesOf(D), ps = condOf(D, "CharacterUsingCombatStyle", "Player")?.Style; return (ps ? " with " + short(ps) : "") + (/^(any )?enemies$/.test(f) ? "" : " against " + f); };
  // what else a fight must meet, said in the goal itself: a stance, prayers on, your Slayer task
  const alsoOf = (D) => { const st = condOf(D, "CharacterUsingStance", "Player")?.Stance, pr = (D.Conditions || []).find((c) => short(c.Type) === "TotalPrayerCostActive")?.Data?.MinBaseTotalCost, sl = (D.Conditions || []).some((c) => short(c.Type) === "FightingSlayerTask");
    return { stance: st ? " in " + ((O.AttackStance || []).find((x) => x.Id === short(st))?.DisplayName || short(st)) + " stance" : "", rest: (pr ? " with prayers costing " + pr + "+ points on" : "") + (sl ? " on your Slayer task" : "") }; };
  const picked = new Map(); // the best action per goal: each pick is asked once per goal, so the goal is the key
  for (const { skill, state, tasks, extra } of groups) {
    let earned = 0, total = 0, unknown = 0;
    const doneIds = [], met = [], have1 = {}, need1 = {}; // finished task ids, and progress on the rest (for following a route)
    for (const t of tasks) {
      const pts = BP[t.Category] || 0;
      total += pts;
      const st = state[t.Id] || {};
      const g = t.Goal || t.ConditionGoal || t.TriggerGoal, D = g.Data || {}, type = short(g.Type);
      let done = false, have = null, need = null, rate = null, what = words(type), cost = null;
      const sk = short(D.Component?.Entity) || skill;

      if (t.Goal) {
        done = !!st.done; have = st.progress || 0; need = D.MaxProgress;
        const pick = (skl, pred, val) => { const k = skl + "|" + goalKey(g); if (!picked.has(k)) picked.set(k, pickNew(skl, pred, val)); return { ...picked.get(k) }; };
        const pickNew = (skl, pred, val) => {
          const b = bestRow(skl, pred, val);
          if (noMats(b)) return { why: shortOf(b.r) };
          return b ? { perHr: b.v, how: rowHow(b), row: b.r.id, rowSkill: skl, rowFrac: fracOf(skl, pred, val, b.v) } : { why: bySkill[skl] ? lockedWhy(skl, pred) || "nothing unlocked that counts" : "no model for " + skl };
        };
        if (type === "WoodcuttingCutTree" || type === "MiningMineRock" || type === "FishingFishRecipe") {
          const s2 = { WoodcuttingCutTree: "Woodcutting", MiningMineRock: "Mining", FishingFishRecipe: "Fishing" }[type];
          const row = bySkill[s2]?.rows.find((r) => "MelvorBase:" + r.id === D.Recipe);
          what = { WoodcuttingCutTree: "Cut", MiningMineRock: "Mine", FishingFishRecipe: "Fish at" }[type] + " " + (row?.name || short(D.Recipe));
          // counted per tree cut, rock mined or catch, not per log or fish (ActiveGoal.GetProgress = 1)
          rate = row?.unlocked ? { perHr: row.perHr / (row.perEvent || 1), how: row.name, row: row.id, rowSkill: s2 } : { why: row ? lockedWhy(s2, (x) => x.id === row.id) || "locked" : "no model for this" };
        } else if (type === "ActionGainItemValue") {
          what = "Gain " + (skill === sk ? "" : sk + " ") + "items worth GP";
          rate = pick(sk, () => true, itemGp);
        } else if (type === "CombatKillEnemy" || type === "CombatDamageEnemy" || type === "CombatEvadeAttacks") {
          const target = D.Enemy ? name("Enemy", D.Enemy) : foesOf(D);
          const ps = D.PlayerCombatStyle || (D.Conditions || []).find((c) => short(c.Type) === "CharacterUsingCombatStyle" && c.Data.Component?.Component === "Player")?.Data?.Style;
          const pst = D.PlayerStance || (D.Conditions || []).find((c) => short(c.Type) === "CharacterUsingStance" && c.Data.Component?.Component === "Player")?.Data?.Stance;
          what = { CombatKillEnemy: "Kill ", CombatDamageEnemy: "Damage ", CombatEvadeAttacks: "Evade attacks from " }[type] + target + (ps ? " with " + short(ps) : "") + (pst ? " in " + (O.AttackStance.find((x) => "MelvorBase:" + x.Id === pst || x.Id === short(pst))?.DisplayName || short(pst)) + " stance" : "") + alsoOf(D).rest;
          rate = combatRate(D, type === "CombatKillEnemy" ? (r) => r.killsPerHr : type === "CombatDamageEnemy" ? (r) => r.dmgPerHr : (r) => (r.evadesPerKill || 0) * r.killsPerHr);
        } else if (type === "CombatHealFromAutoEat") {
          what = "Heal from auto-eat" + against(D) + alsoOf(D).rest;
          // auto-eat gives back what the enemy takes off you, so over a long fight you heal what you lose
          rate = CG ? combatRate(D, (r) => r.takenHr || 0) : { why: "worked out with the combat plan" };
          if (rate.perHr) rate.how = addHow(rate.how, "", "you heal what it hits you for: bring food");
        } else if (type === "SpendPrayerCurrency") {
          what = "Spend prayer points" + against(D) + alsoOf(D).rest;
          // counts each prayer's own cost every time it is due, saved or not (ActiveSpendPrayerCurrencyGoal.GetProgress with UseBaseCost)
          rate = CG ? combatRate(D, (r) => r.prayHr || 0) : { why: "worked out with the combat plan" };
          if (rate.perHr) { const nm = rate.best.prayNames || []; rate.how = addHow(rate.how, " with " + (nm.length ? nm.join(" + ") + " on" : "prayers on"), "uses about " + gp((need - have) * (rate.best.prayPaid ?? 1)) + " prayer points: bury bones first if you run short"); }
        } else if (type === "ArtisanCreateRecipe" || type === "CookRecipe" || type === "ArtisanCompleteStep") {
          what = (type === "ArtisanCompleteStep" ? "Complete steps of " : type === "CookRecipe" ? "Cook " : "Make ") + recipeTarget(D);
          const units = (r) => type === "ArtisanCompleteStep" ? r.perHr * (r.steps || 1) : D.UseOutputQuantity ? r.perHr * (sum(r.items) || 1) : r.perHr;
          rate = pick(sk, recipeFilter(D), units);
        } else if (type === "ArtisanCreateRecipeGoalCategory") {
          what = "Make " + short(D.GoalCategory).replace(sk, "").replace(/([a-z])([A-Z])/g, "$1 $2");
          // every item made counts, not every craft: one craft can give 3 runes (ActiveCreateRecipeGoalCategoryGoal.GetProgress)
          rate = pick(sk, (r) => (r.goalCategories || []).includes(D.GoalCategory), (r) => r.perHr * (sum(r.items) || 1));
        } else if (type === "HerbloreBrewPotionGroup" || type === "HerbloreBrewPotionCategory") {
          what = "Brew " + (D.PotionGroup ? nameOf("HerblorePotionGroup", D.PotionGroup) : nameOf("RecipeCategory", D.Category)) + " (" + short(D.Potency) + ")";
          rate = pick("Herblore", (r) => (!D.Potency || r.potency === D.Potency) && (!D.PotionGroup || r.potionGroup === D.PotionGroup) && (!D.Category || r.category === D.Category), (r) => r.perHr * (sum(r.items) || 1));
        } else if (type === "FiremakingBurnRecipe") {
          what = "Burn " + recipeName(D.Recipe);
          rate = pick("Firemaking", recipeFilter(D), (r) => r.perHr);
        } else if (type === "ThievingPickpocketTargetType") {
          what = "Steal from " + short(D.TargetType) + "s in " + nameOf("ThievingLocation", D.Location);
          rate = pick("Thieving", (r) => r.location === D.Location && r.targetType === D.TargetType, (r) => r.perHr);
        } else if (type === "HuntingTrapAnimal" || type === "HuntingTrapAnimalLocation") {
          what = "Trap " + (D.Animal ? name("HuntingAnimal", D.Animal) : "animals in " + short(D.Location)) + (D.WithoutFail ? " without a fail" : "") + (D.UsingBait ? " using bait" : "");
          const huntHr = (r0) => { const r = D.UsingBait ? r0.bait : r0; return (r?.perHr || 0) * (D.WithoutFail ? r?.trapChance ?? 0 : 1); };
          rate = pick("Hunting", (r) => (!D.Animal || "MelvorBase:" + r.id === D.Animal) && (!D.Location || r.location === D.Location), huntHr);
          // only a catch with the animal's own bait on counts, and every try uses one up (ActiveHuntingAnimal.ConsumeBait)
          if (rate.perHr && D.UsingBait) {
            const b = bySkill.Hunting.rows.find((r) => r.id === rate.row).bait, n = Math.ceil(((need - have) * b.tries) / (D.WithoutFail ? Math.max(0.01, b.trapChance) : 1));
            rate.how += " with " + itemName(b.item) + " as bait: about " + gp(n) + " needed, you have " + gp(stock[b.item] || 0);
            rate.bait = { item: b.item, tries: b.tries, perHr: b.perHr, need: n };
          }
        } else if (type === "FarmingHarvestRecipe") {
          what = "Harvest " + recipeTarget(D);
          const row = bySkill.Farming?.rows.find(recipeFilter(D));
          rate = row?.unlocked && row.perHr > 0 ? { perHr: row.perHr, row: row.id, rowSkill: "Farming", how: "plant " + row.name + (row.plots === 1 ? " in your " + plotKind(row.category) + " plot" : " in all " + row.plots + " " + plotKind(row.category) + " plots") } : { why: row?.unlocked && !row.plots ? "no plots for it" : (row && lockedWhy("Farming", (x) => x.id === row.id)) || "locked" };
        } else if (type === "CombatKillEnemyTime") {
          const eid = short(D.Enemy), lim = D.TimeMS / 1000, nm = name("Enemy", D.Enemy);
          what = "Kill " + nm + " within " + secS(lim);
          if (CG) {
            const dg = (O.Dungeon || []).find((x) => JSON.stringify(x.Enemies || []).includes(D.Enemy));
            const miss = dg ? missingReqs(dg.UnlockRequirements) : [];
            const spawn = CG.spawnSec || 3;
            const cands = fought.filter((r) => r.id === eid && r.safe);
            const d1 = dg && (CG.dungeons || []).filter((d) => d.id === dg.Id && (d.hitSafe ?? d.safe) && d.secPerKill[eid]).sort((x, y) => y.runsHr - x.runsHr)[0];
            const fastest = [...cands.map((r) => r.secPerKill), ...(d1 ? [d1.secPerKill[eid]] : [])].sort((a, b) => a - b)[0];
            const fsec = fastest != null ? fastest - spawn : null;
            if (fsec == null) rate = { why: miss.length ? "dungeon locked: " + dg.DisplayName + " needs " + needList(miss) : "too strong for you right now" };
            else if (fsec > lim) rate = { why: "too slow: you'd take about " + secS(fsec) + " against a " + secS(lim) + " limit (needs more damage)" };
            else if (miss.length) rate = { why: "dungeon locked: " + dg.DisplayName + " needs " + needList(miss) };
            else rate = { perHr: dg && d1 ? d1.runsHr : 3600 / fastest, how: (dg ? "run " + dg.DisplayName + " and " : "") + "kill " + nm + " in about " + secS(fsec) + (fsec > 0.8 * lim ? " (close to the limit: may take a few tries)" : "") };
          } else {
          const fe = combat?.estimateFight?.(eid);
          const dg = (O.Dungeon || []).find((x) => JSON.stringify(x.Enemies || []).includes(D.Enemy));
          const miss = dg ? missingReqs(dg.UnlockRequirements) : [];
          if (!fe) rate = { why: "no fights to estimate from" };
          else if (fe.level > maxFought + 15) rate = { why: "never fought: level " + fe.level + " is far above what you've fought" };
          else if (fe.fightSec > lim) rate = { why: "too slow: you'd take about " + secS(fe.fightSec) + " against a " + secS(lim) + " limit (needs more damage)" };
          else if (miss.length) rate = { why: "dungeon locked: " + dg.DisplayName + " needs " + needList(miss) };
          else {
            // one run of the dungeon (each wave: weighted enemy x count) or one fight to reach the boss
            const spawn = combat.est?.spawnSec || 3, fs1 = (id) => (combat.estimateFight(short(id))?.fightSec ?? fe.fightSec) + spawn;
            const runSec = dg ? (dg.Enemies || []).reduce((a, w) => { const tw = (w.Enemies || []).reduce((q, x) => q + (x.Weight || 1), 0) || 1; return a + (w.Count || 1) * (w.Enemies || []).reduce((q, x) => q + ((x.Weight || 1) / tw) * fs1(x.Enemy), 0); }, 0) : fe.fightSec + spawn;
            rate = { perHr: 3600 / runSec, how: (dg ? "run " + dg.DisplayName + " and " : "") + "kill " + nm + " in about " + secS(fe.fightSec) + " (" + (fe.fightSec > 0.8 * lim ? "close to the limit: may take a few tries, " : "") + "rough estimate)" };
          }
          }
        } else if (type === "CombatSingleHitDamage") {
          const avg = combat?.est?.dmgPerHit || 0, maxHit = Math.max(1, Math.round(2 * avg - 1));
          what = "Hit " + D.MinDamage + "+ damage in one hit" + alsoOf(D).stance + alsoOf(D).rest + ((D.Conditions || []).some((c) => short(c.Type) === "EnemyCombatLevelCondition") ? (((D.Conditions.find((c) => short(c.Type) === "EnemyCombatLevelCondition").Data.MinCombatLevel) ?? 1) <= 1 ? "" : " (level " + D.Conditions.find((c) => short(c.Type) === "EnemyCombatLevelCondition").Data.MinCombatLevel + "+ enemies)") : "");
          if (CG) {
            const top = Math.max(0, ...fought.map((r) => r.maxHit || 0));
            rate = top < D.MinDamage ? { why: "max hit too low: your best max hit is " + top + ", this needs " + D.MinDamage + "+" } : combatRate(D, (r) => (r.killsPerHr || 0) * bigHitsPerKill(hpOf(r.id), r.minHit || 1, r.maxHit || 0, D.MinDamage));
            if (rate.perHr) rate.how = addHow(rate.how, "", "only while it still has " + D.MinDamage + "+ HP left");
            else if (!rate.why || /hit too hard/.test(rate.why)) { const hpTop = Math.max(0, ...fought.filter((r) => r.safe).map((r) => hpOf(r.id))); if (hpTop < D.MinDamage) rate = { why: "needs an enemy with " + D.MinDamage + "+ HP that's safe for you" }; }
          } else {
          const p = maxHit >= D.MinDamage ? (maxHit - D.MinDamage + 1) / maxHit : 0;
          if (!p) rate = { why: "max hit too low: your hits average " + avg.toFixed(1) + " (max about " + maxHit + "), this needs " + D.MinDamage + "+" };
          else { rate = combatRate(D, (r) => (r.dmgPerHr / avg) * p); if (rate.perHr) rate.how = addHow(rate.how, "", "rough: assumes hits roll evenly up to about " + maxHit); }
          }
        } else if (type === "WoodcuttingInstantCut") {
          what = "Instantly cut a tree";
          const b = bestRow("Woodcutting", () => true, (r) => r.instantRollsHr);
          rate = !b ? { why: "nothing unlocked that counts" } : chanceRate("WoodcuttingAction", "InstantCutChance", { skill: "Woodcutting" }, b.v, "cut " + b.r.name);
          if (rate.perHr) { const a = anyRow("Woodcutting", (r) => r.instantRollsHr, () => ""); rate = { ...rate, row: a.row, rowSkill: "Woodcutting", rowFrac: a.rowFrac }; }
        } else if (type === "WoodcuttingDamageTree") {
          what = "Deal damage to trees";
          rate = anyRow("Woodcutting", (r) => r.damageHr, (b) => b.r.name);
        } else if (type === "MiningEarlyBreak") {
          what = "Break rocks early";
          rate = anyRow("Mining", (r) => r.earlyHr, (b) => b.r.name + " (" + pctS(b.r.breakChance) + " of swings break it early)");
        } else if (type === "ArtisanSkipStep") {
          what = "Skip " + sk + " steps";
          // a skip is only rolled while more than one step is left (ActiveArtisanRecipe): skips per item = its steps less the
          // ticks it really takes. Each recipe has its own chance, and its crafts an hour already count the skips it has now
          const ctxOf = (r) => ({ skill: sk, Recipe: r.id, Category: r.category, Subcategory: r.subcategory, Item: Object.keys(r.items || {})[0] }), chOf = (r) => Math.min(1, chanceOf("ArtisanAction", "SkipStepChance", ctxOf(r)));
          const skipsHr = (r, c, now = c) => { const n = r.steps || 1, took = skipTicks(n, c); return (r.perHr * skipTicks(n, now) / took) * (n - took); };
          const got = bestRow(sk, (r) => r.steps > 1, (r) => skipsHr(r, chOf(r))), b = got || bestRow(sk, (r) => r.steps > 1, (r) => r.perHr * r.steps);
          rate = !b ? { why: "nothing unlocked that counts" } : noMats(b) ? { why: shortOf(b.r) }
            : got ? { perHr: got.v, how: "make " + rowHow(b) + " (" + pctS(chOf(b.r)) + " chance to skip a step)" } : chanceRate("ArtisanAction", "SkipStepChance", ctxOf(b.r), (c) => (c > 0 ? skipsHr(b.r, Math.min(1, c), 0) / c : b.v), "make " + rowHow(b));
          if (rate.perHr && got) rate = { ...rate, row: b.r.id, rowSkill: sk, rowFrac: fracOf(sk, (r) => r.steps > 1, (r) => skipsHr(r, chOf(r)), b.v) };
        } else if (type === "ArtisanPreserveItem" || type === "PreserveCookingItem" || type === "PreserveHerbloreItem") {
          const s2 = type === "PreserveCookingItem" ? "Cooking" : type === "PreserveHerbloreItem" ? "Herblore" : sk;
          const st = { PreserveCookingItem: "CookingAction", PreserveHerbloreItem: "HerbloreAction" }[type] || "ArtisanAction";
          what = "Preserve " + (D.Item ? itemName(D.Item) : s2 + " ingredients");
          // what one craft asks for before anything is kept (the recipe's own amounts)
          const uses = (r) => (r.inputsRaw || []).filter((i) => !D.Item || i.Item === D.Item).reduce((a, i) => a + i.Quantity, 0);
          const usesHr = (r) => (r.perHr / (r.successRate || 1)) * uses(r);
          // some upgrades only keep items of one recipe category (Preparation I, II, IV, V): each recipe has its own chance
          const kk = s2 + "|" + D.Item, mem = keptBy.get(kk) || keptBy.set(kk, new Map()).get(kk); // every tier of the task asks the same
          const keepOf = (r) => { let v = mem.get(r); if (v === undefined) {
            const c = { skill: s2, Item: D.Item, Recipe: r.id, Category: r.category, Subcategory: r.subcategory }; v = Math.min(1, chanceOf(st, "PreservationChance", c));
            if (s2 === "Cooking") v += (1 - v) * (1 - (r.successRate ?? 1)) * Math.min(1, chanceOf(st, "PreservationChanceOnFail", c)); // a burnt cook rolls once more
            mem.set(r, v); } return v; };
          const users = D.Item && bySkill[s2] ? usersOf(bySkill[s2].rows, D.Item) : undefined;
          const kept = bestRow(s2, (r) => uses(r) > 0, (r) => usesHr(r) * keepOf(r), users);
          const b = kept ? { r: kept.r, v: usesHr(kept.r) } : bestRow(s2, (r) => uses(r) > 0, usesHr, users);
          rate = !b ? { why: bySkill[s2] ? "nothing unlocked uses it" : "no model for " + s2 } : noMats(b) ? { why: shortOf(b.r) } : kept ? { perHr: kept.v, how: "make " + rowHow(b) + " (" + pctS(keepOf(b.r)) + " chance to keep the item)" } : chanceRate(st, "PreservationChance", { skill: s2, Item: D.Item, Recipe: b.r.id, Category: b.r.category, Subcategory: b.r.subcategory }, b.v, "make " + rowHow(b));
          // a named item is only kept by recipes that use it
          if (D.Item && rate?.perHr) { const rel = {}, k0 = kept ? keepOf(b.r) : 0; for (const r of usersOf(bySkill[s2]?.rows || [], D.Item)) { if (!r.unlocked) continue; const v = usesHr(r) * (k0 ? keepOf(r) / k0 : 1); if (v > 0) rel[r.id] = v / b.v; } rate = { ...rate, row: b.r.id, rowSkill: s2, rowFrac: rel }; }
        } else if (type === "CombatStealHitpoints") {
          what = "Heal with lifesteal" + against(D) + alsoOf(D).rest;
          const ls = BON.chance("CombatEffect", "EffectLifesteal", {});
          if (ls > 0) { rate = combatRate(D, (r) => r.dmgPerHr * ls); if (rate.perHr) rate.how = addHow(rate.how, "", "your " + pctS(ls) + " lifesteal"); }
          else { const o = BON.options("CombatEffect", "EffectLifesteal", {}).filter((x) => x.kind === "item").slice(0, 2); rate = { why: "needs gear with lifesteal" + (o.length ? ": e.g. " + o.map((x) => x.name).join(" or ") : "") }; }
        } else if (type === "CombatDamageDealtByEffect" || type === "CombatApplyEffect") {
          const eff = D.CombatEffect || D.Effect, en = short(eff);
          what = (type === "CombatApplyEffect" ? "Apply " : "Deal damage with ") + en + against(D);
          const done2 = sum(S["MelvorBase:CombatEffectApplied"]) ? (S["MelvorBase:CombatEffectApplied"] || {})[eff] || 0 : 0;
          if (done2 > 0 && combatHr > 0.1) rate = { perHr: done2 / combatHr, how: "combat (rough: your average so far, as it depends on the gear you wear for it)" };
          else { const src = (EFFECT_SRC[eff] = EFFECT_SRC[eff] || O.Item.filter((it) => it.Capabilities && JSON.stringify(it.Capabilities).includes(eff))).slice(0, 2).map((it) => it.DisplayName?.Singular || it.DisplayName); rate = { why: "needs gear that causes " + en + (src.length ? ": e.g. " + src.join(" or ") : "") }; }
        } else if (type === "CombatDamageNegatedByWard") {
          what = "Have damage absorbed by " + foesOf(D);
          rate = combatRate(D, (r) => r.killsPerHr * enemyStat(r.id, "MaximumWard"));
          if (rate.perHr) rate.how = addHow(rate.how, "", "rough: about one full ward per kill");
        } else if (type === "ActionGainItem") {
          // (quests) get N of one item from a skill, or from combat loot
          const it = D.Item, nm = itemName(it);
          what = "Get " + nm;
          if (sk === "Combat") {
            const b = pool.filter((r) => (r.items || {})[it] > 0 && r.safe !== false).map((r) => ({ r, v: r.items[it] * r.killsPerHr })).sort((x, y) => y.v - x.v)[0];
            rate = b ? { perHr: b.v, best: b.r, how: (b.r.dungeon ? "run " + b.r.dungeon + " and kill " : "fight ") + b.r.name + (b.r.pStyle ? " with " + b.r.pStyle : "") + fightNote(b.r) } : { why: "no enemy you can reach drops " + nm };
          } else {
            rate = pick(sk, (r) => (r.items || {})[it] > 0, (r) => itemHr(r, it));
            const r1 = rate.perHr && bySkill[sk].rows.find((r) => r.id === rate.row); if (r1 && prioK(r1, it) > 1) { rate.prioK = prioK(r1, it); rate.how += " (set it as your priority fish)"; }
          }
        } else if (type === "ThievingPickpocketTarget") {
          const row = bySkill.Thieving?.rows.find((r) => "MelvorBase:" + r.id === D.Target);
          what = "Steal from " + (row?.name || words(short(D.Target)));
          rate = row?.unlocked && row.perHr > 0 ? { perHr: row.perHr, how: row.name, row: row.id, rowSkill: "Thieving" } : { why: row ? lockedWhy("Thieving", (r) => r.id === row.id) || "locked" : "no model for this" };
        } else if (type === "CompleteDungeon") {
          const dg = (O.Dungeon || []).find((x) => "MelvorBase:" + x.Id === D.Dungeon), dn = dg?.DisplayName || short(D.Dungeon);
          what = "Clear " + dn;
          // the quest step that opens it is the step asking for it: only other locks count
          const miss = dg ? missingReqs(dg.UnlockRequirements).filter((m) => !/quest/.test(m.text)) : [];
          const all = CG ? (CG.dungeons || []).filter((d) => "MelvorBase:" + d.id === D.Dungeon && d.runsHr > 0) : [];
          const d1 = all.filter((d) => d.hitSafe ?? d.safe).sort((x, y) => y.runsHr - x.runsHr)[0];
          rate = d1 ? { perHr: d1.runsHr, how: "run " + dn + (d1.style ? " with " + d1.style : "") } : miss.length ? { why: "dungeon locked: " + dn + " needs " + needList(miss) } : { why: !CG ? "no fights to estimate from" : all.length ? "too strong for you right now" : "the app can't rate this dungeon's fights yet" };
        } else if (type === "AgilityCompleteCourse") {
          const row = courseRow((r) => "MelvorBase:" + r.id === D.Course || "MelvorBase:" + r.pathId === D.Course);
          what = "Run " + (row?.name || words(short(D.Course)));
          rate = row?.unlocked && row.perHr > 0 ? { perHr: row.perHr, how: "run " + row.name, row: row.id, rowSkill: "Agility" } : { why: row ? lockedWhy("Agility", (r) => r.id === row.id) || "course locked" : "no model for this course" };
        } else if (type === "AstrologyObserveEvent") {
          // each event belongs to one constellation and rolls its Chance on every study of it
          const ev = (O.AstrologyObservationEvent || []).find((x) => "MelvorBase:" + x.Id === D.Event);
          const K = (O.AstrologyConstellation || []).find((x) => (x.Events || []).includes(D.Event));
          const row = K && bySkill.Astrology?.rows.find((r) => r.id === K.Id);
          what = "See " + (ev?.DisplayName?.Singular || ev?.DisplayName || short(D.Event)) + (K ? " while studying " + K.DisplayName : "");
          const chance = K ? eventChance(K.Id, D.Event) : 0;
          rate = !(chance > 0) ? { why: "not modelled" } : row?.unlocked && row.perHr > 0 ? { perHr: row.perHr * chance, how: "study " + K.DisplayName + " (a " + pctS(chance) + " chance per study, so this is an average)", row: row.id, rowSkill: "Astrology" } : { why: row ? lockedWhy("Astrology", (r) => r.id === row.id) || "locked" : "no model for " + K.DisplayName };
        } else if (type === "FarmingPlantRecipe") {
          const row = bySkill.Farming?.rows.find((r) => "MelvorBase:" + r.id === D.Recipe);
          what = "Plant " + (row?.name || short(D.Recipe));
          rate = row?.unlocked ? { perHr: Infinity, how: "plant it in any free " + (row.category ? plotKind(row.category) + " " : "") + "plot", row: row.id, rowSkill: "Farming" } : { why: row ? lockedWhy("Farming", (r) => r.id === row.id) || "locked" : "no model for this crop" };
        } else if (type === "RanchingPetAnimal") {
          // one pet per animal every 48 hours (ActiveRanchingAnimal: _petCooldown = 172,800,000 ms), for the animals that want it
          const kinds = (O.RanchingAnimal || []).filter((a) => a.RequiresPets && (!D.Animal || "MelvorBase:" + a.Id === D.Animal)).map((a) => a.Id);
          const at = (bySkill.Ranching?.rows || []).filter((r) => kinds.includes(r.id)).flatMap((r) => r.petIn || Array(r.owned || 0).fill(0)).sort((a, b) => a - b), n = at.length, now = at.filter((h) => h <= 0).length;
          what = "Pet " + (D.Animal ? nameOf("RanchingAnimal", D.Animal) : "animals");
          // the last one needed: whole rounds of 48 hours, then that animal's own timer
          const left = Math.max(1, need - (have || 0)), T = n ? 48 * Math.floor((left - 1) / n) + at[(left - 1) % n] : 0;
          rate = !n ? { why: "you have no animals that want petting" } : { perHr: T > 0 ? left / T : Infinity, how: "pet your animals: " + (now ? now + " want" + (now > 1 ? "" : "s") + " it now" : "the next one wants it in " + (at[0] < 1 ? "under an hour" : Math.round(at[0]) + " h")) + ", each one every 48 hours" };
        } else rate = { why: "not modelled" };
      } else if (t.ConditionGoal) {
        if (type === "Level") {
          const s2 = short(D.Component.Entity), xp = components[D.Component.Entity]?.Experience || 0;
          done = levelOf(xp) >= D.Level; have = xp; need = XP_TABLE[D.Level]; what = "Reach " + s2 + " level " + D.Level;
          rate = xpRate(s2);
        } else if (type === "RanchingAnimalStatistic") {
          const m = S[D.Statistic] || {}, a = ownedAnimal(D.Animal), an = a?.name || short(D.Animal), ans = aPlural(D.Animal), some = (n) => n + " " + (n === 1 ? an : ans);
          have = m[D.Animal] || 0; need = D.Value; done = have >= need;
          const stat = short(D.Statistic);
          if (/TimeSpentAlive/.test(stat)) {
            what = ans + " hours alive";
            rate = a?.owned ? { perHr: a.owned, how: "keep your " + some(a.owned) + " alive" } : !a?.unlocked ? { why: lockedWhy("Ranching", (r) => short(r.id) === short(D.Animal)) || an + " is locked" } : a.free ? { perHr: a.free, how: "buy " + some(a.free) + " to fill your free enclosure space", cost: a.free * a.cost } : { why: a.room ? "your " + an + " enclosures are full" : "no enclosure for " + an };
          } else if (/Purchased|Pet/.test(stat)) {
            what = (/Pet/.test(stat) ? "Pet " : "Buy ") + an + " (" + D.Value + ")";
            rate = !a?.unlocked ? { why: lockedWhy("Ranching", (r) => short(r.id) === short(D.Animal)) || an + " is locked" } : !a.free ? { why: "your " + an + " enclosures are full" } : { perHr: Infinity, how: "buy " + some(need - have) + (a.free < need - have ? " (" + a.free + " at a time: enclosure space)" : ""), cost: (need - have) * (a?.cost || 0) };
          } else rate = { why: "not modelled" };
        } else if (type === "AstrologyMinorNodeUnlockCount" || type === "AstrologyMajorNodeUnlockCount") {
          const K = byId(O, "AstrologyConstellation").get(D.Constellation), a = K && astro[K.Id];
          const major = type === "AstrologyMajorNodeUnlockCount", n = D.Count;
          if (!K || !a) rate = { why: "not modelled" };
          else {
            have = major ? a.majors.length : a.minors.length; need = n; done = have >= n;
            what = "Unlock " + n + (major ? " major" : " minor") + " node" + (n > 1 ? "s" : "") + " in " + K.DisplayName;
            if (!done) {
              const p = astroPlan(K, major ? 4 * n : n, major);
              if (p.why) rate = { why: p.why };
              else if (p.hours === 0) rate = { perHr: Infinity, how: p.how };
              else { have = p.have; need = p.need; rate = { perHr: p.perHr, how: p.how, row: K.Id, rowSkill: "Astrology" }; } // only studying this constellation moves it
            }
          }
        } else if (type === "ValueStatistic" && /AstrologyTotal(Major|Minor)NodesUnlocked/.test(D.Statistic)) {
          const major = /Major/.test(D.Statistic);
          have = Object.values(astro).reduce((q, a) => q + (major ? a.majors.length : a.minors.length), 0); need = D.Value; done = have >= need;
          what = "Unlock " + need + (major ? " major" : " minor") + " nodes in total";
          if (!done) {
            // every node you can still reach, constellation by constellation: the quickest ones first, as many as it asks for
            const name = new Map(O.AstrologyConstellation.map((K) => [K.Id, K.DisplayName])), of = [], waits = [];
            for (const K of O.AstrologyConstellation) {
              const a = astro[K.Id]; if (!a) continue;
              const steps = [];
              for (let n = (major ? a.majors : a.minors).length + 1; n <= (major ? K.MajorNodes : K.MinorNodes).length; n++) {
                const p = astroPlan(K, major ? 4 * n : n, major);
                if (p.why) { waits.push(p.why.replace(/^locked: /, "")); break; }
                steps.push({ amt: p.hours > 0 ? p.need - p.have : 0, h: p.hours });
              }
              if (steps.length) of.push({ row: K.Id, steps });
            }
            const parts = { count: need - have, of }, w = partsLeft(parts), now = of.reduce((q, x) => q + x.steps.filter((y) => y.h === 0).length, 0);
            if (!w) rate = { why: "locked: " + (waits.length ? waits[0] : "not enough nodes left") + (waits.length > 1 ? ", and " + (waits.length - 1) + " more constellation" + (waits.length > 2 ? "s wait" : " waits") + " for levels too" : "") };
            else if (!(w.hours > 0)) rate = { perHr: Infinity, how: "unlock " + (need - have) + " node" + (need - have > 1 ? "s" : "") + " you already qualify for in Astrology" };
            else { const go = w.rows.filter((x) => x.h > 0); rate = { perHr: (need - have) / w.hours, how: go.map((x) => "study " + name.get(x.row)).join(", ") + (now ? " (" + now + " you can unlock now)" : ""), parts, ...(go.length === 1 ? { row: go[0].row, rowSkill: "Astrology" } : { specific: true }) }; }
          }
        } else if (type === "AgilityTechniqueLevel") {
          const p = techniquePlan(D.Technique, D.Level);
          what = "Reach " + (p.name || short(D.Technique)) + " technique level " + D.Level;
          have = p.xp ?? 0; need = p.target ?? 1; done = p.hours === 0;
          rate = p.why ? { why: p.why } : done ? null : { perHr: p.perHr, how: p.how, row: p.row, rowSkill: "Agility", rowFrac: p.rowFrac, risk: p.risk };
        } else if (type === "AgilityNumTechniquesLevel") {
          what = "Get " + D.NumTechniques + " techniques to level " + D.Level;
          const plans = (O.AgilityTechnique || []).map((t) => techniquePlan(t.Id, D.Level));
          have = plans.filter((p) => p.hours === 0).length; need = D.NumTechniques; done = have >= need;
          const ok = plans.filter((p) => p.hours > 0).sort((x, y) => x.hours - y.hours).slice(0, need - have);
          // one technique to go: its courses move it; several: they need their own time (one course can't do them all)
          if (!done) rate = ok.length < need - have ? { why: plans.filter((p) => p.why).map((p) => p.why)[0] || "not enough techniques unlocked" } : need - have === 1 ? { perHr: 1 / ok[0].hours, how: ok[0].name + " (" + ok[0].how + ")", row: ok[0].row, rowSkill: "Agility", rowFrac: ok[0].rowFrac } : { perHr: (need - have) / ok.reduce((a, p) => a + p.hours, 0), how: ok.map((p) => p.name + " (" + p.how + ")").join(", "), specific: true, risk: worstRisk(ok) };
        } else if (type === "HuntingMaxLevelAnimals") {
          what = "Get " + D.Count + " journal animal" + (D.Count > 1 ? "s" : "") + " to level " + D.Level;
          const plans = (O.HuntingAnimal || []).map((a) => journalPlan(a.Id, D.Level)).filter(Boolean);
          have = plans.filter((p) => p.hours === 0).length; need = D.Count; done = have >= need;
          const can = plans.filter((p) => p.hours > 0).sort((x, y) => x.hours - y.hours), ok = can.slice(0, need - have);
          const parts = { count: need - have, of: can.map((p) => ({ row: p.row, steps: [{ amt: p.amt, h: p.hours }] })) };
          if (!done) rate = ok.length < need - have ? { why: can.length + have ? "you can only trap " + (can.length + have) + " of them so far" : "nothing unlocked to trap" } : need - have === 1 ? { perHr: 1 / ok[0].hours, how: ok[0].how, row: ok[0].row, rowSkill: "Hunting", parts } : { perHr: (need - have) / ok.reduce((a, p) => a + p.hours, 0), how: ok.map((p) => p.how).join(", "), specific: true, parts };
        } else if (type === "HuntingUniqueRareSpeciesFound" || type === "HuntingUniqueCollectablesFound" || type === "HuntingAnimalSpecies") {
          // as the game counts them (HuntingJournalComponent.OnSaveLoaded): a rare species counts once its HuntingAnimalSpeciesTrapped
          // statistic is >= 1; a collectable (a rare species' IsCollectable extra product) once you've found >= 1 of it
          const trapped = S["MelvorBase:HuntingAnimalSpeciesTrapped"] || {}, found = S["MelvorBase:HuntingItemGained"] || {};
          if (type === "HuntingAnimalSpecies") { have = trapped[D.Species] || 0; need = D.Value || 1; what = "Trap a " + (byId(O, "HuntingAnimalSpecies").get(D.Species)?.DisplayName || words(short(D.Species))); }
          else if (type === "HuntingUniqueRareSpeciesFound") { have = Object.values(trapped).filter((v) => v >= 1).length; need = D.Count; what = "Find " + D.Count + " rare species"; }
          else { have = huntingCollectables(O).filter((id) => (found[id] || 0) >= 1).length; need = D.Count; what = "Find " + D.Count + " unique collectable" + (D.Count === 1 ? "" : "s"); }
          done = have >= need;
          rate = { why: "random rare finds" };
        } else if (/Statistic$/.test(type)) {
          const m = S[D.Statistic];
          const key = D.Item || D.Course || D.Master || D.Event || D.Enemy || D.Animal;
          have = key ? (m && typeof m === "object" ? m[key] || 0 : 0) : (typeof m === "number" ? m : 0);
          need = D.Value; done = have >= need;
          const statSkill = (short(D.Statistic).match(/^(Woodcutting|Mining|Fishing|Firemaking|Smithing|Cooking|Crafting|Runecrafting|Fletching|Farming|Ranching|Hunting|Beastcrafting|Agility|Herblore|Thieving|Slayer|Astrology|Combat|Prayer)/) || [])[1] || skill;
          const label = short(D.Statistic).replace(statSkill, "").replace(/([a-z])([A-Z])/g, "$1 $2").toLowerCase();
          const kn = key ? (D.Item ? itemName(key) : words(short(key))) : "";
          const ev = D.Event && evDef(D.Event);
          what = D.Course ? "Finish the " + (byId(O, "AgilityCourse").get(D.Course)?.DisplayName || words(short(D.Course))) + " course" : D.Event && statSkill === "Astrology" ? "See " + (ev?.DisplayName?.Singular || words(short(D.Event))) : D.Item && /^s*items? gained$/.test(label) ? "Collect " + Number(need).toLocaleString("en-GB") + " " + plural(kn, need) : key ? label + ": " + kn : label;
          what = what.trim().replace(/^./, (c) => c.toUpperCase());
          if (type === "AgilityCourseStatistic") {
            const row = courseRow((r) => "MelvorBase:" + r.id === D.Course);
            rate = row?.unlocked ? { perHr: row.perHr, how: "run " + row.name, row: row.id, rowSkill: "Agility" } : { why: courseLock(D.Course) };
          } else if (D.Item && statSkill === "Combat") {
            const b = pool.filter((r) => (r.items || {})[D.Item] > 0 && r.safe !== false).map((r) => ({ r, v: r.items[D.Item] * r.killsPerHr })).sort((x, y) => y.v - x.v)[0];
            rate = b ? { perHr: b.v, best: b.r, how: (b.r.dungeon ? "run " + b.r.dungeon + " and kill " : "fight ") + b.r.name + (b.r.pStyle ? " with " + b.r.pStyle : "") + fightNote(b.r) } : { why: "no enemy you can reach drops it" };
          } else {
            const seen = D.Event && statSkill === "Astrology" && new Map((bySkill.Astrology?.rows || []).map((r) => [r.id, eventChance(r.id, D.Event)]));
            const prod = D.Item && bestRow(statSkill, (r) => (r.items || {})[D.Item] > 0, (r) => itemHr(r, D.Item)), pk = prod ? prioK(prod.r, D.Item) : 1;
            if (seen && [...seen.values()].some((p) => p > 0)) {
              rate = anyRow("Astrology", (r) => r.perHr * seen.get(r.id), (b) => "study " + b.r.name + " (about 1 in " + gp(1 / seen.get(b.r.id)) + " studies, so this is an average)");
              if (!rate.perHr) rate = { why: lockedWhy("Astrology", (r) => seen.get(r.id) > 0) || rate.why };
            } else if (prod && !noMats(prod)) rate = { perHr: prod.v / firstN(prod.r.dbl, need - have), how: rowHow(prod) + (pk > 1 ? " (set it as your priority fish)" : ""), prioK: pk, row: prod.r.id, rowSkill: statSkill };
            else if (prod) rate = { why: shortOf(prod.r) };
            else if (D.Item && !have && lockedWhy(statSkill, (r) => (r.items || {})[D.Item] > 0)) rate = { why: lockedWhy(statSkill, (r) => (r.items || {})[D.Item] > 0) };
            else if (have > 0 && skillTimeHr(statSkill) > 0.1) rate = { perHr: have / skillTimeHr(statSkill), how: statSkill + " at your past pace" };
            else if (type === "SlayerMasterStatistic") { const m = nameOf("SlayerMaster", D.Master); what = "Finish " + need + " Slayer task" + (need > 1 ? "s" : "") + " from " + m; rate = { why: "depends on which Slayer tasks " + m + " gives you" }; }
            else rate = { why: have > 0 ? "no speed to go on yet" : "you've never made any, so there's no rate yet" };
          }
        } else if (type === "PetUnlocked") {
          // ActivePet.ReadFrom: the pet's save record starts with its IsUnlocked byte ("0000" = not found)
          done = M.petFound(components[D.Component?.Entity]?.Pets?.[D.Pet]); have = done ? 1 : 0; need = 1;
          what = "Find the pet " + (byId(O, "Pet").get(D.Pet)?.DisplayName || short(D.Pet));
          const per = byId(O, "Pet").get(D.Pet)?.Trigger?.Data?.ScaleFactor;
          rate = { why: "pets are random drops" + (per > 0 ? ": about one per " + Math.round(per / 1e6) + "M XP of their skill" : "") };
        }
        else rate = { why: "not modelled" };
      } else {
        done = !!st.flag; // trigger task: TriggerGoalMet (see liveDone)
        if (type === "EquipmentItemEquipped" || type === "ToolbeltItemEquipped") {
          const it = D.Item, nm = itemName(it);
          what = "Equip " + nm;
          const miss = cantWear(it), dropped = (id) => { const w = Object.values(opts.gearDrops?.now?.[id] || {}).filter((x) => !x.first?.length).sort((a, b) => a.h - b.h)[0]; return w ? { perHr: 1 / w.h, how: w.how[0].toLowerCase() + w.how.slice(1) + " with " + w.style + " until you get one, then equip it" } : null; };
          if (bank[it] > 0) rate = miss ? { why: "it's in your bank, but needs " + miss + " to wear it" } : { perHr: Infinity, how: "equip it: it's in your bank" };
          else if (miss) { rate = { why: "needs " + miss + " to wear it" }; have = 0; need = 1; }
          else {
            let best = null;
            for (const m of Object.values(bySkill)) for (const r of makersOf(m.rows, it)) if (r.unlocked && r.items[it] > 0 && r.perHr > 0 && (!best || r.perHr > best.r.perHr)) best = { r, skill: m.skill };
            rate = best && !noMats(best) ? { perHr: (best.r.perHr * best.r.items[it]) / firstN(best.r.dbl, 1), how: "make one with " + best.skill + " (" + best.r.name + ")" + matNote(best.r) } : dropped(it) || { why: best ? "make it with " + best.skill + ": needs " + best.r.inputs.map((i) => itemName(i.Item)).join(" + ") : "you don't have " + nm };
            have = 0; need = 1;
          }
          if (rate.perHr === Infinity) { have = 0; need = 1; }
        } else if (type === "RanchingSameAnimalCount") {
          const a = ownedAnimal(D.Animal), an = a?.name || short(D.Animal), ans = aPlural(D.Animal), some = (n) => n + " " + (n === 1 ? an : ans);
          have = a?.owned || 0; need = D.MinimumCount;
          what = "Own " + some(D.MinimumCount) + (D.SameEnclosure ? " in one enclosure" : "");
          const space = D.SameEnclosure ? a?.singleRoom || 0 : a?.room || 0;
          if (!a?.unlocked) rate = { why: lockedWhy("Ranching", (r) => short(r.id) === short(D.Animal)) || an + " is locked" };
          else if (space < need) rate = { why: space ? "needs a bigger enclosure (room for " + space + ")" : "no enclosure for " + an };
          else if (need - have > (a.free || 0)) rate = { why: "your " + an + " enclosures are full" };
          else rate = { perHr: Infinity, how: have >= need ? "you have them: buy or move one to trigger it" : "buy " + (need - have) + " more " + (need - have === 1 ? an : ans), cost: Math.max(0, need - have) * (a?.cost || 0) };
        } else rate = { why: "not modelled" };
      }
      if (done) { if (extra) rows.push({ skill, task: t.Id, what, have, need, hours: 0, done: true, type }); earned += pts; doneIds.push(t.Id); if (opts.only && t.ConditionGoal) met.push({ task: t.Id, what, points: pts, need, type }); continue; }
      if (have != null && type !== "Level") { have1[t.Id] = have; if (!t.Goal) need1[t.Id] = need; } // its target too: a node task counts knowledge, then nodes
      if (!rate?.perHr) { unknown++; rows.push({ skill, task: t.Id, category: short(t.Category), points: pts, what, have, need, hours: null, why: rate?.why, type }); continue; }
      // a heist's silver key turns up on the way and takes stages off: the hours count it (the routes keep count of it themselves)
      const hk = !opts.only && D.Item && rate.rowSkill === "Thieving" && bySkill.Thieving?.rows.find((r) => r.id === rate.row), T0 = (need - have) / rate.perHr;
      if (hk && hk.heist?.key?.hours < T0) { const v = hk.items[D.Item], l = hk.heist.key.loot[D.Item] || 0, K = hk.heist.key.hours; if (l > 0) rate.perHr = (need - have) / (K + ((T0 - K) * v) / (v + l * (hk.heist.key.faster - 1))); }
      const hours = rate.perHr === Infinity ? 0 : Math.max(0, (need ?? 0) - (have ?? 0)) / rate.perHr, risk = riskOf(rate);
      rows.push({ ...(risk ? { risk } : {}), skill, task: t.Id, category: short(t.Category), points: pts, what, have, need, hours, how: rate.how, row: rate.row || null, rowSkill: rate.rowSkill || null, rowFrac: rate.rowFrac || null, prioK: rate.prioK > 1 ? rate.prioK : undefined, bait: rate.bait, onTask: (D.Conditions || []).some((c) => short(c.Type) === "FightingSlayerTask") || undefined, prayMin: (D.Conditions || []).find((c) => short(c.Type) === "TotalPrayerCostActive")?.Data.MinBaseTotalCost, specific: !!rate.specific, ...(rate.parts && opts.only ? { parts: rate.parts } : {}), needsBuy: rate.needsBuy || null, rateHr: rate.perHr, matUse: useOf(rate, hours), type, item: D.Item || null, cost: rate.cost || null, pointsPerHr: hours > 0 ? pts / hours : Infinity, cands: rate.cands || null, enemy: rate.best?.id || null, pStyle: rate.best?.pStyle || undefined, stance: rate.best?.stance || undefined });
    }
    if (extra) continue;
    const i0 = O.MasteryGuildRank.findIndex((r) => r.Id === (skill === "Attack" ? "Melee" : skill) + "Initiate");
    const ranks = i0 < 0 ? [] : O.MasteryGuildRank.slice(i0, i0 + 7);
    const pct = total ? earned / total : 0;
    const need = (r) => Math.ceil(total * r.PointPercentRequired); // MasteryGuildComponent.GetPointsForRank
    const cur = [...ranks].reverse().find((r) => earned >= need(r)), next = ranks.find((r) => earned < need(r));
    // the game's ring shows progress from the current rank's threshold to the next one
    const ring = next && cur ? (earned - need(cur)) / (need(next) - need(cur)) : 1;
    summary.push({ ladder: ranks.map((r) => ({ name: r.DisplayName, at: need(r) })), skill, earned, total, rankIds: cur ? ranks.slice(0, ranks.indexOf(cur) + 1).map((r) => r.Id) : [], rank: cur?.DisplayName, next: next?.DisplayName, nextAt: next ? need(next) : null, toNext: next ? need(next) - earned : 0, ring, unknown, doneIds, ...(opts.only ? { met } : {}), have: have1, needs: need1 });
  }
  const est = rows.filter((r) => r.hours != null && !r.cost).sort((a, b) => a.hours - b.hours || b.points - a.points);
  const buyable = rows.filter((r) => r.hours != null && r.cost).sort((a, b) => a.cost / a.points - b.cost / b.points);
  // by activity: how many points doing one thing would finish within 2 hours
  const acts = {};
  for (const r of est) { if (r.hours > 2 || (opts.careful && r.risk) || (CG && r.cands)) continue; const k = r.how; // quick points never send you somewhere that can kill you (fights: from combatGuild.fights, below)
    const a = (acts[k] = acts[k] || { how: k, points: 0, tasks: 0, skills: new Set(), row: r.row || undefined, rowSkill: r.rowSkill || undefined, enemy: r.enemy || undefined, pStyle: r.pStyle, stance: r.stance }); a.points += r.points; a.tasks++; a.skills.add(r.skill); if (r.risk) a.risk = r.risk;
    // short = what the quickest task lacks (you can't start yet), later = what only the bigger ones lack
    const lack = (r.matUse || []).filter((u) => u.need > u.have).map((u) => u.item), to = a.tasks === 1 ? "short" : "later";
    for (const n of lack) if (![...(a.short || []), ...(a.later || [])].includes(n)) (a[to] = a[to] || []).push(n); }
  // why the rest can't be timed yet, grouped
  const reason = (w = "") =>
    /random/.test(w) ? "Pets and rare drops" :
    /which Slayer tasks/.test(w) ? "Depends on the Slayer tasks you get" :
    /want petting/.test(w) ? "Needs animals that want petting" :
    /dungeon locked/.test(w) ? "Dungeon not unlocked yet" :
    /too slow|max hit too low/.test(w) ? "Needs more damage (gear or levels)" :
    /hit too hard|too strong/.test(w) ? "Enemies that hit too hard for you right now" :
    /no weapon you own/.test(w) ? "Needs a weapon you don't have" :
    /you can.t reach|to wear it$|^needs Prayer [0-9]/.test(w) ? "Needs a higher level or an unlock" :
    /HP that's safe/.test(w) ? "Enemies that hit too hard for you right now" :
    /needs a bonus|needs gear/.test(w) ? "Needs a bonus you don't have" :
    /locked|course locked|nothing unlocked/.test(w) ? "Needs a higher level or an unlock" :
    /needs .*none in your bank|make it with/.test(w) ? "Needs materials you don't have" :
    /you don't have/.test(w) ? "Needs an item you don't have" :
    /t beat any level/.test(w) ? "No enemy of that level you can reach and beat yet" :
    /never fought|no fights|no enemy you can reach/.test(w) ? "Enemies stronger than you've fought" :
    /enclosure|no plots/.test(w) ? "Needs more plots or enclosure room" :
    /no rate yet|no history|no speed to go on/.test(w) ? "No rate to go on yet" :
    "Not modelled yet (other mechanics)";
  const blockers = {};
  for (const r of rows) if (r.hours == null) { const k = reason(r.why); (blockers[k] = blockers[k] || { reason: k, tasks: 0, points: 0 }); blockers[k].tasks++; blockers[k].points += r.points; }
  // combat guilds, task by task and enemy by enemy: which fight (enemy + style + stance) moves which task, and how long it takes there
  const CSK = ["Attack", "Strength", "Defence", "Hitpoints", "Ranged", "Magic", "Prayer", "Slayer"];
  const left = (r) => Math.max(0, (r.need ?? 1) - (r.have ?? 0));
  const ctasks = rows.filter((r) => CSK.includes(r.skill)).map((r) => ({ skill: r.skill, task: r.task, what: r.what, points: r.points, have: r.have, need: r.need, hours: r.hours, how: r.how, why: r.why, type: r.type, onTask: r.onTask, prayMin: r.prayMin, row: r.row || undefined, rowSkill: r.rowSkill || undefined, enemy: r.enemy || undefined, pStyle: r.pStyle, stance: r.stance,
    cands: (r.cands || []).map((c) => ({ ...c, hours: left(r) / c.perHr })) }));
  const fights = {};
  for (const t of ctasks) for (const c of t.cands) {
    const k = c.id + "|" + (c.pStyle || "") + "|" + (c.stance || "");
    const x = (fights[k] = fights[k] || { id: c.id, name: c.name, pStyle: c.pStyle, stance: c.stance, stanceName: c.stanceName, dungeon: c.dungeon, fromPlan: c.fromPlan, tasks: [], points: 0, pts2h: 0, pts8h: 0 });
    // a Slayer task's kills only count on the enemy a master gave you: until it's this one, the points aren't there to take
    const off = t.onTask && !(opts.slayerEnemies || []).includes(c.id);
    // and tasks that need a prayer on wait while you have no prayer points
    const noPray = (t.prayMin || t.type === "SpendPrayerCurrency") && opts.prayerPoints != null && opts.prayerPoints < 1;
    x.tasks.push({ skill: t.skill, task: t.task, type: t.type, what: t.what, points: t.points, hours: c.hours, have: t.have, need: t.need, onTask: t.onTask, off: off || undefined, noPray: noPray || undefined, prayMin: t.prayMin });
    if (off || noPray) { x.ptsOff = (x.ptsOff || 0) + t.points; continue; }
    x.points += t.points; if (c.hours <= 2) x.pts2h += t.points; if (c.hours <= 8) x.pts8h += t.points;
  }
  for (const x of Object.values(fights)) x.tasks.sort((a, b) => !!(a.off || a.noPray) - !!(b.off || b.noPray) || a.hours - b.hours);
  const combatGuild = {
    skills: summary.filter((x) => CSK.includes(x.skill)),
    tasks: ctasks.filter((t) => t.hours != null).sort((a, b) => a.hours - b.hours || b.points - a.points),
    blocked: (() => { const g = {}; for (const t of ctasks.filter((t) => t.hours == null)) { const k = reason(t.why); (g[k] = g[k] || { reason: k, tasks: 0, points: 0, examples: [] }); g[k].tasks++; g[k].points += t.points; if (g[k].examples.length < 3) g[k].examples.push(t.skill + ": " + t.what); } return Object.values(g).sort((a, b) => b.points - a.points); })(),
    fights: Object.values(fights).sort((a, b) => b.pts2h - a.pts2h || b.pts8h - a.pts8h || b.points - a.points),
    open: ctasks.reduce((a, t) => a + t.points, 0),
  };
  // the quickest points by fighting: one row per enemy, and only fights whose points are mostly not in the ones before
  const seenT = new Set(), seenE = new Set();
  for (const f of CG ? combatGuild.fights : []) {
    const ts = f.tasks.filter((t) => !t.off && !t.noPray && t.hours <= 2);
    if (!f.pts2h || seenE.has(f.id) || 2 * ts.reduce((a, t) => a + (seenT.has(t.task) ? 0 : t.points), 0) < f.pts2h) continue;
    seenE.add(f.id); for (const t of ts) seenT.add(t.task);
    const how = (f.dungeon ? "run " + f.dungeon + " and kill " : "fight ") + f.name + " with " + f.pStyle + " in " + (f.stanceName || f.stance) + " stance" + fightNote(f);
    acts[how] = { how, points: f.pts2h, tasks: ts.length, skills: new Set(ts.map((t) => t.skill)), enemy: f.id, pStyle: f.pStyle, stance: f.stance };
  }
  return {
    combatGuild,
    rows: opts.only || opts.extraTasks ? rows : undefined,
    blockers: Object.values(blockers).sort((a, b) => b.points - a.points),
    summary: summary.sort((a, b) => b.earned / b.total - a.earned / a.total),
    tasks: est, buyable: buyable.slice(0, 20),
    totalEstimated: est.length + buyable.length, pointsEstimated: [...est, ...buyable].reduce((a, r) => a + r.points, 0), pointsUnestimated: rows.filter((r) => r.hours == null).reduce((a, r) => a + r.points, 0),
    activities: Object.values(acts).map((a) => ({ ...a, skills: [...a.skills] })).sort((a, b) => b.points - a.points).slice(0, 10),
    notEstimated: rows.filter((r) => r.hours == null).length,
    unestimated: rows.filter((r) => r.hours == null).map((r) => ({ skill: r.skill, task: r.task, what: r.what, why: r.why, points: r.points, have: r.have, need: r.need })),
    note: "Each task uses the quickest way the app knows: the skill's own rates, or for combat the Combat planner's safe fights with your current gear. Chance tasks (preserve, skip step, instant cut) use the bonuses you have, or the cheapest shop upgrade if you have none.",
  };
}

// A goal met by any `count` of many things ("48 major nodes", "15 journal animals at level 20"): what's left of it, the
// quickest ones first. parts.of = [{row, steps: [{amt, h}]}]: each step is the next thing that row gives, amt = the
// knowledge or journal XP it takes from today and h its hours. known[row] = what you've gained there since.
function partsLeft(parts, known = {}) {
  const left = (r, i) => { const s = r.steps[i], k = known[r.row] || 0; return s.amt > k ? (s.h * (s.amt - k)) / s.amt : 0; };
  const at = parts.of.map(() => 0), was = parts.of.map(() => 0); let hours = 0;
  for (let n = 0; n < parts.count; n++) {
    let b = -1, c = Infinity;
    parts.of.forEach((r, i) => { if (at[i] < r.steps.length) { const x = Math.max(0, left(r, at[i]) - was[i]); if (x < c) { c = x; b = i; } } });
    if (b < 0) return null; // fewer left than it asks for
    was[b] = left(parts.of[b], at[b]); at[b]++; hours += c;
  }
  return { hours, rows: parts.of.map((r, i) => ({ row: r.row, h: was[i], amt: at[i] ? r.steps[at[i] - 1].amt : 0 })).filter((x) => x.amt > 0) };
}

module.exports = { guildModel, decodeGuild, liveDone, partsLeft };
