// Rate models for the remaining skills, used by the guild planner (and shown as compact rankings).
// Each one calibrates a speed and XP factor from the skill's lifetime stats where you have history,
// and falls back to the game's base values (flagged `base: true`) where you don't.
const { stats, levelReq, short, price, questPick, otherReqs, markWear } = require("./models");

const req = levelReq;
const others = (r) => (r.Requirements || []).filter((q) => q.Type !== "MelvorBase:Level").map((q) => short(q.Type));
const unlockedFor = (r, skill, level, done) => {
  const l = req(r, skill);
  if (l != null && level < l) return false;
  return others(r).length === 0 || done;
};

// counts: per-row lifetime action counts; baseMs / baseXp per action. Returns factors.
function calibrate(rows, timeMs, xp) {
  let t = 0, x = 0, n = 0;
  for (const r of rows) { t += r.count * r.baseMs; x += r.count * r.baseXp; n += r.count; }
  if (!n || !t || !timeMs) return { speed: 1, xpF: 1, base: true };
  return { speed: timeMs / t, xpF: x ? xp / x : 1, base: false };
}

function finish(skill, O, rows, cal, level, extra = {}) {
  for (const r of rows) {
    const ms = r.baseMs * cal.speed;
    r.perHr = 3600e3 / ms * (r.successRate ?? 1);
    r.xpPerHr = r.perHr * r.baseXp * cal.xpF;
    r.gpPerHr = r.perHr * Object.entries(r.items || {}).reduce((a, [i, q]) => a + q * price(O, i), 0);
    r.base = cal.base;
  }
  rows.sort((a, b) => b.xpPerHr - a.xpPerHr);
  return { skill, rows, calibration: cal.base ? "no history yet: game base rates" : `×${(1 / cal.speed).toFixed(2)} speed and ×${cal.xpF.toFixed(2)} XP vs base`, level, ...extra };
}

// ---- Artisan skills (Smithing, Crafting, Fletching, Runecrafting, Beastcrafting) ----
// Time per item = BaseInterval x Steps.
function artisan(O, comp, skill, level) {
  const st = stats(comp), gained = st[`MelvorBase:${skill}ItemGained`] || {};
  const seen = new Set();
  const rows = O.ArtisanRecipe.filter((r) => req(r, skill) != null && r.Category !== "MelvorBase:Quests").map((r) => {
    const p = (r.Products || [])[0];
    const first = p && !seen.has(p.Item); if (p) seen.add(p.Item);
    const count = first ? (gained[p.Item] || 0) / p.Quantity : 0;
    return {
      id: r.Id, name: r.DisplayName, level: req(r, skill), otherReqs: others(r), unlocked: unlockedFor(r, skill, level, count > 0),
      baseMs: r.BaseInterval * Math.max(1, r.Steps || 1), baseXp: r.BaseExperience, count, steps: Math.max(1, r.Steps || 1),
      items: Object.fromEntries((r.Products || []).map((x) => [x.Item, x.Quantity * (x.Chance ?? 1)])),
      inputs: r.Ingredients?.Items || [], category: r.Category, subcategory: r.Subcategory, goalCategories: r.GoalCategories || [],
    };
  });
  const cal = calibrate(rows, st[`MelvorBase:${skill}TotalTimeSpent`], comp.Experience);
  return finish(skill, O, rows, cal, level, { needsMaterials: true });
}

// ---- Cooking (has a burn chance) ----
function cooking(O, comp, level) {
  const st = stats(comp), spent = st["MelvorBase:CookingItemSpent"] || {};
  const att = st["MelvorBase:CookingRecipesAttempted"] || 0, ok = st["MelvorBase:CookingRecipesCooked"] || 0;
  const success = att ? ok / att : 1;
  const rows = O.CookingRecipe.map((r) => {
    const ing = r.Ingredients?.Items?.[0];
    const count = ing ? (spent[ing.Item] || 0) / ing.Quantity : 0;
    return {
      id: r.Id, name: r.DisplayName, level: req(r, "Cooking"), otherReqs: others(r), unlocked: unlockedFor(r, "Cooking", level, count > 0),
      baseMs: r.BaseInterval * Math.max(1, r.Steps || 1), baseXp: r.BaseExperience, count, successRate: success,
      items: Object.fromEntries((r.Products || []).map((x) => [x.Item, x.Quantity * (x.Chance ?? 1)])), inputs: r.Ingredients?.Items || [],
      category: r.Category, subcategory: r.Subcategory,
    };
  });
  // XP is only for successful cooks
  const cal = calibrate(rows.map((r) => ({ ...r, baseXp: r.baseXp * success })), st["MelvorBase:CookingTotalTimeSpent"], comp.Experience);
  return finish("Cooking", O, rows, cal, level, { needsMaterials: true, note: `${(100 * (1 - success)).toFixed(0)}% of your cooks burn` });
}

// ---- Herblore (four timed phases per brew) ----
function herblore(O, comp, level) {
  const st = stats(comp), gained = st["MelvorBase:HerbloreItemGained"] || {};
  const rows = O.HerbloreRecipe.map((r) => {
    const p = (r.Products || [])[0];
    const count = p ? (gained[p.Item] || 0) / p.Quantity : 0;
    return {
      id: r.Id, name: r.DisplayName, level: req(r, "Herblore"), otherReqs: others(r), unlocked: unlockedFor(r, "Herblore", level, count > 0),
      baseMs: (r.BasePreparingInterval || 0) + (r.BaseHeatingInterval || 0) + (r.BaseStirringInterval || 0) + (r.BaseBottlingInterval || 0),
      baseXp: r.BaseExperience, count, items: Object.fromEntries((r.Products || []).map((x) => [x.Item, x.Quantity])), inputs: r.Ingredients?.Items || [],
      potionGroup: r.PotionGroup, potency: r.Potency, category: r.Category,
    };
  });
  return finish("Herblore", O, rows, calibrate(rows, st["MelvorBase:HerbloreTotalTimeSpent"], comp.Experience), level, { needsMaterials: true });
}

// ---- Firemaking ----
function firemaking(O, comp, level) {
  const st = stats(comp), spent = st["MelvorBase:FiremakingItemSpent"] || {};
  const rows = O.FiremakingRecipe.map((r) => {
    const ing = r.Ingredients?.Items?.[0];
    const count = ing ? (spent[ing.Item] || 0) / ing.Quantity : 0;
    return {
      id: r.Id, name: r.DisplayName, level: req(r, "Firemaking"), otherReqs: others(r), unlocked: unlockedFor(r, "Firemaking", level, count > 0),
      baseMs: r.BaseInterval, baseXp: r.BaseExperience, count, inputs: r.Ingredients?.Items || [],
      items: Object.fromEntries((r.Products || []).map((x) => [x.Item, x.Quantity * (x.Chance ?? 1)])),
    };
  });
  return finish("Firemaking", O, rows, calibrate(rows, st["MelvorBase:FiremakingTotalTimeSpent"], comp.Experience), level, { needsMaterials: true });
}

// ---- Thieving ----
function thieving(O, comp, level) {
  const st = stats(comp), succ = st["MelvorBase:ThievingSuccessfulAction"] || {}, fail = st["MelvorBase:ThievingFailedAction"] || {};
  const tableItems = (tbl, chance) => {
    const w = (tbl || []).reduce((a, x) => a + (x.Weight || 1), 0) || 1, out = {};
    for (const x of tbl || []) out[x.Item] = (out[x.Item] || 0) + chance * ((x.Weight || 1) / w) * ((x.MinQuantity + x.MaxQuantity) / 2);
    return out;
  };
  const rows = O.ThievingRecipe.map((r) => {
    const s = succ["MelvorBase:" + r.Id] || 0, f = fail["MelvorBase:" + r.Id] || 0;
    const items = tableItems(r.CommonDropTable, r.BaseCommonLootChance || 0);
    for (const [k, v] of Object.entries(tableItems(r.RareDropTable, r.BaseRareLootChance || 0))) items[k] = (items[k] || 0) + v;
    for (const [k, v] of Object.entries(tableItems(r.CompletionDropTable, 1))) items[k] = (items[k] || 0) + v;
    return {
      id: r.Id, name: r.DisplayName, level: req(r, "Thieving"), otherReqs: others(r), unlocked: unlockedFor(r, "Thieving", level, s > 0),
      baseMs: r.BaseInterval * Math.max(1, r.Stages || 1), baseXp: r.BaseExperience, count: s + f,
      successRate: s + f >= 20 ? s / (s + f) : 0.9, items, location: r.Category, targetType: r.RecipeType,
      gold: r.CurrencyReward ? (r.BaseCurrencyLootChance || 0) * (r.CurrencyReward.MinQuantity + r.CurrencyReward.MaxQuantity) / 2 : 0,
    };
  });
  const cal = calibrate(rows, st["MelvorBase:ThievingTotalTimeSpent"], comp.Experience);
  // XP only on success: refit XP against successful actions
  let x = 0; for (const r of rows) x += r.count * r.successRate * r.baseXp;
  if (x) cal.xpF = comp.Experience / x;
  const m = finish("Thieving", O, rows, cal, level);
  for (const r of m.rows) r.gpPerHr += r.perHr * r.gold;
  return m;
}

// ---- Agility (courses = a path of obstacles) ----
// Exact: every path (Simple/Advanced) is run through the route planner's obstacle model (success chances from your
// technique levels, skips, repeats, interval and XP bonuses from your current gear/upgrades via bonusEngine).
let AGI_D = null;
function agility(O, comp, level, BON) {
  if (!BON) return agilityOld(O, comp, level);
  const AG = require("./agility");
  AGI_D = AGI_D || AG.buildData(O);
  const D = AGI_D;
  const st = stats(comp), done = st["MelvorBase:AgilityCourseCompleted"] || {};
  const tl = {}; for (const t of D.techs) tl[t.id] = AG.tLevel((comp.Techniques || {})["MelvorBase:" + t.id] || 0);
  const unlockedT = new Set(D.techs.filter((t) => level >= t.unlock).map((t) => t.id));
  const courseObj = Object.fromEntries(O.AgilityCourse.map((c) => [c.Id, c]));
  const paths = D.paths.filter((P) => questPick(courseObj[P.course.id]));
  const mk = (extra) => { const now = AG.skillBag(BON, extra); return paths.map((P) => {
    const e = AG.evalPath(P, { techs: D.techs, unlocked: unlockedT, tl, bag: now });
    const c = courseObj[P.course.id], n = done["MelvorBase:" + P.course.id] || 0;
    const items = {}; if (e.marks) items["MelvorBase:AgilityMark"] = e.marks; if (P.course.tokens) items["MelvorBase:ArenaRewardToken"] = P.course.tokens;
    const cost = e.tickets * D.ticketGp * e.laps;
    return {
      id: P.course.id, pathId: P.id, name: P.name, level: Math.max(P.course.level, req(c, "Agility") || 0), otherReqs: otherReqs(c),
      unlocked: level >= P.course.level && unlockedFor(c, "Agility", level, n > 0), count: n,
      perHr: e.laps, xpPerHr: e.laps * e.xp, items, gpPerHr: e.laps * Object.entries(items).reduce((a, [i, q]) => a + q * price(O, i), 0) - cost,
      successRate: 1, sec: e.sec, hpPerHr: e.hp * e.laps, base: false, ticketCostHr: cost,
      ...(e.maxHit > 0 ? { maxHit: e.maxHit, hitsHr: (e.hp * e.laps) / ((1 + e.maxHit) / 2), eats: "Agility" } : {}), // what a failed obstacle hits for (danger.js), healed by Agility's own food
    };
  }); };
  const rows = mk([]).sort((a, b) => b.xpPerHr - a.xpPerHr);
  const bag = BON.bag("Agility");
  return {
    skill: "Agility", rows, level, gearDriven: true,
    calibration: `exact obstacle model: your technique levels, ×${(1 + (bag.PercentXPGained || 0)).toFixed(2)} XP, ${Math.round(-(bag.PercentInterval || 0) * 100)}% faster obstacles, ${Math.round((bag.SkipObstacleChance || 0) * 100)}% skip chance, from your current gear and upgrades`,
    rerate: (extra) => { const r = mk(extra); return rows.map((x) => { const y = r.find((z) => z.pathId === x.pathId); return { id: x.pathId, name: x.name, unlocked: x.unlocked, xpPerHr: y.xpPerHr, gpPerHr: y.gpPerHr, costHr: 0 }; }); },
  };
}
function agilityOld(O, comp, level) {
  const st = stats(comp), done = st["MelvorBase:AgilityCourseCompleted"] || {};
  const P = Object.fromEntries(O.AgilityCoursePath.map((p) => [p.Id, p]));
  const OB = Object.fromEntries(O.AgilityObstacle.map((o) => [o.Id, o]));
  const rows = O.AgilityCourse.map((c) => {
    const path = P[short((c.Paths || [])[0])];
    if (!path) return null;
    const obs = (path.Obstacles || []).map((o) => OB[short(o)]).filter(Boolean);
    const n = done["MelvorBase:" + c.Id] || 0;
    const marks = {}; for (const p of path.RandomObstacleProducts || []) marks[p.Item] = (marks[p.Item] || 0) + p.Quantity * p.Chance * obs.length;
    return {
      id: c.Id, name: c.DisplayName, level: req(c, "Agility"), otherReqs: otherReqs(c), unlocked: unlockedFor(c, "Agility", level, n > 0),
      baseMs: obs.reduce((a, o) => a + o.BaseInterval, 0), baseXp: path.BaseExperience, count: n, items: marks,
    };
  }).filter(Boolean);
  return finish("Agility", O, rows, calibrate(rows, st["MelvorBase:AgilityTotalTimeSpent"], comp.Experience), level);
}

// ---- Hunting (track, then trap) ----
function hunting(O, comp, level) {
  const st = stats(comp), trapped = st["MelvorBase:HuntingAnimalTrapped"] || {}, esc = st["MelvorBase:HuntingAnimalEscaped"] || {};
  const noFail = st["MelvorBase:HuntingAnimalTrappedWithoutFail"] || {};
  const rows = O.HuntingAnimal.map((a) => {
    const t = trapped["MelvorBase:" + a.Id] || 0, e = esc["MelvorBase:" + a.Id] || 0;
    const steps = (a.BaseMinTrackingSteps + a.BaseMaxTrackingSteps) / 2;
    const cycle = steps * (a.BaseMinTrackInterval + a.BaseMaxTrackInterval) / 2 / (a.BaseTrackSuccessChance || 1) + (a.BaseMinTrapInterval + a.BaseMaxTrapInterval) / 2;
    return {
      id: a.Id, name: a.DisplayName, level: req(a, "Hunting"), otherReqs: others(a), unlocked: unlockedFor(a, "Hunting", level, t > 0),
      baseMs: cycle, baseXp: a.BaseExperience, count: t + e, successRate: t + e >= 20 ? t / (t + e) : a.BaseTrapSuccessChance || 0.4,
      noFailShare: t ? (noFail["MelvorBase:" + a.Id] || 0) / t : 0.3, location: a.Location,
      items: Object.fromEntries((a.Products || []).map((x) => [x.Item, x.Quantity * (x.Chance ?? 1)])),
    };
  });
  const cal = calibrate(rows, st["MelvorBase:HuntingTotalTimeSpent"], comp.Experience);
  let x = 0; for (const r of rows) x += r.count * r.successRate * r.baseXp;
  if (x) cal.xpF = comp.Experience / x;
  return finish("Hunting", O, rows, cal, level);
}

// ---- Ranching (passive: animals produce on a timer) ----
function countIds(hex, ids) {
  const b = Buffer.from(hex || "", "hex"), out = {};
  for (const id of ids) {
    const s = Buffer.from("MelvorBase:" + id), pat = Buffer.concat([Buffer.from([s.length]), s]);
    let n = 0, i = -1; while ((i = b.indexOf(pat, i + 1)) !== -1) n++;
    out[id] = n;
  }
  return out;
}
// live animal records: variant id NOT followed (after a 4-byte value) by another id, which is the
// shape of the discovered-variants registry at the end of the blob
function countAnimalRecords(hex, ids) {
  const b = Buffer.from(hex || "", "hex"), out = {}, tag = Buffer.from("MelvorBase:");
  for (const id of ids) {
    const s = Buffer.from("MelvorBase:" + id), pat = Buffer.concat([Buffer.from([s.length]), s]);
    let n = 0, i = -1;
    while ((i = b.indexOf(pat, i + 1)) !== -1) { const e = i + pat.length; if (b.length > e + 6 && !b.subarray(e + 5, e + 5 + tag.length).equals(tag)) n++; }
    out[id] = n;
  }
  return out;
}
function ranching(O, comp, level) {
  const st = stats(comp), gained = st["MelvorBase:RanchingItemGained"] || {};
  const alive = st["MelvorBase:RanchingAnimalTimeSpentAliveStatistic"] || {};
  // count live animals by their variant (e.g. SheepAdult); plain ids also appear as treat items (Mealworm)
  const variantOf = {};
  for (const a of O.RanchingAnimal) for (const v of [a.BaseVariant, ...(a.Variants || []).map((x) => x.Variant)]) if (v) variantOf[short(v)] = a.Id;
  const vc = countAnimalRecords(comp.Passive?._raw, Object.keys(variantOf));
  const raw = {}; for (const [v, n] of Object.entries(vc)) raw[variantOf[v]] = (raw[variantOf[v]] || 0) + n;
  const encl = countIds(comp.Passive?._raw, O.RanchingEnclosure.map((e) => e.Id));
  const room = {}, single = {}, groups = {};
  for (const e of O.RanchingEnclosure) for (let k = 0; k < (encl[e.Id] || 0); k++) {
    const key = (e.Animals || []).map(short).sort().join("+");
    groups[key] = (groups[key] || 0) + e.AnimalLimit;
    for (const an of e.Animals || []) { const id = short(an); room[id] = (room[id] || 0) + e.AnimalLimit; single[id] = Math.max(single[id] || 0, e.AnimalLimit); }
  }
  // free space: enclosure capacity minus every animal that shares those enclosures
  const free = {};
  for (const [key, cap] of Object.entries(groups)) { const ids = key.split("+"); const used = ids.reduce((q, id) => q + (raw[id] || 0), 0); for (const id of ids) free[id] = (free[id] || 0) + Math.max(0, cap - used); }
  let pred = 0, xpBase = 0, got = 0;
  for (const a of O.RanchingAnimal) {
    const h = alive["MelvorBase:" + a.Id] || 0, perHr = 3600e3 / a.ProductInterval;
    xpBase += h * perHr * a.BaseExperience;
    for (const p of a.Products || []) { pred += h * perHr * p.Quantity; }
  }
  for (const a of O.RanchingAnimal) for (const p of a.Products || []) got += alive["MelvorBase:" + a.Id] ? (gained[p.Item] || 0) : 0;
  const prodF = pred ? got / pred : 1, xpF = xpBase ? comp.Experience / xpBase : 1;
  const rows = O.RanchingAnimal.map((a) => {
    const owned = raw[a.Id] || 0;
    const perAnimalHr = 3600e3 / a.ProductInterval;
    return {
      id: a.Id, name: a.DisplayName?.Singular || a.Id, level: req(a, "Ranching"), otherReqs: others(a),
      unlocked: unlockedFor(a, "Ranching", level, (alive["MelvorBase:" + a.Id] || 0) > 0), owned,
      cost: (a.PurchaseCosts?.Currencies || []).find((c) => c.Currency === "MelvorBase:GoldPieces")?.Quantity || 0,
      perHr: owned * perAnimalHr, xpPerHr: owned * perAnimalHr * a.BaseExperience * xpF,
      items: Object.fromEntries((a.Products || []).map((p) => [p.Item, p.Quantity * prodF])),
      gpPerHr: owned * perAnimalHr * (a.Products || []).reduce((s, p) => s + p.Quantity * prodF * price(O, p.Item), 0),
      aliveHrPerHr: owned, base: !xpBase, room: room[a.Id] || 0, singleRoom: single[a.Id] || 0, free: free[a.Id] || 0,
    };
  }).sort((a, b) => b.xpPerHr - a.xpPerHr);
  return { skill: "Ranching", rows, passive: true, calibration: `×${prodF.toFixed(2)} products and ×${xpF.toFixed(2)} XP vs base, from your animals' lifetime hours`, level };
}

// ---- Farming (passive: plots grow on a timer) ----
function farming(O, comp, level) {
  const st = stats(comp), gained = st["MelvorBase:FarmingItemGained"] || {}, harvested = st["MelvorBase:FarmingRecipeHarvested"] || {};
  const plotsIn = plotsInOf(O, comp);
  let xBase = 0, qBase = 0, qGot = 0;
  for (const r of O.FarmingRecipe) {
    const h = harvested["MelvorBase:" + r.Id] || 0; xBase += h * r.BaseExperience;
    if (h && r.Product) { qBase += h * r.Product.Quantity; qGot += gained[r.Product.Item] || 0; }
  }
  const xpF = xBase ? comp.Experience / xBase : 1, qF = qBase ? qGot / qBase : 1;
  const rows = O.FarmingRecipe.map((r) => {
    const n = plotsIn[r.Category] || 0, grow = r.GrownInterval || r.BaseInterval;
    const perHr = n * 3600e3 / grow;
    return {
      id: r.Id, name: r.DisplayName, level: req(r, "Farming"), otherReqs: others(r), plots: n, category: r.Category,
      unlocked: unlockedFor(r, "Farming", level, (harvested["MelvorBase:" + r.Id] || 0) > 0),
      perHr, xpPerHr: perHr * r.BaseExperience * xpF,
      items: r.Product ? { [r.Product.Item]: r.Product.Quantity * qF } : {},
      gpPerHr: r.Product ? perHr * r.Product.Quantity * qF * price(O, r.Product.Item) : 0, base: !xBase,
    };
  }).sort((a, b) => b.xpPerHr - a.xpPerHr);
  return { skill: "Farming", rows, passive: true, calibration: `×${qF.toFixed(2)} yield and ×${xpF.toFixed(2)} XP vs base, using all your plots in each category`, level };
}

// plots you've bought (the save lists every plot; unbought ones are in the locked state)
function plotsInOf(O, comp) { return require("./farmplan").ownedPlotsIn(O, comp); }
function extraModels(game, components, levelOf, BON) {
  const O = game.Objects, out = [];
  const run = (skill, fn) => {
    const comp = components["MelvorBase:" + skill];
    if (!comp) return;
    try { const m = fn(comp, levelOf(comp.Experience || 0)); if (m) out.push(m); }
    catch (e) { out.push({ skill, error: String(e), rows: [] }); }
  };
  const GS = BON ? require("./gearskills") : null;
  for (const s of ["Smithing", "Crafting", "Fletching", "Runecrafting", "Beastcrafting"]) run(s, (c, l) => (GS ? GS.artisan(O, c, s, l, BON) : artisan(O, c, s, l)));
  run("Cooking", (c, l) => (GS ? GS.cooking(O, c, l, BON) : cooking(O, c, l)));
  run("Herblore", (c, l) => (GS ? GS.herblore(O, c, l, BON) : herblore(O, c, l)));
  run("Firemaking", (c, l) => (GS ? GS.firemaking(O, c, l, BON) : firemaking(O, c, l)));
  run("Thieving", (c, l) => (GS ? GS.thieving(O, c, l, BON, components) : thieving(O, c, l)));
  run("Agility", (c, l) => agility(O, c, l, BON));
  run("Hunting", (c, l) => (GS ? GS.hunting(O, c, l, BON, components) : hunting(O, c, l)));
  // exact model from the save's animals when the bonus engine is available; the lifetime fit otherwise
  run("Ranching", (c, l) => (BON ? require("./ranchplan").ranchModel(O, c, l, BON, components, levelOf, bankItems(components)) : ranching(O, c, l)));
  run("Farming", (c, l) => (GS ? GS.farming(O, c, l, BON, plotsInOf(O, c)) : farming(O, c, l)));
  return markWear(O, BON, out);
}

// ---- Bank: what you own right now ----
// Read the way the game writes it (BankInventoryComponent / StackableInventory / BankTabInventory.WriteTo):
// int32 default tab, int32 number of tabs, then per tab: int32 max stacks, int32 min and max stack size, 2 flags,
// int32 stacks, each (int32 quantity, placeholder flag, locked flag, item id); then the tab's label, int32 tags, each
// (2 flags, tag id), and an icon flag with the icon's item id. (The quantity comes BEFORE the id.) What follows the last
// tab is not quantities.
function bankItems(components) {
  const b = Buffer.from(components["MelvorBase:Bank"]?.Inventory?._raw || "", "hex"), out = {};
  let p = 0;
  const int = () => { const v = b.readInt32LE(p); p += 4; return v; };
  const text = () => { let n = 0, sh = 0, x; do { x = b.readUInt8(p++); n |= (x & 127) << sh; sh += 7; } while (x & 128); if (n < 0 || p + n > b.length) throw new Error("text past the end"); const s = b.toString("utf8", p, p + n); p += n; return s; };
  if (b.length < 8) return out;
  let tab = -1, tabs = 0;
  try {
    p = 4; tabs = int();
    for (tab = 0; tab < tabs; tab++) {
      p += 14;
      const n = int();
      if (n < 0 || n > 100000) throw new Error("odd item count " + n);
      for (let k = 0; k < n; k++) {
        const qty = int(); p += 2;
        const id = text();
        if (!/^[A-Za-z0-9_]+:[A-Za-z0-9_]+$/.test(id)) throw new Error("odd item id");
        out[id] = (out[id] || 0) + qty;
      }
      text(); // label
      const tags = int();
      if (tags < 0 || tags > 10000) throw new Error("odd tag count " + tags);
      for (let k = 0; k < tags; k++) { p += 2; text(); }
      if (b.readUInt8(p++)) text(); // the tab's icon item
    }
  } catch (e) {
    // a layout we don't know: say so instead of quietly losing the rest of the bank (server.js shows it)
    Object.defineProperty(out, "_problem", { value: `bank tab ${tab + 1} of ${tabs}: ${e.message}`, enumerable: false });
  }
  return out;
}

// The bank plus what your toolbelts hold and use up one at a time (lockpicks, sightings logs, potions): what an action can still draw on.
function stockItems(components) {
  const out = bankItems(components);
  for (const c of Object.values(components)) for (const [slot, v] of Object.entries(c?.Toolbelt || {})) {
    if (!/(Tool|SightingsLog|Potion)$/.test(slot) || !v?._raw) continue;
    const b = Buffer.from(v._raw, "hex"); if (b.length < 7 || b[4] !== 1) continue;
    const qty = b.readInt32LE(0), id = b.toString("utf8", 6, 6 + b[5]);
    if (qty > 1 || id === "MelvorBase:Lockpick" || /(SightingsLog|Potion[PS][0-9][A-Z])$/.test(id)) out[id] = (out[id] || 0) + Math.max(0, qty);
  }
  return out;
}

// items you get by opening another one, always the same number: item -> [{id, qty}] (a Seaweed Clump holds 100 Seaweed).
// What a chest rolls from its table is left out
const OPENS = new WeakMap();
function opensOf(O) {
  if (OPENS.has(O)) return OPENS.get(O);
  const m = new Map();
  for (const it of O.Item || []) for (const d of it.Capabilities?.["MelvorBase:Openable"]?.AlwaysDrops || []) if (d.Quantity > 0) m.set(d.Item, [...(m.get(d.Item) || []), { id: "MelvorBase:" + it.Id, qty: d.Quantity }]);
  OPENS.set(O, m); return m;
}

module.exports = { extraModels, bankItems, stockItems, opensOf, countIds, agility, ranching, plotsInOf };
