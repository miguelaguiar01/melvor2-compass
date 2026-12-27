// Can a failed pickpocket or obstacle kill you? At 0 HP the game takes a random slot of that skill's toolbelt (the item,
// or 10% of a stack) and stops the action (ThievingActionComponent / AgilityActionComponent.HealthSelfCurrentChangedHandler).
// Auto-eat (FoodComponent.AutoEat) heals once a hit leaves you at round(threshold x max HP) or less, so a single hit
// bigger than that can kill, as in the combat planner.
const CM = require("./combatmath");

// the share of max HP where auto-eat starts: 25%, plus shop purchases (Auto Eat 2 and 3) and Astrology nodes
function autoEatShare(O, BON) {
  let v = CM.CONST.AUTO_EAT_THRESHOLD;
  const add = (b) => { for (const g of b?.Global || []) if (g.StatGroup === "GlobalFlatAutoEatThreshold" && !g.Condition) v += g.Value; };
  for (const sp of O.ShopPurchase || []) if (BON.ownedShop?.has(sp.Id)) add(sp.Provides?.Bonuses);
  for (const n of O.AstrologyNode || []) if (BON.nodes?.has(n.Id)) add(n.Bonuses);
  return Math.max(0, Math.min(1, v));
}
// what Auto Eat 2 and 3 (and any node) add to auto-eat efficiency: GlobalFlatAutoEatEfficiency, read by CombatFoodStats
function autoEatEff(O, BON) {
  let v = 0;
  const add = (b) => { for (const g of b?.Global || []) if (g.StatGroup === "GlobalFlatAutoEatEfficiency" && !g.Condition) v += g.Value; };
  for (const sp of O.ShopPurchase || []) if (BON.ownedShop?.has(sp.Id)) add(sp.Provides?.Bonuses);
  for (const n of O.AstrologyNode || []) if (BON.nodes?.has(n.Id)) add(n.Bonuses);
  return v;
}
// what one auto-eat bite heals with the food a skill has selected (its Food component: an optional item id first), after
// auto-eat efficiency (CombatFoodStats: max(1, (int)(healing x max(0.01, 1 + efficiency)))). null: no food selected
// (the plans count on it being there: the page says so when the bank has none left, server.js `health.food`)
function foodOf(components, skill) {
  const raw = components?.["MelvorBase:" + skill]?.Food?._raw; if (!raw) return null;
  const b = Buffer.from(raw, "hex"); return b[0] === 1 ? b.toString("latin1", 2, 2 + b[1]) : null;
}
function eatHeal(O, BON, components, skill) {
  const id = foodOf(components, skill); if (!id) return null;
  const base = (O.Item || []).find((x) => "MelvorBase:" + x.Id === id)?.Capabilities?.["MelvorBase:Food"]?.BaseHealing;
  if (!(base > 0)) return null;
  return Math.max(1, Math.trunc(Math.max(1, Math.trunc(base)) * Math.max(0.01, 1 + autoEatEff(O, BON))));
}
// deaths per hit taken: each hit is a whole number from 1 to maxHit, and you start full. Auto-eat eats
// max(1, floor((max HP - HP) / heal)) foods (FoodComponent.AutoEat), so you're back between max HP - heal and max HP,
// not always full. A death puts you back at full. Worked out as the long-run share of hits that kill (the HP left after
// each hit, step by step); no heal given = auto-eat fills you up.
const memo = new Map();
function deathsPerHit(maxHit, maxHp, eatAt, heal = null) {
  if (!(maxHit > eatAt)) return 0;
  if (maxHp <= eatAt) return Math.max(0, (maxHit - maxHp + 1) / maxHit);
  const H = heal > 0 && heal < maxHp ? Math.round(heal) : 0, key = maxHit + "|" + maxHp + "|" + eatAt + "|" + H;
  if (memo.has(key)) return memo.get(key);
  const after = (h) => (H ? Math.min(maxHp, h + Math.max(1, Math.floor((maxHp - h) / H)) * H) : maxHp);
  let p = new Float64Array(maxHp + 1); p[maxHp] = 1;
  const pre = new Float64Array(maxHp + 2);
  let acc = 0, n = 0, prev = -1;
  for (let it = 0; it < 20000; it++) {
    for (let h = 0; h <= maxHp; h++) pre[h + 1] = pre[h] + p[h];
    const q = new Float64Array(maxHp + 1);
    for (let h2 = 1; h2 < maxHp; h2++) {
      const hi = Math.min(maxHp, h2 + maxHit); if (h2 + 1 > hi) continue;
      const m = (pre[hi + 1] - pre[h2 + 1]) / maxHit; if (!m) continue;
      q[h2 > eatAt ? h2 : after(h2)] += m;
    }
    let die = 0; for (let h = eatAt + 1; h <= Math.min(maxHp, maxHit); h++) die += (p[h] * (maxHit - h + 1)) / maxHit;
    q[maxHp] += die; p = q;
    if (it >= 200) { acc += die; n++; }
    if (it >= 400 && it % 200 === 0) { const r = acc / n; if (prev >= 0 && Math.abs(r - prev) <= 1e-7 * r) break; prev = r; }
  }
  const r = acc / n;
  if (memo.size > 5000) memo.clear();
  memo.set(key, r);
  return r;
}
// lowest Hitpoints level (10 HP each) where no single hit can kill you
const safeHpLevel = (maxHit, share) => { for (let l = 1; l <= 120; l++) if (Math.round(share * 10 * l) >= maxHit) return l; return null; };
// null when it's safe; else the biggest hit, hours between deaths (null when unknown), the HP where auto-eat starts (at the
// Hitpoints the plan has by then) and the Hitpoints level that makes it safe
function killRisk({ maxHit, hitsHr, maxHp, share, heal }) {
  const eatAt = Math.round(share * maxHp);
  if (!(maxHit > eatAt)) return null;
  const p = hitsHr > 0 ? deathsPerHit(maxHit, maxHp, eatAt, heal) * hitsHr : 0;
  return { hit: maxHit, everyH: p > 0 ? 1 / p : null, eatAt, safeHp: safeHpLevel(maxHit, share) };
}
// the danger of any action with a `maxHit` (Thieving targets, Agility courses) at your Hitpoints now, with the food that skill eats
function rowRisk(O, BON, components, maxHp) {
  const share = autoEatShare(O, BON), heals = { Thieving: eatHeal(O, BON, components, "Thieving"), Agility: eatHeal(O, BON, components, "Agility") };
  return (r) => (r.maxHit ? killRisk({ maxHit: r.maxHit, hitsHr: r.hitsHr, maxHp, share, heal: heals[r.eats || "Thieving"] }) : null);
}
// when everything that would do can kill you: the one with the fewest deaths for the same work (rate x hours between deaths),
// as long as it isn't over twice as slow as the quickest. list = [{ v: how fast it goes, r: the row }]
function leastDeadly(list) {
  const top = Math.max(0, ...list.map((x) => x.v)), per = (x) => x.v * (x.r.risk?.everyH ?? 1e9);
  return list.filter((x) => x.v >= top / 2).reduce((a, x) => (!a || per(x) > per(a) * 1.0001 || (per(x) >= per(a) * 0.9999 && x.v > a.v) ? x : a), null);
}
module.exports = { rowRisk, foodOf, leastDeadly, autoEatShare, autoEatEff, eatHeal, deathsPerHit, safeHpLevel, killRisk };
