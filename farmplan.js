// Farming planner: your plots as the save has them, and what every crop, compost, watering, flower and plot is worth.
// Rules from the game code (ActiveFarmingPlot, FarmingActionStats):
//  - growth timers run at 60 ticks a second; grow time = floor((Base + FlatInterval) × (1 + PercentInterval))
//  - yield = max(1, trunc((Q + FlatProductQuantity) × (1 + PercentProductQuantity) × (1 − (pest' + disease') / 100))),
//    pest' = max(0, crop + plot-type pest value − pest protection), same for disease; ×2 on a doubling roll
//  - XP is per harvest (not per item); orchards regrow 15 times after the first harvest
//  - compost: 1 item per planting (unless CompostPreservationChance), adds its yield bonus to that plot
//  - watering: +15 disease protection on that plot for that crop
//  - automation (Farmhand tier): auto-plant, auto-compost, auto-water and every auto-harvest each pay the crop's Wine cost
//    (× (1 + PercentAutomationCost)); Sprinklers make auto-watering free for the crops they cover
//  - flowers are never harvested (no XP): once grown they bloom for GrownInterval, giving farm-wide bonuses, then the plot is empty
//  - an auto-harvest that can't pay its Wine is never tried again (PerformStateChangeAutomation only runs on a state change)
const { statsFor, short, price } = require("./models");
const clamp = (x, a = 0, b = 1) => Math.max(a, Math.min(b, x));
const TICKS = 60, WINE = "MelvorBase:Wine";

function readStr(b, p) { let len = 0, sh = 0, x; do { x = b[p++]; len |= (x & 0x7f) << sh; sh += 7; } while (x & 0x80); return [b.toString("latin1", p, p + len), p + len]; }
// Farming.Passive: [bool + selected category] int64 current tick, int32 plot count, then per plot
// id, int32 length, payload: watered, autoPlant, autoHarvest, autoCompost, autoWater (bools), then optional
// selected crop, selected compost, current compost, then int32 state (0 locked, 1 empty, 2 growing, 3 grown, 4 regrowing, 5 in bloom) and,
// when planted, the crop id, a byte, int32 timer state, int32 wait ticks, int64 tick it finishes.
function parsePlots(hex) {
  const b = Buffer.from(hex || "", "hex");
  if (!b.length) return { tick: 0, plots: [] };
  let p = 0;
  if (b[p++]) p = readStr(b, p)[1];
  const tick = Number(b.readBigInt64LE(p)); p += 8;
  const n = b.readInt32LE(p); p += 4;
  const plots = [];
  for (let k = 0; k < n && p < b.length; k++) {
    let id; [id, p] = readStr(b, p);
    const len = b.readInt32LE(p); p += 4; const end = p + len;
    let q = p;
    const f = [...b.subarray(q, q + 5)].map(Boolean); q += 5;
    const opt = () => { if (!b[q++]) return null; let s; [s, q] = readStr(b, q); return short(s); };
    const r = { id: short(id), watered: f[0], autoPlant: f[1], autoHarvest: f[2], autoCompost: f[3], autoWater: f[4] };
    try {
      r.selected = opt(); r.selCompost = opt(); r.curCompost = opt();
      r.state = b.readInt32LE(q); q += 4;
      if (r.state >= 2) {
        let s; [s, q] = readStr(b, q); r.planted = short(s);
        if (r.state !== 3 && q + 17 <= end) { q += 1 + 4; r.waitTicks = b.readInt32LE(q); q += 4; r.doneTick = Number(b.readBigInt64LE(q)); }
      }
    } catch { r.state = r.state ?? 0; }
    r.owned = r.state > 0;
    plots.push(r); p = end;
  }
  return { tick, plots };
}
// how you grow each plot type: your plots grouped by the compost they get and whether they're watered, [{n, compost, watered}].
// A compost only counts while you can keep it up (a month of plantings in the bank, or your bins and animals make it as
// fast); else the best one you use that you can, else none. A plot that's empty is treated like most of the others
function plotCare(O, comp, { income = {}, bank = {} } = {}) {
  const { plots } = parsePlots(comp?.Passive?._raw), catOf = Object.fromEntries(O.FarmingPlot.map((x) => [x.Id, x.Category]));
  const cats = Object.fromEntries(O.FarmingCategory.map((c) => ["MelvorBase:" + c.Id, c])), recipes = Object.fromEntries(O.FarmingRecipe.map((r) => [r.Id, r]));
  const mine = plots.filter((x) => x.owned && catOf[x.id]), use = {}, make = { ...income };
  const set = (x) => (x.autoCompost ? x.selCompost || x.curCompost : x.curCompost) || null;
  for (const x of mine) {
    const r = recipes[x.planted]; if (!r) continue;
    const cycle = (r.BaseInterval || 3600e3) + (r.Regrows || 0) * (r.RegrowInterval || r.BaseInterval || 0);
    if (short(r.Category) === "CompostBins") { const id = short(r.Product?.Item); make[id] = (make[id] || 0) + ((r.Product?.Quantity || 0) * 3600e3) / cycle; }
    else if (set(x)) use[set(x)] = (use[set(x)] || 0) + 3600e3 / cycle;
  }
  const lasts = (id) => (make[id] || 0) >= use[id] || (bank["MelvorBase:" + id] || 0) >= use[id] * 24 * 30;
  const gives = (id) => (O.Item.find((i) => i.Id === id)?.Capabilities?.["MelvorBase:Compost"]?.CompostModifierTemplate || []).filter((b) => b.Stat?.Name === "PercentProductQuantity").reduce((a, b) => a + b.Value, 0);
  const ok = Object.keys(use).filter(lasts).sort((a, b) => gives(b) - gives(a)), fall = ok[0] || null;
  const most = (list) => { const n = {}; for (const v of list) n[v] = (n[v] || 0) + 1; return Object.keys(n).sort((a, b) => n[b] - n[a])[0]; };
  const tended = mine.filter((x) => x.planted && cats[catOf[x.id]]?.CanCompost), habit = tended.length ? { c: most(tended.map((x) => (set(x) ? "y" : "n"))) === "y", w: most(tended.map((x) => (x.watered || x.autoWater ? "y" : "n"))) === "y" } : { c: false, w: false };
  const out = {};
  for (const x of mine) {
    const c = cats[catOf[x.id]] || {}, id = x.planted ? set(x) : habit.c ? fall : null;
    const g = { n: 1, compost: c.CanCompost && id ? (ok.includes(id) ? id : fall) : null, watered: !!c.CanWater && (x.planted ? x.watered || x.autoWater : habit.w) };
    const L = (out[catOf[x.id]] = out[catOf[x.id]] || []), same = L.find((y) => y.compost === g.compost && y.watered === g.watered);
    if (same) same.n++; else L.push(g);
  }
  return out;
}
// what that care adds to a plot, as bonuses
function careBonuses(O, BON, category, { compost, watered }) {
  const local = (list) => BON.bonusesOf({ Component: list || [], Global: [], CombatEffect: [] }).map((b) => ({ ...b, ctx: { ...b.ctx, Plot: null, Category: null, Recipe: null, Item: null } }));
  return [...(compost ? local(O.Item.find((i) => i.Id === compost)?.Capabilities?.["MelvorBase:Compost"]?.CompostModifierTemplate) : []), ...(watered ? local(O.FarmingCategory.find((c) => c.Id === short(category))?.WateringModifierTemplate) : [])];
}
// plots you've bought, per plot type
function ownedPlotsIn(O, comp) {
  const { plots } = parsePlots(comp?.Passive?._raw);
  const cat = Object.fromEntries(O.FarmingPlot.map((x) => [x.Id, x.Category]));
  const out = {};
  for (const x of plots) if (x.owned && cat[x.id]) out[cat[x.id]] = (out[cat[x.id]] || 0) + 1;
  return out;
}

function farmPlan({ O, components, BON, levelOf, bank, models = [] }) {
  const comp = components["MelvorBase:Farming"] || {};
  const level = levelOf(comp.Experience || 0);
  const { tick, plots } = parsePlots(comp.Passive?._raw);
  const plotData = Object.fromEntries(O.FarmingPlot.map((x) => [x.Id, x]));
  const cats = Object.fromEntries(O.FarmingCategory.map((c) => [c.Id, c]));
  const recipes = Object.fromEntries(O.FarmingRecipe.map((r) => [r.Id, r]));
  const items = Object.fromEntries(O.Item.map((i) => [i.Id, i]));
  const nm = (id) => { const x = items[short(id)] || recipes[short(id)]; return x?.DisplayName?.Singular || x?.DisplayName || short(id); };
  const icon = (id) => items[short(id)]?.Icon || recipes[short(id)]?.Icon || null;
  const have = (id) => bank["MelvorBase:" + short(id)] || 0;
  const P = (id) => price(O, "MelvorBase:" + short(id));
  const wineGp = (O.ShopPurchase.find((x) => x.Id === "Wine")?.Costs?.Currencies || [])[0]?.Quantity || 100;
  const lvlReq = (r) => (r.Requirements || []).find((q) => /Level$/.test(q.Type))?.Data?.Level || 1;
  const reqsMet = (reqs) => (reqs || []).every((q) => {
    const t = short(q.Type), D = q.Data || {};
    if (t === "ShopPurchase") return BON.ownedShop.has(short(D.ShopPurchase));
    if (t === "Level") return short(D.Component?.Entity) !== "Farming" || level >= D.Level;
    return true;
  });
  const shopOf = (reqs) => (reqs || []).map((q) => short(q.Data?.ShopPurchase)).filter(Boolean);
  const shopName = (id) => O.ShopPurchase.find((x) => x.Id === id)?.DisplayName || id;
  const catName = (c) => short(c).replace(/([a-z])([A-Z])/g, "$1 $2").replace("Mill Farm", "Mill farm").replace("Compost Bins", "Compost bins");
  // plot-level bonus lists, made to apply to whatever we're rating
  const local = (list) => BON.bonusesOf({ Component: list || [], Global: [], CombatEffect: [] }).map((b) => ({ ...b, ctx: { ...b.ctx, Plot: null, Category: null, Recipe: null, Item: null } }));
  const compostOf = (id) => id ? local(items[id]?.Capabilities?.["MelvorBase:Compost"]?.CompostModifierTemplate) : [];
  const waterOf = (cat) => local(cats[short(cat)]?.WateringModifierTemplate);
  const flowerBon = (id) => BON.bonusesOf(recipes[id]?.BonusesWhenGrown);
  const composts = O.Item.filter((i) => i.Capabilities?.["MelvorBase:Compost"]).map((i) => i.Id);
  // ---- Grain Mill (FarmingGrainMillComponent): every 5 min (× interval bonuses) it takes one batch of ingredients
  // from its own storage (Wheat, Sugarcane, Corn, Flax; 6,000 each + storage upgrades), makes max(1, int((Q + flat) × (1 + %)))
  // of the product into a collect box and gives the recipe's XP. It runs alongside anything; it stops when the storage runs out.
  function grainMill() {
    const data = (O.GrainMill || [])[0];
    if (!data) return null;
    const ownedMill = BON.ownedShop?.has("GrainMill") || BON.ownedShop?.has("MelvorBase:GrainMill");
    const st = { active: false, selected: null, ready: null };
    try {
      const b = Buffer.from(components["MelvorBase:Farming"]?.GrainMill?._raw || "", "hex");
      if (b.length >= 15) {
        st.active = !!b[0]; let p = 14;
        if (b[p++]) { const [id, q] = readStr(b, p); st.selected = short(id); p = q; }
        if (b[p++]) { const qty = b.readInt32LE(p); const [id] = readStr(b, p + 4); st.ready = { qty, id: short(id), name: nm(id) }; }
      }
    } catch {}
    // the mill's own storage: same layout as a bank tab
    const stored = {};
    try {
      const b = Buffer.from(components["MelvorBase:Farming"]?.GrainMillInventory?._raw || "", "hex"), H = Buffer.from("ffffff7f00000000ffffff7f0100", "hex");
      let p = b.indexOf(H);
      if (p >= 0) { p += H.length; const n = b.readInt32LE(p); p += 4; for (let i = 0; i < n && p < b.length; i++) { const q = b.readInt32LE(p); p += 6; const [id, e] = readStr(b, p); p = e; stored[short(id)] = q; } }
    } catch {}
    const G = statsFor(BON, "Farming", {}, []);
    const maxStack = 6000 + G("GrainMillInventory", "FlatMaxStackQuantity");
    // wheat etc. your Mill Farm plots grow right now
    const grown = {};
    for (const x of plotRows.filter((q) => q.owned && q.cropId)) { const c = categories.find((k) => k.id === x.category), r = c?.rows.find((y) => y.id === x.cropId); if (r?.productId && r.harvestsHr) grown[r.productId] = (grown[r.productId] || 0) + r.yield * r.harvestsHr; }
    const recipesOut = (O.GrainMillRecipe || []).map((r) => {
      const S = statsFor(BON, "Farming", { Recipe: "MelvorBase:" + r.Id }, []);
      const ms = Math.floor((300000 + S("GrainMill", "FlatInterval")) * (1 + S("GrainMill", "PercentInterval")));
      const runsHr = 3600000 / ms;
      const outQ = Math.max(1, Math.trunc((r.Product.Quantity + S("GrainMill", "FlatProductQuantity")) * (1 + S("GrainMill", "PercentProductQuantity"))));
      const xp = r.BaseExperience * (1 + S("Experience", "PercentXPGained"));
      const inputs = (r.Ingredients?.Items || []).map((i) => { const id = short(i.Item), q = Math.max(1, Math.trunc(i.Quantity * (1 + S("GrainMill", "PercentIngredientCost")))); return { id, name: nm(id), icon: icon(id), qty: q, perHr: q * runsHr, stored: stored[id] || 0, bank: have(id), grownHr: grown[id] || 0 }; });
      const need = (r.Requirements || []).map((q) => { const t = short(q.Type), d = q.Data || {}; if (t === "Level") return level >= d.Level ? null : "Farming " + d.Level; if (t === "ShopPurchase") { const id = short(d.ShopPurchase); return BON.ownedShop?.has(id) || BON.ownedShop?.has("MelvorBase:" + id) ? null : (O.ShopPurchase.find((x) => x.Id === id)?.DisplayName || id); } return null; }).filter(Boolean);
      const outId = short(r.Product.Item);
      return { id: r.Id, name: r.DisplayName, icon: icon(outId), unlocked: !need.length, need, minutes: ms / 60000, runsHr, xpHr: xp * runsHr,
        out: { id: outId, name: nm(outId), qty: outQ }, outHr: outQ * runsHr, gpHr: outQ * runsHr * P(outId) - inputs.reduce((a, i) => a + i.perHr * P(i.id), 0), inputs,
        hoursStored: Math.min(...inputs.map((i) => i.stored / i.perHr)), hoursFull: maxStack / Math.max(...inputs.map((i) => i.perHr)),
        // can your farms keep it running? share of the inputs your growing plots supply
        supplied: Math.min(...inputs.map((i) => i.grownHr / i.perHr)), selected: st.selected === r.Id };
    });
    const grainRecipes = recipesOut.filter((r) => r.out.id === "Grain" && r.unlocked).sort((a, b) => b.outHr - a.outHr);
    const storedList = Object.entries(stored).map(([id, q]) => ({ id, name: nm(id), icon: icon(id), qty: q, max: maxStack }));
    return { owned: !!ownedMill, ...st, selectedName: recipesOut.find((r) => r.id === st.selected)?.name || null, stored: storedList, storedTotal: storedList.reduce((a, x) => a + x.qty, 0), maxStack,
      storageItems: (data.StorageItems || []).map((i) => ({ id: short(i), name: nm(i), icon: icon(i), stored: stored[short(i)] || 0, bank: have(i), grownHr: grown[short(i)] || 0 })),
      recipes: recipesOut, best: grainRecipes[0] || null, icon: (O.FarmingMillCategory || [])[0]?.Icon || data.Icon, // the mill's own icon file is missing from the game; the game shows the Mill category icon

      upgrades: O.ShopPurchase.filter((x) => /^GrainMill/.test(x.Id) && x.Id !== "GrainMill").map((x) => ({ id: x.Id, name: x.DisplayName, owned: !!(BON.ownedShop?.has(x.Id) || BON.ownedShop?.has("MelvorBase:" + x.Id)) })) };
  }
  // where seeds come from: every action you can do now that gives them, fastest first (and the shop, if it sells them)
  function seedSources(item) {
    if (!item) return [];
    const id = "MelvorBase:" + short(item), out = [];
    for (const m of models) for (const r of m.rows || []) { const q = r.items?.[id]; if (r.unlocked && q > 0 && r.perHr > 0) out.push({ how: m.skill + ": " + r.name, perHr: q * r.perHr }); }
    out.sort((a, b) => b.perHr - a.perHr);
    const shop = O.ShopPurchase.find((x) => (x.Provides?.Items || []).some((i) => i.Item === id));
    const gp = shop && (shop.Costs?.Currencies || []).find((c) => /GoldPieces/.test(c.Currency))?.Quantity;
    const list = out.slice(0, 3);
    if (gp) list.push({ how: "Shop: " + gp.toLocaleString() + " GP each", perHr: null, shop: gp });
    return list;
  }

  // what one compost costs you: its bin's ingredients per compost made (or its sell price if you can't make it)
  const cost_ = {};
  function compostCost(id) {
    if (cost_[id] != null) return cost_[id];
    cost_[id] = P(id);
    const r = recipes[id];
    if (r && short(r.Category) === "CompostBins") { const x = rate(r, { auto: {} }); if (x.yield > 0) cost_[id] = x.seeds.reduce((a, q) => a + q.qty * P(q.id), 0) / x.yield; }
    return cost_[id];
  }
  // what one compost is worth to you: the extra harvest it gives the crop you grow most (or its sell price)
  const worth = {};
  function compostWorth(id) {
    if (worth[id] != null) return worth[id];
    worth[id] = P(id);
    const growing = parsePlots(comp.Passive?._raw).plots.filter((x) => x.owned && x.planted && cats[plotData[x.id]?.Category ? short(plotData[x.id].Category) : ""]?.CanCompost).map((x) => recipes[x.planted]).filter(Boolean);
    let best = 0;
    for (const r of growing) { const a = rate(r, { compost: null, watered: true, auto: {} }), b = rate(r, { compost: id, watered: true, auto: {} }); best = Math.max(best, (b.yield - a.yield) * P(r.Product?.Item || "") * a.harvests); }
    return (worth[id] = Math.max(worth[id], best));
  }
  // one plot growing recipe r with these options
  function rate(r, { compost = null, watered = false, extra = [], auto = null } = {}) {
    const c = cats[short(r.Category)] || {};
    const ex = [...compostOf(compost), ...(watered && c.CanWater ? waterOf(r.Category) : []), ...extra];
    const g = statsFor(BON, "Farming", { Category: r.Category, Recipe: r.Id, Item: r.Product?.Item }, ex), F = (n) => g("FarmingAction", n);
    const grow = Math.max(1, Math.floor(((r.BaseInterval || 0) + F("FlatInterval")) * (1 + F("PercentInterval"))));
    const regrows = Math.max(0, Math.trunc((r.Regrows || 0) + F("FlatRegrows")));
    const regrow = Math.max(1, Math.floor(((r.RegrowInterval || r.BaseInterval || 0) + F("FlatInterval")) * (1 + F("PercentInterval"))));
    const pestV = c.AttractsPests ? (r.PestValueAdjuster || 0) + (c.PestValueAdjuster || 0) : 0;
    const disV = c.AttractsDisease ? (r.DiseaseValueAdjuster || 0) + (c.DiseaseValueAdjuster || 0) : 0;
    const pest = Math.max(0, pestV - F("FlatPestProtection")), dis = Math.max(0, disV - F("FlatDiseaseProtection"));
    const adj = 1 - (pest + dis) / 100;
    const dbl = clamp(F("DoublingChance"));
    const per = r.Product?.Quantity ? Math.max(1, Math.trunc((r.Product.Quantity + F("FlatProductQuantity")) * (1 + F("PercentProductQuantity")) * adj)) : 0;
    const qty = per * (1 + dbl);
    const flower = !!r.BonusesWhenGrown, bloom = flower ? r.GrownInterval || 0 : 0;
    const xp = flower ? 0 : ((r.BaseExperience || 0) + g("Experience", "FlatXPGained")) * (1 + g("Experience", "PercentXPGained"));
    const cycle = grow + regrows * regrow + bloom, harvests = flower ? 0 : 1 + regrows, perHr = harvests * 3600e3 / cycle, cyclesHr = 3600e3 / cycle;
    const pres = clamp(F("PreservationChance")), cPres = clamp(F("CompostPreservationChance"));
    const seeds = (r.Ingredients?.Items || []).map((i) => ({ id: short(i.Item), qty: i.Quantity * (1 - pres) }));
    const seedGp = seeds.reduce((a, s) => a + s.qty * P(s.id), 0);
    const compostUse = compost ? 1 - cPres : 0;
    // Wine per planting with automation: plant (+ compost) (+ water unless Sprinklers cover it) + every harvest
    const autoOk = reqsMet(r.AutomationRequirements), freeWater = (r.FreeAutoWateringRequirements || []).length > 0 && reqsMet(r.FreeAutoWateringRequirements);
    const winePer = (r.AutomationCosts?.Items || []).find((i) => i.Item === WINE)?.Quantity || 0;
    const a = auto || { plant: true, compost: !!compost, water: watered && c.CanWater, harvest: true };
    const wine = autoOk ? winePer * Math.max(0, 1 + F("PercentAutomationCost")) * ((a.plant ? 1 : 0) + (a.compost && compost ? 1 : 0) + (a.water && !freeWater ? 1 : 0) + (a.harvest ? harvests : 0)) : 0;
    // a compost bin's output is worth the extra harvest its compost gives your crops (it only sells for 1 GP)
    const prodGp = qty * (short(r.Category) === "CompostBins" && r.Product?.Item ? compostWorth(short(r.Product.Item)) : P(r.Product?.Item || ""));
    const compostGp = compostUse * (compost ? compostCost(compost) : 0);
    const costCycle = seedGp + compostGp + wine * wineGp, manualCycle = seedGp + compostGp;
    return {
      growMs: grow, cycleMs: cycle, bloomMs: bloom, harvests, regrows, perHr, cyclesHr, yield: qty, perHarvest: per, doubling: dbl, pest, dis, pestV, disV, adj,
      xpHarvest: xp, xpHr: perHr * xp, gpHarvest: prodGp, grossHr: perHr * prodGp, costHr: cyclesHr * costCycle, netHr: perHr * prodGp - cyclesHr * costCycle, manualHr: perHr * prodGp - cyclesHr * manualCycle,
      seeds, seedsHr: seeds.map((s) => ({ ...s, perHr: s.qty * cyclesHr })), compostHr: compostUse * cyclesHr, wineHr: wine * cyclesHr, winePer, autoOk, freeWater,
    };
  }

  // a flower makes nothing: its product is a placeholder log, so it shows its seed
  const cropIcon = (r) => icon(short(r.Category) === "Flowers" && r.Ingredients?.Items?.[0] ? r.Ingredients.Items[0].Item : r.Product?.Item || r.Id);
  // ---- your plots now ----
  const plotRows = plots.filter((x) => plotData[x.id]).map((x) => {
    const d = plotData[x.id], cat = short(d.Category);
    const row = { id: x.id, name: d.DisplayName || x.id, category: cat, owned: x.owned, state: ["locked", "empty", "growing", "ready", "regrowing", "blooming"][x.state] || "?",
      crop: x.planted ? nm(x.planted) : null, cropId: x.planted || null, icon: x.planted ? (recipes[x.planted] ? cropIcon(recipes[x.planted]) : icon(x.planted)) : null,
      selected: x.selected ? nm(x.selected) : null, compost: x.curCompost ? nm(x.curCompost) : null, compostId: x.curCompost, nextCompost: x.selCompost ? nm(x.selCompost) : null,
      watered: x.watered, autoPlant: x.autoPlant, autoHarvest: x.autoHarvest, autoCompost: x.autoCompost, autoWater: x.autoWater,
      totalH: x.waitTicks ? x.waitTicks / TICKS / 3600 : null, hoursLeft: x.doneTick != null ? Math.max(0, (x.doneTick - tick) / TICKS / 3600) : null, cost: (d.Costs?.Currencies || []).find((c) => /GoldPieces/.test(c.Currency))?.Quantity || 0,
      level: lvlReq(d) };
    const r = recipes[x.planted || x.selected];
    if (x.owned && r) {
      const now = rate(r, { compost: x.curCompost || x.selCompost, watered: x.watered || x.autoWater, auto: { plant: x.autoPlant, compost: x.autoCompost, water: x.autoWater, harvest: x.autoHarvest } });
      row.xpHr = now.xpHr; row.netHr = now.netHr; row.manualHr = now.manualHr; row.wineHr = now.wineHr; row.yield = now.yield; row.automatable = now.autoOk;
      if ((x.autoPlant || x.autoCompost || x.autoWater || x.autoHarvest) && !now.autoOk) row.warn = `${r.DisplayName || nm(r.Id)} needs ${shopOf(r.AutomationRequirements).map(shopName)[0] || "a Farmhand"} to automate`;
    }
    return row;
  });
  const owned = {}; for (const x of plotRows) if (x.owned) owned[x.category] = (owned[x.category] || 0) + 1;
  // what one more plot of this flower gives all your plots, over its whole cycle (it only helps while it's in bloom)
  const flowerGain = (f) => {
    const x0 = rate(f), share = x0.bloomMs / x0.cycleMs, ex = flowerBon(f.Id); let dx = 0, dg = 0;
    for (const x of plotRows.filter((p) => p.owned && (p.cropId || p.selected))) {
      const r = recipes[x.cropId] || O.FarmingRecipe.find((y) => y.DisplayName === x.selected); if (!r || r.BonusesWhenGrown) continue;
      const o = { compost: x.compostId, watered: x.watered || x.autoWater };
      const a = rate(r, o), b = rate(r, { ...o, extra: ex }); dx += b.xpHr - a.xpHr; dg += b.netHr - a.netHr;
    }
    return { xpHr: dx * share, gpHr: dg * share, share };
  };

  // ---- every crop, per plot type, with your current compost and watering habits ----
  const habit = {};
  for (const x of plotRows.filter((y) => y.owned)) { const h = (habit[x.category] = habit[x.category] || { compost: {}, watered: 0, n: 0 }); h.n++; if (x.compostId) h.compost[x.compostId] = (h.compost[x.compostId] || 0) + 1; if (x.watered || x.autoWater) h.watered++; }
  const usual = (cat) => { const h = habit[cat]; if (!h) return { compost: composts.find((c) => have(c) > 0) || null, watered: !!cats[cat]?.CanWater }; const c = Object.entries(h.compost).sort((a, b) => b[1] - a[1])[0]?.[0] || null; return { compost: c, watered: h.watered > 0 || !!cats[cat]?.CanWater }; };
  const growable = ["Allotments", "Herbs", "Trees", "Orchard", "MillFarm", "CompostBins", "Flowers"];
  const categories = growable.filter((c) => cats[c]).map((cat) => {
    const c = cats[cat], set = usual(cat), canC = c.CanCompost;
    const list = O.FarmingRecipe.filter((r) => short(r.Category) === cat).sort((a, b) => lvlReq(a) - lvlReq(b));
    const rows = list.map((r) => {
      const x = rate(r, { compost: canC ? set.compost : null, watered: set.watered });
      const bare = rate(r, { compost: null, watered: false });
      const unlocked = level >= lvlReq(r) && reqsMet(r.Requirements);
      const growing = plotRows.filter((p) => p.owned && p.cropId === r.Id).length, fl = r.BonusesWhenGrown ? flowerGain(r) : null;
      const seedLast = x.seeds.length && owned[cat] ? Math.min(...x.seeds.map((s) => s.qty > 0 ? have(s.id) / (s.qty * x.cyclesHr * owned[cat]) : Infinity)) : null;
      // seeds for a day in the bank, a shop that sells them, or a way that takes under a quarter of your time (the same rule as the Farming route)
      const sources = seedSources((r.Ingredients?.Items || [])[0]?.Item), canSow = cat === "CompostBins" || x.seeds.every((s) => { const hr = s.qty * x.cyclesHr; return have(s.id) >= hr * 24 || sources.some((y) => y.shop || (y.perHr || 0) * 0.25 >= hr); });
      return { id: r.Id, name: r.DisplayName, icon: cropIcon(r), level: lvlReq(r), unlocked, canSow, growing,
        product: r.Product?.Item ? nm(r.Product.Item) : null, productId: r.Product?.Item ? short(r.Product.Item) : null, productIcon: r.Product?.Item ? icon(r.Product.Item) : null, growH: x.growMs / 3.6e6, regrows: x.regrows, regrowH: x.regrows ? (x.cycleMs - x.growMs) / x.regrows / 3.6e6 : 0, ...(fl ? { bloomH: x.bloomMs / 3.6e6, bonusXpHr: fl.xpHr, bonusGpHr: fl.gpHr } : {}),
        xpHarvest: x.xpHarvest, xpHr: x.xpHr, harvestsHr: x.perHr, yield: x.yield, yieldBare: bare.yield, pest: x.pest, dis: x.dis, gpHr: x.grossHr, netHr: x.netHr, manualHr: x.manualHr, costHr: x.costHr,
        sources,
        seeds: x.seeds.map((s) => ({ name: nm(s.id), id: s.id, qty: s.qty, have: have(s.id), icon: icon(s.id) })), seedHours: seedLast, wineHr: x.wineHr, winePer: x.winePer,
        automatable: x.autoOk, farmhand: shopOf(r.AutomationRequirements).map(shopName)[0] || null, freeWater: x.freeWater, sprinklers: shopOf(r.FreeAutoWateringRequirements).map(shopName)[0] || null,
        flowerBonus: r.BonusesWhenGrown ? (r.BonusesWhenGrown.Component || []).map((b) => ({ stat: b.Stat?.Name, value: b.Value })) : null };
    });
    const open = rows.filter((r) => r.unlocked && r.canSow);
    const bestXp = open.slice().sort((a, b) => b.xpHr - a.xpHr || (b.bonusXpHr || 0) - (a.bonusXpHr || 0) || (b.bonusGpHr || 0) - (a.bonusGpHr || 0))[0] || null, bestGp = open.slice().sort((a, b) => b.netHr - a.netHr)[0] || null;
    if (bestXp) bestXp.bestXp = true; if (bestGp) bestGp.bestGp = true;
    const next = O.FarmingPlot.filter((p) => short(p.Category) === cat && !plotRows.find((x) => x.id === p.Id)?.owned).sort((a, b) => lvlReq(a) - lvlReq(b))[0];
    return { id: cat, name: catName(cat), owned: owned[cat] || 0, total: O.FarmingPlot.filter((p) => short(p.Category) === cat).length,
      unlocked: reqsMet(c.Requirements), needs: (c.Requirements || []).filter((q) => !reqsMet([q])).map((q) => short(q.Type) === "ShopPurchase" ? shopName(short(q.Data?.ShopPurchase)) : "Farming " + q.Data?.Level),
      canCompost: canC, canWater: !!c.CanWater, compost: set.compost ? nm(set.compost) : null, watered: set.watered,
      pestBase: c.PestValueAdjuster || 0, diseaseBase: c.DiseaseValueAdjuster || 0, rows, bestXp: bestXp?.name || null, bestGp: bestGp?.name || null,
      nextPlot: next ? { id: next.Id, name: next.DisplayName || next.Id, level: lvlReq(next), cost: (next.Costs?.Currencies || []).find((q) => /GoldPieces/.test(q.Currency))?.Quantity || 0 } : null };
  });
  const catBy = Object.fromEntries(categories.map((c) => [c.id, c]));

  // ---- compost: what each one does to the best crop of each plot type ----
  const compostTable = categories.filter((c) => c.canCompost && c.rows.some((r) => r.unlocked && r.yield > 0)).map((c) => {
    const best = c.rows.filter((r) => r.unlocked).sort((a, b) => b.xpHr - a.xpHr)[0], r = recipes[best.id];
    const opts = [null, ...composts].map((id) => {
      const x = rate(r, { compost: id, watered: c.watered });
      return { compost: id ? nm(id) : "None", id, have: id ? have(id) : null, yield: x.yield, xpHr: x.xpHr, netHr: x.netHr, manualHr: x.manualHr, perPlanting: id ? x.compostHr / x.cyclesHr : 0, price: id ? compostCost(id) : 0, worth: id ? compostWorth(id) : 0, makeable: id ? !!O.FarmingRecipe.find((q) => q.Id === id && level >= lvlReq(q)) : null };
    });
    return { category: c.name, crop: best.name, opts };
  });

  // ---- watering: with vs without, for the crop each plot type grows ----
  const waterTable = categories.filter((c) => c.canWater && c.rows.some((r) => r.unlocked && r.yield > 0)).map((c) => {
    const r = recipes[(c.rows.find((x) => x.growing) || c.rows.filter((x) => x.unlocked).sort((a, b) => b.xpHr - a.xpHr)[0]).id];
    const comp = c.canCompost ? usual(c.id).compost : null;
    const dry = rate(r, { compost: comp, watered: false }), wet = rate(r, { compost: comp, watered: true });
    return { category: c.name, crop: r.DisplayName, dry: dry.yield, wet: wet.yield, gain: dry.yield ? wet.yield / dry.yield - 1 : 0, dis: dry.dis, disWet: wet.dis, freeWater: wet.freeWater, wineIfAuto: wet.freeWater ? 0 : wet.winePer };
  });

  // ---- totals: now (what's planted, your settings) vs every owned plot on its best XP crop ----
  // (a ripe plot stands still until you harvest it)
  const nowXp = plotRows.reduce((a, x) => a + (x.owned && x.state !== "empty" && x.state !== "ready" ? x.xpHr || 0 : 0), 0);
  const nowGp = plotRows.reduce((a, x) => a + (x.owned && x.state !== "empty" ? x.netHr || 0 : 0), 0);
  const bestOf = (c, k) => c.rows.filter((r) => r.unlocked).reduce((m, r) => Math.max(m, r[k] || 0), 0);
  const bestXpHr = categories.reduce((a, c) => a + c.owned * bestOf(c, "xpHr"), 0);
  const bestGpHr = categories.reduce((a, c) => a + c.owned * bestOf(c, "netHr"), 0);
  const wineHr = plotRows.reduce((a, x) => a + (x.owned && x.state !== "empty" ? x.wineHr || 0 : 0), 0);

  // ---- plots worth buying: one more plot of a type = one more of its best crop; flowers = their bonus on every plot ----
  const gold = (() => { try { return require("./upgrades").wallet(components)["MelvorBase:GoldPieces"] || 0; } catch { return 0; } })();
  const buy = [];
  for (const c of categories) {
    if (!c.nextPlot) continue;
    const np = c.nextPlot, lvOk = level >= np.level;
    let xpHr = 0, gpHr = 0, why = "";
    if (c.id === "Flowers") {
      // a grown flower lifts every plot: rate all owned plots with and without the best flower's bonus
      const fl = c.rows.filter((r) => r.unlocked && r.flowerBonus);
      let best = null;
      for (const f of fl) {
        const dx = f.bonusXpHr, dg = f.bonusGpHr;
        if (!best || dx + dg / 10 > best.dx + best.dg / 10) best = { f, dx, dg };
      }
      if (best) { xpHr = best.dx; gpHr = best.dg; why = "grow " + best.f.name + " in it: while it blooms (two thirds of the time) its bonus lifts every plot you have"; }
    } else if (c.id === "CompostBins") {
      const best = c.rows.filter((r) => r.unlocked).sort((a, b) => b.netHr - a.netHr)[0];
      if (best) { xpHr = best.xpHr; gpHr = best.yield * best.harvestsHr * compostWorth(best.id) - best.costHr; why = "makes " + best.yield.toFixed(0) + " " + best.name + " a day, each worth about " + Math.round(compostWorth(best.id)) + " GP of extra harvest"; }
    } else {
      const bx = c.rows.filter((r) => r.unlocked && r.canSow).sort((a, b) => b.xpHr - a.xpHr)[0];
      if (bx) { xpHr = bx.xpHr; gpHr = bx.netHr; why = "grow " + bx.name; }
    }
    const short_ = Math.max(0, np.cost - gold);
    buy.push({ category: c.name, plot: np.name, level: np.level, levelOk: lvOk, catOpen: c.unlocked, needs: c.unlocked ? [] : c.needs, cost: np.cost, gold, short: short_,
      xpHr, gpHr, why, paybackH: gpHr > 0 ? np.cost / gpHr : null, xpPerMil: np.cost > 0 ? xpHr / (np.cost / 1e6) : null });
  }
  buy.sort((a, b) => (b.levelOk && b.catOpen) - (a.levelOk && a.catOpen) || (b.xpPerMil || 0) - (a.xpPerMil || 0));

  // ---- what to fix right now ----
  // tips: a title, one line of detail, an icon and the gain if there is one (xp = the same gain as a number, to sort by)
  const tips = [], better = {}, empty = {}, alike = new Map();
  const K = (n) => (n >= 10000 ? Math.round(n / 1000) + "k" : Math.round(n).toLocaleString());
  const VERB = { Thieving: "Steal from", Hunting: "Hunt", Woodcutting: "Cut", Farming: "Grow", Shop: "Buy in the shop:" };
  const way = (r) => { const x = r?.sources?.[0]; if (!x) return ""; const [sk, what] = [x.how.replace(/: .*/, ""), x.how.replace(/^[^:]+: /, "")]; return (VERB[sk] ? VERB[sk] + " " + what : x.how) + (x.perHr >= 1 ? ` (${x.perHr.toFixed(0)}/hr)` : ""); };
  const src = (r) => (r?.sources?.[0] ? r.sources[0].how.replace(/^[^:]+: /, "") + (r.sources[0].perHr ? " · " + r.sources[0].perHr.toFixed(0) + "/hr" : "") : "");
  // no plot at all yet: the first one comes before anything else
  if (!plotRows.some((p) => p.owned) && buy.length) { const b = buy.filter((x) => x.levelOk && x.catOpen).sort((x, y) => x.cost - y.cost)[0] || buy[0]; tips.push({ start: true, kind: "warn", icon: null, title: `Buy ${b.plot}`, sub: `${K(b.cost)} GP${b.short > 0 ? ", you have " + K(gold) : ""}, then plant a crop in it` }); }
  // several plots of one kind are one tip: "5 herb plots"
  const plotsTxt = (cat, n) => `${n} ${cat === "CompostBins" ? "compost bin" : catName(cat).toLowerCase().replace(/s$/, "") + " plot"}${n === 1 ? "" : "s"}`;
  const where = (L) => (L.length === 1 ? L[0].name : plotsTxt(L[0].category, L.length));
  const together = (k, x, tip) => { if (!alike.has(k)) alike.set(k, { L: [], tip }); alike.get(k).L.push(x); };
  for (const x of plotRows.filter((p) => p.owned)) {
    const c = catBy[x.category];
    if (x.state === "empty") (empty[x.category] = empty[x.category] || []).push(x);
    // the game tries an auto-harvest once, when the crop ripens: if Wine was short then, it waits for you
    if (x.state === "ready") together(["ready", x.category, x.cropId, x.autoHarvest].join("|"), x, (w) => ({ kind: "bad", icon: x.icon, title: `Harvest ${w}`, sub: x.warn || x.crop + (x.autoHarvest ? " · auto-harvest missed it (probably no Wine then) and won't try again" : "") }));
    else if (x.warn && x.state !== "empty") together(["warn", x.category, x.warn].join("|"), x, (w) => ({ kind: "info", icon: x.icon, title: `Harvest ${w} by hand when ripe`, sub: x.warn }));
    if (c && x.cropId && c.bestXp && x.crop !== c.bestXp && x.category !== "CompostBins") {
      const best = c.rows.find((r) => r.name === c.bestXp), mine = c.rows.find((r) => r.id === x.cropId);
      if (best && mine && best.xpHr > mine.xpHr * 1.05) { const k = x.category + "|" + x.cropId; (better[k] = better[k] || { best, mine, plots: [] }).plots.push(x.name); }
    }
    // compost only goes on an empty plot, so this is for the next planting
    if (c?.canCompost && x.cropId && !x.compostId && !x.autoCompost) together("compost|" + x.category, x, (w) => ({ kind: "info", icon: icon("Compost"), title: `Compost ${w} at the next planting`, sub: "+30–60% harvest" }));
    if (c?.canWater && (x.state === "growing" || x.state === "regrowing") && !x.watered) together("water|" + x.category, x, (w) => ({ kind: "info", icon: null, title: `Water ${w}`, sub: "+15 disease protection" }));
  }
  for (const { L, tip } of alike.values()) tips.push(tip(where(L)));
  // empty plots: the best crop you have seeds for, in as many plots as the seeds cover, then the next best; the reason they
  // are empty (the old crop's seeds or Wine ran out) goes in brackets
  for (const [cat, list] of Object.entries(empty)) {
    const rows = catBy[cat]?.rows || [], best = rows.find((r) => r.name === catBy[cat].bestXp), each = (r) => r.xpHr || r.bonusXpHr || 0;
    const covers = (r) => (r.unlocked === false || !r.seeds.length ? 0 : Math.min(...r.seeds.map((q) => (q.qty > 0 ? Math.floor(q.have / q.qty) : Infinity))));
    const whyOf = (x) => { const sel = rows.find((r) => r.name === x.selected); return sel ? (sel.seeds.some((q) => q.have < q.qty) ? "out of " + sel.seeds[0].name : have(WINE) < sel.winePer ? "out of Wine" : "") : ""; };
    const state = (L) => { const why = [...new Set(L.map(whyOf))]; return (L.length === 1 ? L[0].name + " is empty" : "They're empty") + (why.length === 1 && why[0] ? ` (${why[0]})` : ""); };
    const gain = (r, n) => ({ xp: each(r) * n, gain: each(r) * n >= 0.5 ? "+" + K(each(r) * n) + " XP/hr" : "" });
    const left = list.slice();
    for (const r of rows.filter((r) => covers(r) > 0).sort((a, b) => each(b) - each(a))) {
      const L = left.splice(0, covers(r)), sd = r.seeds[0]; if (!L.length) break;
      tips.push({ kind: "bad", icon: icon(sd.id), title: `Plant ${r.name} in ${where(L)}`, sub: `${state(L)} · you have ${K(sd.have)} ${sd.name}`, ...gain(r, L.length) });
    }
    if (!left.length) continue;
    if (best?.seeds?.[0] && src(best)) tips.push({ kind: "bad", icon: icon(best.seeds[0].id), title: `Get ${best.seeds[0].name} for ${where(left)}`, sub: [state(left), way(best)].join(" · "), ...gain(best, left.length) });
    else tips.push({ kind: "bad", icon: null, title: `Plant something in ${where(left)}`, sub: state(left) + " · no seeds for it yet" });
  }
  // a better crop: plant it if you have the seeds; else get the seeds first (if there's a way); with no way at all it isn't a tip
  for (const { best, mine, plots: pl } of Object.values(better)) {
    const sd = best.seeds[0], out = sd && sd.have < sd.qty, where = pl.length > 2 ? pl.length + " plots" : pl.join(", "), gain = "+" + Math.round((best.xpHr / mine.xpHr - 1) * 100) + "% XP", xp = (best.xpHr - mine.xpHr) * pl.length;
    if (!out) tips.push({ kind: "info", icon: best.icon, title: `Plant ${best.name} on ${where}`, sub: `instead of ${mine.name}` + (sd ? ` · ${K(sd.have)} seeds` : ""), gain, xp });
    else if (src(best)) tips.push({ kind: "info", icon: icon(sd.id), title: `Get ${sd.name}`, sub: `${way(best)}, then plant ${best.name} on ${where} instead of ${mine.name}`, gain, xp });
  }
  const winHave = have(WINE);
  const autoCost = plotRows.filter((x) => x.owned && x.state !== "empty" && x.wineHr > 0);
  const autoGp = autoCost.reduce((a, x) => a + x.wineHr * wineGp, 0), handGp = autoCost.reduce((a, x) => a + (x.manualHr || 0), 0);
  if (autoGp > 0 && handGp > 0 && autoGp > handGp) tips.push({ kind: "info", icon: icon(WINE), title: "Harvest by hand", sub: `Wine costs more than crops earn: ${K(autoGp)} GP/hr Wine vs ${K(handGp)} GP/hr by hand` });
  // when harvesting by hand pays better, running out of Wine is no loss (the tip above says to harvest by hand)
  const handWins = autoGp > 0 && handGp > 0 && autoGp > handGp;
  if (!handWins && wineHr > 0 && winHave / wineHr < 24) tips.push({ kind: winHave / wineHr < 8 ? "bad" : "warn", icon: icon(WINE), title: "Get more Wine", sub: `runs out in ${(winHave / wineHr).toFixed(0)} h · ${wineHr.toFixed(1)} Wine/hr for automation` });
  for (const c of categories) for (const r of c.rows.filter((y) => y.growing && y.seedHours === 0)) tips.push({ kind: "bad", icon: icon(r.seeds[0]?.id), title: `Get ${r.seeds[0]?.name || "seeds"}`, sub: `none left: ${r.name} won't replant${src(r) ? " · " + src(r) : ""}` });
  for (const c of categories) for (const r of c.rows.filter((y) => y.growing && y.seedHours > 0 && y.seedHours < 24 && !Object.values(better).some((b) => b.mine === y || b.mine?.name === y.name))) tips.push({ kind: r.seedHours < 8 ? "warn" : "info", icon: icon(r.seeds[0]?.id), title: `Get more ${r.seeds[0]?.name}`, sub: `lasts ${r.seedHours.toFixed(0)} h · ${plotsTxt(c.id, c.owned)}` });

  const mill = grainMill();
  if (mill?.owned) {
    const b = mill.best;
    // it only grinds what is in its own storage, and your Mill farm fills that with each harvest
    const on = mill.recipes.find((r) => r.selected) || b, low = on && on.supplied < 1 && on.hoursStored < 24 ? on.inputs.filter((i) => i.bank > 0).sort((x, y) => x.stored / x.perHr - y.stored / y.perHr)[0] : null;
    if (b && !mill.active) { const w = b.inputs[0]; tips.push({ kind: "warn", icon: mill.icon, title: "Turn on the Grain Mill", sub: `${b.name} · ` + (b.hoursStored < 24 && w.bank > 0 ? `put ${w.name} in it first, you have ${K(w.bank)}` : `it holds ${K(w.stored)} ${w.name}`), gain: "+" + Math.round(b.xpHr) + " XP/hr", xp: b.xpHr }); }
    else if (low) tips.push({ kind: on.hoursStored < 8 ? "warn" : "info", icon: icon(low.id), title: `Put ${low.name} in the Grain Mill`, sub: `${on.hoursStored < 0.5 ? "it has none left" : `runs out in ${on.hoursStored.toFixed(0)} h`} · you have ${K(low.bank)}` });
    if (mill.ready?.qty > 0) tips.push({ kind: "info", icon: icon(mill.ready.id), title: `Collect ${K(mill.ready.qty)} ${mill.ready.name}`, sub: "from the Grain Mill" });
  }
  // what can't wait first, then the biggest gain (the Plan shows the first ones)
  const first = { bad: 0, warn: 1, info: 2 };
  for (const t of tips) t.xp = t.xp || 0;
  tips.sort((a, b) => !!b.start - !!a.start || first[a.kind] - first[b.kind] || b.xp - a.xp);
  const millNow = mill?.active ? (mill.recipes.find((r) => r.selected)?.xpHr || 0) : 0, millBest = mill?.owned && mill.best ? mill.best.xpHr : 0;
  return {
    mill,
    level, xp: comp.Experience || 0, tick, plots: plotRows, owned, categories, compostTable, waterTable, buy, tips,
    totals: { nowXp: nowXp + millNow, millXp: millNow, millBest, nowGp, bestXpHr: bestXpHr + millBest, bestGpHr, wineHr, wine: winHave, wineGp, handWins, plotsOwned: plotRows.filter((x) => x.owned).length, plotsTotal: plotRows.length },
    note: "Plots are read from your save, with the game's own rules for grow time, yield, pests and disease. Rates assume each plot is replanted as soon as it's harvested. Net GP/hr is what the harvest sells for, minus seeds, compost and Wine.",
  };
}

// the Grain Mill's XP while it runs (it grinds next to anything else; one Mill farm plot keeps it going): null when it's off
// extra: bonuses to count on top (what an upgrade would make it)
function millOf(O, comp, BON, extra = []) {
  try {
    const b = Buffer.from(comp?.GrainMill?._raw || "", "hex"); if (b.length < 15 || !b[0] || !b[14]) return null;
    const id = short(readStr(b, 15)[0]), r = (O.GrainMillRecipe || []).find((x) => x.Id === id); if (!r || !ownedPlotsIn(O, comp)["MelvorBase:MillFarm"]) return null;
    const S = statsFor(BON, "Farming", { Recipe: "MelvorBase:" + r.Id }, extra), ms = Math.floor((300000 + S("GrainMill", "FlatInterval")) * (1 + S("GrainMill", "PercentInterval")));
    return { name: r.DisplayName, xpHr: (r.BaseExperience * (1 + S("Experience", "PercentXPGained")) * 3600000) / ms };
  } catch { return null; }
}
module.exports = { farmPlan, parsePlots, ownedPlotsIn, plotCare, careBonuses, millOf };
