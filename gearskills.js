// Gear-driven skill models: rates come from the game's own rules and the bonuses you have now (bonusEngine).
// Nothing is fitted to lifetime stats (those are only a sanity check). Each model has rerate(extraBonuses) to value upgrades.
const { stats, statsFor, levelReq, short, price, questPick, otherReqs: others, beltUse } = require("./models");

const clamp = (x, a = 0, b = 1) => Math.max(a, Math.min(b, x));
// open when the level is met and every other lock is known met from your save or you've done the action before;
// a lock known NOT met (e.g. an Astrology node you haven't unlocked) keeps it shut even if you have done it before
const lockState = (q, BON) => {
  const ty = short(q.Type), D = q.Data || {};
  if (!BON) return null;
  if (ty === "AnyOf") { const st = D.Any.map((a) => lockState(a, BON)); return st.includes(true) ? true : st.every((x) => x === false) ? false : null; }
  if (ty === "AstrologyMajorNodeUnlocked") return BON.nodes?.has(short(D.MajorNode)) ?? null;
  if (ty === "ShopPurchase") return BON.ownedShop?.has(short(D.ShopPurchase)) ?? null;
  if (ty === "MasteryGuildRank") return BON.ranks?.has?.(short(D.Rank)) ? true : null; // ranks can lag a read behind: only trust a yes
  if (ty === "AstrologyEventStatistic" && BON.events) return (BON.events["MelvorBase:" + short(D.Event)] || 0) >= (D.Value || 1);
  if (ty === "ToolbeltItemEquipped" && BON.owns) return BON.owns(D.Component?.Entity, D.Item);
  if (ty === "Level" && BON.levelOf) return BON.levelOf(D.Component?.Entity) >= D.Level;
  if (ty === "ItemStatistic" && BON.statOf) return BON.statOf(D.Statistic, D.Item) >= (D.Value || 1); // "brew 1,000 of the potion before it"
  if (ty === "HuntingAnimalStatistic" && BON.statOf) return BON.statOf(D.Statistic, D.Animal) >= (D.Value || 1);
  if (ty === "AgilityTechniqueLevel" && BON.components) { const M = require("./mechanics"), xp = BON.components["MelvorBase:Agility"]?.Techniques?.[D.Technique]; return M.levelFrom(M.techniqueXp, typeof xp === "number" ? xp : 0, 40) >= D.Level; }
  if (ty === "AgilityCourseStatistic" && BON.components) return (stats(BON.components["MelvorBase:Agility"])[D.Statistic]?.[D.Course] || 0) >= (D.Value || 1);
  return null;
};
const unlockedFor = (r, skill, level, done, BON) => {
  const l = levelReq(r, skill);
  if (l != null && level < l) return false;
  const rest = (r.Requirements || []).filter((q) => q.Type !== "MelvorBase:Level" || short(q.Data?.Component?.Entity) !== skill);
  const st = rest.map((q) => lockState(q, BON));
  if (st.some((x) => x === false)) return false;
  return st.every((x) => x === true) || done;
};
const xpOf = (g, base) => (base + g("Experience", "FlatXPGained")) * (1 + g("Experience", "PercentXPGained"));
// A doubling gives two at once, so it doesn't make the first one come sooner. `items` counts it (the long-run average); for the
// next n of something the wait is this many times longer (n = 1: 1 + chance; many: 1). Drops needed for n: n/(1+d) + d(1-(-d)^n)/(1+d)^2
const firstN = (d, n) => (d > 0 && n >= 1 ? 1 + (d * (1 - Math.pow(-d, Math.ceil(n)))) / ((1 + d) * Math.ceil(n)) : 1);
const valueOf = (O, items) => Object.entries(items || {}).reduce((a, [i, q]) => a + q * price(O, i), 0);

// shared shell: rows from rate(r, extra) + a rerate hook + a lifetime sanity check
// opts.same: the rate doesn't depend on the level, so each recipe is worked out once per set of bonuses (opts.same = BON)
const RATES = new WeakMap();
const sameList = (a, b) => { if (a.length !== b.length) return false; for (let i = 0; i < a.length; i++) if (a[i] !== b[i]) return false; return true; };
function rateOnce(BON, skill, rate) {
  const mine = RATES.get(BON) || RATES.set(BON, new Map()).get(BON), sets = mine.get(skill) || mine.set(skill, []).get(skill);
  let cur = null;
  return (r, extra) => {
    if (!cur || !sameList(cur.ex, extra)) {
      const at = sets.findIndex((x) => sameList(x.ex, extra));
      cur = at >= 0 ? sets.splice(at, 1)[0] : { ex: extra.slice(), got: new Map() }; sets.unshift(cur); if (sets.length > 8) sets.pop();
    }
    let v = cur.got.get(r); if (!v) cur.got.set(r, v = rate(r, extra)); return v;
  };
}
function build(skill, O, recipes, rowOf, rate0, opts = {}) {
  const rate = opts.same ? rateOnce(opts.same, skill, rate0) : rate0;
  const rows = recipes.map((r) => { const s = rowOf(r); const x = rate(r, []); return { ...s, ...x, base: false }; });
  const costHr = (x) => (x.perHr / (x.successRate || 1)) * (x.inputs || []).reduce((a, i) => a + i.Quantity * price(O, i.Item), 0);
  const m = {
    skill, rows: [...rows].sort((a, b) => b.xpPerHr - a.xpPerHr), level: opts.level, needsMaterials: !!opts.needsMaterials,
    calibration: opts.calibration, note: opts.note, gearDriven: true,
    // want: only these rows (a Set of ids), when the others can't be done anyway
    rerate: (extra, want) => rows.flatMap((s, i) => { if (want && !want.has(s.id)) return []; const x = rate(recipes[i], extra); return { ...x, id: s.id, name: s.name, unlocked: s.unlocked, costHr: costHr(x), full: true }; }), // full: every number of the row, not just XP and GP
  };
  // sanity check: lifetime time at today's speed vs the time the save says you spent
  if (opts.timeMs && opts.countOf) {
    let t = 0;
    rows.forEach((s, i) => { const n = opts.countOf(recipes[i], s); if (n > 0 && s.msPer) t += n * s.msPer; });
    if (t > 0) m.lifetimeCheck = { predictedMs: t, actualMs: opts.timeMs, ratio: t / opts.timeMs };
  }
  return m;
}
const lifeNote = () => "";

// ---- Artisan: Smithing, Crafting, Fletching, Runecrafting, Beastcrafting ----
// interval per step = floor(B × (1 + %) + flat); steps = max(1, Steps + FlatSteps); each tick may skip one extra step
// (never the last); products roll per product: Chance, qty = max(1, trunc((Q + flat) × (1 + %))), ×2 on doubling;
// one preservation roll per item; XP once per finished item.
function skipTicks(n, p) { const E = [0, 1]; for (let k = 2; k <= n; k++) E[k] = 1 + p * E[k - 2] + (1 - p) * E[k - 1]; return E[n]; }
function artisan(O, comp, skill, level, BON) {
  const st = stats(comp), gained = st[`MelvorBase:${skill}ItemGained`] || {};
  // rune packs ask for a guild rank and no level: the rank's own skill is theirs
  const ofRank = (r) => (r.Requirements || []).some((q) => short(q.Type) === "MasteryGuildRank" && short(q.Data?.Component?.Entity) === skill) && !(r.Requirements || []).some((q) => short(q.Type) === "Level");
  const recipes = O.ArtisanRecipe.filter((r) => (levelReq(r, skill) != null || ofRank(r)) && questPick(r));
  const seen = new Set(), countMap = new Map();
  for (const r of recipes) { const p = (r.Products || [])[0]; const first = p && !seen.has(p.Item); if (p) seen.add(p.Item); countMap.set(r.Id, first ? (gained[p.Item] || 0) / p.Quantity : 0); }
  const rate = (r, extra) => {
    const p0 = (r.Products || [])[0];
    const ctx = { Category: r.Category, Subcategory: r.Subcategory, Recipe: r.Id, Item: p0?.Item };
    const g = statsFor(BON, skill, ctx, extra), A = (n) => g("ArtisanAction", n);
    const interval = Math.max(1, Math.floor(r.BaseInterval * (1 + A("PercentInterval")) + A("FlatInterval")));
    const steps = Math.max(1, Math.trunc((r.Steps || 1) + A("FlatSteps")));
    const msPer = skipTicks(steps, clamp(A("SkipStepChance"))) * interval;
    const dbl = clamp(A("DoublingChance")), pres = clamp(A("PreservationChance")), ing = A("PercentIngredientCost");
    const items = {};
    for (const x of r.Products || []) {
      const gp = statsFor(BON, skill, { ...ctx, Item: x.Item }, extra);
      const q = Math.max(1, Math.trunc((x.Quantity + gp("ArtisanAction", "FlatProductQuantity")) * (1 + gp("ArtisanAction", "PercentProductQuantity"))));
      items[x.Item] = (items[x.Item] || 0) + q * clamp(x.Chance ?? 1) * (1 + dbl);
    }
    const inputs = (r.Ingredients?.Items || []).map((i) => ({ Item: i.Item, Quantity: Math.max(1, Math.trunc(i.Quantity * (1 + ing))) * (1 - pres), keep: pres }));
    const perHr = 3600e3 / msPer;
    return { msPer, perHr, dbl, xpPerHr: perHr * xpOf(g, r.BaseExperience), items, inputs, gpPerHr: perHr * valueOf(O, items), steps, stepMs: interval };
  };
  const m = build(skill, O, recipes, (r) => ({
    id: r.Id, name: r.DisplayName, level: levelReq(r, skill) ?? 1, otherReqs: others(r, skill), unlocked: unlockedFor(r, skill, level, countMap.get(r.Id) > 0, BON),
    count: countMap.get(r.Id), baseMs: r.BaseInterval * Math.max(1, r.Steps || 1), baseXp: r.BaseExperience, inputsRaw: r.Ingredients?.Items || [],
    category: r.Category, subcategory: r.Subcategory, goalCategories: r.GoalCategories || [],
  }), rate, { level, needsMaterials: true, timeMs: st[`MelvorBase:${skill}TotalTimeSpent`], countOf: (r) => countMap.get(r.Id), same: BON });
  const b = BON.bag(skill);
  m.calibration = `from your gear: ${pc(b.SkipStepChance)} skip a step, ${pc(b.PreservationChance)} keep materials, ${pc(b.DoublingChance)} double items, ${pc(-(b.PercentInterval || 0))} faster steps, ×${(1 + (b.PercentXPGained || 0)).toFixed(2)} XP (skill-wide; some bonuses only apply to certain recipes)`;
  m.note = "Time per item is steps × step time, minus skipped steps. Materials are shown after your keep-materials chance." + lifeNote(m);
  return m;
}
const pc = (x) => Math.round((x || 0) * 100) + "%";

// ---- Cooking ----
// success = clamp((69 + max(0, level + FlatProficiency)) / (69 + max(0, Difficulty + FlatDifficulty))); failed cooks
// give nothing; ingredients are kept on a preservation roll (or, if the cook failed, on PreservationChanceOnFail).
// credit each ingredient's lifetime use to the lowest-level recipe that uses it first (several recipes share fish/meat)
function firstUseCounts(recipes, skill, spent) {
  const seen = new Set(), out = new Map();
  for (const r of [...recipes].sort((a, b) => (levelReq(a, skill) || 0) - (levelReq(b, skill) || 0))) {
    const ing = r.Ingredients?.Items?.[0];
    out.set(r.Id, ing && !seen.has(ing.Item) ? (spent[ing.Item] || 0) / ing.Quantity : 0);
    if (ing) seen.add(ing.Item);
  }
  return out;
}
function cooking(O, comp, level, BON) {
  const st = stats(comp), spent = st["MelvorBase:CookingItemSpent"] || {};
  const recipesC = O.CookingRecipe.filter(questPick);
  const counts = firstUseCounts(recipesC, "Cooking", spent);
  const countOf = (r) => counts.get(r.Id) || 0;
  const rate = (r, extra) => {
    const p0 = (r.Products || [])[0];
    const g = statsFor(BON, "Cooking", { Category: r.Category, Subcategory: r.Subcategory, Recipe: r.Id, Item: p0?.Item }, extra), C = (n) => g("CookingAction", n);
    const msPer = Math.max(1, Math.floor(r.BaseInterval * (1 + C("PercentInterval")) + C("FlatInterval")));
    const prof = Math.max(0, level + C("FlatProficiency")), diff = Math.max(0, (r.Difficulty || 0) + C("FlatDifficulty"));
    const s = clamp((69 + prof) / (69 + diff));
    const pres = clamp(C("PreservationChance")), presFail = clamp(C("PreservationChanceOnFail")), dbl = clamp(C("DoublingChance"));
    const used = (1 - pres) * (s + (1 - s) * (1 - presFail));
    const items = {};
    for (const x of r.Products || []) {
      const gp = statsFor(BON, "Cooking", { Category: r.Category, Recipe: r.Id, Item: x.Item }, extra);
      items[x.Item] = Math.trunc(Math.max(1, (x.Quantity + gp("CookingAction", "FlatProductQuantity")) * (1 + gp("CookingAction", "PercentProductQuantity")))) * (1 + dbl);
    }
    const ing = C("PercentIngredientCost");
    const inputs = (r.Ingredients?.Items || []).map((i) => ({ Item: i.Item, Quantity: Math.max(1, Math.trunc(i.Quantity * (1 + ing))) * used, keep: 1 - used }));
    const perHr = (3600e3 / msPer) * s; // successful cooks per hour
    return { msPer, perHr, successRate: s, xpPerHr: perHr * xpOf(g, r.BaseExperience), items, inputs, gpPerHr: perHr * valueOf(O, items) };
  };
  const m = build("Cooking", O, recipesC, (r) => ({
    id: r.Id, name: r.DisplayName, level: levelReq(r, "Cooking"), otherReqs: others(r, "Cooking"), unlocked: unlockedFor(r, "Cooking", level, countOf(r) > 0, BON),
    count: countOf(r), baseMs: r.BaseInterval, baseXp: r.BaseExperience, inputsRaw: r.Ingredients?.Items || [], category: r.Category, subcategory: r.Subcategory,
  }), rate, { level, needsMaterials: true, timeMs: st["MelvorBase:CookingTotalTimeSpent"], countOf });
  const att = st["MelvorBase:CookingRecipesAttempted"] || 0, ok = st["MelvorBase:CookingRecipesCooked"] || 0;
  const b = BON.bag("Cooking");
  m.calibration = `from your Cooking level ${level} and gear: +${b.FlatProficiency || 0} proficiency, ${pc(b.PreservationChance)} keep ingredients, ${pc(b.DoublingChance)} double food, ×${(1 + (b.PercentXPGained || 0)).toFixed(2)} XP`;
  m.note = "Burn chance comes from your level and proficiency against each recipe. A burnt cook gives no food and no XP." + lifeNote(m);
  return m;
}

// ---- Herblore ----
// a brew = Preparing, Heating, Stirring, then 10 Bottling ticks; each phase floor(B × (1 + %) + flat) with its own
// stats; inputs, preservation, products and XP are per bottle.
function herblore(O, comp, level, BON) {
  const st = stats(comp), gained = st["MelvorBase:HerbloreItemGained"] || {};
  const countOf = (r) => { const p = (r.Products || [])[0]; return p ? (gained[p.Item] || 0) / p.Quantity : 0; };
  const rate = (r, extra) => {
    const p0 = (r.Products || [])[0];
    const ctx = { Category: r.Category, Subcategory: r.Subcategory, Recipe: r.Id, Item: p0?.Item };
    const g = statsFor(BON, "Herblore", ctx, extra), H = (n) => g("HerbloreAction", n);
    const ph = (base, nm) => Math.max(0, Math.floor((base || 0) * (1 + H("Percent" + nm + "Interval")) + H("Flat" + nm + "Interval")));
    const msPer = (ph(r.BasePreparingInterval, "Preparing") + ph(r.BaseHeatingInterval, "Heating") + ph(r.BaseStirringInterval, "Stirring")) / 10 + ph(r.BaseBottlingInterval, "Bottling");
    const dbl = clamp(H("DoublingChance")), pres = clamp(H("PreservationChance")), ing = H("PercentIngredientCost");
    const items = {};
    for (const x of r.Products || []) items[x.Item] = Math.max(1, Math.trunc((x.Quantity + H("FlatProductQuantity")) * (1 + H("PercentProductQuantity")))) * (1 + dbl);
    const inputs = (r.Ingredients?.Items || []).map((i) => ({ Item: i.Item, Quantity: Math.max(1, Math.trunc(i.Quantity * (1 + ing))) * (1 - pres), keep: pres }));
    const perHr = 3600e3 / Math.max(1, msPer); // bottles per hour
    return { msPer, perHr, xpPerHr: perHr * xpOf(g, r.BaseExperience), items, inputs, gpPerHr: perHr * valueOf(O, items) };
  };
  const m = build("Herblore", O, O.HerbloreRecipe.filter(questPick), (r) => ({
    id: r.Id, name: r.DisplayName, level: levelReq(r, "Herblore"), otherReqs: others(r, "Herblore"), unlocked: unlockedFor(r, "Herblore", level, countOf(r) > 0, BON),
    count: countOf(r), baseXp: r.BaseExperience, inputsRaw: r.Ingredients?.Items || [], potionGroup: r.PotionGroup, potency: r.Potency, category: r.Category,
  }), rate, { level, needsMaterials: true, same: BON });
  const b = BON.bag("Herblore");
  m.calibration = `from your gear: ${pc(b.PreservationChance)} keep ingredients, ${pc(b.DoublingChance)} double potions, ×${(1 + (b.PercentXPGained || 0)).toFixed(2)} XP (catalysts and upgrades may only apply to some potion types)`;
  m.note = "Each brew is prepare, heat and stir once, then bottle 10 times; time, ingredients and XP here are per bottle.";
  return m;
}

// ---- Firemaking ----
// what burning one log (or core) gives in prayer points: FiremakingActionStats.ModifyCurrencyReward = max(1, (long)(quantity x
// (1 + PercentCurrencyReward) + FlatCurrencyReward)), doubled on a doubling (AddRecipeRewards). A preserved one is burned again.
function burnPoints(O, BON) {
  const out = new Map();
  for (const r of O.FiremakingRecipe || []) {
    const q = r.CurrencyReward, ing = r.Ingredients?.Items || [];
    if (short(q?.Currency) !== "PrayerPoints" || ing.length !== 1 || !questPick(r)) continue;
    const ctx = { Category: r.Category, Subcategory: r.Subcategory, Recipe: r.Id }, g = statsFor(BON, "Firemaking", ctx), F = (n) => g("FiremakingAction", n), c = statsFor(BON, "Firemaking", { ...ctx, Currency: q.Currency });
    const ms = Math.max(1, Math.floor((r.BaseInterval + F("FlatInterval")) * (1 + F("PercentInterval")))), again = 1 / Math.max(0.05, 1 - clamp(F("PreservationChance")));
    const pts = Math.max(1, Math.floor(q.Quantity * (1 + c("FiremakingAction", "PercentCurrencyReward")) + c("FiremakingAction", "FlatCurrencyReward"))) * (1 + clamp(F("DoublingChance")));
    const needs = Object.fromEntries((r.Requirements || []).filter((x) => short(x.Type) === "Level").map((x) => [short(x.Data.Component.Entity), x.Data.Level]));
    out.set(short(ing[0].Item), { id: ing[0].Item, name: r.DisplayName, pts: (pts * again) / ing[0].Quantity, h: ((ms / 3600e3) * again) / ing[0].Quantity, needs, other: (r.Requirements || []).some((x) => short(x.Type) !== "Level" && lockState(x, BON) !== true) });
  }
  return out;
}
// interval floor((B + flat) × (1 + %)); ash/charcoal each roll clamp(Chance + flat + Chance × increased) for
// Quantity + flat, ×2 on doubling; one preservation roll per log; XP per log.
function firemaking(O, comp, level, BON) {
  const st = stats(comp), spent = st["MelvorBase:FiremakingItemSpent"] || {};
  const recipesF = O.FiremakingRecipe.filter(questPick);
  const counts = firstUseCounts(recipesF, "Firemaking", spent);
  const countOf = (r) => counts.get(r.Id) || 0;
  const rate = (r, extra) => {
    const ctx = { Category: r.Category, Subcategory: r.Subcategory, Recipe: r.Id };
    const g = statsFor(BON, "Firemaking", ctx, extra), F = (n) => g("FiremakingAction", n);
    const msPer = Math.max(1, Math.floor((r.BaseInterval + F("FlatInterval")) * (1 + F("PercentInterval"))));
    const dbl = clamp(F("DoublingChance")), pres = clamp(F("PreservationChance")), ing = F("PercentIngredientCost");
    const items = {};
    for (const x of r.Products || []) {
      const gp = statsFor(BON, "Firemaking", { ...ctx, Item: x.Item }, extra), P = (n) => gp("FiremakingAction", n);
      const c = clamp((x.Chance ?? 1) + P("FlatProductChance") + (x.Chance ?? 1) * P("IncreasedProductChance"));
      items[x.Item] = (items[x.Item] || 0) + c * (x.Quantity + Math.trunc(P("FlatProductQuantity"))) * (1 + dbl);
    }
    const inputs = (r.Ingredients?.Items || []).map((i) => ({ Item: i.Item, Quantity: Math.max(1, Math.trunc(i.Quantity * (1 + ing))) * (1 - pres), keep: pres }));
    const perHr = 3600e3 / msPer;
    return { msPer, perHr, xpPerHr: perHr * xpOf(g, r.BaseExperience), items, inputs, gpPerHr: perHr * valueOf(O, items) };
  };
  const m = build("Firemaking", O, recipesF, (r) => ({
    id: r.Id, name: r.DisplayName, level: levelReq(r, "Firemaking"), otherReqs: others(r, "Firemaking"), unlocked: unlockedFor(r, "Firemaking", level, countOf(r) > 0, BON),
    count: countOf(r), baseMs: r.BaseInterval, baseXp: r.BaseExperience, inputsRaw: r.Ingredients?.Items || [],
  }), rate, { level, needsMaterials: true, timeMs: st["MelvorBase:FiremakingTotalTimeSpent"], countOf, same: BON });
  const b = BON.bag("Firemaking");
  m.calibration = `from your gear: ${pc(-(b.PercentInterval || 0))} faster burns, ${pc(b.PreservationChance)} keep logs, ${pc(b.DoublingChance)} double ash/charcoal, ×${(1 + (b.PercentXPGained || 0)).toFixed(2)} XP`;
  m.note = lifeNote(m).trim(); // bonfires: not in the game yet (the shop only shows them at Firemaking 121)
  return m;
}

// ---- Woodcutting ----
// hit every floor((B + flat) × (1 + %)) ms; tree HP = ceil((BaseMaxHealth + flat) × (1 + %)); a hit does 1 damage, or
// kills on an instant-cut roll, or 3 + trunc(10% of max HP) on a weak spot; double damage doubles it; at HP 1 it's
// always 1. Logs = Quantity + flat, ×2 on doubling. XP per cut. Bird nests etc. roll every hit, seeds every cut.
// per tree: hits, damage dealt as the guild counts it (the full hit, even past the tree's last HP) and instant-cut rolls
// (one on every hit while the tree has more than 1 HP)
function perCut(maxHp, pi, pw, pd, weak) {
  const H = new Array(maxHp + 1).fill(0), D = new Array(maxHp + 1).fill(0);
  const at = (X, h) => (h <= 0 ? 0 : X[h]);
  H[1] = D[1] = 1;
  for (let h = 2; h <= maxHp; h++) {
    const next = (X) => pw * (pd * at(X, h - 2 * weak) + (1 - pd) * at(X, h - weak)) + (1 - pw) * (pd * at(X, h - 2) + (1 - pd) * at(X, h - 1));
    H[h] = 1 + (1 - pi) * next(H);
    D[h] = pi * h + (1 - pi) * ((1 + pd) * (pw * weak + (1 - pw)) + next(D));
  }
  // the last hit on a tree at 1 HP is the only one without a roll: how often a tree gets there
  const L = new Array(maxHp + 1).fill(0); L[1] = 1;
  for (let h = 2; h <= maxHp; h++) L[h] = (1 - pi) * (pw * (pd * at(L, h - 2 * weak) + (1 - pd) * at(L, h - weak)) + (1 - pw) * (pd * at(L, h - 2) + (1 - pd) * at(L, h - 1)));
  return { hits: H[maxHp], damage: D[maxHp], rolls: H[maxHp] - L[maxHp] };
}
function woodcutting(O, comp, level, BON) {
  const st = stats(comp), gained = st["MelvorBase:WoodcuttingItemGained"] || {};
  const trees = O.WoodcuttingRecipe.filter(questPick);
  const rate = (r, extra) => {
    const ctx = { Category: r.Category, Subcategory: r.Subcategory, Recipe: r.Id, Item: r.Product?.Item };
    const g = statsFor(BON, "Woodcutting", ctx, extra), W = (n) => g("WoodcuttingAction", n);
    const hitMs = Math.max(1, Math.floor((r.BaseInterval + W("FlatInterval")) * (1 + W("PercentInterval"))));
    const maxHp = Math.max(1, Math.ceil((r.BaseMaxHealth + W("FlatMaxHealth")) * (1 + W("PercentMaxHealth"))));
    const weak = 3 + Math.trunc(0.1 * maxHp);
    const { hits, damage, rolls } = perCut(maxHp, clamp(W("InstantCutChance")), clamp(W("WeakSpotChance")), clamp(W("DoubleDamageChance")), weak);
    const dbl = clamp(W("DoublingChance"));
    const logs = (r.Product.Quantity + Math.trunc(W("FlatProductQuantity"))) * (1 + dbl);
    const items = { [r.Product.Item]: logs };
    for (const x of r.RandomProductsPerHit || []) { const gi = statsFor(BON, "Woodcutting", { ...ctx, Item: x.Item }, extra), I = (n) => gi("WoodcuttingAction", n); items[x.Item] = (items[x.Item] || 0) + hits * clamp((x.Chance + I("FlatOnHitItemChance")) * (1 + I("PercentOnHitItemChance"))) * (x.Quantity + Math.trunc(I("FlatOnHitItemQuantity"))) * (1 + dbl); }
    for (const x of r.RandomProductsPerCut || []) { const gi = statsFor(BON, "Woodcutting", { ...ctx, Item: x.Item }, extra), I = (n) => gi("WoodcuttingAction", n); items[x.Item] = (items[x.Item] || 0) + clamp((x.Chance + I("FlatOnCutItemChance")) * (1 + I("PercentOnCutItemChance"))) * (x.Quantity + Math.trunc(I("FlatOnCutItemQuantity"))) * (1 + dbl); }
    const cutsHr = 3600e3 / (hits * hitMs);
    // perHr = logs/hr; items are per log
    const perLog = Object.fromEntries(Object.entries(items).map(([k, v]) => [k, v / logs]));
    return { msPer: hits * hitMs / logs, hitMs, hits, maxHp, damageHr: cutsHr * damage, instantRollsHr: cutsHr * rolls, perHr: cutsHr * logs, perEvent: logs, // one tree cut gives this many logs
       xpPerHr: cutsHr * xpOf(g, r.BaseExperience), items: perLog, gpPerHr: cutsHr * valueOf(O, items) };
  };
  const m = build("Woodcutting", O, trees, (r) => {
    const req = levelReq(r, "Woodcutting"), done = gained[r.Product.Item] || 0;
    return { id: r.Id, name: r.DisplayName, level: req, otherReqs: others(r, "Woodcutting"), unlocked: unlockedFor(r, "Woodcutting", level, done > 0, BON), lifetime: done, product: short(r.Product.Item), perHrLabel: "Logs/hr" };
  }, rate, { level, timeMs: st["MelvorBase:WoodcuttingTotalTimeSpent"], countOf: (r) => gained[r.Product.Item] || 0 });
  for (const r of m.rows) r.extra = r.hits.toFixed(1);
  const b = BON.bag("Woodcutting");
  Object.assign(m, {
    title: "Woodcutting: best trees for you", unit: "Tree", lifetimeLabel: "Logs gained", extraLabel: "Hits per tree",
    calibration: `from your gear: ${pc(b.DoubleDamageChance)} double damage, ${pc(b.InstantCutChance)} instant cut, ${pc(b.WeakSpotChance)} weak spot, ${pc(b.DoublingChance)} double logs, ${pc(-(b.PercentInterval || 0))} faster hits, ×${(1 + (b.PercentXPGained || 0)).toFixed(2)} XP`,
    note: "Each hit does 1 damage to the tree unless a double damage, weak spot or instant cut roll lands." + lifeNote(m),
  });
  return m;
}

// ---- Fishing ----
// wait uniform between min and max (each floor((B + flat) × (1 + %))); fish with p = clamp((FishChance + flat) × (1 +
// increased)), junk otherwise unless the junk-reroll chance turns it into a fish; fish qty Min..Max ×2 on doubling;
// one special item per action at most (rarest first), XP on every action.
function fishing(O, comp, level, BON) {
  const st = stats(comp), gained = st["MelvorBase:FishingItemGained"] || {};
  const spots = O.FishingRecipe.filter(questPick);
  const places = new Map((O.FishingLocation || []).map((l) => [l.Id, l]));
  const rate = (s, extra) => {
    const ctx = { Location: s.Location, Subcategory: s.Subcategory, Recipe: s.Id };
    const g = statsFor(BON, "Fishing", ctx, extra), F = (n) => g("FishingAction", n);
    const mn = Math.floor((s.BaseMinInterval + F("FlatMinInterval")) * (1 + F("PercentMinInterval")));
    const mx = Math.max(mn, Math.floor((s.BaseMaxInterval + F("FlatMaxInterval")) * (1 + F("PercentMaxInterval"))));
    const msPer = Math.max(1, (mn + mx) / 2);
    const p = clamp((s.FishChance + F("FlatFishChance")) * (1 + F("IncreasedFishChance")));
    const fishP = p + (1 - p) * clamp(F("JunkRerollChance"));
    const dbl = clamp(F("DoublingChance"));
    const w = (s.RandomProducts || []).reduce((a, x) => a + (x.Weight || 1), 0) || 1;
    const items = {};
    for (const x of s.RandomProducts || []) items[x.Item] = (items[x.Item] || 0) + fishP * ((x.Weight || 1) / w) * (((x.MinQuantity ?? 1) + (x.MaxQuantity ?? 1)) / 2) * (1 + dbl);
    const fishPerAct = Object.values(items).reduce((a, b) => a + b, 0);
    // your priority fish gets a roll of its own before the normal catch (FishingActionComponent.RollForPriorityProduct,
    // from the Skilled Angler rank): how many times as fast each fish comes when it's the one you pick
    const prio = {};
    for (const x of s.RandomProducts || []) { const c = p * ((x.Weight || 1) / w), one = (((x.MinQuantity ?? 1) + (x.MaxQuantity ?? 1)) / 2) * (1 + dbl); if (items[x.Item] > 0) prio[x.Item] = (c * one + (1 - c) * items[x.Item]) / items[x.Item]; }
    const prioReqs = places.get(short(s.Location))?.PriorityRequirements || [], prioOk = prioReqs.every((q) => lockState(q, BON) === true);
    const prioRank = short(prioReqs.find((q) => short(q.Type) === "MasteryGuildRank")?.Data?.Rank) || null;
    // specials: rarest first, first success wins; a second-special roll repeats it once
    const sp = (s.SpecialProducts || []).map((x) => {
      const gi = statsFor(BON, "Fishing", { ...ctx, Item: x.Item }, extra), I = (n) => gi("FishingAction", n);
      return { item: x.Item, c: clamp(x.Chance + I("FlatSpecialProductChance") + x.Chance * I("IncreasedSpecialProductChance")), q: x.Quantity + Math.trunc(I("FlatSpecialProductQuantity")) };
    }).sort((a, b) => a.c - b.c);
    let none = 1; const once = {};
    for (const x of sp) { once[x.item] = (once[x.item] || 0) + none * x.c * x.q * (1 + dbl); none *= 1 - x.c; }
    const again = 1 + (1 - none) * clamp(F("SecondSpecialItemChance"));
    for (const [k, v] of Object.entries(once)) items[k] = (items[k] || 0) + v * again;
    const junkToGp = F("JunkToGP");
    const actHr = 3600e3 / msPer;
    const perHr = actHr * Math.max(1e-9, fishPerAct); // fish per hour; items are per fish
    const perFish = Object.fromEntries(Object.entries(items).map(([k, v]) => [k, v / Math.max(1e-9, fishPerAct)]));
    // the bait you have on: one per cast, less what's saved (FishingBaitComponent.ConsumeSelectedBait)
    const baitHr = BON.bait ? actHr * (1 - clamp(BON.chance("FishingBait", "PreservationChance", { skill: "Fishing" }))) : 0;
    const junkGp = junkToGp > 0 && s.JunkItem ? actHr * (1 - fishP) * (1 + dbl) * price(O, s.JunkItem) * junkToGp : 0;
    return { msPer, actHr, perEvent: fishPerAct / Math.max(1e-9, fishP), fishChance: fishP, // perEvent: fish per catch
       prio, prioOk, prioRank, minMs: mn, maxMs: mx, perHr, xpPerHr: actHr * xpOf(g, s.BaseExperience), items: perFish, gpPerHr: actHr * valueOf(O, items) + junkGp - (baitHr ? baitHr * price(O, BON.bait.item) : 0) };
  };
  const m = build("Fishing", O, spots, (s) => {
    const done = (s.RandomProducts || []).reduce((a, x) => a + (gained[x.Item] || 0), 0);
    return { id: s.Id, name: s.DisplayName, level: levelReq(s, "Fishing"), otherReqs: others(s, "Fishing"), unlocked: unlockedFor(s, "Fishing", level, done > 0, BON), lifetime: done, location: s.Location, subcategory: s.Subcategory,
      extra: (s.RandomProducts || []).map((p) => { const it = (O.Item || []).find((x) => "MelvorBase:" + x.Id === p.Item); const n = it ? it.DisplayName?.Singular || it.DisplayName : short(p.Item).replace(/([a-z])([A-Z])/g, "$1 $2"); return String(n).replace(/^Raw /, ""); }).join(", "), perHrLabel: "Fish/hr" }; // the game's names ("Manta Ray")
  }, rate, { level });
  const b = BON.bag("Fishing");
  Object.assign(m, {
    title: "Fishing: best spots for you", unit: "Spot", lifetimeLabel: "Fish caught", lifetimeTip: "A species is counted at every spot that has it", extraLabel: "Fish",
    calibration: `from your gear: ${b.FlatMaxInterval ? (b.FlatMaxInterval / 1000).toFixed(1) + "s max wait, " : ""}${pc(b.FlatFishChance)} fish chance, ${pc(b.DoublingChance)} double fish, ${pc(b.IncreasedSpecialProductChance)} special chance, ×${(1 + (b.PercentXPGained || 0)).toFixed(2)} XP (some nets and rods only work at certain spots)`,
    note: "Each cast waits a random time, then catches a fish or junk, with XP either way. Special items are counted in GP/hr.",
  });
  if (BON.bait) { const it = O.Item.find((x) => x.Id === short(BON.bait.item)); m.note += ` Your ${it?.DisplayName?.Singular || short(BON.bait.item)} is counted here while it lasts (${Math.floor(BON.bait.left).toLocaleString("en-GB")} left, one per cast); the plan leaves bait out.`; }
  // lifetime check: average wait per catch vs today's
  const tm = st["MelvorBase:FishingTotalTimeSpent"], catches = st["MelvorBase:FishingTotalCatches"];
  if (tm && catches) m.note += ` Your lifetime average was ${(tm / catches / 1000).toFixed(1)}s per cast.`;
  return m;
}

// ---- Astrology ----
// one study every floor((B + flat) × (1 + %)) ms; XP per study; events give items, never XP.
function astrology(O, comp, level, BON) {
  const st = stats(comp), studied = st["MelvorBase:AstrologyTimesConstellationStudied"] || {};
  const { collectBonuses } = require("./mechanics");
  // every minor node you unlock gives its constellation PerMinorNodeBonuses again (ActiveAstrologyConstellation.AddMinorNodeUnlockBonus: +2% knowledge each)
  const perMinor = new Map(O.AstrologyConstellation.map((c) => [c.Id, collectBonuses(c.PerMinorNodeBonuses)]));
  const rate = (c, extra) => {
    const nodes = BON.astro[c.Id]?.minors.length || 0, mine = perMinor.get(c.Id).map((b) => ({ ...b, value: b.value * nodes }));
    const ctx = { Recipe: c.Id, Category: c.Category, Constellation: c.Id };
    const g = statsFor(BON, "Astrology", ctx, [...mine, ...extra]), A = (n) => g("AstrologyAction", n);
    const msPer = Math.max(1, Math.floor((c.BaseInterval + A("FlatInterval")) * (1 + A("PercentInterval"))));
    const perHr = 3600e3 / msPer, baseK = perHr * Math.max(0, (c.BaseKnowledge || 0) + A("FlatKnowledge"));
    // knowledgeHr: now; nodeKnowledgeHr: what one more minor node adds to it
    return { msPer, perHr, xpPerHr: perHr * xpOf(g, c.BaseExperience), items: {}, gpPerHr: 0, knowledgeHr: baseK * Math.max(0, 1 + A("PercentKnowledge")),
      nodeKnowledgeHr: baseK * perMinor.get(c.Id).filter((b) => b.name === "PercentKnowledge").reduce((a, b) => a + b.value, 0) };
  };
  const m = build("Astrology", O, O.AstrologyConstellation, (c) => {
    const done = studied["MelvorBase:" + c.Id] || 0;
    return { id: c.Id, name: c.DisplayName, level: levelReq(c, "Astrology"), otherReqs: others(c, "Astrology"), unlocked: unlockedFor(c, "Astrology", level, done > 0, BON), lifetime: done, perHrLabel: "Studies/hr" };
  }, rate, { level, timeMs: st["MelvorBase:AstrologyTotalTimeSpent"], countOf: (c) => studied["MelvorBase:" + c.Id] || 0 });
  const b = BON.bag("Astrology");
  Object.assign(m, {
    title: "Astrology: best constellations for you", unit: "Constellation", lifetimeLabel: "Times studied",
    calibration: `from your gear: ${pc(-(b.PercentInterval || 0))} faster studies, ×${(1 + (b.PercentXPGained || 0)).toFixed(2)} XP`,
    note: "Higher constellations also unlock their own star nodes and events; events give items, not XP." + lifeNote(m),
  });
  return m;
}

module.exports = { burnPoints, firstN, artisan, cooking, herblore, firemaking, woodcutting, fishing, astrology, build, xpOf, clamp, others, unlockedFor, valueOf, skipTicks };

// ---- Thieving ----
// attempt every floor((B + flat) × (1 + %)); success = min(1, (100 + stealth) / (100 + perception)) with
// stealth = floor((level + flat) × (1 + %)), perception = floor((Perception + flat) × (1 + %)); a fail stuns you for
// floor((2000 + flat) × (1 + %)) unless avoided; each success rolls gold, common and rare loot and advances a stage
// (2 on a skip-stage roll); XP and the completion table only when all stages are done.
// The food a Thieving plan eats: the fish that gives the most healing for its hours (your selected one unless another is a quarter
// better), and every sushi you can cook by then, for its stealth. `h` = hours to catch and cook one at today's rates, only used to
// choose: the plan times the real thing. Food grown in plots is left out.
const FOODS = new WeakMap();
function thievingFoods(O, BON, components) {
  const M = require("./mechanics"), D = require("./danger"), lv = (s) => M.skillLevel(components?.["MelvorBase:" + s]?.Experience || 0), cook = lv("Cooking"), fish = lv("Fishing"), raw = components?.["MelvorBase:Thieving"]?.Food?._raw, key = [cook, fish, raw].join("|");
  const had = FOODS.get(BON); if (had?.key === key) return had.out;
  const item = new Map((O.Item || []).map((x) => ["MelvorBase:" + x.Id, x])), plots = new Set([...(O.FarmingRecipe || []), ...(O.RanchingAnimal || []), ...(O.RanchingAnimalVariant || [])].flatMap((r) => [r.Product, ...(r.Products || [])].map((p) => p?.Item)));
  const eff = Math.max(0.01, 1 + D.autoEatEff(O, BON)), b = raw ? Buffer.from(raw, "hex") : null, sel = b && b[0] === 1 ? b.toString("latin1", 2, 2 + b[1]) : null;
  const of = (id, h) => { const it = item.get(id), F = it?.Capabilities?.["MelvorBase:Food"]; return F?.BaseHealing > 0 ? { id, name: it.DisplayName?.Singular || it.DisplayName, heal: Math.max(1, Math.trunc(F.BaseHealing * eff)), h, add: {}, bonus: false } : null; };
  const rowsOf = (m) => m.rows.filter((r) => r.unlocked && r.perHr > 0), raws = new Map(), cooks = new Map();
  for (const r of rowsOf(fishing(O, components["MelvorBase:Fishing"], fish, BON))) for (const [i, q] of Object.entries(r.items || {})) if (q > 0) raws.set(i, Math.min(raws.get(i) ?? Infinity, 1 / (r.perHr * q)));
  for (const [i, L] of require("./skills2").opensOf(O)) for (const c of L) if (raws.has(c.id)) raws.set(i, Math.min(raws.get(i) ?? Infinity, raws.get(c.id) / c.qty)); // Seaweed: from the clumps you fish up
  for (const r of rowsOf(cooking(O, components["MelvorBase:Cooking"], cook, BON))) cooks.set(r.id, r);
  const makes = new Map((O.CookingRecipe || []).filter(questPick).map((r) => [r.Products?.[0]?.Item, r]));
  // hours for one: cooking it, what it's made of (grain for the base comes from plots and chests: not your time)
  const hoursOf = (id, d = 0) => { if (raws.has(id)) return raws.get(id); const c = makes.get(id), r = c && cooks.get(c.Id); if (!r || !(r.items?.[id] > 0) || d > 3) return 0; const per = r.perHr * r.items[id], att = r.perHr / (r.successRate || 1); return 1 / per + (r.inputs || []).reduce((a, i) => a + (att * i.Quantity / per) * hoursOf(i.Item, d + 1), 0); };
  const out = []; let plain = null, mine = null;
  for (const r of O.CookingRecipe || []) {
    const id = r.Products?.[0]?.Item, F = item.get(id)?.Capabilities?.["MelvorBase:Food"], ing = (r.Ingredients?.Items || []).map((i) => i.Item);
    if (!F || !cooks.has(r.Id) || ing.some((i) => plots.has(i))) continue;
    if (!F.Bonuses) { const x = ing.length === 1 && raws.has(ing[0]) ? of(id, hoursOf(id)) : null; if (x && id === sel) mine = x; if (x && (!plain || x.h / x.heal < plain.h / plain.heal)) plain = x; continue; }
    if (F.Bonuses.Component?.Entity !== "MelvorBase:Thieving") continue;
    const x = of(id, hoursOf(id)); if (!x) continue;
    for (const y of M.collectBonuses(F.Bonuses.Modifiers)) if (short(y.type) === "ThievingAction" && !y.condition) x.add[y.name] = (x.add[y.name] || 0) + y.value;
    if (Object.keys(x.add).length) { x.bonus = true; out.push(x); }
  }
  if (mine && mine.h / mine.heal <= 1.25 * (plain.h / plain.heal)) plain = mine;
  out.sort((a, b) => a.h - b.h); // the easiest sushi wins when a better one adds nothing
  if (plain) out.unshift(plain);
  FOODS.set(BON, { key, out }); return out;
}
function thieving(O, comp, level, BON, components) {
  const M = require("./mechanics");
  const st = stats(comp), succ = st["MelvorBase:ThievingSuccessfulAction"] || {}, fail = st["MelvorBase:ThievingFailedAction"] || {};
  const lvlOf = (ent) => BON.skillLevel(components?.[ent]?.Experience || 0);
  let xShop = new Set(); // shop purchases a "what if I bought it" re-run treats as owned
  const reqOk = (reqs) => (reqs || []).every((q) => { const t = short(q.Type), D = q.Data || {};
    if (t === "ShopPurchase") return BON.ownedShop.has(short(D.ShopPurchase)) || xShop.has(short(D.ShopPurchase));
    if (t === "Level") return lvlOf(D.Component?.Entity) >= D.Level;
    // a heist's silver key counts once found; a route adds the ones it expects to have found by then (routes.js, _found)
    if (t === "ItemStatistic" && short(D.Statistic) === "BankItemFound" && (comp._found?.[D.Item] || 0) >= (D.Value || 1) - 1e-6) return true;
    return lockState(q, BON) === true; }); // an item found, a technique level, animals trapped...
  const strip = (list) => list.map((b) => ({ ...b, ctx: { Component: b.ctx?.Component } }));
  const locs = Object.fromEntries((O.ThievingLocation || []).map((l) => [l.Id, l]));
  const dist = Object.fromEntries((O.ThievingDistraction || []).map((d) => [d.Id, d]));
  const heist = Object.fromEntries((O.ThievingHeistBonus || []).map((h) => [h.Id, h]));
  const localBonuses = (r) => {
    const out = [];
    for (const id of locs[short(r.Category)]?.AvailableDistractions || []) { const d = dist[short(id)]; if (d && reqOk(d.Requirements)) out.push(...strip(M.collectBonuses(d.Bonuses))); }
    for (const id of r.HeistBonuses || []) { const h = heist[short(id)]; if (h && reqOk(h.Requirements)) out.push(...strip(M.collectBonuses(h.Bonuses))); }
    return out;
  };
  // what takes stages off a heist: an Agility level, two techniques, and its own silver key (one of its common finds)
  const itemById = (id) => (O.Item || []).find((x) => "MelvorBase:" + x.Id === id)?.DisplayName, HEISTS = new Map();
  const heistOf = (r) => {
    if (!r.HeistBonuses?.length) return null;
    if (!HEISTS.has(r)) HEISTS.set(r, { stages: r.Stages, helpers: r.HeistBonuses.map((id) => heist[short(id)]).filter(Boolean).map((h) => ({
      less: -M.collectBonuses(h.Bonuses).reduce((a, b) => a + (b.name === "FlatStages" ? b.value : 0), 0), on: reqOk(h.Requirements),
      needs: (h.Requirements || []).map((q) => { const D = q.Data || {}, t = short(q.Type); return t === "Level" ? { skill: short(D.Component?.Entity), level: D.Level, have: lvlOf(D.Component?.Entity) }
        : t === "AgilityTechniqueLevel" ? { technique: short(D.Technique), level: D.Level, have: M.levelFrom(M.techniqueXp, +components?.["MelvorBase:Agility"]?.Techniques?.[D.Technique] || 0, 40) }
        : { item: D.Item, name: itemById(D.Item)?.Singular || itemById(D.Item) || short(D.Item) }; }) })) });
    return HEISTS.get(r);
  };
  const tableAvg = (tbl, chance, F, dbl) => {
    const w = (tbl || []).reduce((a, x) => a + (x.Weight || 1), 0) || 1, out = {};
    for (const x of tbl || []) {
      let e = 0; const lo = x.MinQuantity ?? 1, hi = x.MaxQuantity ?? lo;
      for (let q = lo; q <= hi; q++) e += Math.floor(q * (1 + F / 100)); e /= (hi - lo + 1);
      out[x.Item] = (out[x.Item] || 0) + chance * ((x.Weight || 1) / w) * e * (1 + dbl);
    }
    return out;
  };
  // a locked chest opens with its own key on your Thieving toolbelt, or with a lockpick: one for every try, won or lost
  const picks = (r) => {
    const its = (r.AccessRequirements || []).map((q) => q.Data?.Item).filter(Boolean), worn = BON.toolbelt?.Thieving;
    if (!its.length || its.some((i) => i !== "MelvorBase:Lockpick" && worn?.has(short(i)))) return undefined;
    return [beltUse(BON, "Thieving", "MelvorBase:Lockpick")];
  };
  // that key is put together from halves (ItemUpgrade): worn, the chest needs no lockpicks and is easier to open
  const keyFor = (r) => {
    const id = (r.AccessRequirements || []).map((q) => q.Data?.Item).find((i) => i && i !== "MelvorBase:Lockpick"); if (!id) return undefined;
    const up = (O.ItemUpgrade || []).find((u) => u.UpgradedItem === id), it = (O.Item || []).find((x) => "MelvorBase:" + x.Id === id);
    return { item: id, name: it?.DisplayName?.Singular || it?.DisplayName || short(id), worn: !!BON.toolbelt?.Thieving?.has(short(id)), parts: (up?.Costs?.Items || []).map((x) => x.Item), bonuses: it?.Capabilities?.["MelvorBase:Toolbelt"]?.Bonuses || null };
  };
  // a place can want clothes on your toolbelt (the Mage Tower: a wizard hat and robes): what you have in those slots comes off
  const beltOf = new Map(); for (const it of O.Item || []) { const tb = it.Capabilities?.["MelvorBase:Toolbelt"]; if (tb && /Thieving/.test(tb.FitsInSlot || "")) beltOf.set(it.Id, tb); }
  const ownClothes = (r, extra) => { const t = (r.Requirements || []).filter((q) => short(q.Type) === "ToolbeltItemEquipped").map((q) => short(beltOf.get(short(q.Data?.Item))?.FitsInSlot)); return t.length ? extra.filter((b) => !t.includes(b.slot)) : extra; }; // the gear a plan adds comes off there too
  const takenOff = (r) => {
    const worn = BON.toolbelt?.Thieving || new Set(), out = [];
    for (const q of r.Requirements || []) {
      const id = short(q.Data?.Item), slot = short(q.Type) === "ToolbeltItemEquipped" && !worn.has(id) ? beltOf.get(id)?.FitsInSlot : null; if (!slot) continue;
      for (const w of worn) if (beltOf.get(w)?.FitsInSlot === slot) out.push(...M.collectBonuses(beltOf.get(w).Bonuses).map((b) => ({ ...b, value: -b.value })));
    }
    return out;
  };
  // a plan counts the food a target makes you eat and picks the one that leaves the most XP after catching and cooking it
  const foods = BON.live ? [] : thievingFoods(O, BON, components);
  const statOf = (r, extra) => statsFor(BON, "Thieving", { Category: r.Category, Recipe: r.Id, RecipeType: r.RecipeType }, [...localBonuses(r), ...takenOff(r), ...ownClothes(r, extra)]);
  const rate = (r, extra) => {
    const g = statOf(r, extra);
    if (!foods.length) return rateWith(r, g, null, extra);
    let best = null;
    for (const f of foods) {
      const x = pace(r, g, f.bonus ? f.add : null), att = x.perHr / (x.s || 1), eaten = x.hpPerHr / f.heal, net = x.xpPerHr / (1 + eaten * f.h);
      if (!best || net > best.net * 1.01) best = { f, net, att, eaten };
    }
    best.x = rateWith(r, g, best.f.bonus ? best.f.add : null, extra);
    if (!best.f.bonus && !(best.eaten > 0)) return best.x;
    // one has to stay in your bank for its bonus, even when you never need to eat
    const perHr = Math.max(best.eaten, best.f.bonus ? 0.2 : 0);
    return { ...best.x, food: { id: best.f.id, name: best.f.name, heal: best.f.heal, perHr: best.eaten, bonus: best.f.bonus }, inputs: [...(best.x.inputs || []), { Item: best.f.id, Quantity: perHr / best.att, food: true }] };
  };
  // how fast a target goes and how much it hurts; what it gives is worked out after that (rateWith), for the food that won only
  const pace = (r, g, plus) => {
    const T = (n) => g("ThievingAction", n) + (plus?.[n] || 0);
    const I = Math.max(1, Math.floor((r.BaseInterval + T("FlatInterval")) * (1 + T("PercentInterval"))));
    const stealth = Math.max(0, Math.floor((level + T("FlatStealth")) * (1 + T("PercentStealth"))));
    const perc = Math.max(0, Math.floor(((r.Perception || 0) + T("FlatPerception")) * (1 + T("PercentPerception"))));
    const s = Math.min(1, (100 + stealth) / (100 + perc));
    const stun = Math.max(0, Math.floor((2000 + T("FlatStunInterval")) * (1 + T("PercentStunInterval"))));
    const msPer = I + (1 - s) * (1 - clamp(T("StunAvoidanceChance"))) * stun; // per attempt
    const stages = skipTicks(Math.max(1, (r.Stages || 1) + Math.trunc(T("FlatStages"))), clamp(T("SkipStageChance")));
    const attHr = 3600e3 / msPer, perHr = attHr * s; // successes per hour
    const hitsHr = attHr * (1 - s) * (1 - clamp(T("DamageAvoidanceChance"))); // each fail hits for 1 to Damage unless avoided
    return { msPer, perHr, s, stealth, perc, stages, xpPerHr: (perHr / stages) * xpOf(g, r.BaseExperience), hitsHr, hpPerHr: hitsHr * ((1 + (r.Damage || 1)) / 2) };
  };
  // what one successful steal gives: the loot and the gold (AddPickpocketRewards)
  const haul = (r, T, s, items, k = 1) => {
    const F = T("FlatFortune") + (s < 1 ? T("FlatFortuneUnderSuccess") : 0), dbl = clamp(T("DoublingChance"));
    const add = (o) => { for (const [i, q] of Object.entries(o)) items[i] = (items[i] || 0) + q * k; };
    add(tableAvg(r.CommonDropTable, clamp((r.BaseCommonLootChance || 0) * (1 + T("PercentCommonLootChance"))), F, dbl));
    add(tableAvg(r.RareDropTable, clamp((r.BaseRareLootChance || 0) * (1 + T("PercentRareLootChance"))), F, dbl));
    if (!r.CurrencyReward) return 0;
    const lo = Math.max(0, Math.floor((r.CurrencyReward.MinQuantity + T("FlatCurrencyReward")) * (1 + T("PercentCurrencyReward"))));
    const hi = Math.max(lo, Math.floor((r.CurrencyReward.MaxQuantity + T("FlatCurrencyReward")) * (1 + T("PercentCurrencyReward"))));
    return (k * clamp((r.BaseCurrencyLootChance || 0) * (1 + T("PercentCurrencyLootChance"))) * (lo + hi)) / 2;
  };
  // an Astrology node can make a success also try every other open target of its kind in the same place (ActionTimerFiredHandler):
  // each one rolls its own success, and gives its loot and gold but no XP
  const nearby = (r) => O.ThievingRecipe.filter((x) => x !== r && x.Category === r.Category && x.RecipeType === r.RecipeType && unlockedFor(x, "Thieving", level, false, BON));
  const rateWith = (r, g, plus, extra = []) => {
    const T = (n) => g("ThievingAction", n) + (plus?.[n] || 0), { msPer, perHr, s, stealth, perc, stages, xpPerHr, hitsHr, hpPerHr } = pace(r, g, plus);
    const F = T("FlatFortune") + (s < 1 ? T("FlatFortuneUnderSuccess") : 0), dbl = clamp(T("DoublingChance"));
    const items = {}, add = (o, k = 1) => { for (const [i, q] of Object.entries(o)) items[i] = (items[i] || 0) + q * k; };
    let gold = haul(r, T, s, items);
    const also = clamp(T("SameAreaPickpocketChance"));
    if (also > 0) for (const x of nearby(r)) { const gx = statOf(x, extra), sx = pace(x, gx, plus).s; gold += haul(x, (n) => gx("ThievingAction", n) + (plus?.[n] || 0), sx, items, also * sx); }
    const loot = tableAvg(r.CompletionDropTable, 1, F, dbl); add(loot, 1 / stages); // per success
    // a silver key still to find: the hours it takes on average, and what the heist takes from then on
    let hs = heistOf(r); const k = hs?.helpers.find((h) => !h.on && h.needs[0]?.item), kHr = k ? (items[k.needs[0].item] || 0) * perHr : 0;
    if (hs) hs = { ...hs, now: Math.max(1, r.Stages + Math.trunc(T("FlatStages"))) };
    if (kHr > 0) hs.key = { item: k.needs[0].item, name: k.needs[0].name, less: k.less, hours: 1 / kHr, faster: stages / skipTicks(Math.max(1, r.Stages + Math.trunc(T("FlatStages")) - k.less), clamp(T("SkipStageChance"))), loot: Object.fromEntries(Object.entries(loot).map(([i, q]) => [i, q / stages])) };
    return { msPer, perHr, dbl, food: null, inputs: picks(r), successRate: s, stealth, perception: perc, stages, xpPerHr, items, ...(hs ? { heist: hs } : {}), gold, gpPerHr: perHr * (valueOf(O, items) + gold), maxHit: r.Damage || 1, hitsHr, hpPerHr };
  };
  const m = build("Thieving", O, O.ThievingRecipe.filter(questPick), (r) => {
    const n = (succ["MelvorBase:" + r.Id] || 0) + (fail["MelvorBase:" + r.Id] || 0);
    return { id: r.Id, name: r.DisplayName, level: levelReq(r, "Thieving"), otherReqs: others(r, "Thieving"), unlocked: unlockedFor(r, "Thieving", level, (succ["MelvorBase:" + r.Id] || 0) > 0, BON),
      key: keyFor(r), count: n, location: r.Category, place: r.Category === "MelvorBase:Quests" ? "" : locs[short(r.Category)]?.DisplayName || "", targetType: r.RecipeType, lifetimeSuccess: n >= 20 ? (succ["MelvorBase:" + r.Id] || 0) / n : null };
  }, rate, { level, timeMs: st["MelvorBase:ThievingTotalTimeSpent"], countOf: (r) => (succ["MelvorBase:" + r.Id] || 0) + (fail["MelvorBase:" + r.Id] || 0) });
  m.rerateShop = (ids, extra = []) => { xShop = new Set(ids); try { return m.rerate(extra); } finally { xShop = new Set(); } };
  // the model's msPer is per attempt, so the lifetime check above compares attempts × today's time per attempt
  const chk = m.rows.filter((r) => r.lifetimeSuccess != null && r.count >= 100).sort((a, b) => b.count - a.count)[0];
  const b = BON.bag("Thieving");
  m.calibration = `stealth ${Math.max(0, Math.floor((level + (b.FlatStealth || 0)) * (1 + (b.PercentStealth || 0))))} from your level and gear; ×${(1 + (b.PercentXPGained || 0)).toFixed(2)} XP; distractions and heist bonuses you've unlocked are applied per location`;
  m.note = "Success is (100 + stealth) / (100 + the target's perception). A fail stuns you for about 2s, and XP only comes once every stage of a target is done." + lifeNote(m);
  return m;
}

// ---- Hunting ----
// survey (base 4s; the 3rd always works) → track N steps (each a random wait between the min and max track time;
// a skip-step roll can do 2) → trap (random wait; success chance; an escape stacks the trap's fail bonus and either
// re-tries the trap or adds the animal's min steps back). Products and XP are × a size roll averaging 0.9 + journal
// level/100.
const JOURNAL_CAP = 25;
// size roll m = mean of two uniforms on [0.5 + L/100, 1.3 + L/100]; amount = max(1, floor(q)), more on a rare one or a doubling
const CATCH = new Map();
function catchSize(Q, L, rare, dbl) {
  const k = Q + "|" + L + "|" + rare + "|" + dbl; if (CATCH.has(k)) return CATCH.get(k);
  let e = 0, n = 0; const lo = 0.5 + L / 100;
  for (let i = 0; i < 24; i++) for (let j = 0; j < 24; j++) { const m = ((lo + 0.8 * (i + 0.5) / 24) + (lo + 0.8 * (j + 0.5) / 24)) / 2; const q = Math.max(1, Q * m);
    e += (1 - dbl) * ((1 - rare) * Math.max(1, Math.floor(q)) + rare * Math.max(1, Math.floor(q * 2))) + dbl * ((1 - rare) * Math.max(1, Math.floor(q * 2)) + rare * Math.max(1, Math.floor(q * 4))); n++; }
  if (CATCH.size > 20000) CATCH.clear(); CATCH.set(k, [e, n]); return CATCH.get(k);
}
function hunting(O, comp, level, BON, all) {
  const M = require("./mechanics");
  // trapless hunting: some animals, once you have the Hunting and Strength levels (or Agility techniques) it asks for
  const otherLv = (sk) => M.skillLevel(all?.["MelvorBase:" + sk]?.Experience || 0);
  const techLv = Object.values(all?.["MelvorBase:Agility"]?.Techniques || {}).map((x) => M.levelFrom(M.techniqueXp, x, 40));
  const traplessOk = (a) => a.EnableTrapless && (a.TraplessRequirements || []).every((q) => {
    const ty = short(q.Type), D = q.Data || {};
    if (ty === "Level") { const sk = short(D.Component?.Entity); return (sk === "Hunting" ? level : otherLv(sk)) >= D.Level; }
    if (ty === "AgilityNumTechniquesLevel") return techLv.filter((l) => l >= D.Level).length >= D.NumTechniques;
    return false;
  });
  // the basic trap of each type, used when you haven't picked one for an animal. A route sets BON.trapPick: the trap of each
  // type that's worth its making (routes.js trapsFor), which goes before both
  const basicTrap = {}, trapsOf = {};
  for (const it of O.Item) { const tt = it.Capabilities?.["MelvorBase:HuntingTrap"]?.TrapType; if (!tt) continue; (trapsOf[tt] = trapsOf[tt] || []).push(it); if (!basicTrap[tt] || /^Basic/.test(it.Id)) basicTrap[tt] = it; }
  const st = stats(comp), trapped = st["MelvorBase:HuntingAnimalTrapped"] || {}, esc = st["MelvorBase:HuntingAnimalEscaped"] || {};
  const J = M.journal({ "MelvorBase:Hunting": comp });
  const locs = Object.fromEntries((O.HuntingLocation || []).map((l) => [l.Id, l]));
  // trap you have selected for each animal (Hunting Action blob: animal id followed by its trap item id)
  const trapOf = {};
  // each id is read by its own length byte: the number after it can look like one more letter (68 = "D")
  { const raw = Buffer.from(comp.Action?._raw || "", "hex"), text = raw.toString("latin1"), ids = [];
    for (let q = text.indexOf("MelvorBase:"); q > 0; q = text.indexOf("MelvorBase:", q + 1)) ids.push(text.slice(q + 11, q + raw[q - 1]));
    const isAnimal = new Set(O.HuntingAnimal.map((a) => a.Id));
    const trapItem = (id) => O.Item.find((x) => x.Id === id && x.Capabilities?.["MelvorBase:HuntingTrap"]);
    for (let i = 0; i < ids.length - 1; i++) { const a = ids[i]; if (isAnimal.has(a) && trapItem(ids[i + 1])) trapOf[a] = trapItem(ids[i + 1]); } }
  const journalBon = (L) => (O.HuntingJournalBonus || []).filter((b) => b.UnlockLevel <= L).flatMap((b) => M.collectBonuses(b.JournalModifierTemplate));
  const rate = (a, extra, timeOnly, withTrap) => {
    // every animal starts as discovered (HuntingAnimalJournalEntry..ctor; nothing in the game ever clears it), at journal
    // level 1, and its level stops at 25 (the entry's _levelCap; animals that aren't logged stay at 1)
    const jxp = J[a.Id] || 0, L = a.LogToJournal ? M.levelFrom(M.journalXp, jxp, JOURNAL_CAP) : 1;
    const trapless = traplessOk(a);
    const pick = trapless ? null : BON.trapPick?.[a.TrapType] || null, trap = trapless ? null : withTrap || pick || trapOf[a.Id] || basicTrap[a.TrapType] || null, tb = trap?.Capabilities?.["MelvorBase:HuntingTrap"];
    const ctx = { Location: a.Location, Recipe: a.Id, Animal: a.Id, Tool: a.Tool, TrapType: a.TrapType };
    const g = statsFor(BON, "Hunting", ctx, [...journalBon(L), ...M.collectBonuses(tb?.TrapBonuses || []), ...(trapless ? M.collectBonuses(a.TraplessBonuses || []) : []), ...extra]), H = (n) => g("HuntingAction", n);
    const rng = (bmin, bmax, nm) => { const mn = Math.floor((bmin + H("FlatMin" + nm + "Interval") + H("Flat" + nm + "Interval")) * (1 + H("PercentMin" + nm + "Interval") + H("Percent" + nm + "Interval")));
      const mx = Math.max(mn, Math.floor((bmax + H("FlatMax" + nm + "Interval") + H("Flat" + nm + "Interval")) * (1 + H("PercentMax" + nm + "Interval") + H("Percent" + nm + "Interval")))); return (mn + mx) / 2; };
    const tTrack = rng(a.BaseMinTrackInterval, a.BaseMaxTrackInterval, "Tracking"), tTrap = rng(a.BaseMinTrapInterval, a.BaseMaxTrapInterval, "Trapping");
    const survey = Math.floor(((locs[short(a.Location)]?.BaseSurveyInterval ?? 4000) + H("FlatSurveyInterval")) * (1 + H("PercentSurveyInterval")));
    const minS = Math.floor(a.BaseMinTrackingSteps + H("FlatMinTrackingSteps") + H("FlatTrackingSteps"));
    const maxS = Math.max(minS, Math.floor(a.BaseMaxTrackingSteps + H("FlatMaxTrackingSteps") + H("FlatTrackingSteps")));
    const skip = clamp(H("SkipTrackingStepChance"));
    const stepsTicks = (() => { let e = 0; for (let n = minS; n <= maxS; n++) e += skipTicks(n, skip); return e / (maxS - minS + 1); })();
    const tc = clamp(a.BaseTrackSuccessChance + H("FlatTrackingSuccessChance") + a.BaseTrackSuccessChance * H("IncreasedTrackingSuccessChance"));
    const surveys = 1 + (1 - tc) + (1 - tc) * (1 - tc);
    const q0 = clamp(a.BaseTrapSuccessChance + H("FlatTrappingSuccessChance") + a.BaseTrapSuccessChance * H("IncreasedTrappingSuccessChance"));
    const failStep = (tb?.FailBonuses || []).filter((b) => b.Stat?.Name === "FlatTrappingSuccessChance").reduce((x, b) => x + b.Value, 0);
    const re = clamp(H("TrappingReattemptChance")), back = skipTicks(minS, skip) * tTrack;
    // expected time from the trap step with k escapes so far (fail bonus stacks per escape)
    // and the expected number of trap tries per catch (each try, caught or escaped, uses up one trap, and one bait if you use it)
    let V = 0, N = 0, K = 200; for (let k = K; k >= 0; k--) { const q = clamp(q0 + k * failStep); V = k === K ? (tTrap + (1 - q) * (1 - re) * back) / Math.max(q, 1e-6) : tTrap + (1 - q) * (1 - re) * back + (1 - q) * V; N = k === K ? 1 / Math.max(q, 1e-6) : 1 + (1 - q) * N; }
    if (timeOnly) return { perHr: 3600e3 / (surveys * survey + stepsTicks * tTrack + V), tries: N, trapChance: q0 };
    const bait = a.PreferredBait ? { item: a.PreferredBait, ...rate(a, [...extra, ...M.collectBonuses(a.BaitModifierTemplate || [])], true, withTrap) } : null; // the same hunt with its bait on
    const keep = clamp(H("PreservationChance"));
    // journal XP: one amount per catch, one per tracking action, including the tracking after each escape (ActiveHuntingAnimal.ProgressTracking / Trap; no bonuses apply)
    const journalPerCatch = a.LogToJournal ? (a.BaseJournalTrappingExperience || 0) + (a.BaseJournalTrackingExperience || 0) * (stepsTicks + (N - 1) * (1 - re) * skipTicks(minS, skip)) : 0;
    const cycleMs = surveys * survey + stepsTicks * tTrack + V;
    const mMean = 0.9 + L / 100, dbl = clamp(H("DoublingChance"));
    const rare = clamp((a.BaseRareSpeciesChance || 0) + H("FlatRareSpeciesChance") + (a.BaseRareSpeciesChance || 0) * H("IncreasedRareSpeciesChance"));
    const items = {};
    for (const x of a.Products || []) {
      const Q = Math.max(1, Math.trunc((x.Quantity + H("FlatProductQuantity")) * (1 + H("PercentProductQuantity"))));
      const [e, n] = catchSize(Q, L, rare, dbl);
      items[x.Item] = (items[x.Item] || 0) + clamp(x.Chance ?? 1) * e / n;
    }
    const perHr = 3600e3 / cycleMs; // catches per hour
    return { msPer: cycleMs, perHr, successRate: 1, bait, trapChance: q0, journalLevel: L, journalPerCatch, trap: trapless ? "no trap (trapless)" : trap?.DisplayName?.Singular || trap?.Id || null, trapless, ...(pick && !/^Basic/.test(pick.Id) ? { picked: pick.DisplayName?.Plural || pick.DisplayName?.Singular } : {}),
      inputs: trap ? [{ Item: "MelvorBase:" + trap.Id, Quantity: N * (1 - keep), keep }] : undefined, trapsPerCatch: trap ? N * (1 - keep) : 0,
      xpPerHr: perHr * xpOf(g, a.BaseExperience) * mMean, items, gpPerHr: perHr * valueOf(O, items) };
  };
  const m = build("Hunting", O, O.HuntingAnimal.filter(questPick), (a) => {
    const t = trapped["MelvorBase:" + a.Id] || 0, e = esc["MelvorBase:" + a.Id] || 0;
    return { id: a.Id, name: a.DisplayName, level: levelReq(a, "Hunting"), otherReqs: others(a, "Hunting"), unlocked: unlockedFor(a, "Hunting", level, t > 0, BON),
      count: t, escapes: e, location: a.Location };
  }, rate, { level, timeMs: st["MelvorBase:HuntingTotalTimeSpent"], countOf: (a) => trapped["MelvorBase:" + a.Id] || 0 });
  const b = BON.bag("Hunting");
  // every trap of each type on the highest animal it's for (seen: what's open to you): hours a catch and traps used up
  m.trapWays = (seen, extra = []) => Object.entries(trapsOf).map(([type, L]) => {
    const a = O.HuntingAnimal.filter((x) => x.TrapType === type && seen(x) && !traplessOk(x)).sort((x, y) => levelReq(y, "Hunting") - levelReq(x, "Hunting"))[0];
    return a && { type, ways: L.map((it) => { const x = rate(a, extra, false, it); return { trap: it, id: "MelvorBase:" + it.Id, h: 1 / x.perHr, qty: x.trapsPerCatch, perHr: x.perHr }; }) };
  }).filter(Boolean);
  m.calibration = `from your journal levels, selected traps and gear: ${pc(b.SkipTrackingStepChance)} skip a tracking step, ×${(1 + (b.PercentXPGained || 0)).toFixed(2)} XP`;
  m.note = "One catch is survey, track, then trap. Every try uses up a trap, caught or escaped, unless the trap is kept. Bigger animals give more XP and items, and their size grows with your journal level. Bait isn't counted." + lifeNote(m);
  return m;
}

// ---- Farming ----
// growth floor((B + flat) × (1 + %)), then (1 + regrows) harvests; yield max(1, trunc((Q + flat) × (1 + %) × pest
// adjustment)) ×2 on doubling; XP per harvest. Each plot type counts the compost and water you give it (farmplan.js plotCare).
const careMemo = new WeakMap(); // the plots as one save has them -> their care
function careOf(O, comp, BON) {
  const key = comp?.Passive; if (!key || typeof key !== "object" || !BON.components) return {};
  if (!careMemo.has(key)) {
    const C = BON.components, income = {};
    // fertiliser and the like from your animals: half of what happy ones make, to be on the safe side
    try { for (const l of require("./ranchplan").parseRanch(C["MelvorBase:Ranching"]?.Passive?._raw).lands) for (const a of l.animals || []) for (const p of O.RanchingAnimal.find((x) => x.Id === a.animal)?.Products || []) income[short(p.Item)] = (income[short(p.Item)] || 0) + p.Quantity / 2; } catch { /* no ranch yet */ }
    careMemo.set(key, require("./farmplan").plotCare(O, comp, { income, bank: require("./skills2").bankItems(C) }));
  }
  return careMemo.get(key);
}
function farming(O, comp, level, BON, plotsIn) {
  const care = careOf(O, comp, BON), { careBonuses } = require("./farmplan"), bonOf = new Map();
  const careBon = (cat, s) => { const k = cat + "|" + s.compost + "|" + s.watered; if (!bonOf.has(k)) bonOf.set(k, careBonuses(O, BON, cat, s)); return bonOf.get(k); };
  const st = stats(comp), harvested = st["MelvorBase:FarmingRecipeHarvested"] || {};
  const cats = Object.fromEntries(O.FarmingCategory.map((c) => [c.Id, c]));
  const plotRate = (r, extra) => { // one plot
    const g = statsFor(BON, "Farming", { Category: r.Category, Recipe: r.Id, Item: r.Product?.Item }, extra), F = (n) => g("FarmingAction", n);
    const grow = Math.max(1, Math.floor(((r.BaseInterval || 0) + F("FlatInterval")) * (1 + F("PercentInterval"))));
    const regrows = Math.max(0, Math.trunc((r.Regrows || 0) + F("FlatRegrows")));
    const regrow = Math.max(1, Math.floor(((r.RegrowInterval || r.BaseInterval || 0) + F("FlatInterval")) * (1 + F("PercentInterval"))));
    const c = cats[short(r.Category)] || {};
    const pest = c.AttractsPests ? (r.PestValueAdjuster || 0) + (c.PestValueAdjuster || 0) : 0, dis = c.AttractsDisease ? (r.DiseaseValueAdjuster || 0) + (c.DiseaseValueAdjuster || 0) : 0;
    const adj = 1 - (Math.max(0, pest - F("FlatPestProtection")) + Math.max(0, dis - F("FlatDiseaseProtection"))) / 100;
    const q = r.Product ? Math.max(1, Math.trunc((r.Product.Quantity + F("FlatProductQuantity")) * (1 + F("PercentProductQuantity")) * adj)) * (1 + clamp(F("DoublingChance"))) : 0;
    // a flower is never harvested: it blooms, then the plot is empty again (no XP)
    const perHr = r.BonusesWhenGrown ? 0 : (1 + regrows) * 3600e3 / (grow + regrows * regrow);
    return { grow, regrows, adj, q, perHr, xp: xpOf(g, r.BaseExperience), pres: clamp(F("PreservationChance")) };
  };
  // every plot of its kind grows it, each with the compost and water it gets from you
  const rate = (r, extra) => {
    const n = plotsIn[r.Category] || 0, sets = care[r.Category] || [{ n: 1, compost: null, watered: false }], N = sets.reduce((a, s) => a + s.n, 0);
    const parts = sets.map((s) => { const b = careBon(r.Category, s); return { w: (n * s.n) / N, share: s.n / N, ...plotRate(r, b.length ? [...extra, ...b] : extra) }; });
    const top = parts.reduce((a, p) => (p.share > a.share ? p : a)), sum = (f) => parts.reduce((a, p) => a + f(p), 0);
    const harvestsHr = sum((p) => p.w * p.perHr), each = sum((p) => p.share * p.perHr);
    const items = r.Product ? { [r.Product.Item]: each > 0 ? sum((p) => p.share * p.perHr * p.q) / each : top.q } : {};
    const inputs = (r.Ingredients?.Items || []).map((i) => ({ Item: i.Item, Quantity: i.Quantity * (1 - top.pres) / (1 + top.regrows), keep: top.pres }));
    return { msPer: top.grow, perHr: harvestsHr, xpPerHr: sum((p) => p.w * p.perHr * p.xp), items, inputs, gpPerHr: harvestsHr * valueOf(O, items), plots: n, yieldAdj: top.adj };
  };
  const m = build("Farming", O, O.FarmingRecipe, (r) => ({ id: r.Id, name: r.DisplayName, level: levelReq(r, "Farming"), otherReqs: others(r, "Farming"), category: r.Category,
    unlocked: unlockedFor(r, "Farming", level, (harvested["MelvorBase:" + r.Id] || 0) > 0, BON) }), rate, { level });
  m.passive = true;
  m.millWith = (extra) => require("./farmplan").millOf(O, comp, BON, extra);
  m.mill = m.millWith([]);
  const b = BON.bag("Farming");
  m.calibration = `using all your plots in each category; +${b.FlatPestProtection || 0} pest protection, ${pc(b.DoublingChance)} double harvest, ×${(1 + (b.PercentXPGained || 0)).toFixed(2)} XP from your gear`;
  m.note = "Yield is reduced by pests and disease unless protected (game rule). The compost and water you give your plots are counted, as long as you can keep the compost coming.";
  return m;
}

module.exports.thieving = thieving;
module.exports.hunting = hunting;
module.exports.farming = farming;
