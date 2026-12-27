// Ranching planner: your lands, enclosures and animals as the save has them, and what every animal,
// treat, repair, enclosure, enclosure upgrade and land is worth. Rules from the game code:
//  - one global timer fires every hour: each animal with Hunger > 0 and Safety > 0 makes
//    max(0, (Q + flat) × (1 + %)) × Happiness of each product (×2 on a DoublingChance roll, per product),
//    and gives (BaseXP + flat) × (1 + %XP) × Happiness XP
//  - Happiness = max(0, 0.3·Hunger + 0.3·(Safety < 0.75 ? Safety : 1) + 0.4·Satisfaction − (sick ? 0.3 : 0) + FlatHappiness)
//  - Satisfaction = 0.5 (Hunger ≥ 0.5) + 0.4 (Safety ≥ 0.5) + each active treat + 0.04 if petted (animals that want pets)
//    + pack bonuses (enough of that animal in the enclosure)
//  - food timer (1 h): each animal eats its whole food list from the bank, unless FoodPreservationChance;
//    if it can't, Hunger drops by 0.1
//  - maintenance timer (1 h): each enclosure with animals loses 0.01 maintenance unless EnclosureMaintenanceSkipChance;
//    every animal's Safety = its enclosure's maintenance. Repairing sets it back to 1
//  - treats: every 24 h each animal takes each treat from the bank; if it could, that treat's satisfaction counts
//  - children (the first part of an animal's life) give −50% XP and products; adults roll a variant
//    (Chonky-type variants double products); animals die at the end of their lifespan and are re-bought if auto-buy is on
//  - pets last 48 h; the first pet of each animal gives 10 XP
//  - breeding: hourly, 0.01% × (animals of that type with happiness ≥ 0.75) × their average happiness,
//    only while the enclosure has room. The game stops checking at the first type with fewer than 2 animals.
const { statsFor, short, price } = require("./models");
const M = require("./mechanics");
const RA = "RanchingAction", HOUR = 3600000, TPS = 60;

// ---- save layout (RanchingPassiveComponent / ActiveRanchingLand / ActiveRanchingEnclosure / ActiveRanchingAnimal) ----
function reader(b) {
  let p = 0;
  const r = {
    get pos() { return p; }, set pos(v) { p = v; },
    bool() { return !!b[p++]; },
    i32() { const v = b.readInt32LE(p); p += 4; return v; },
    i64() { const v = b.readBigInt64LE(p); p += 8; return Number(v); },
    f64() { const v = b.readDoubleLE(p); p += 8; return v; },
    str() { let len = 0, sh = 0, c; do { c = b[p++]; len |= (c & 0x7f) << sh; sh += 7; } while (c & 0x80); const s = b.toString("utf8", p, p + len); p += len; return s; },
    tick() { return { auto: r.bool(), state: r.i32(), wait: r.i32(), left: r.i32() }; },
    queued() { return { auto: r.bool(), state: r.i32(), wait: r.i32(), at: r.i64(), paused: r.i32() }; },
  };
  return r;
}
function parseRanch(hex) {
  const b = Buffer.from(hex || "", "hex"), r = reader(b), o = { lands: [] };
  if (!b.length) return o;
  o.maintenanceTimer = r.tick(); o.foodTimer = r.tick(); o.productTimer = r.tick(); o.treatTimer = r.tick();
  for (let i = 0; i < 9; i++) r.bool(); // tutorial flags
  o.tick = r.i64();
  const nl = r.i32();
  for (let i = 0; i < nl; i++) {
    const id = short(r.str()), size = r.i32(), s = r.pos;
    const L = { id, owned: r.bool(), hasEnclosure: r.bool(), animals: [], autoBuy: [], upgrades: [] };
    if (L.hasEnclosure) {
      L.enclosure = short(r.str()); r.i32();
      L.breedTimer = r.queued(); L.maintenance = r.f64();
      const na = r.i32();
      for (let k = 0; k < na; k++) {
        const aid = short(r.str()), as = r.i32(), s2 = r.pos;
        const a = { animal: aid, sick: r.bool(), hunger: r.f64(), safety: r.f64(), satisfaction: r.f64(), wantsPets: r.bool(), pets: r.i32(), variant: short(r.str()), treats: {} };
        const nt = r.i32(); for (let t = 0; t < nt; t++) { const v = r.bool(); a.treats[short(r.str())] = v; }
        a.lifeMin = r.f64(); a.growMin = r.f64(); a.petMin = r.f64();
        r.pos = s2 + as; L.animals.push(a);
      }
      const nb = r.i32(); for (let k = 0; k < nb; k++) L.autoBuy.push(short(r.str()));
      r.queued();
      const nu = r.i32(); for (let k = 0; k < nu; k++) L.upgrades.push(short(r.str()));
    }
    r.pos = s + size; o.lands.push(L);
  }
  const nv = r.i32(); o.variantsSeen = {}; for (let i = 0; i < nv; i++) { const c = r.i32(); o.variantsSeen[short(r.str())] = c; }
  const nbl = r.i32(); o.blacklist = []; for (let i = 0; i < nbl; i++) o.blacklist.push(short(r.str()));
  return o;
}

// the whole items an hour gives on average: q is each animal's average, doubling included (so every hour's total differs a
// little when something can double: 400 even draws of it)
function wholeOf(list) {
  if (!list.some((x) => x.dbl > 0 && x.dbl < 1)) return Math.floor(list.reduce((a, x) => a + x.q, 0) + 1e-9);
  let seed = 1, sum = 0; const roll = () => (seed = (seed * 48271) % 2147483647) / 2147483647;
  for (let k = 0; k < 400; k++) sum += Math.floor(list.reduce((a, x) => a + (x.q / (1 + x.dbl)) * (roll() < x.dbl ? 2 : 1), 0) + 1e-9);
  return sum / 400;
}

const BY = new WeakMap(); // lists by id, once per game data
function ranchPlan({ O, components, BON, levelOf, bank = {}, models = [], extra = [], extraSources = {} }) {
  const comp = components["MelvorBase:Ranching"];
  if (!comp) return null;
  const level = levelOf(comp.Experience || 0);
  const R = parseRanch(comp.Passive?._raw);
  const by = (list) => (list ? BY.get(list) || BY.set(list, Object.fromEntries(list.map((x) => [x.Id, x]))).get(list) : {});
  const A = by(O.RanchingAnimal), V = by(O.RanchingAnimalVariant), E = by(O.RanchingEnclosure), U = by(O.RanchingEnclosureUpgrade), LAND = by(O.RanchingLand), ITEM = by(O.Item);
  const have = (id) => bank["MelvorBase:" + short(id)] || 0;
  const P = (id) => price(O, "MelvorBase:" + short(id));
  const nm = (id) => { const x = ITEM[short(id)]; return x?.DisplayName?.Singular || x?.DisplayName || short(id); };
  const aName = (an) => an.DisplayName?.Singular || an.Id, aPlural = (an) => an.DisplayName?.Plural || an.Id + "s";
  const levelIn = (ent) => levelOf(components[ent]?.Experience || 0);
  const owned = BON.ownedShop || new Set();
  const reqs = (x) => (x?.Requirements || []).map((q) => {
    const t = short(q.Type), d = q.Data || {};
    if (t === "Level") { const sk = short(d.Component?.Entity); return { text: sk + " " + d.Level, ok: levelIn(d.Component?.Entity) >= d.Level, level: sk === "Ranching" ? d.Level : null }; }
    if (t === "ShopPurchase") { const id = short(d.ShopPurchase); return { text: O.ShopPurchase.find((s) => s.Id === id)?.DisplayName || id, ok: owned.has(id) || owned.has("MelvorBase:" + id) }; }
    const s = M.statReq(O, q, BON.statOf, components);
    if (s) return { text: s.text.charAt(0).toUpperCase() + s.text.slice(1), ok: s.ok };
    return { text: t.replace(/([a-z])([A-Z])/g, "$1 $2"), ok: false }; // a kind we can't read: don't send you to something the game may refuse
  });
  const lvlOf = (x) => reqs(x).find((q) => q.level)?.level || 1;
  const reqOk = (x) => reqs(x).every((q) => q.ok !== false);
  const costOf = (costs) => {
    const items = (costs?.Items || []).map((c) => ({ id: short(c.Item), name: nm(c.Item), qty: c.Quantity, have: have(c.Item), gp: c.Quantity * P(c.Item) }));
    const gp = (costs?.Currencies || []).filter((c) => /GoldPieces/.test(c.Currency)).reduce((a, c) => a + c.Quantity, 0);
    return { items, gp, gpTotal: gp + items.reduce((a, i) => a + i.gp, 0), canAfford: items.every((i) => i.have >= i.qty) && gold >= gp };
  };
  const gold = (() => { try { return require("./upgrades").wallet(components)["MelvorBase:GoldPieces"] || 0; } catch { return 0; } })();
  const bonusesOf = (obj) => M.collectBonuses(obj);
  const bonusText = (list) => list.map((b) => ({ stat: b.name, value: b.value }));

  // ---- global timers and stats ----
  const G = statsFor(BON, "Ranching", {}, extra);
  const maintH = Math.floor(HOUR * (1 + G(RA, "PercentMaintenanceInterval"))) / HOUR;
  const foodH = Math.floor(HOUR * (1 + G(RA, "PercentFoodConsumptionInterval"))) / HOUR;

  // one animal's hourly numbers. st: hunger, safety, satisfaction, sick; variant; enclosure upgrades
  function rate(an, { variant, upgrades = [], hunger = 1, safety = 1, satisfaction, sick = false, ex = [] } = {}) {
    const vb = variant ? bonusesOf(V[variant]?.SelfBonuses) : [];
    const ub = upgrades.flatMap((u) => bonusesOf(U[u]?.Bonuses));
    const s = statsFor(BON, "Ranching", { Animal: "MelvorBase:" + an.Id }, [...extra, ...vb, ...ub, ...ex]);
    const happy = Math.max(0, 0.3 * hunger + 0.3 * (safety < 0.75 ? safety : 1) + 0.4 * satisfaction - (sick ? 0.3 : 0) + s(RA, "FlatHappiness"));
    const xpEach = (an.BaseExperience + s("Experience", "FlatXPGained")) * (1 + s("Experience", "PercentXPGained"));
    const makes = hunger > 0 && safety > 0, dbl = Math.min(1, s(RA, "DoublingChance")), pq = s(RA, "PercentProductQuantity"), fq = s(RA, "FlatProductQuantity");
    const items = {};
    for (const p of an.Products || []) items[short(p.Item)] = makes ? Math.max(0, (p.Quantity + fq) * (1 + pq)) * happy * (1 + dbl) : 0;
    const fp = Math.min(1, s(RA, "FoodPreservationChance"));
    const food = {}; for (const f of an.Eats || []) food[short(f.Item)] = f.Quantity * (1 - fp) / foodH;
    const lifeH = Math.floor(an.LifespanInterval * (1 + s(RA, "PercentLifespanInterval"))) / HOUR;
    const childH = Math.floor(an.BaseVariantInterval * (1 + s(RA, "PercentBaseVariantInterval"))) / HOUR;
    return { happy, xpEach, xpHr: xpEach * happy, items, gpHr: Object.entries(items).reduce((a, [i, q]) => a + q * P(i), 0), food, foodGp: Object.entries(food).reduce((a, [i, q]) => a + q * P(i), 0), dbl, fp, lifeH, childH, pq };
  }
  const pack = (an, n) => (an.PackSatisfactionBonuses || []).filter((p) => n >= p.AnimalCount).reduce((a, p) => a + p.Satisfaction, 0);
  const treatsOf = (an) => (an.Treats || []).filter((t) => !R.blacklist?.includes(short(t.Item)));
  // satisfaction an animal gets fed, repaired, petted, with the treats you can supply and n of its kind together
  const idealSat = (an, n, treats = "bank") => 0.9 + (an.RequiresPets ? 0.04 : 0) + pack(an, n) +
    treatsOf(an).filter((t) => treats === "all" || (treats === "bank" && have(t.Item) >= t.Quantity)).reduce((a, t) => a + t.Satisfaction, 0);
  const buyPrice = (an) => (an.PurchaseCosts?.Currencies || []).filter((c) => /GoldPieces/.test(c.Currency)).reduce((a, c) => a + c.Quantity, 0);
  const adultVariants = (an) => (an.Variants || []).filter((v) => short(v.Variant) !== short(an.BaseVariant));
  // average adult (over the variant roll) and a whole life slot: child phase + adult phase + the XP for adding it
  function slot(an, n, opts = {}) {
    const sat = opts.satisfaction ?? idealSat(an, n, opts.treats);
    const child = rate(an, { ...opts, variant: short(an.BaseVariant), satisfaction: sat });
    const W = adultVariants(an).reduce((a, v) => a + v.Weight, 0) || 1;
    const adult = { xpHr: 0, gpHr: 0, items: {} };
    for (const v of adultVariants(an)) { const x = rate(an, { ...opts, variant: short(v.Variant), satisfaction: sat }), w = v.Weight / W; adult.xpHr += w * x.xpHr; adult.gpHr += w * x.gpHr; for (const [i, q] of Object.entries(x.items)) adult.items[i] = (adult.items[i] || 0) + w * q; }
    const L = child.lifeH, C = Math.min(L, child.childH);
    const addXp = child.xpEach; // adding an animal: base XP with the child's −50%
    const items = {}; for (const i of new Set([...Object.keys(adult.items), ...Object.keys(child.items)])) items[i] = ((child.items[i] || 0) * C + (adult.items[i] || 0) * (L - C)) / L;
    return {
      happy: child.happy, adultXpHr: adult.xpHr, childXpHr: child.xpHr, adultGpHr: adult.gpHr,
      xpHr: (child.xpHr * C + adult.xpHr * (L - C) + addXp) / L, gpHr: (child.gpHr * C + adult.gpHr * (L - C)) / L, items,
      foodGp: child.foodGp, food: child.food, lifeH: L, childH: C, rebuyHr: buyPrice(an) / L,
      treatGp: treatsOf(an).filter((t) => opts.treats === "all" || have(t.Item) >= t.Quantity).reduce((a, t) => a + t.Quantity * P(t.Item), 0) / 24,
    };
  }

  // ---- enclosure families (tier I → top) ----
  const isUpgradeOf = new Set(O.RanchingEnclosure.map((e) => short(e.UpgradesTo)).filter(Boolean));
  const families = O.RanchingEnclosure.filter((e) => !isUpgradeOf.has(e.Id)).map((e0) => {
    const tiers = []; for (let e = e0; e; e = E[short(e.UpgradesTo)]) tiers.push(e);
    return { id: e0.Id, name: e0.DisplayName.replace(/\s+[IVX]+$/, ""), icon: e0.Icon, animals: (e0.Animals || []).map(short), tiers };
  });
  const familyOf = (encId) => families.find((f) => f.tiers.some((t) => t.Id === encId));
  const tierInfo = (e) => ({ id: e.Id, name: e.DisplayName, limit: e.AnimalLimit, level: lvlOf(e), reqs: reqs(e).filter((q) => !q.ok).map((q) => q.text), ok: reqOk(e), cost: costOf(e.Costs) });
  // the animal that gives the most XP per slot in an enclosure of n slots
  const bestFor = (fam, n) => fam.animals.map((id) => A[id]).filter((an) => an && reqOk(an)).map((an) => ({ an, s: slot(an, n) })).sort((a, b) => b.s.xpHr - a.s.xpHr)[0] || null;

  // ---- your lands ----
  const out = { level, lands: [], animals: [], families: [], buy: [], tips: [], products: [], food: [], treats: [] };
  const all = []; // every live animal with its numbers
  const landList = O.RanchingLand.map((d) => R.lands.find((l) => l.id === d.Id) || { id: d.Id, owned: false, hasEnclosure: false, animals: [] });
  for (const L of landList) {
    const d = LAND[L.id], row = { id: L.id, name: d?.DisplayName || L.id, owned: L.owned, cost: costOf(d?.Costs).gp, level: lvlOf(d), levelOk: reqOk(d) };
    if (L.hasEnclosure) {
      const e = E[L.enclosure], fam = familyOf(L.enclosure);
      const ub = L.upgrades.flatMap((u) => bonusesOf(U[u]?.Bonuses));
      const skip = Math.min(1, statsFor(BON, "Ranching", {}, [...extra, ...ub])(RA, "EnclosureMaintenanceSkipChance"));
      const lossHr = L.animals.length ? 0.01 * (1 - skip) / maintH : 0;
      const repairAt = (m) => (e.Costs?.Items || []).map((c) => ({ id: short(c.Item), name: nm(c.Item), qty: Math.max(1, Math.ceil(Math.floor(c.Quantity / 1000) * 100 * (1 - m))), have: have(c.Item) }));
      const counts = {}; for (const a of L.animals) counts[a.animal] = (counts[a.animal] || 0) + 1;
      const groups = {};
      for (const a of L.animals) {
        const an = A[a.animal]; if (!an) continue;
        const x = rate(an, { variant: a.variant, upgrades: L.upgrades, hunger: a.hunger, safety: a.safety, satisfaction: a.satisfaction, sick: a.sick });
        const child = a.variant === short(an.BaseVariant);
        const rec = { land: L.id, animal: a.animal, an, child, auto: L.autoBuy.includes(a.animal), ...a, ...x };
        all.push(rec);
        const k = a.animal + "|" + a.variant;
        const g = (groups[k] = groups[k] || { animal: a.animal, name: aName(an), variant: a.variant, variantName: V[a.variant]?.DisplayName || a.variant, icon: V[a.variant]?.Icon || an.Icon, child, count: 0, xpHr: 0, gpHr: 0, happy: 0, items: {}, dieH: Infinity, growH: null, wantPets: 0, petH: null, unpetted: 0, treats: {} });
        g.count++; g.xpHr += x.xpHr; g.gpHr += x.gpHr; g.happy += x.happy;
        for (const [i, q] of Object.entries(x.items)) g.items[i] = (g.items[i] || 0) + q;
        g.dieH = Math.min(g.dieH, a.lifeMin / 60);
        if (child && a.growMin > 0) g.growH = Math.min(g.growH ?? Infinity, a.growMin / 60);
        if (an.RequiresPets) { if (a.wantsPets) g.wantPets++; else g.petH = Math.min(g.petH ?? Infinity, a.petMin / 60); if (!a.pets) g.unpetted++; (g.petIn = g.petIn || []).push(a.wantsPets ? 0 : a.petMin / 60); }
        for (const [t, on] of Object.entries(a.treats)) g.treats[t] = g.treats[t] || on;
      }
      for (const g of Object.values(groups)) { g.happy /= g.count; g.treats = Object.entries(g.treats).map(([t, on]) => ({ id: t, name: nm(t), on })); }
      // breeding, as the game checks it
      let breed = { can: false, why: "" };
      if (L.animals.length >= e.AnimalLimit) breed.why = "full";
      else for (const id of (e.Animals || []).map(short)) {
        const n = counts[id] || 0;
        if (n < 2) { breed.why = n ? `only 1 ${aName(A[id])}` : `no ${aPlural(A[id])}` ; if ((e.Animals || []).length > 1 && id !== short(e.Animals[e.Animals.length - 1])) breed.why += " (the game stops checking here, so nothing else in this enclosure breeds either)"; break; }
        const recs = all.filter((r) => r.land === L.id && r.animal === id), happy = recs.filter((r) => r.happy >= 0.75).length, avg = recs.reduce((a, r) => a + r.happy, 0) / n;
        breed = { can: true, chanceHr: 0.0001 * happy * avg, animal: aName(A[id]) }; break;
      }
      const next = e.UpgradesTo ? E[short(e.UpgradesTo)] : null;
      const xpHr = Object.values(groups).reduce((a, g) => a + g.xpHr, 0);
      Object.assign(row, {
        enclosure: { id: e.Id, name: e.DisplayName, icon: e.Icon, limit: e.AnimalLimit, fits: (e.Animals || []).map((id) => aName(A[short(id)])), fitIds: (e.Animals || []).map(short) },
        family: fam?.id, animals: Object.values(groups).sort((a, b) => a.child - b.child || b.count - a.count), count: L.animals.length,
        maintenance: L.maintenance, skip, lossHr, to75H: lossHr ? Math.max(0, (L.maintenance - 0.75) / lossHr) : null, to50H: lossHr ? Math.max(0, (L.maintenance - 0.5) / lossHr) : null,
        repairNow: repairAt(L.maintenance), repairAt75: repairAt(0.75),
        upgrades: L.upgrades.map((u) => ({ id: u, name: U[u]?.DisplayName || u, effects: bonusText(bonusesOf(U[u]?.Bonuses)) })),
        autoBuy: L.autoBuy.map((id) => aName(A[id] || { Id: id })), breed, xpHr, gpHr: Object.values(groups).reduce((a, g) => a + g.gpHr, 0),
        next: next ? tierInfo(next) : null,
      });
    } else row.empty = L.owned;
    out.lands.push(row);
  }

  // every hour the game adds up what all your animals make of an item, then drops the part below one
  // (RanchingPassiveComponent's product timer): 5.93 Honey an hour is 5
  const makes = {}; for (const r of all) for (const [i, q] of Object.entries(r.items)) if (q > 0) (makes[i] = makes[i] || []).push({ q, dbl: r.dbl });
  const kept = {}; for (const [i, list] of Object.entries(makes)) { const t = list.reduce((a, x) => a + x.q, 0); kept[i] = wholeOf(list) / t; }
  const whole = (o) => { let gp = 0; for (const i of Object.keys(o.items)) { o.items[i] *= kept[i] ?? 1; gp += o.items[i] * P(i); } o.gpHr = gp; };
  for (const r of all) whole(r);
  for (const l of out.lands) if (l.animals) { for (const g of l.animals) whole(g); l.gpHr = l.animals.reduce((a, g) => a + g.gpHr, 0); }

  // ---- every animal ----
  for (const an of O.RanchingAnimal) {
    const fams = families.filter((f) => f.animals.includes(an.Id));
    const mine = all.filter((r) => r.animal === an.Id);
    // pack size: the biggest enclosure of yours it lives in, else the first tier
    const myEncl = out.lands.filter((l) => l.enclosure && fams.some((f) => f.id === l.family));
    const n = myEncl.length ? Math.max(...myEncl.map((l) => l.enclosure.limit)) : (fams[0]?.tiers[0]?.AnimalLimit || 1);
    const s = slot(an, n, { treats: "bank" }), sAll = slot(an, n, { treats: "all" });
    out.animals.push({
      id: an.Id, name: aName(an), icon: an.Icon, level: lvlOf(an), unlocked: reqOk(an), reqs: reqs(an).filter((q) => q.ok !== true).map((q) => q.text),
      owned: mine.length, enclosures: fams.map((f) => f.name), packAt: n,
      xpAdult: s.adultXpHr, xpSlot: s.xpHr, xpSlotAllTreats: sAll.xpHr, happy: s.happy, happyAllTreats: sAll.happy,
      items: Object.entries(s.items).map(([i, q]) => ({ id: i, name: nm(i), perHr: q, gp: P(i) })), gpSlot: s.gpHr,
      food: Object.entries(s.food).map(([i, q]) => ({ id: i, name: nm(i), perHr: q, have: have(i) })), foodGp: s.foodGp, treatGp: s.treatGp,
      buy: buyPrice(an), lifeH: s.lifeH, childH: s.childH, rebuyHr: s.rebuyHr, netSlot: s.gpHr - s.foodGp - s.rebuyHr - s.treatGp,
      treats: treatsOf(an).map((t) => ({ id: short(t.Item), name: nm(t.Item), qty: t.Quantity, sat: t.Satisfaction, have: have(t.Item), gpDay: t.Quantity * P(t.Item) })),
      pets: !!an.RequiresPets, packs: (an.PackSatisfactionBonuses || []).map((p) => ({ n: p.AnimalCount, sat: p.Satisfaction })),
      chonky: adultVariants(an).filter((v) => bonusesOf(V[short(v.Variant)]?.SelfBonuses).some((b) => b.name === "PercentProductQuantity" && b.value > 0)).reduce((a, v) => a + v.Weight, 0) / (adultVariants(an).reduce((a, v) => a + v.Weight, 0) || 1),
    });
  }
  out.animals.sort((a, b) => (b.unlocked - a.unlocked) || b.xpSlot - a.xpSlot);

  // ---- what to build / buy ----
  const nextLand = landList.find((l) => !l.owned);
  const buyRow = (o) => out.buy.push({ ...o, perMil: o.xpHr > 0 && o.costGp > 0 ? o.xpHr / (o.costGp / 1e6) : null });
  for (const l of out.lands.filter((x) => x.enclosure && x.next)) {
    const fam = families.find((f) => f.id === l.family), b = bestFor(fam, l.next.limit);
    const add = l.next.limit - l.enclosure.limit, b0 = bestFor(fam, l.enclosure.limit);
    // a bigger herd is a happier one: the animals already there gain too
    const more = b && b0?.an === b.an ? l.enclosure.limit * Math.max(0, b.s.xpHr - b0.s.xpHr) : 0;
    buyRow({ kind: "upgrade", what: `${l.name}: ${l.enclosure.name} → ${l.next.name}`, detail: `+${add} slot${add > 1 ? "s" : ""}${b ? ` (${aPlural(b.an)}, ${b.s.xpHr.toFixed(0)} XP/hr each over a life)` : ""}`, xpHr: b ? add * b.s.xpHr + more : 0, gpHr: b ? add * (b.s.gpHr - b.s.foodGp - b.s.rebuyHr) : 0, cost: l.next.cost, costGp: l.next.cost.gpTotal, ok: l.next.ok, reqs: l.next.reqs, add, animalCost: b ? add * buyPrice(b.an) : 0 });
  }
  const sumCosts = (list) => { const items = {}; let gp = 0, gpTotal = 0; for (const c of list) { gp += c.gp; gpTotal += c.gpTotal; for (const i of c.items) { const x = (items[i.id] = items[i.id] || { ...i, qty: 0, gp: 0 }); x.qty += i.qty; x.gp += i.gp; } }
    const it = Object.values(items); return { items: it, gp, gpTotal, canAfford: it.every((i) => i.have >= i.qty) && gold >= gp }; };
  const buildOptions = families.map((f) => {
    let k = -1; while (k + 1 < f.tiers.length && reqOk(f.tiers[k + 1])) k++;
    if (k < 0) return null;
    const t = f.tiers[k], b = bestFor(f, t.AnimalLimit);
    return b && { f, t, t0: f.tiers[0], steps: k + 1, b, info: { ok: true, cost: sumCosts(f.tiers.slice(0, k + 1).map((x) => costOf(x.Costs))) } };
  }).filter(Boolean);
  const buildText = (x) => x.steps > 1 ? `${x.t0.DisplayName}, upgraded to ${x.t.DisplayName}` : x.t.DisplayName;
  for (const l of out.lands.filter((x) => x.empty)) for (const x of buildOptions.filter((y) => y.info.ok).sort((a, b) => b.t.AnimalLimit * b.b.s.xpHr - a.t.AnimalLimit * a.b.s.xpHr).slice(0, 3))
    buyRow({ kind: "build", animalCost: x.t.AnimalLimit * buyPrice(x.b.an), what: `${l.name}: build ${buildText(x)}`, detail: `${x.t.AnimalLimit} ${aPlural(x.b.an)} at ${x.b.s.xpHr.toFixed(0)} XP/hr each over a life`, xpHr: x.t.AnimalLimit * x.b.s.xpHr, gpHr: x.t.AnimalLimit * (x.b.s.gpHr - x.b.s.foodGp - x.b.s.rebuyHr), cost: x.info.cost, costGp: x.info.cost.gpTotal, ok: true, reqs: [], first: x.steps > 1 ? { name: x.t0.DisplayName, cost: sumCosts([costOf(x.t0.Costs)]), xpHr: x.t0.AnimalLimit * (bestFor(x.f, x.t0.AnimalLimit)?.s.xpHr || 0) } : null });
  if (nextLand) {
    const d = LAND[nextLand.id], c = costOf(d.Costs), best = buildOptions.filter((y) => y.info.ok).sort((a, b) => b.t.AnimalLimit * b.b.s.xpHr - a.t.AnimalLimit * a.b.s.xpHr)[0];
    buyRow({ kind: "land", what: `Buy ${d.DisplayName}`, detail: best ? `then build ${buildText(best)} for ${best.t.AnimalLimit} ${aPlural(best.b.an)} (${cost0(best.info.cost)} more)` : "nothing to build on it yet", xpHr: best ? best.t.AnimalLimit * best.b.s.xpHr : 0, gpHr: best ? best.t.AnimalLimit * (best.b.s.gpHr - best.b.s.foodGp - best.b.s.rebuyHr) : 0, cost: c, costGp: c.gpTotal + (best ? best.info.cost.gpTotal : 0), then: best ? best.info.cost : null, ok: reqOk(d), reqs: reqs(d).filter((q) => !q.ok).map((q) => q.text) });
  }
  function cost0(c) { return [c.gp ? Math.round(c.gp).toLocaleString() + " GP" : "", ...c.items.map((i) => i.qty + " " + i.name)].filter(Boolean).join(", ") || "free"; }
  // enclosure upgrades (supports, bedding): exact re-run of that enclosure's animals with the upgrade added
  for (const l of out.lands.filter((x) => x.enclosure && x.count)) for (const u of O.RanchingEnclosureUpgrade.filter((u) => !l.upgrades.some((x) => x.id === u.Id))) {
    const recs = all.filter((r) => r.land === l.id), ub = bonusesOf(u.Bonuses);
    const after = recs.reduce((a, r) => a + rate(r.an, { variant: r.variant, upgrades: [...l.upgrades.map((x) => x.id), u.Id], hunger: r.hunger, safety: r.safety, satisfaction: r.satisfaction, sick: r.sick }).xpHr, 0);
    const xpGain = after - l.xpHr, c = costOf(u.Costs);
    const skipUp = ub.filter((b) => b.name === "EnclosureMaintenanceSkipChance").reduce((a, b) => a + b.value, 0);
    buyRow({ kind: "enclosure-upgrade", what: `${l.name}: ${u.DisplayName}`, detail: [bonusText(ub).map((b) => b.stat + " " + b.value).join(", "), skipUp ? `maintenance lasts ${((1 - l.skip) / Math.max(1e-9, 1 - Math.min(1, l.skip + skipUp))).toFixed(2)}× longer` : ""].filter(Boolean).join(" · "), effects: bonusText(ub), xpHr: xpGain, gpHr: 0, cost: c, costGp: c.gpTotal, ok: reqOk(u), reqs: reqs(u).filter((q) => !q.ok).map((q) => q.text), upgrade: true });
  }
  // what you can build right now comes first: the materials, and the GP for the animals too (land: for what goes on it as well)
  for (const b of out.buy) { b.ready = !!(b.ok && b.cost.canAfford && (b.kind !== "land" || (b.then && b.then.canAfford && gold >= b.cost.gp + b.then.gp)) && gold >= b.cost.gp + (b.animalCost || 0)); delete b.then; }
  out.buy.sort((a, b) => (b.ok - a.ok) || (b.ready - a.ready) || (b.perMil ?? -1) - (a.perMil ?? -1) || b.xpHr - a.xpHr);

  // ---- totals, products, food, treats ----
  const sum = (f) => all.reduce((a, r) => a + f(r), 0);
  const items = {}; for (const r of all) for (const [i, q] of Object.entries(r.items)) items[i] = (items[i] || 0) + q;
  out.products = Object.entries(items).map(([i, q]) => ({ id: i, name: nm(i), perHr: q, perDay: q * 24, gp: P(i), have: have(i) })).sort((a, b) => b.perHr * b.gp - a.perHr * a.gp);
  const food = {}; for (const r of all) for (const [i, q] of Object.entries(r.food)) food[i] = (food[i] || 0) + q;
  const sources = (item) => { const id = "MelvorBase:" + item, o = []; for (const m of models) for (const r of m.rows || []) { const q = r.items?.[id]; if (r.unlocked && q > 0 && r.perHr > 0) o.push({ how: m.skill + ": " + r.name, perHr: q * r.perHr }); } for (const x of extraSources[item] || []) o.push(x); return o.sort((a, b) => b.perHr - a.perHr).slice(0, 3); };
  out.food = Object.entries(food).map(([i, q]) => ({ id: i, name: nm(i), perHr: q, have: have(i), hours: q > 0 ? have(i) / q : null, gpHr: q * P(i), sources: sources(i), eaters: [...new Set(all.filter((r) => r.food[i]).map((r) => aPlural(r.an)))] }));
  // treats: what each one adds for the animals you have, and what it costs a day
  const types = [...new Set(all.map((r) => r.animal))];
  for (const id of types) {
    const an = A[id], recs = all.filter((r) => r.animal === id);
    for (const t of treatsOf(an)) {
      const tid = short(t.Item), on = recs.filter((r) => r.treats[tid]).length;
      const gain = recs.reduce((a, r) => a + r.xpEach * 0.4 * t.Satisfaction, 0); // each point of satisfaction is 0.4 happiness
      out.treats.push({ animal: aPlural(an), id: tid, name: nm(tid), sat: t.Satisfaction, count: recs.length, active: on, missXp: recs.reduce((a, r) => a + (r.treats[tid] ? 0 : r.xpEach * 0.4 * t.Satisfaction), 0), have: have(tid), perDay: t.Quantity * recs.length, gpDay: t.Quantity * recs.length * P(tid), xpHr: gain, daysLeft: have(tid) / (t.Quantity * recs.length), sources: sources(tid) });
    }
  }
  out.treats.sort((a, b) => b.xpHr - a.xpHr);
  const rebuyHr = sum((r) => (r.auto ? buyPrice(r.an) / r.lifeH : 0));
  const treatGp = out.treats.filter((t) => t.have >= t.perDay / t.count).reduce((a, t) => a + t.gpDay / 24, 0);
  const cap = out.lands.filter((l) => l.enclosure).reduce((a, l) => a + l.enclosure.limit, 0);
  const tm = (t) => (t && t.state === 2 ? t.left / TPS / 60 : null);
  out.timers = { productMin: tm(R.productTimer), foodMin: tm(R.foodTimer), maintMin: tm(R.maintenanceTimer), treatMin: tm(R.treatTimer), maintH, foodH };
  out.totals = {
    xpHr: sum((r) => r.xpHr), gpHr: sum((r) => r.gpHr), foodGp: out.food.reduce((a, f) => a + f.gpHr, 0), rebuyHr, treatGp,
    animals: all.length, capacity: cap, landsOwned: landList.filter((l) => l.owned).length, landsTotal: landList.length, gold,
    best: bestPossible(),
  };
  out.totals.netHr = out.totals.gpHr - out.totals.foodGp - rebuyHr - treatGp;
  // your enclosures with every animal fed, repaired, petted and given the treats in your bank
  function bestPossible() {
    let x = 0;
    for (const l of out.lands.filter((q) => q.enclosure)) { const b = bestFor(families.find((f) => f.id === l.family), l.enclosure.limit); if (b) x += l.enclosure.limit * b.s.xpHr; }
    return x;
  }

  // ---- tips: a title, one line of detail, an icon and the gain if there is one ----
  const tips = out.tips, H = (h) => (h < 1 ? Math.round(h * 60) + " min" : h < 48 ? h.toFixed(0) + " h" : (h / 24).toFixed(1) + " days");
  const K = (n) => (n >= 10000 ? Math.round(n / 1000) + "k" : Math.round(n).toLocaleString());
  const icI = (id) => ITEM[short(id)]?.Icon || null;
  const soon = [], worn = [];
  const andList = (L) => (L.length > 1 ? L.slice(0, -1).join(", ") + " and " + L[L.length - 1] : L.join(""));
  // nothing can live anywhere yet: the first land comes first
  if (!landList.some((l) => l.owned) && nextLand) { const d = LAND[nextLand.id], gp = costOf(d.Costs).gp; tips.push({ kind: "warn", icon: null, title: `Buy ${d.DisplayName}`, sub: (reqOk(d) ? "" : "needs Ranching " + lvlOf(d) + " · ") + K(gp) + " GP" + (gp > gold ? ", you have " + K(gold) : "") + ", then build an enclosure on it" }); }
  for (const l of out.lands) {
    if (l.empty) {
      // the tip names what to do now: build the first tier if you can, else get what it is short of
      const b = out.buy.filter((x) => x.kind === "build" && x.what.startsWith(l.name + ":")).sort((x, y) => y.xpHr - x.xpHr)[0];
      const short = (c) => [...c.items.filter((i) => i.have < i.qty).map((i) => K(i.qty - i.have) + " " + i.name), gold < c.gp ? K(c.gp - gold) + " GP" : ""].filter(Boolean);
      const name0 = b ? b.what.split(": build ")[1].split(", ")[0] : "", c0 = b ? (b.first ? b.first.cost : b.cost) : null, miss0 = c0 ? short(c0) : [], missAll = b ? short(b.cost) : [];
      const up = b ? b.what.split(": build ")[1].split(", ").slice(1).join(", ").replace(/^upgraded to /, "then upgrade to ") : "";
      // the gain is what the first pen gives while the bigger one is still out of reach
      const now = b ? (b.first && missAll.length ? b.first.xpHr : b.xpHr) : 0;
      const two = (L) => L.length > 2 ? L.slice(0, 2).join(", ") + " and more" : L.join(" and ");
      tips.push({ kind: "bad", icon: null, title: !b ? `Build an enclosure on ${l.name}` : miss0.length ? `Get ${two(miss0)} for ${name0}` : `Build ${name0} on ${l.name}`,
        sub: [`${l.name} has no enclosure`, up ? `${up}${missAll.length ? ` for +${K(b.xpHr)} XP/hr` : ""}` + (!miss0.length && missAll.length ? " (short of " + two(missAll) + ")" : "") : ""].filter(Boolean).join(" · "), gain: b ? "+" + K(now) + " XP/hr" : "", xp: now });
    }
    if (!l.enclosure) continue;
    if (l.maintenance < 0.75) worn.push(l);
    else if (l.to75H != null && l.to75H < 36) soon.push(l);
    if (l.count < l.enclosure.limit) tips.push({ kind: "warn", icon: l.enclosure.icon, title: `Add ${l.enclosure.limit - l.count} animal${l.enclosure.limit - l.count > 1 ? "s" : ""} to ${l.name}`, sub: `${l.enclosure.name} has room` });
    const want = l.animals.reduce((a, g) => a + g.wantPets, 0);
    if (want) tips.push({ kind: "info", icon: l.animals[0]?.icon, title: `Pet ${want} on ${l.name}`, sub: "+0.04 satisfaction for 48 h" });
    const dying = all.filter((r) => r.land === l.id && r.lifeMin / 60 < 12);
    if (dying.length) {
      const an = dying[0].an, n = dying.length, auto = dying.every((r) => r.auto), c = n * buyPrice(an);
      tips.push({ kind: auto ? (c > gold ? "bad" : "info") : "warn", icon: an.Icon, title: `Replace ${n} ${n > 1 ? aPlural(an) : aName(an)}`, sub: `they die in ${H(Math.min(...dying.map((r) => r.lifeMin / 60)))} · ` + (auto ? `auto-buy re-buys for ${K(c)} GP` : "auto-buy is off: slots go empty") });
    }
    if (l.breed && !l.breed.can && /stops checking/.test(l.breed.why)) tips.push({ kind: "info", icon: l.enclosure.icon, title: `Check breeding on ${l.name}`, sub: l.breed.why.replace(/ \(.*\)$/, "") + " (game quirk)" });
  }
  // every repair in one tip: the lands under 75% now, then those that drop there soon, with what you're short of in all
  const fix = [...worn.map((l) => ({ l, need: l.repairNow })), ...soon.map((l) => ({ l, need: l.repairAt75 }))];
  if (fix.length) {
    const tot = new Map(); for (const f of fix) for (const c of f.need) { const x = tot.get(c.name) || { qty: 0, have: c.have }; x.qty += c.qty; tot.set(c.name, x); }
    const short = [...tot].filter(([, x]) => x.have < x.qty).map(([n, x]) => (x.qty - x.have) + " " + n), who = fix.length > 1 ? fix.length + " lands" : fix[0].l.name;
    tips.push({ kind: worn.length ? "bad" : "warn", icon: fix[0].l.enclosure.icon, title: worn.length ? (short.length ? `Get ${andList(short)} to repair ${who}` : `Repair ${who}`) : `Repair ${who}${fix.length > 1 ? ", the first" : ""} in ${H(Math.min(...soon.map((l) => l.to75H)))}`,
      sub: tot.size ? "Takes " + andList([...tot].map(([n, x]) => x.qty + " " + n + (x.have < x.qty ? ` (have ${K(x.have)})` : ""))) : "" });
  }
  for (const f of out.food) if (f.hours != null && f.hours < 24) tips.push({ kind: f.hours < 6 ? "bad" : "warn", icon: icI(f.id), title: `Get more ${f.name}`, sub: `runs out in ${H(f.hours)} · ${f.perHr.toFixed(0)}/hr · ${f.eaters.join(", ")}${f.sources[0] ? " · " + (/^Grain Mill/.test(f.sources[0].how) ? "Grain Mill" : f.sources[0].how.replace(/^[^:]+: /, "")) : ""}` });
  // treats worth getting, as one tip. Animals take the ones in your bank by themselves, once a day, so those are left out
  const tr = out.treats.filter((t) => t.missXp >= 1 && t.have < t.perDay && t.sources.length).map((t) => ({ ...t, xpHr: t.missXp })).sort((a, b) => b.xpHr - a.xpHr).slice(0, 3);
  if (tr.length > 1) tips.push({ kind: "info", icon: icI(tr[0].id), title: `Get ${andList([...new Set(tr.map((t) => t.name))])} for your animals`, sub: tr.map((t) => `${t.name} ${t.perDay}/day for ${t.animal}`).join(" · "), gain: "+" + tr.reduce((a, t) => a + t.xpHr, 0).toFixed(0) + " XP/hr", xp: tr.reduce((a, t) => a + t.xpHr, 0) });
  else for (const t of tr)
    tips.push({ kind: "info", icon: icI(t.id), title: `Get ${t.name} for your ${t.animal}`, sub: `${t.perDay}/day · you have ${K(t.have)}`, gain: "+" + t.xpHr.toFixed(0) + " XP/hr", xp: t.xpHr });
  // a bigger pen you have everything for
  const go = out.buy.find((b) => b.kind === "upgrade" && b.ready);
  if (go) {
    const [, land, to] = go.what.match(/^(.+?): .+ → (.+)$/), has = [...go.cost.items.map((i) => K(i.qty) + " " + i.name), go.cost.gp ? K(go.cost.gp) + " GP" : ""].filter(Boolean);
    tips.push({ kind: "info", icon: out.lands.find((l) => l.name === land)?.enclosure?.icon || null, title: `Upgrade ${land} to ${to}`, sub: [has.length ? "You have the " + andList(has) : "", go.add ? `${go.add === 1 ? "one more animal" : go.add + " more animals"} for ${K(go.animalCost)} GP` : ""].filter(Boolean).join(" · "), gain: "+" + Math.round(go.xpHr) + " XP/hr", xp: go.xpHr });
  }
  // what can't wait first, then the biggest gain
  const first = { bad: 0, warn: 1, info: 2 };
  for (const t of tips) t.xp = t.xp || 0;
  tips.sort((a, b) => first[a.kind] - first[b.kind] || b.xp - a.xp);

  out.note = `Lands and animals are read from your save, and XP and products use the game's own formulas. ` +
    `"XP/hr per slot" averages an animal's whole life, assuming it's fed, petted and kept above 75% maintenance. ` +
    `Products and logs are valued at sell price.`;
  return out;
}

// a Skills/Upgrades-page model: one row per animal, your current ranch; rerate() re-runs it with extra bonuses
function ranchModel(O, comp, level, BON, components, levelOf, bank) {
  const run = (extra) => ranchPlan({ O, components, BON, levelOf, bank, extra });
  const p = run([]);
  if (!p) return null;
  const encl = p.lands.filter((l) => l.enclosure);
  const rowsOf = (q) => q.animals.map((a) => {
    const mine = q.lands.flatMap((l) => l.animals || []).filter((g) => g.animal === a.id);
    const xp = mine.reduce((s, g) => s + g.xpHr, 0), gp = mine.reduce((s, g) => s + g.gpHr, 0), n = mine.reduce((s, g) => s + g.count, 0);
    const items = {}; for (const g of mine) for (const [i, v] of Object.entries(g.items)) items["MelvorBase:" + i] = (items["MelvorBase:" + i] || 0) + v;
    const foodGp = n * a.foodGp, rebuy = n * a.rebuyHr;
    return { id: a.id, name: a.name, level: a.level, otherReqs: a.reqs, unlocked: a.unlocked, owned: n, category: a.id, cost: a.buy,
      perHr: n ? 1 : 0, items: n ? Object.fromEntries(Object.entries(items).map(([i, v]) => [i, v])) : Object.fromEntries(a.items.map((i) => ["MelvorBase:" + i.id, i.perHr])),
      ...(mine.some((g) => g.petIn) ? { petIn: mine.flatMap((g) => g.petIn || []) } : {}), xpPerHr: xp, gpPerHr: gp, costHr: foodGp + rebuy, slotXp: a.xpSlot, aliveHrPerHr: n,
      room: encl.filter((l) => l.enclosure.fitIds.includes(a.id)).reduce((s, l) => s + l.enclosure.limit, 0),
      singleRoom: Math.max(0, ...encl.filter((l) => l.enclosure.fitIds.includes(a.id)).map((l) => l.enclosure.limit)),
      free: encl.filter((l) => l.enclosure.fitIds.includes(a.id)).reduce((s, l) => s + Math.max(0, l.enclosure.limit - l.count), 0) };
  });
  const rows = rowsOf(p).sort((a, b) => b.xpPerHr - a.xpPerHr);
  return { skill: "Ranching", rows, passive: true, level, calibration: "exact: your animals as the save has them", note: p.note,
    rerate: (extra) => { const q = rowsOf(run(extra)); return rows.map((r) => q.find((x) => x.id === r.id)); } };
}

module.exports = { ranchPlan, ranchModel, parseRanch, wholeOf };
