// Upgrade planner: every shop upgrade you don't own yet (plus unequipped gear in your bank), what it costs, what
// you'd have to farm for it, and how much faster it makes that skill.
const { short, price, miningStats } = require("./models");
const M = require("./mechanics");
const { nodePlans, starMap } = require("./starnodes");
const clothes = require("./clothes");
const belt = require("./belt");
const { gearUps } = require("./gearups");
const NAMES = new WeakMap(); // game data -> item id -> item

const GP = "MelvorBase:GoldPieces";
const asInt = (v) => {
  // wallet amounts are int64s; the save reader hands them over as tiny doubles
  if (typeof v !== "number") return 0;
  if (v !== 0 && Math.abs(v) < 1e-300) { const b = Buffer.alloc(8); b.writeDoubleLE(v); return Number(b.readBigInt64LE()); }
  return v;
};
const wallet = (components) => {
  const w = components["MelvorBase:Bank"]?.Wallet || {}, out = {};
  for (const [k, v] of Object.entries(w)) out[k] = asInt(v);
  return out;
};

// rare drops (less than one expected in 8 hours) left out of "reliable" GP: a 1-in-6,000 1.2M GP find isn't overnight income
function rareGpHr(O, row) {
  if (!row?.items || !(row.perHr > 0)) return 0;
  let g = 0; for (const [id, q] of Object.entries(row.items)) if (q > 0 && q * row.perHr * 8 < 1) g += q * row.perHr * price(O, id);
  return g;
}

// how much a stat changes an action's XP/hr, output/hr and input use, relative to now
function factors(BON, b, ctx, row) {
  const cur = BON.chance(b.type, b.name, ctx), v = b.value, n = b.name;
  const r = { xp: 1, out: 1, inp: 1, valued: true, approx: false };
  const speed = (s) => { r.xp *= s; r.out *= s; r.inp *= s; };
  if (b.type === "Experience" && n === "PercentXPGained") r.xp *= (1 + cur + v) / (1 + cur);
  else if (n === "PercentInterval") speed((1 + cur) / Math.max(0.05, 1 + cur + v));
  else if (n === "PercentMinTrackingInterval" || n === "PercentMaxTrackingInterval") { speed(1 + 0.5 * ((1 + cur) / Math.max(0.05, 1 + cur + v) - 1)); r.approx = true; }
  else if (n === "DoublingChance") r.out *= (1 + Math.min(1, cur + v)) / (1 + Math.min(1, cur));
  else if (n === "PercentProductQuantity") r.out *= (1 + cur + v) / (1 + cur);
  else if (n === "FlatProductQuantity") { const q = Math.max(1, ...Object.values(row?.items || { x: 1 })); r.out *= (q + cur + v) / (q + cur); }
  else if (n === "PreservationChance") r.inp *= Math.max(0, 1 - Math.min(0.95, cur + v)) / Math.max(0.05, 1 - Math.min(0.95, cur));
  else if (n === "SkipStepChance") { if ((row?.steps || 1) > 1) { speed(Math.max(0.05, 1 - cur) / Math.max(0.05, 1 - cur - v)); r.approx = true; } else r.valued = false; }
  else if (n === "DoubleDamageChance") { speed((1 + cur + v) / (1 + cur)); r.approx = true; }
  else if (n === "InstantCutChance") { speed(1 / Math.max(0.05, 1 - v)); r.approx = true; }
  else if (n === "FlatFishChance" && row?.fishChance) { const fc = Math.min(1, row.fishChance + cur); const s = Math.min(1, fc + v) / fc; r.xp *= s; r.out *= s; }
  else if (n === "FlatMaxInterval" && row?.maxMs) { const a = row.minMs + row.maxMs + cur; speed(a / Math.max(1, a + v)); }
  else r.valued = false;
  return r;
}

const whereOf = (b) => [short(b.ctx?.Category), short(b.ctx?.Location), short(b.ctx?.Recipe), short(b.ctx?.Item)].filter((x) => x && !/Placeholder/.test(x)).join(" ");
function effectsOf(groups) {
  const sum = new Map();
  for (const g of groups) {
    const seen = new Set();
    for (const b of g) {
      const k = b.name + "|" + whereOf(b);
      if (seen.has(k + "|" + b.value)) continue; seen.add(k + "|" + b.value);
      sum.set(k, { stat: b.name, where: whereOf(b), value: (sum.get(k)?.value || 0) + b.value });
    }
  }
  return [...sum.values()];
}

// Best GP/hr you can keep up overnight, used to price gold you're short of. Pass the FULL gold list (not a top-N cut):
// actions with no materials or at least 8 h of them in the bank first; if none, the best fight the planner rates safe.
// null when nothing you can do earns GP: callers then say "can't time" instead of guessing.
function goldRate(board) {
  const best = (rows) => rows.reduce((a, g) => (g.net > a ? g.net : a), 0) || null;
  const list = board || [];
  return best(list.filter((g) => !g.combat && (g.supplyHr == null || g.supplyHr >= 8))) ?? best(list.filter((g) => g.combat));
}

function upgradePlan({ O, components, BON, models, extras, levelOf, gpBoard, bestGpHr: rate, fights = null, gear = null, planned = null, hoursTo = () => null }) {
  const bank = require("./skills2").bankItems(components);
  const W = wallet(components);
  const gold = W[GP] || 0;
  const itemName = (id) => { let ix = NAMES.get(O); if (!ix) NAMES.set(O, ix = new Map(O.Item.map((x) => [x.Id, x]))); const it = ix.get(short(id)); return it?.DisplayName?.Singular || it?.DisplayName || short(id); };
  const { nameOf, majorName, needText } = require("./names");
  const curName = (id) => short(id).replace(/([a-z])([A-Z])/g, "$1 $2");
  const bySkill = {};
  for (const m of [...models, ...extras]) if (m.rows?.length) bySkill[m.skill] = m;
  const bestGpHr = rate > 0 ? rate : goldRate(gpBoard);
  const lvl =(sk) => levelOf(components["MelvorBase:" + sk]?.Experience || 0);

  // fastest way you can make an item right now (any skill)
  // (one that can kill you only when nothing else gives it, and then it says so)
  const sourceOf = (item, avoid = new Set()) => {
    let best = null;
    for (const m of [...models, ...extras]) for (const r of m.rows || []) {
      const per = (r.items || {})[item];
      if (!r.unlocked || !(per > 0) || !(r.perHr > 0) || avoid.has(m.skill + r.name) || (r.inputs || []).some((i) => i.Item === item)) continue;
      const perHr = r.perHr * per;
      if (!best || (!!r.risk !== !!best.risk ? !r.risk : perHr > best.perHr)) best = { perHr, risk: r.risk || null, actHr: r.perHr / (r.successRate || 1), skill: m.skill, name: r.name, key: m.skill + r.name, inputs: r.inputs || [] };
    }
    // the shop sells it for gold: bought when nothing gives it, or when earning the gold is quicker
    const s = !(bestGpHr > 0) ? null : (require("./routes").shopItems(O).get(item) || []).filter((x) => x.gp > 0 && x.reqs.every((q) => (short(q.Type) === "Level" ? lvl(short(q.Data.Component.Entity)) >= q.Data.Level : short(q.Type) === "ShopPurchase" ? ownedShop.has(short(q.Data.ShopPurchase)) : !!M.statReq(O, q, BON.statOf, components)?.ok))).sort((a, b) => a.gp - b.gp)[0];
    if (s && !avoid.has("Shop" + item) && (!best || bestGpHr / s.gp > best.perHr)) best = { perHr: bestGpHr / s.gp, risk: null, actHr: 0, skill: "Shop", name: s.name, key: "Shop" + item, inputs: [], gp: s.gp };
    return best;
  };

  // farm qty of an item: bank first, then the fastest action you have, following its inputs down (bars -> ore)
  function farm(item, qty, pool, depth = 0, avoid = new Set()) {
    const have = Math.max(0, Math.min(pool[item] || 0, qty));
    pool[item] = (pool[item] || 0) - have;
    const missing = qty - have;
    if (missing <= 1e-9) return { hours: 0, steps: [] };
    const src = depth < 4 ? sourceOf(item, avoid) : null;
    if (!src) return { hours: Infinity, steps: [{ item, name: itemName(item), qty: missing, hours: null, how: null }] };
    const acts = (missing / src.perHr) * src.actHr; // attempts needed
    let hours = missing / src.perHr; const steps = [];
    const av = new Set([...avoid, src.key]);
    for (const i of src.inputs) { const sub = farm(i.Item, acts * i.Quantity, pool, depth + 1, av); hours += sub.hours; steps.push(...sub.steps); }
    steps.push({ item, name: itemName(item), qty: missing, hours: missing / src.perHr, how: src.skill + ": " + src.name, ...(src.gp ? { gp: Math.ceil(missing * src.gp) } : {}), ...(src.risk ? { risk: src.risk } : {}) });
    return { hours, steps };
  }

  // value a set of bonuses on the skill they touch: best XP/hr and best GP/hr before and after
  function value(skill, bonuses, shopIds = []) {
    const m = bySkill[skill];
    const out = { skill, xpBefore: 0, xpAfter: 0, gpBefore: 0, gpAfter: 0, bestBefore: null, bestAfter: null, valued: false, approx: false, unvalued: [] };
    if (!m) { out.unvalued = bonuses.map((b) => b.name); return out; }
    const rows = m.rows.filter((r) => r.unlocked && r.xpPerHr > 0);
    if (m.rerate && m.passive) {
      // passive skills (Farming) grow every plot type at once: add up the best crop in each plot type
      const A = m.rerate([]), B = m.rerate(bonuses), catOf = Object.fromEntries(m.rows.map((r) => [r.id, r.category || "?"]));
      const best = {};
      for (let i = 0; i < A.length; i++) {
        if (!A[i].unlocked) continue;
        const k = catOf[A[i].id], x = (best[k] = best[k] || { xa: 0, xb: 0, ga: -Infinity, gb: -Infinity, na: null, nb: null });
        if (A[i].xpPerHr > x.xa) { x.xa = A[i].xpPerHr; x.na = A[i].name; }
        if (B[i].xpPerHr > x.xb) { x.xb = B[i].xpPerHr; x.nb = B[i].name; }
        x.ga = Math.max(x.ga, A[i].gpPerHr - (A[i].costHr || 0)); x.gb = Math.max(x.gb, B[i].gpPerHr - (B[i].costHr || 0));
      }
      const L = Object.values(best);
      out.xpBefore = L.reduce((a, x) => a + x.xa, 0); out.xpAfter = L.reduce((a, x) => a + x.xb, 0);
      // the Grain Mill grinds next to the crops
      if (m.mill && m.millWith) { out.xpBefore += m.mill.xpHr; out.xpAfter += m.millWith(bonuses)?.xpHr || 0; }
      const fin = (v) => (isFinite(v) ? v : 0); // a category's net can be negative (food, Wine, re-buying animals)
      out.gpBefore = L.reduce((a, x) => a + fin(x.ga), 0); out.gpAfter = L.reduce((a, x) => a + fin(x.gb), 0);
      const changed = L.filter((x) => x.gb > x.ga * 1.0001 || x.xb > x.xa * 1.0001).map((x) => x.nb);
      out.bestBefore = "all your plots"; out.bestAfter = changed.length ? "all your plots (" + changed.join(", ") + ")" : "all your plots";
      out.valued = out.xpAfter > out.xpBefore * 1.0001 || out.gpAfter > out.gpBefore + 0.01;
      if (!out.valued) out.unvalued = bonuses.map((b) => b.name);
      return out;
    }
    if (m.rerate) {
      const A = m.rerate([]), B = m.rerateShop && shopIds.length ? m.rerateShop(shopIds, bonuses) : m.rerate(bonuses);
      for (let i = 0; i < A.length; i++) {
        if (!A[i].unlocked) continue;
        if (A[i].xpPerHr > out.xpBefore) { out.xpBefore = A[i].xpPerHr; out.bestBefore = A[i].name; }
        if (B[i].xpPerHr > out.xpAfter) { out.xpAfter = B[i].xpPerHr; out.bestAfter = B[i].name; }
        out.gpBefore = Math.max(out.gpBefore, A[i].gpPerHr - (A[i].costHr || 0));
        out.gpAfter = Math.max(out.gpAfter, B[i].gpPerHr - (B[i].costHr || 0));
      }
      out.valued = out.xpAfter > out.xpBefore * 1.0001 || out.gpAfter > out.gpBefore * 1.0001;
      if (!out.valued) out.unvalued = bonuses.map((b) => b.name);
      return out;
    }
    for (const r of rows) {
      const ctx = { skill, Category: r.category, Subcategory: r.subcategory, Location: r.location, Recipe: r.id, Item: Object.keys(r.items || {})[0] };
      let xp = 1, o = 1, inp = 1, any = false;
      for (const b of bonuses) {
        if (!BON.applies(b, b.type, b.name, ctx)) continue;
        const f = factors(BON, b, ctx, r);
        if (!f.valued) { if (!out.unvalued.includes(b.name)) out.unvalued.push(b.name); continue; }
        any = true; if (f.approx) out.approx = true;
        xp *= f.xp; o *= f.out; inp *= f.inp;
      }
      if (any) out.valued = true;
      const att = r.perHr / (r.successRate || 1);
      // the skill models already count your current preservation in what they use; the upgrade's change scales it
      const cost = (r.inputs || []).reduce((a, i) => a + att * i.Quantity * price(O, i.Item), 0);
      const gpA = (r.gpPerHr || 0) - cost, gpB = (r.gpPerHr || 0) * o - cost * inp;
      if (r.xpPerHr > out.xpBefore) { out.xpBefore = r.xpPerHr; out.bestBefore = r.name; }
      if (r.xpPerHr * xp > out.xpAfter) { out.xpAfter = r.xpPerHr * xp; out.bestAfter = r.name; }
      out.gpBefore = Math.max(out.gpBefore, gpA); out.gpAfter = Math.max(out.gpAfter, gpB);
    }
    return out;
  }

  // what it takes to buy one shop purchase (and any earlier tiers you still need), from your wallet and bank
  const ownedShop = BON.ownedShop;
  function costChain(sp, depth = 0) {
    const chain = [], blockers = [];
    for (const r of sp.Requirements || []) {
      const t = short(r.Type), D = r.Data || {};
      if (t === "ShopPurchase") {
        if (ownedShop.has(short(D.ShopPurchase))) continue;
        const pre = O.ShopPurchase.find((x) => "MelvorBase:" + x.Id === D.ShopPurchase);
        if (!pre || depth > 6) { blockers.push("buy " + nameOf("ShopPurchase", D.ShopPurchase)); continue; }
        const c = costChain(pre, depth + 1); chain.push(...c.chain); blockers.push(...c.blockers);
      } else if (t === "Level") {
        const sk = short(D.Component?.Entity);
        if (lvl(sk) < D.Level) blockers.push(sk + " " + D.Level);
      } else if (t !== "MasteryGuildRank") {
        const s = M.statReq(O, r, BON.statOf, components);
        if (!s) blockers.push(needText(r));
        else if (!s.ok) blockers.push(s.text);
      } else {
        if (!BON.ranks.has(short(D.Rank))) blockers.push("guild rank " + nameOf("MasteryGuildRank", D.Rank));
      }
    }
    chain.push(sp);
    const lv = {}, rest = [];
    for (const b of blockers) { const m = b.match(/^([A-Za-z]+) (\d+)$/); if (m) lv[m[1]] = Math.max(lv[m[1]] || 0, +m[2]); else rest.push(b); }
    return { chain, blockers: [...new Set([...Object.entries(lv).map(([k, v]) => k + " " + v), ...rest])] };
  }

  const shopSkill = (sp) => {
    const bs = M.collectBonuses(sp.Provides?.Bonuses);
    const ent = bs.map((b) => short(b.ctx?.Component?.Entity)).find((x) => x && x !== "Bank" && x !== "Shop");
    if (ent && bySkill[ent]) return ent;
    const sub = short(sp.Subcategory);
    const m = sub.match(/^(?:AgilityMark)?(Woodcutting|Mining|Fishing|Smithing|Cooking|Firemaking|Crafting|Fletching|Runecrafting|Farming|Ranching|Hunting|Herblore|Thieving|Agility|Astrology|Beastcrafting|Slayer)/);
    if (m) return m[1];
    if (/Bank/.test(sub)) return "Bank";
    if (/Combat/.test(sub)) return "Combat";
    return ent || "General";
  };

  // what a purchase unlocks, read from whatever in the game data asks for it
  const refs = {};
  const nm = (x) => x?.DisplayName?.Singular || x?.DisplayName || x?.Id;
  const scan = (type, list, fields) => { for (const x of list || []) for (const fld of fields) for (const q of x[fld] || []) {
    const id = short(q?.Data?.ShopPurchase); if (id) (refs[id] = refs[id] || []).push({ type, fld, x }); } };
  for (const [type, list] of Object.entries(O)) if (Array.isArray(list) && type !== "ShopPurchase" && type !== "MasteryGuildTask")
    scan(type, list, ["Requirements", "UnlockRequirements", "AutomationRequirements", "FreeAutoWateringRequirements"]);
  for (const d of O.ThievingDistraction || []) { const id = short(d.LinkedShopPurchase); if (id) (refs[id] = refs[id] || []).push({ type: "Distraction", fld: "Linked", x: d }); }
  const listOf = (a) => a.length > 6 ? a.slice(0, 6).join(", ") + " and " + (a.length - 6) + " more" : a.join(", ");
  const clean = (t) => String(t || "").replace(/\[img[^\]]*\][^\[]*\[\/img\]/g, "").replace(/\[[^\]]*\]/g, "").split(/Important Note/i)[0].replace(/\s+/g, " ").trim();
  function whatOf(sp) {
    const R = refs[sp.Id] || [], by = (t, f) => R.filter((r) => r.type === t && (!f || r.fld === f)).map((r) => nm(r.x));
    const parts = [];
    const auto = by("FarmingRecipe", "AutomationRequirements");
    if (auto.length) parts.push("Lets these crops replant themselves while you're away: " + listOf(auto) + " (each planting costs Wine)");
    const water = by("FarmingRecipe", "FreeAutoWateringRequirements");
    if (water.length) parts.push("Waters these crops for free (+15 disease protection, so bigger harvests): " + listOf(water));
    const lo = by("LoadoutSlot"); if (lo.length) parts.push("Adds equipment loadout slot: " + lo.join(", ") + " (swap whole gear sets in one click)");
    const tb = by("ToolbeltSlot"); if (tb.length) parts.push("Opens toolbelt slot: " + tb.join(", "));
    const LABEL = { RecipeCategory: "recipes", HerblorePotionGroup: "potions", HerbloreRecipe: "potions", FarmingCategory: "plots", FarmingRecipe: "crops", GrainMill: "the Grain Mill", GrainMillRecipe: "grain", RanchingEnclosure: "enclosure", CombatArea: "area" };
    for (const [t, lab] of Object.entries(LABEL)) { const l = by(t, "Requirements").concat(by(t, "UnlockRequirements")); if (l.length) parts.push("Unlocks " + lab + ": " + listOf([...new Set(l)])); }
    const d = R.find((r) => r.type === "Distraction");
    if (d) { const locs = (O.ThievingLocation || []).filter((l) => (l.AvailableDistractions || []).some((x) => short(x) === d.x.Id)).map(nm); parts.push(clean(sp.Description) || "Distraction" + (locs.length ? " at " + locs.join(", ") : "")); }
    if (!parts.length && clean(sp.Description) && !/^Disables this area/.test(clean(sp.Description))) parts.push(clean(sp.Description));
    return parts.join(". ");
  }
  // whole-game stats (Auto Eat): summed over the tiers you'd buy
  const globalText = (chain) => { const t = {}; for (const x of chain) for (const g of x.Provides?.Bonuses?.Global || []) t[g.StatGroup] = (t[g.StatGroup] || 0) + g.Value;
    return Object.entries(t).map(([k, v]) => "+" + (Math.abs(v) < 1 ? +(v * 100).toFixed(1) + "%" : v) + " " + k.replace(/^Global(Flat|Percent)?/, "").replace(/([a-z])([A-Z])/g, "$1 $2").toLowerCase()).join(", "); };
  // a distraction's bonuses only work at its own thieving location(s): label them with that place
  const distBon = (sp) => { const d = (refs[sp.Id] || []).find((r) => r.type === "Distraction"); if (!d) return [];
    const at = (O.ThievingLocation || []).filter((l) => (l.AvailableDistractions || []).some((x) => short(x) === d.x.Id)).map(nm).join(", ");
    return BON.bonusesOf(d.x.Bonuses).map((b) => ({ ...b, ctx: { ...b.ctx, Category: null, Location: at || null } })); };

  // the bank-space purchases all share a name; say which skill (and tier) each one comes from
  const ROMAN = ["", "I", "II", "III", "IV", "V", "VI"];
  const bankName = (sp) => { const m = /^BankSpace([A-Za-z]+?)(\d+)$/.exec(sp.Id); return m ? sp.DisplayName + " (" + m[1].replace(/([a-z])([A-Z])/g, "$1 $2") + " " + (ROMAN[+m[2]] || m[2]) + ")" : sp.DisplayName; };
  const setText = (s) => { const worn = s.pieces.filter((p) => !s.missing.includes(p.id)).length; return `${s.pieces.length > 1 ? `${s.pieces.length} pieces` : "Gloves"}, in the shop under Agility${worn ? `. You have ${worn}` : ""}`; };
  const out = [];
  // clothes and gloves for Agility Marks are sold as items: here each set is one purchase, worth what it changes against
  // what you wear now (clothes.js). A set you have, or one that's no better than what you wear, isn't listed
  const sets = clothes.forSale(O, BON, bank).filter((s) => s.missing.length), bonOf = (x) => (clothes.isSet(x.Id) ? belt.gives(O, BON, x) : BON.bonusesOf(x.Provides?.Bonuses));
  const canBuy = (s) => lvl(s.skill) >= s.level && (bank[clothes.MARK] || 0) >= s.Costs.Items[0].Quantity;
  for (const sp of [...O.ShopPurchase, ...sets]) {
    if (ownedShop.has(sp.Id)) continue;
    const set = clothes.isSet(sp.Id); if (set && sets.some((s) => s.skill === sp.skill && s.order > sp.order && canBuy(s))) continue; // the better one is in reach
    const sub = short(sp.Subcategory);
    // items you buy (materials, ammo, gear, quest and arena rewards) aren't upgrades; nor are test-only entries
    if ((sp.Provides?.Items || []).length || /QuestRewards|AgilityArenaRewardShop/.test(sub)) continue;
    if ((sp.DisplayRequirements || []).some((q) => /DemoLocked/.test(q.Type))) continue;
    const bonuses = bonOf(sp);
    // old entries nothing in the game uses any more (the pre-toolbelt axes, pickaxes and rods)
    const globals = sp.Provides?.Bonuses?.Global || [];
    if (!bonuses.length && !globals.length && !(refs[sp.Id] || []).length) continue;
    const skill = set ? sp.skill : shopSkill(sp);
    const { chain, blockers } = costChain(sp);
    // the shop hides a purchase until its display requirements are met (ShopPurchaseView.UpdateVisibility); one that asks
    // for more than level 99 (the Bonfire: Firemaking 121) isn't in the game yet
    const hidden = sp.DisplayRequirements || [];
    if (hidden.some((q) => short(q.Type) === "Level" && q.Data?.Level > 99)) continue;
    for (const q of hidden) {
      const t = short(q.Type), D = q.Data || {};
      if (t === "Level") { const sk = short(D.Component?.Entity); if (lvl(sk) < D.Level) blockers.push(sk + " " + D.Level); }
      else if (t === "ShopPurchase") { if (!ownedShop.has(short(D.ShopPurchase)) && !chain.some((x) => x.Id === short(D.ShopPurchase))) blockers.push("buy " + nameOf("ShopPurchase", D.ShopPurchase)); }
      else { const s = M.statReq(O, q, BON.statOf, components); if (s && !s.ok && !blockers.includes(s.text)) blockers.push(s.text); }
    }
    // only show the next tier or two of a chain, not the whole ladder
    if (chain.length > 2) continue;
    const allBon = chain.flatMap(bonOf);
    const cur = {}, mats = {};
    for (const x of chain) {
      for (const c of x.Costs?.Currencies || []) cur[c.Currency] = (cur[c.Currency] || 0) + c.Quantity;
      for (const i of x.Costs?.Items || []) mats[i.Item] = (mats[i.Item] || 0) + i.Quantity;
    }
    const v = value(skill, allBon, chain.filter((x) => (refs[x.Id] || []).some((r) => r.type === "Distraction")).map((x) => x.Id));
    // time to afford it: gold at your best overnight GP/hr, materials at the fastest way you can make them
    const gpShort = Math.max(0, (cur[GP] || 0) - gold);
    const otherCur = Object.entries(cur).filter(([k]) => k !== GP).map(([k, q]) => ({ id: k, name: curName(k), need: q, have: W[k] ?? null }));
    const pool = { ...bank };
    const matRows = Object.entries(mats).map(([id, q]) => {
      const have = bank[id] || 0, missing = Math.max(0, q - have);
      const f = farm(id, q, pool);
      return { id, name: itemName(id), need: q, have, missing, hours: isFinite(f.hours) ? f.hours : null,
        steps: f.steps.map((x) => ({ ...x, qty: Math.ceil(x.qty) })) };
    });
    // a locked purchase opens once you own the one before it: each tier in buying order, with what it still needs after the ones before
    const left = { ...bank }, purse = { ...left };
    const tiers = chain.length < 2 ? undefined : chain.map((x) => {
      const need = (x.Costs?.Items || []).map((i) => { const have = Math.min(purse[i.Item] || 0, i.Quantity); purse[i.Item] = (purse[i.Item] || 0) - have; return { id: i.Item, name: itemName(i.Item), need: i.Quantity, have, steps: farm(i.Item, i.Quantity, left).steps.map((s) => ({ ...s, qty: Math.ceil(s.qty) })) }; });
      return { id: x.Id, name: x.DisplayName, gp: (x.Costs?.Currencies || []).find((c) => c.Currency === GP)?.Quantity || 0, mats: need, other: (x.Costs?.Currencies || []).filter((c) => c.Currency !== GP).map((c) => ({ name: curName(c.Currency), need: c.Quantity, have: W[c.Currency] ?? null })) };
    });
    // the first one may be in reach already, even when the whole chain isn't
    const firstReady = !!tiers && !blockers.length && gold >= tiers[0].gp && tiers[0].mats.every((m) => m.have >= m.need) && tiers[0].other.every((c) => c.have == null || c.have >= c.need);
    const matHours = matRows.reduce((a, m) => a + (m.hours ?? Infinity), 0);
    const gpHours = gpShort <= 0 ? 0 : bestGpHr > 0 ? gpShort / bestGpHr : null;
    const cantMake = matRows.filter((m) => m.hours == null).map((m) => m.name);
    if (gpHours == null) cantMake.unshift("more GP");
    // Slayer Coins, Arena marks and the like can't be timed: say how many are missing
    for (const c of otherCur) if (c.have != null && c.have < c.need) cantMake.push(Math.ceil(c.need - c.have).toLocaleString("en-GB") + " more " + c.name);
    const hours = cantMake.length ? null : gpHours + matHours;
    const xpGain = v.xpBefore > 0 ? v.xpAfter / v.xpBefore - 1 : 0;
    const gpGain = v.gpBefore > 0 ? v.gpAfter / v.gpBefore - 1 : 0;
    // when the skill loses GP (upkeep bigger than what it makes), a % means nothing: count the GP/hr it saves
    const gpSaved = v.gpBefore <= 0 && v.gpAfter > v.gpBefore ? v.gpAfter - v.gpBefore : 0;
    if (set && (xpGain < -1e-4 || !(xpGain > 1e-4 || gpGain > 1e-4 || gpSaved > 0.5))) continue; // slower than what you wear
    const ready = !blockers.length && gpShort === 0 && matRows.every((m) => !m.missing) && otherCur.every((c) => c.have == null || c.have >= c.need);
    out.push({
      id: sp.Id, name: bankName(sp), skill, category: sub.replace(/([a-z])([A-Z])/g, "$1 $2"), chain: chain.map((x) => x.DisplayName), tiers, firstReady,
      effects: effectsOf(set ? bonuses.filter((b) => b.name !== "PercentMaxInterval").map((b) => [b.name === "PercentMinInterval" ? { ...b, name: "PercentInterval" } : b]) // a set moves both ends of the catch time alike
         : chain.map((x) => [...BON.bonusesOf(x.Provides?.Bonuses), ...distBon(x)])).filter((e) => Math.abs(e.value) > 1e-9), what: set ? setText(sp) : [globalText(chain), whatOf(sp)].filter(Boolean).join(". "),
      gp: cur[GP] || 0, gpShort, otherCur, mats: matRows, blockers, ready,
      hours: blockers.length ? null : hours, cantMake, gpHours, matHours,
      xpBefore: v.xpBefore, xpAfter: v.xpAfter, xpGain, gpGain, gpSaved, gpBefore: v.gpBefore, gpAfter: v.gpAfter,
      bestBefore: v.bestBefore, bestAfter: v.bestAfter, valued: v.valued && (xpGain > 1e-4 || gpGain > 1e-4 || gpSaved > 0.5), approx: v.approx, unvalued: v.unvalued,
    });
  }

  // gear in your bank that would help if you equipped it (free upgrades), per toolbelt slot
  const tb = {};
  for (const [k, c] of Object.entries(components)) for (const [slot, v] of Object.entries(c?.Toolbelt || {})) {
    if (!v?._raw) continue;
    const id = (Buffer.from(v._raw, "hex").toString("latin1").match(/MelvorBase:[A-Za-z0-9_]+/) || [])[0];
    tb[slot] = id ? short(id) : null;
  }
  // an item names a slot *type*; the real slots of that type each have their own unlock (shop purchase,
  // Mastery Guild rank or an astrology major node), read from the game data and checked against your save
  const slotLock = (s) => {
    const need = [];
    for (const r of s.UnlockRequirements || []) {
      const t = short(r.Type), D = r.Data || {};
      if (t === "ShopPurchase") { if (!ownedShop.has(short(D.ShopPurchase))) need.push("buy " + ((O.ShopPurchase || []).find((x) => x.Id === short(D.ShopPurchase))?.DisplayName || curName(D.ShopPurchase))); }
      else if (t === "MasteryGuildRank") { if (!BON.ranks.has(short(D.Rank))) need.push("reach guild rank " + nameOf("MasteryGuildRank", D.Rank)); }
      else if (t === "AstrologyMajorNodeUnlocked") {
        if (!BON.nodes.has(short(D.MajorNode))) need.push("unlock " + majorName(D.MajorNode));
      } else need.push(needText(r));
    }
    return need;
  };
  const slotsOfType = {};
  for (const s of O.ToolbeltSlot || []) (slotsOfType[s.FitsType] = slotsOfType[s.FitsType] || []).push(s);
  const itemName2 = (x) => x.DisplayName?.Singular || x.DisplayName;
  const equipFree = [], equipLocked = [];
  for (const [id, q] of Object.entries(bank)) {
    if (!(q > 0)) continue;
    const it = O.Item.find((x) => "MelvorBase:" + x.Id === id);
    const T = it?.Capabilities?.["MelvorBase:Toolbelt"]; if (!T?.FitsInSlot) continue;
    if (BON.equipped.has(it.Id)) continue;
    const add = BON.bonusesOf(T.Bonuses);
    const slots = (slotsOfType[T.FitsInSlot] || [{ Id: short(T.FitsInSlot) }]).map((s) => ({ s, need: slotLock(s) }));
    const open = slots.filter((x) => !x.need.length);
    const skill = short(add[0]?.ctx?.Component?.Entity) || short(T.FitsInSlot).replace(/(Tool|Gloves|Boots|Helmet|Torso|Legs|Utility\d?|Potion|SightingsLog|Catalyst)$/, "");
    if (!bySkill[skill]) continue;
    // value it in each slot you could put it in (an empty one, or swapping out what's there) and keep the best
    let best = null;
    for (const x of open.length ? open : slots) {
      const curId = tb["MelvorBase:" + x.s.Id] ?? null;
      const curIt = curId ? O.Item.find((y) => y.Id === curId) : null;
      const lose = curIt ? BON.bonusesOf(curIt.Capabilities?.["MelvorBase:Toolbelt"]?.Bonuses).map((b) => ({ ...b, value: -b.value })) : [];
      const v = value(skill, [...add, ...lose]);
      const xpGain = v.xpBefore > 0 ? v.xpAfter / v.xpBefore - 1 : 0, gpGain = v.gpBefore > 0 ? v.gpAfter / v.gpBefore - 1 : 0;
      if (!best || xpGain + 0.5 * gpGain > best.xpGain + 0.5 * best.gpGain) best = { slot: x.s.Id, replaces: curIt ? itemName2(curIt) : null, xpGain, gpGain, bestAfter: v.bestAfter, need: x.need };
    }
    if (!best || !(best.xpGain > 1e-4 || best.gpGain > 1e-4)) continue;
    const row = { id: it.Id, name: itemName2(it), skill, slot: best.slot, replaces: best.replaces, qty: q, consumable: !!T.ConsumesOn,
      xpGain: best.xpGain, gpGain: best.gpGain, bestAfter: best.bestAfter, effects: effectsOf([add]) };
    // the item itself can need a level to equip
    const itemNeed = (T.Requirements || []).filter((r) => short(r.Type) === "Level" && lvl(short(r.Data?.Component?.Entity)) < r.Data.Level)
      .map((r) => "reach " + short(r.Data.Component.Entity) + " " + r.Data.Level);
    if (open.length && !itemNeed.length) equipFree.push(row);
    else equipLocked.push({ ...row, locked: true, unlock: [...itemNeed, ...(open.length ? [] : [[...new Set(slots.flatMap((x) => x.need))].join(" or ")])] });
  }
  // toolbelt gear you'd still have to get
  let slotsShut = [];
  try { const g = gearUps({ O, BON, bank, models, extras, lvl, value, farm, costChain, slotLock, effectsOf, itemName, fights: gear, planned }); out.push(...g.gear); slotsShut = g.locked; } catch (e) { out.gearError = String(e && e.stack || e); }
  const eqScore = (a) => a.xpGain + 0.5 * a.gpGain;
  equipFree.sort((a, b) => eqScore(b) - eqScore(a));
  equipLocked.sort((a, b) => eqScore(b) - eqScore(a));

  // ---- best gear set per skill ----
  // coordinate search: try every item you own in each slot with the rest fixed, keep the best, repeat until nothing
  // improves; then try whole equipment sets you own.
  const gearSets = [];
  {
    const owned = {}; // item id -> how many you have (bank + equipped)
    for (const [id, q] of Object.entries(bank)) if (q > 0) owned[short(id)] = q;
    for (const v of Object.values(tb)) if (v) owned[v] = (owned[v] || 0) + 1;
    const toolOf = (id) => O.Item.find((y) => y.Id === id)?.Capabilities?.["MelvorBase:Toolbelt"];
    const canWear = (T) => !(T.Requirements || []).some((r) => short(r.Type) === "Level" && lvl(short(r.Data?.Component?.Entity)) < r.Data.Level);
    const setsOf = {}; for (const st of O.EquipmentSetBonus || []) for (const i of st.Items || []) (setsOf[short(i)] = setsOf[short(i)] || []).push(st);
    for (const skill of Object.keys(bySkill)) {
      const m = bySkill[skill]; if (!m.rerate) continue;
      const slots = (O.ToolbeltSlot || []).filter((x) => x.Id.startsWith(skill) && !slotLock(x).length);
      if (!slots.length) continue;
      const cur = Object.fromEntries(slots.map((x) => [x.Id, tb["MelvorBase:" + x.Id] || null]));
      const cands = Object.fromEntries(slots.map((x) => [x.Id, Object.keys(owned).filter((id) => { const T = toolOf(id); return T && T.FitsInSlot === x.FitsType && canWear(T); })]));
      if (!Object.values(cands).some((l) => l.length)) continue;
      const bonusOfItem = (id, sign) => (id ? BON.bonusesOf(toolOf(id)?.Bonuses).map((b) => ({ ...b, value: sign * b.value })) : []);
      const delta = (A) => {
        const out = [];
        const before = new Set(BON.equipped), after = new Set(BON.equipped);
        for (const x of slots) if (A[x.Id] !== cur[x.Id]) { out.push(...bonusOfItem(A[x.Id], 1), ...bonusOfItem(cur[x.Id], -1)); if (cur[x.Id]) after.delete(cur[x.Id]); if (A[x.Id]) after.add(A[x.Id]); }
        const touched = new Set([...Object.values(A), ...Object.values(cur)].filter(Boolean).flatMap((id) => setsOf[id] || []));
        for (const st of touched) {
          const n0 = (st.Items || []).filter((i) => before.has(short(i))).length, n1 = (st.Items || []).filter((i) => after.has(short(i))).length;
          for (const tier of st.Bonuses || []) { const a0 = n0 >= tier.ItemCount, a1 = n1 >= tier.ItemCount; if (a0 !== a1) out.push(...BON.bonusesOf(tier.Modifiers).map((b) => ({ ...b, value: (a1 ? 1 : -1) * b.value }))); }
        }
        return out;
      };
      const fits = (A) => { const n = {}; for (const id of Object.values(A)) if (id) { n[id] = (n[id] || 0) + 1; if (n[id] > (owned[id] || 0)) return false; } return true; };
      const memo = new Map();
      const score = (A) => { const k = JSON.stringify(A); if (memo.has(k)) return memo.get(k); const d = delta(A); const v = d.length ? value(skill, d) : null; const base = value(skill, []);
        const r = { xp: v ? v.xpAfter : base.xpBefore, gp: v ? v.gpAfter : base.gpBefore, best: v?.bestAfter || base.bestBefore }; memo.set(k, r); return r; };
      const better = (a, b) => a.xp > b.xp * 1.0005 || (a.xp >= b.xp * 0.9995 && a.gp > b.gp * 1.0005);
      let A = { ...cur }, S0 = score(A), S = S0;
      for (let pass = 0; pass < 3; pass++) {
        let moved = false;
        for (const x of slots) for (const id of cands[x.Id]) {
          if (id === A[x.Id]) continue;
          const B = { ...A, [x.Id]: id }; if (!fits(B)) continue;
          const sc = score(B); if (better(sc, S)) { A = B; S = sc; moved = true; }
        }
        if (!moved) break;
      }
      // whole sets you own pieces of
      for (const st of new Set(Object.keys(owned).flatMap((id) => setsOf[id] || []))) {
        const B = { ...A };
        for (const i of st.Items || []) { const id = short(i), T = toolOf(id); if (!owned[id] || !T || !canWear(T)) continue; const x = slots.find((y) => y.FitsType === T.FitsInSlot); if (x) B[x.Id] = id; }
        if (fits(B)) { const sc = score(B); if (better(sc, S)) { A = B; S = sc; } }
      }
      const changes = slots.filter((x) => A[x.Id] !== cur[x.Id]).map((x) => ({ slot: x.DisplayName || x.Id, from: cur[x.Id] ? itemName("MelvorBase:" + cur[x.Id]) : null, to: A[x.Id] ? itemName("MelvorBase:" + A[x.Id]) : null, id: A[x.Id] }));
      const xpGain = S0.xp > 0 ? S.xp / S0.xp - 1 : 0, gpGain = S0.gp > 0 ? S.gp / S0.gp - 1 : 0;
      if (changes.length && (xpGain > 1e-4 || gpGain > 1e-4)) gearSets.push({ skill, changes, xpGain, gpGain, bestAfter: S.best });
    }
    gearSets.sort((a, b) => b.xpGain + 0.5 * b.gpGain - (a.xpGain + 0.5 * a.gpGain));
  }

  // ---- Astrology: each constellation's next node pick ----
  const astroPicks = [];
  try {
    const A = require("./mechanics").astrologyState(O, components);
    const am = bySkill.Astrology;
    const nodeById = Object.fromEntries((O.AstrologyNode || []).map((n) => [n.Id, n]));
    const needsOf = (n) => (n.UnlockRequirements || []).filter((r) => short(r.Type) !== "Level" || lvl(short(r.Data?.Component?.Entity)) < r.Data.Level)
      .map((r) => short(r.Type) === "Level" ? short(r.Data.Component.Entity) + " " + r.Data.Level : needText(r));
    const worth = (n) => ({ ...worth0(n), needs: needsOf(n) });
    const worth0 = (n) => {
      const bon = BON.bonusesOf(n.Bonuses);
      const sk = short(bon[0]?.ctx?.Component?.Entity);
      if (!sk || !bySkill[sk]) return { skill: sk || null, xpGain: 0, gpGain: 0, text: n.Description || null };
      const v = value(sk, bon);
      return { skill: sk, xpGain: v.xpBefore > 0 ? v.xpAfter / v.xpBefore - 1 : 0, gpGain: v.gpBefore > 0 ? v.gpAfter / v.gpBefore - 1 : 0, text: n.Description || null, unvalued: !v.valued };
    };
    for (const k of O.AstrologyConstellation || []) {
      const st = A[k.Id]; if (!st) continue;
      const row = am?.rows?.find((r) => r.id === k.Id || r.name === k.DisplayName);
      if (!row?.unlocked && !st.knowledge) continue;
      const have = new Set([...st.minors, ...st.majors].map(short));
      const thr = k.MinorNodeUnlockKnowledge || [];
      const picks = thr.filter((t) => st.knowledge >= t).length, minorsHave = st.minors.length, majorsHave = st.majors.length;
      const per = k.MinorNodesPerMajorNode || 4;
      // the next node in each row (A1 before A2...), and the majors not taken yet
      const rowsNext = {};
      for (const id of (k.MinorNodes || []).map(short)) { if (have.has(id)) continue; const r = id.replace(k.Id, "").replace(/\d+$/, ""); if (!rowsNext[r]) rowsNext[r] = id; }
      const minorOpts = Object.values(rowsNext).map((id) => ({ id, name: k.DisplayName + " " + id.replace(k.Id, ""), ...worth(nodeById[id] || {}) })).sort((a, b) => b.xpGain + 0.5 * b.gpGain - (a.xpGain + 0.5 * a.gpGain));
      const majorOpts = (k.MajorNodes || []).map(short).filter((id) => !have.has(id)).map((id) => ({ id, name: k.DisplayName + " " + (nodeById[id]?.DisplayName || id), ...worth(nodeById[id] || {}) })).sort((a, b) => b.xpGain + 0.5 * b.gpGain - (a.xpGain + 0.5 * a.gpGain));
      const rank = (a, b) => b.xpGain + 0.5 * b.gpGain - (a.xpGain + 0.5 * a.gpGain);
      const okMinor = minorOpts.filter((o) => !o.needs.length).sort(rank), okMajor = majorOpts.filter((o) => !o.needs.length).sort(rank);
      const next = thr.find((t) => t > st.knowledge);
      const kHr = row?.knowledgeHr || 0;
      astroPicks.push({ constellation: k.DisplayName, id: k.Id, knowledge: st.knowledge, minors: minorsHave, majors: majorsHave,
        unspentMinor: Math.max(0, picks - minorsHave), unspentMajor: Math.max(0, Math.floor(minorsHave / per) - majorsHave),
        next, hoursToNext: next != null && kHr > 0 ? (next - st.knowledge) / kHr : null, knowledgeHr: kHr, xpPerHr: row?.xpPerHr || null,
        bestMinor: okMinor[0] || null, bestMajor: okMajor[0] || null, minorsToMajor: per - (minorsHave % per),
        blockedMinor: minorOpts.filter((o) => o.needs.length).map((o) => ({ name: o.name, needs: o.needs, xpGain: o.xpGain, skill: o.skill })),
        blockedMajor: majorOpts.filter((o) => o.needs.length).map((o) => ({ name: o.name, needs: o.needs })) });
    }
    astroPicks.sort((a, b) => (b.unspentMinor + b.unspentMajor) - (a.unspentMinor + a.unspentMajor) || ((b.bestMinor?.xpGain || 0) / ((b.hoursToNext ?? 1e9) + 0.5)) - ((a.bestMinor?.xpGain || 0) / ((a.hoursToNext ?? 1e9) + 0.5)));
  } catch (e) { astroPicks.push({ error: String(e) }); }

  // ---- potions worth brewing ----
  // each potion your Herblore can brew now, valued on that skill's own model (game rounding: products = whole part of
  // (base + flat) x (1 + %), at least 1) against the Herblore time to brew it. One potion per action event, from ConsumesOn.
  const brew = []; brew.skipped = [];
  try {
    const hm = bySkill.Herblore, hRows = Object.fromEntries((hm?.rows || []).map((r) => [r.id, r]));
    const minedBy = Object.fromEntries((O.MiningRecipe || []).map((r) => [r.Id, r]));
    const eventsHr = (type, r) => {
      if (!r) return null;
      const att = (r.actHr || r.perHr || 0) / (r.successRate || 1);
      switch (short(type)) {
        case "WoodcuttingDamageTree": return r.hitMs > 0 ? 3600e3 / r.hitMs : null;
        case "MiningMineRock": { const rec = minedBy[r.id]; return rec ? 3600e3 / miningStats(BON, rec).intervalMs : null; }
        case "ArtisanPerformStep": return (r.perHr || 0) * (r.steps || 1);
        case "ArtisanCreateRecipe": case "FiremakingBurnRecipe": case "AstrologyConstellationStudied": return r.perHr || null;
        case "CookRecipe": case "ThievingActionPerformed": case "FishingFishRecipe": case "GainExperience": return att || null;
        default: return null; // combat turns, farming plots, agility obstacles: not counted here
      }
    };
    const hBest = Math.max(1, ...(hm?.rows || []).filter((r) => r.unlocked).map((r) => r.xpPerHr || 0));
    const potions = O.Item.filter((x) => /Potion$/.test(short(x.Capabilities?.["MelvorBase:Toolbelt"]?.FitsInSlot)) && hRows[x.Id]);
    const bySlot = {};
    for (const it of potions) (bySlot[short(it.Capabilities["MelvorBase:Toolbelt"].FitsInSlot)] ||= []).push(it);
    for (const [slotType, list] of Object.entries(bySlot)) {
      const skill = slotType.replace(/Potion$/, "");
      if (!bySkill[skill] || bySkill[skill].passive || skill === "Combat") continue;
      const slot = (slotsOfType["MelvorBase:" + slotType] || slotsOfType[slotType] || [])[0];
      if (slot && slotLock(slot).length) { brew.skipped.push({ skill, why: "potion slot locked: " + slotLock(slot).join(" or ") }); continue; }
      const curId = slot ? tb["MelvorBase:" + slot.Id] ?? null : null;
      const curIt = curId ? O.Item.find((y) => y.Id === curId) : null;
      const lose = curIt ? BON.bonusesOf(curIt.Capabilities?.["MelvorBase:Toolbelt"]?.Bonuses).map((b) => ({ ...b, value: -b.value })) : [];
      const opts = []; let canBrew = 0, speeds = 0;
      for (const it of list) {
        const hr = hRows[it.Id];
        if (!hr.unlocked || !(hr.msPer > 0) || it.Id === curId) continue;
        canBrew++;
        const T = it.Capabilities["MelvorBase:Toolbelt"];
        const v = value(skill, [...BON.bonusesOf(T.Bonuses), ...lose]);
        const xpGain = v.xpBefore > 0 ? v.xpAfter / v.xpBefore - 1 : 0, gpGain = v.gpBefore > 0 ? v.gpAfter / v.gpBefore - 1 : 0;
        if (!(xpGain > 0.002)) continue;
        speeds++;
        const row = bySkill[skill].rows.find((r) => r.name === v.bestAfter);
        // one potion per trigger, unless a toolbelt preservation bonus saves it (game: ActiveToolbeltSlot.EquippedConsumesOnActivatedHandler)
        const keep = Math.min(1, BON.chance("MelvorBase:Toolbelt", "PreservationChance", { skill, Item: it.Id }) || 0);
        const perHr = Math.max(0, ...(T.ConsumesOn || []).map((c) => (eventsHr(c.Type, row) || 0) * (c.Data?.Chance ?? 1))) * (1 - keep);
        if (!(perHr > 0)) continue;
        const perBottle = (hr.items || {})["MelvorBase:" + it.Id] || 0;
        if (!(perBottle > 0)) continue;
        const bottlesHr = perHr / perBottle, brewH = bottlesHr * hr.msPer / 3600e3;
        // per hour of training with it: xpGain hours saved, minus the Herblore time to brew what it uses. Brewing trains
        // Herblore (needed for 99 anyway), so only the part slower than your best Herblore action counts as lost.
        const cost = brewH * Math.max(0, 1 - (hr.xpPerHr || 0) / hBest);
        const have = (bank["MelvorBase:" + it.Id] || 0);
        opts.push({
          id: it.Id, name: itemName2(it), skill, xpGain, gpGain, bestAfter: v.bestAfter, replaces: curIt ? itemName2(curIt) : null,
          usedPerHr: perHr, perBottle, brewMinPerHr: brewH * 60, net: xpGain - cost, cost, herbloreXpPerHr: bottlesHr * (hr.xpPerHr / Math.max(1e-9, hr.perHr)),
          have, hoursCovered: have / perHr,
          inputs: (hr.inputs || []).map((i) => ({ name: itemName(i.Item), perHr: i.Quantity * bottlesHr, inBank: bank[i.Item] || 0 })),
        });
      }
      opts.sort((a, b) => b.net - a.net);
      if (!opts.length) brew.skipped.push({ skill, why: !canBrew ? "no potion for it that your Herblore can brew yet" : !speeds ? "the potions you can brew don't speed up your best action" : "can't tell how fast it uses potions" });
      else if (opts[0].net <= 0) brew.skipped.push({ skill, why: opts[0].name + " costs more Herblore time than it saves", name: opts[0].name, xpGain: opts[0].xpGain, cost: opts[0].cost });
      if (opts.length && opts[0].net > 0) brew.push({ ...opts[0], others: opts.slice(1, 3).map((o) => ({ name: o.name, xpGain: o.xpGain, net: o.net })) });
    }
    brew.sort((a, b) => b.net - a.net);
  } catch (e) { brew.push({ error: String(e) }); }

  // ranking: XP gain per hour it takes to afford (gold at your best overnight rate + farming the materials)
  const score = (u) => (u.hours == null || !isFinite(u.hours) ? 0 : (u.xpGain + 0.25 * u.gpGain) / (u.hours + 0.25));
  for (const u of out) u.score = u.valued ? score(u) : 0;
  // star nodes you can work towards: the same score, with the time to the levels and the knowledge they ask for
  let nodes = [], stars = [];
  try { const env = { O, components, BON, lvl, value, fights, hoursTo, study: (K) => bySkill.Astrology?.rows.find((r) => r.id === K.Id) }; nodes = nodePlans(env); stars = starMap(env); } catch (e) { astroPicks.push({ error: String(e && e.stack || e) }); }
  const ranked = out.filter((u) => u.valued && u.hours != null && isFinite(u.hours)).sort((a, b) => b.score - a.score);
  // one slot takes one piece: the best one stays in the list, the others say whose place they share
  const took = new Map();
  const next = ranked.filter((u) => { if (!u.place) return true; const L = took.get(u.place) || []; took.set(u.place, L); if (L.length < Math.max(1, u.free)) { L.push(u.name); return true; } u.sameSlot = L[0]; return false; });
  const skills = {};
  for (const u of out) (skills[u.skill] = skills[u.skill] || []).push(u);
  for (const k of Object.keys(skills)) skills[k].sort((a, b) => (b.score - a.score) || ((a.hours ?? 1e9) - (b.hours ?? 1e9)));
  return {
    gold, wallet: Object.fromEntries(Object.entries(W).map(([k, v]) => [curName(k), v])), bestGpHr,
    best: [...next, ...nodes].sort((a, b) => b.score - a.score).slice(0, 12 + nodes.length), equipFree, equipLocked, slotsShut, gearError: out.gearError, bySkill: skills, gearSets, astroPicks, nodes, stars, brew, brewSkipped: brew.skipped,
    note: "Gain is how much faster your best action in that skill gets. The time is the gold you're short of at your best overnight GP/hr, plus gathering the missing materials. For star nodes it's the time to the levels and the knowledge they need.",
  };
}

module.exports = { upgradePlan, wallet, rareGpHr, goldRate };
