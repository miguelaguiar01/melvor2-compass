// "Best action" models: read a skill's game data and rank every action by XP/hr.
// `check` values compare a model's predictions with the real lifetime totals.

const SHORT = new Map(); // remembered: the planners ask millions of times
const short = (id) => { if (!id) return ""; let v = SHORT.get(id); if (v === undefined) { v = id.replace(/^MelvorBase:/, ""); if (SHORT.size < 50000) SHORT.set(id, v); } return v; };

function levelReq(recipe, skill) {
  for (const r of recipe.Requirements || []) {
    if (r.Type === "MelvorBase:Level" && r.Data?.Component?.Entity === "MelvorBase:" + skill) return r.Data.Level;
  }
  return null;
}
const { needText: reqName } = require("./names"); // a lock in words: "Ruby Studies from the shop", "Agility 50"
// what an action needs besides its own skill's level (a heist can ask for Agility 50 on top of its Thieving level)
const otherReqs = (recipe, skill) => (recipe.Requirements || []).filter((r) => r.Type !== "MelvorBase:Level" || (skill && short(r.Data?.Component?.Entity) !== skill)).map(reqName);
// what one of a toolbelt's stacked items (a lockpick, a sightings log) costs per use: ActiveToolbeltSlot uses one up each
// time unless it's saved
const beltUse = (BON, skill, item) => { const keep = Math.max(0, Math.min(1, BON.chance("Toolbelt", "PreservationChance", { skill, Item: item }))); return { Item: item, Quantity: 1 - keep, keep }; };
const SIGHT = new WeakMap(); // rock id -> the log it uses up (ConsumesOn: MiningMineRock), one per swing
function sightingsLog(O, r) {
  if (!SIGHT.has(O)) {
    const m = new Map();
    for (const it of O.Item || []) for (const c of it.Capabilities?.["MelvorBase:Toolbelt"]?.ConsumesOn || []) if (short(c.Type) === "MiningMineRock" && c.Data?.Recipe) m.set(short(c.Data.Recipe), "MelvorBase:" + it.Id);
    SIGHT.set(O, m);
  }
  return SIGHT.get(O).get(r.Id) || null;
}

let PRICE = null;
const price = (O, item) => {
  if (!PRICE) { PRICE = {}; for (const it of O.Item) if (it.SellsFor?.Currency === "MelvorBase:GoldPieces" && !KEEP.test(it.Description || "")) PRICE["MelvorBase:" + it.Id] = it.SellsFor.Quantity; }
  return PRICE[item] || 0;
};
// "Keep this item. It will become openable soon." (Drake Nest, Lemon Chest...): the game says not to sell it, so it's no gold.
// realPrice = what the shop would pay all the same (guild tasks for the value of what you gather count that)
const KEEP = /Keep this item/i, ITEMS = new WeakMap();
const itemOf = (O, id) => { let m = ITEMS.get(O); if (!m) ITEMS.set(O, (m = new Map(O.Item.map((i) => ["MelvorBase:" + i.Id, i])))); return m.get(id); };
const keepIt = (O, id) => KEEP.test(itemOf(O, id)?.Description || "");
const realPrice = (O, id) => { const s = itemOf(O, id)?.SellsFor; return s?.Currency === "MelvorBase:GoldPieces" ? s.Quantity : 0; };
const keptGp = (O, r) => Object.entries(r.items || {}).reduce((a, [id, n]) => a + (keepIt(O, id) ? n * r.perHr * realPrice(O, id) : 0), 0);

function stats(comp) {
  const st = comp?.Statistics;
  if (!st) return {};
  return st._seq ? Object.assign({}, ...st._seq) : st;
}

// One getter for every bonus that applies to an action (from bonusEngine: your gear, upgrades, nodes, pets, guild
// ranks), plus optional extra bonuses you don't own yet (used to value upgrades).
function statsFor(BON, skill, ctx, extra = []) {
  const c = { skill, ...ctx }, known = BON.totalsFor ? BON.totalsFor(c) : {};
  const total = (type, name) => {
    const of = known[type] || (known[type] = new Map()); let v = of.get(name); if (v !== undefined) return v;
    v = BON.chance(type, name, c); if (!BON.grows?.(type, name)) of.set(name, v); return v;
  };
  return (type, name) => { let x = 0; for (let i = 0; i < extra.length; i++) { const b = extra[i]; if (b.name === name && b.type === type && BON.applies(b, type, name, c)) x += b.value; } return total(type, name) + x; };
}

// Unlocked = level met and, when other requirements exist (quests, agility courses, tools), you've done it before.
function isUnlocked(req, others, level, everDone) {
  if (req != null && level < req) return false;
  return others.length === 0 || everDone;
}

// ---- Woodcutting ----
function woodcutting(O, comp, level) {
  const st = stats(comp), gained = st["MelvorBase:WoodcuttingItemGained"] || {};
  const actions = st["MelvorBase:WoodcuttingActions"], dmg = st["MelvorBase:WoodcuttingDamageDealt"];
  const cuts = st["MelvorBase:WoodcuttingCuts"], timeMs = st["MelvorBase:WoodcuttingTotalTimeSpent"];
  if (!actions || !dmg || !cuts) return null;
  const trees = O.WoodcuttingRecipe.filter((r) => r.Category !== "MelvorBase:Quests" && r.Product?.Quantity === 1);
  let baseXpOfLogs = 0, logs = 0, hpOfLogs = 0;
  for (const r of trees) { const n = gained[r.Product.Item] || 0; baseXpOfLogs += n * r.BaseExperience; hpOfLogs += n * r.BaseMaxHealth; logs += n; }
  const logsPerCut = logs / cuts;
  const xpFactor = comp.Experience / (baseXpOfLogs / logsPerCut);
  const dmgPerHit = dmg / actions, intervalMs = timeMs / actions;
  const rows = trees.map((r) => {
    const req = levelReq(r, "Woodcutting"), others = otherReqs(r), done = gained[r.Product.Item] || 0;
    const secPerCut = (r.BaseMaxHealth / dmgPerHit) * (intervalMs / 1000);
    return {
      name: r.DisplayName, level: req, otherReqs: others, unlocked: isUnlocked(req, others, level, done > 0),
      xpPerHr: (r.BaseExperience * xpFactor / secPerCut) * 3600,
      perHr: (logsPerCut / secPerCut) * 3600, perHrLabel: "Logs/hr", product: short(r.Product.Item), lifetime: done,
      id: r.Id, items: { [r.Product.Item]: 1 }, gpPerHr: (logsPerCut / secPerCut) * 3600 * price(O, r.Product.Item),
    };
  });
  return {
    skill: "Woodcutting", title: "Woodcutting: best trees for you", unit: "Tree", lifetimeLabel: "Logs gained",
    calibration: `${dmgPerHit.toFixed(2)} damage per hit, one hit every ${(intervalMs / 1000).toFixed(2)}s, ${logsPerCut.toFixed(2)} logs per cut, ×${xpFactor.toFixed(2)} XP vs base`,
    check: { label: "Lifetime damage dealt", predicted: (hpOfLogs / logsPerCut), actual: dmg },
    note: "Rates assume your current axe and bonuses. Logs/hr matters if you need logs for Firemaking, Fletching or quests rather than XP.",
    rows: rows.sort((a, b) => b.xpPerHr - a.xpPerHr),
  };
}

// ---- Astrology ----
function astrology(O, comp, level) {
  const st = stats(comp), studied = st["MelvorBase:AstrologyTimesConstellationStudied"] || {};
  const timeMs = st["MelvorBase:AstrologyTotalTimeSpent"], studies = st["MelvorBase:AstrologyTotalStudyActions"];
  if (!timeMs || !studies) return null;
  let baseXp = 0, baseTime = 0;
  for (const c of O.AstrologyConstellation) { const n = studied["MelvorBase:" + c.Id] || 0; baseXp += n * c.BaseExperience; baseTime += n * c.BaseInterval; }
  if (!baseXp) return null;
  const xpFactor = comp.Experience / baseXp, speed = timeMs / baseTime;
  const rows = O.AstrologyConstellation.map((c) => {
    const req = levelReq(c, "Astrology"), others = otherReqs(c), done = studied["MelvorBase:" + c.Id] || 0;
    const sec = (c.BaseInterval * speed) / 1000;
    return {
      name: c.DisplayName, level: req, otherReqs: others, unlocked: isUnlocked(req, others, level, done > 0),
      xpPerHr: (c.BaseExperience * xpFactor / sec) * 3600, perHr: 3600 / sec, perHrLabel: "Studies/hr", lifetime: done, id: c.Id, items: {}, gpPerHr: 0,
    };
  });
  return {
    skill: "Astrology", title: "Astrology: best constellations for you", unit: "Constellation", lifetimeLabel: "Times studied",
    calibration: `one study every ${(3 * speed).toFixed(2)}s (base 3.00s), ×${xpFactor.toFixed(2)} XP vs base (includes XP from observed events)`,
    note: "Higher constellations also unlock their own star nodes and events; this ranking is XP only.",
    rows: rows.sort((a, b) => b.xpPerHr - a.xpPerHr),
  };
}

// ---- Mining ----
// From the game code (MiningActionComponent / MiningActionStats): every swing rolls the rock's break chance
// c = base x (1 + break-chance bonus). A miss adds c to the rock's progress bar (the per-rock value stored in the
// save) and the rock breaks for sure once the bar is full; after a break the bar restarts at your minimum
// prospecting. Swing time = floor((BaseInterval + flat) x (1 + %)).
function swingsPerSuccess(p, minProspect = 0) {
  const c = Math.min(1, Math.max(1e-9, p));
  const K = Math.max(1, Math.ceil((0.9999 - minProspect) / c - 1e-12));
  return (1 - Math.pow(1 - c, K)) / c;
}
// the stones and essences those pickaxes can give, from the game's own Mining settings (set when the data loads)
const MINING_SIDE = { stone: [], essence: [] };
function miningStats(BON, r, extra = []) {
  const ctx = { skill: "Mining", Category: r.Category, Recipe: r.Id, Item: r.Product?.Item };
  const get = statsFor(BON, "Mining", ctx, extra);
  const g = (name) => get("MiningAction", name);
  const pct = g("PercentIncreaseRockBreakChance"), minP = g("FlatMinimumProspecting");
  const c = Math.min(1, r.BaseProductChance * (1 + pct));
  const intervalMs = Math.max(100, Math.floor((r.BaseInterval + g("FlatInterval")) * (1 + g("PercentInterval"))));
  const qty = r.Product.Quantity + g("FlatProductQuantity") + Math.min(1, g("AdditionalProductQuantityChance"));
  const shatter = Math.min(1, g("ShatterChance")), dbl = Math.min(1, g("DoublingChance"));
  // doubled first, then a shatter triples what's there: two rolls of their own (side items only double)
  const itemsPerBreak = qty * (1 + dbl) * (1 + 2 * shatter);
  const xpMult = 1 + get("Experience", "PercentXPGained");
  const xpPerBreak = r.BaseExperience * xpMult * (1 + shatter);
  const swings = swingsPerSuccess(c, minP);
  // each swing also rolls for its side items, e.g. a geode (MiningActionStats.GetItemChance: (chance + flat) x (1 + percent)); doubled with everything else
  const found = {};
  for (const x of r.RandomProductsPerHit || []) {
    const gi = statsFor(BON, "Mining", { ...ctx, Item: x.Item }, extra);
    const p = Math.min(1, Math.max(0, (x.Chance + gi("MiningAction", "FlatOnHitItemChance")) * (1 + gi("MiningAction", "PercentOnHitItemChance"))));
    found[x.Item] = (found[x.Item] || 0) + swings * p * x.Quantity * (1 + dbl);
  }
  // special pickaxes: a chance per swing for each stone or essence, and per break for the rock's bar
  // (MiningActionComponent.ActionTimerFiredHandler); each can double
  const side = (id, n) => { if (id && n > 0) found[id] = (found[id] || 0) + n * (1 + dbl); };
  const stone = Math.min(1, g("StoneItemChance")), ess = Math.min(1, g("EssenceItemChance")), bar = Math.min(1, g("BarItemChance"));
  for (const id of MINING_SIDE.stone) side(id, swings * stone);
  for (const id of MINING_SIDE.essence) side(id, swings * ess);
  side(r.BarItem, bar);
  return { ctx, pct, minP, c, intervalMs, itemsPerBreak, xpMult, xpPerBreak, swings, found, breaksPerHr: 3600e3 / intervalMs / swings };
}
function mining(O, comp, level, BON) {
  if (!BON) return null;
  const st = stats(comp), gained = st["MelvorBase:MiningItemGained"] || {};
  const hits = st["MelvorBase:MiningRocksHit"], timeMs = st["MelvorBase:MiningTotalTimeSpent"];
  const rocks = O.MiningRecipe.filter(questPick);
  // the save keeps each rock's progress bar (= misses x c): it should be a whole number of misses at your current c
  const prog = {};
  try {
    const b = Buffer.from(comp.Action?._raw || "", "hex"), t = b.toString("latin1");
    for (const m of t.matchAll(/MelvorBase:([A-Za-z]+)/g)) { const e = m.index + m[0].length; if (e + 12 <= b.length && b.readInt32LE(e) === 9) prog[m[1]] = b.readDoubleLE(e + 4); }
  } catch {}
  // rocks that need more than a level (an agility course, gear): check the requirement itself where the save says;
  // otherwise having mined its product counts, but only if no other rock gives the same item (Dense Coal gives Coal)
  const shared = (r) => rocks.filter((x) => x.Product.Item === r.Product.Item).length > 1;
  const directly = (q) => {
    const t = short(q.Type), D = q.Data || {};
    if (t === "ToolbeltItemEquipped") return BON?.equipped?.has(short(D.Item)) || BON?.owns?.("Mining", D.Item) ? true : null;
    if (t === "AgilityCourseStatistic") { const ag = BON?.components?.["MelvorBase:Agility"]; if (!ag) return null; return ((stats(ag)[D.Statistic] || {})[D.Course] || 0) >= D.Value; }
    return null;
  };
  const evidence = (r, done) => {
    const reqs = (r.Requirements || []).filter((q) => q.Type !== "MelvorBase:Level");
    if (!reqs.length) return done > 0;
    const v = reqs.map(directly);
    if (v.includes(false)) return false;
    if (v.every((x) => x === true)) return true;
    return done > 0 && !shared(r);
  };
  const gpPerBreak = (m, r) => m.itemsPerBreak * price(O, r.Product.Item) + Object.entries(m.found).reduce((a, [id, n]) => a + n * price(O, id), 0);
  const rowOf = (r, extra) => {
    const req = levelReq(r, "Mining"), others = otherReqs(r);
    const done = gained[r.Product.Item] || 0;
    const m = miningStats(BON, r, extra), side = Object.fromEntries(Object.entries(m.found).map(([k, v]) => [k, v / m.itemsPerBreak]));
    const log = sightingsLog(O, r), use = log ? beltUse(BON, "Mining", log) : null;
    return {
      inputs: use ? [{ ...use, Quantity: (use.Quantity * m.swings) / m.itemsPerBreak }] : undefined, // per item, like perHr
      name: r.DisplayName, level: req, otherReqs: others, unlocked: isUnlocked(req, others, level, evidence(r, done)),
      xpPerHr: m.breaksPerHr * m.xpPerBreak, perHr: m.breaksPerHr * m.itemsPerBreak, perHrLabel: "Items/hr", perEvent: m.itemsPerBreak, // items per rock broken: the guild counts rocks
      extra: m.swings.toFixed(1), lifetime: done, breakChance: m.c,
      // a swing that rolls the break chance breaks the rock early; only a full bar doesn't count (MiningActionComponent.ActionTimerFiredHandler: WasEarly)
      earlyHr: (3600e3 / m.intervalMs) * m.c,
      id: r.Id, items: { ...side, [r.Product.Item]: 1 + (side[r.Product.Item] || 0) }, gpPerHr: m.breaksPerHr * gpPerBreak(m, r),
    };
  };
  const rows = rocks.map((r) => rowOf(r, []));
  // check: rocks whose stored progress is a whole number of misses at today's break chance
  const checks = rocks.filter((r) => prog[r.Id] > 1e-6).map((r) => { const m = miningStats(BON, r); const k = (prog[r.Id] - m.minP) / m.c; return { r, k, ok: Math.abs(k - Math.round(k)) < 0.02 }; });
  const ok = checks.filter((x) => x.ok);
  const pctOf = (cat) => { const r = rocks.find((x) => x.Category === cat); return r ? miningStats(BON, r).pct : 0; };
  const fmt = (x) => "+" + Math.round(x * 100) + "%";
  const ore = rocks.find((x) => x.Category === "MelvorBase:Ore") || rocks[0], oreS = miningStats(BON, ore);
  const src = BON.sources("MiningAction", "PercentIncreaseRockBreakChance", { skill: "Mining", Category: "MelvorBase:Gem" });
  return {
    skill: "Mining", gearDriven: true, title: "Mining: best rocks for you", unit: "Rock", lifetimeLabel: "Items gained", extraLabel: "Swings per success",
    calibration: `break chance ${fmt(pctOf("MelvorBase:Ore"))} on ore, ${fmt(pctOf("MelvorBase:Gem"))} on gems, ${fmt(pctOf("MelvorBase:Essence"))} on essence; one swing every ${(oreS.intervalMs / 1000).toFixed(2)}s; ${oreS.itemsPerBreak.toFixed(2)} items per break; ×${oreS.xpMult.toFixed(2)} XP (gem bonus from: ${src.map((x) => x.name + " " + fmt(x.value)).join(", ") || "nothing yet"})`,
    check: null,
    note: "Each swing breaks the rock with a fixed chance, and every miss fills its bar by that chance until a full bar breaks it. Rates use what you own and wear right now.",
    rows: rows.sort((a, b) => b.xpPerHr - a.xpPerHr),
    // same rates with extra bonuses added (for valuing upgrades)
    rerate: (extra) => rocks.map((r) => ({ ...rowOf(r, extra), costHr: 0, full: true })),
  };
}

// ---- Fishing ----
// Spots share fish species, so catches per spot are estimated from the species mix
// (non-negative multiplicative fit of species counts = sum over spots of catches x species share).
function fishing(O, comp, level) {
  const st = stats(comp), gained = st["MelvorBase:FishingItemGained"] || {};
  const timeMs = st["MelvorBase:FishingTotalTimeSpent"], fishCaught = st["MelvorBase:FishingFishCaught"];
  const totalCatches = st["MelvorBase:FishingTotalCatches"];
  if (!timeMs || !fishCaught) return null;
  const spots = O.FishingRecipe;
  const share = spots.map((s) => {
    const w = (s.RandomProducts || []).reduce((a, p) => a + p.Weight, 0);
    const m = {}; for (const p of s.RandomProducts || []) m[p.Item] = (m[p.Item] || 0) + p.Weight / w; return m;
  });
  const species = [...new Set(spots.flatMap((s) => (s.RandomProducts || []).map((p) => p.Item)))];
  const n = species.map((f) => gained[f] || 0);
  const fishTotal = n.reduce((a, b) => a + b, 0);
  const fishPerCatch = fishTotal / fishCaught;
  const eligible = spots.map((s) => (levelReq(s, "Fishing") ?? 0) <= level);
  let c = spots.map((_, i) => (eligible[i] ? 1 : 0));
  for (let it = 0; it < 3000; it++) {
    const pred = species.map((f) => c.reduce((a, ci, i) => a + ci * (share[i][f] || 0), 0));
    c = c.map((ci, i) => {
      if (!ci) return 0;
      let num = 0, den = 0;
      species.forEach((f, j) => { const p = share[i][f] || 0; if (p) { num += p * (pred[j] ? n[j] / pred[j] : 0); den += p; } });
      return den ? ci * num / den : 0;
    });
  }
  const fishOfSpot = c; // fish (items) attributed to each spot
  let baseXp = 0, baseTime = 0, attempts = 0;
  spots.forEach((s, i) => {
    const catches = fishOfSpot[i] / fishPerCatch;
    baseXp += catches * s.BaseExperience;
    attempts += catches / s.FishChance;
    baseTime += (catches / s.FishChance) * ((s.BaseMinInterval + s.BaseMaxInterval) / 2);
  });
  const xpFactor = comp.Experience / baseXp, speed = timeMs / baseTime;
  const rows = spots.map((s, i) => {
    const req = levelReq(s, "Fishing"), others = otherReqs(s);
    const sec = (((s.BaseMinInterval + s.BaseMaxInterval) / 2) * speed) / 1000;
    const catchesPerHr = (3600 / sec) * s.FishChance;
    return {
      name: s.DisplayName, level: req, otherReqs: others, unlocked: isUnlocked(req, others, level, fishOfSpot[i] > 1),
      xpPerHr: catchesPerHr * s.BaseExperience * xpFactor, perHr: catchesPerHr * fishPerCatch, perHrLabel: "Fish/hr",
      id: s.Id, location: s.Location, subcategory: s.Subcategory, fishChance: s.FishChance, minMs: s.BaseMinInterval, maxMs: s.BaseMaxInterval, items: share[i], gpPerHr: catchesPerHr * fishPerCatch * Object.entries(share[i]).reduce((a, [f, w]) => a + w * price(O, f), 0),
      lifetime: Math.round(fishOfSpot[i]), extra: (s.RandomProducts || []).map((p) => { const it = (O.Item || []).find((x) => "MelvorBase:" + x.Id === p.Item); const n = it ? it.DisplayName?.Singular || it.DisplayName : short(p.Item).replace(/([a-z])([A-Z])/g, "$1 $2"); return String(n).replace(/^Raw /, ""); }).join(", "),
    };
  });
  return {
    skill: "Fishing", title: "Fishing: best spots for you", unit: "Spot", lifetimeLabel: "Fish caught (estimated)", extraLabel: "Fish",
    calibration: `catches ${(1 / speed).toFixed(2)}× faster than base, ${fishPerCatch.toFixed(2)} fish per catch, ×${xpFactor.toFixed(2)} XP vs base`,
    check: { label: "Lifetime catches incl. junk", predicted: attempts, actual: totalCatches },
    note: "Catches per spot are estimated from the fish you've caught. Bait and special catches aren't counted here.",
    rows: rows.sort((a, b) => b.xpPerHr - a.xpPerHr),
  };
}

// rows that only want something you own put on (a sightings log, the Mage Tower's robes): `wear` = what
const WEARS = new WeakMap();
function markWear(O, BON, list) {
  if (!BON?.owns) return list;
  if (!WEARS.has(O)) { const m = new Map(); for (const T of ["WoodcuttingRecipe", "MiningRecipe", "HuntingAnimal", "ThievingRecipe", "ArtisanRecipe"]) for (const r of O[T] || []) { const q = (r.Requirements || []).filter((x) => short(x.Type) === "ToolbeltItemEquipped"); if (q.length) m.set(r.Id, q.map((x) => x.Data)); } WEARS.set(O, m); }
  const need = WEARS.get(O), nameOf = (id) => { const n = (O.Item || []).find((i) => i.Id === short(id))?.DisplayName; return n?.Singular || n || short(id); };
  for (const m of list) for (const r of m.rows || []) { const L = r.unlocked && (need.get(r.id) || []).filter((D) => !BON.toolbelt?.[short(D.Component?.Entity)]?.has(short(D.Item))); if (L?.length) r.wear = L.map((D) => nameOf(D.Item)); }
  return list;
}
function allModels(game, components, levelOf, BON) {
  const O = game.Objects, out = [];
  const GS = BON ? require("./gearskills") : null;
  const pick = (gear, old) => (GS ? (O2, comp, lvl) => gear(O2, comp, lvl, BON) : old);
  for (const [skill, fn] of [["Woodcutting", pick(GS?.woodcutting, woodcutting)], ["Fishing", pick(GS?.fishing, fishing)], ["Astrology", pick(GS?.astrology, astrology)], ["Mining", mining]]) {
    const comp = components["MelvorBase:" + skill];
    if (!comp) continue;
    try { const m = fn(O, comp, levelOf(comp.Experience), BON); if (m) out.push(m); }
    catch (e) { out.push({ skill, title: skill, error: String(e), rows: [] }); }
  }
  return markWear(O, BON, out);
}

// Quest-only recipes (Fortress Wall, Braziers, Warm Hat...) are left out of every model; quests.js flips QM.on for one
// synchronous build to get ONLY them (same gear-driven math), then flips it back.
const QM = { on: false };
// Some animals, pools and pickpocket targets aren't in that category: theirs is a "while this quest step is on" rule.
const onStep = (q) => q.Type === "MelvorBase:QuestStepActive";
const isQuestOnly = (r) => r.Category === "MelvorBase:Quests" || (r.DisplayRequirements || []).some(onStep) || (r.Requirements || []).some(onStep);
function questPick(r) { return isQuestOnly(r) === QM.on; }
module.exports = { QM, questPick, allModels, mining, MINING_SIDE, stats, statsFor, levelReq, short, price, miningStats, swingsPerSuccess, isUnlocked, otherReqs, reqName, beltUse, markWear, keepIt, realPrice, keptGp };
