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
// deaths per hit taken: each hit is a whole number from 1 to maxHit; you start full and auto-eat fills you up again
const memo = new Map();
function deathsPerHit(maxHit, maxHp, eatAt) {
  if (!(maxHit > eatAt)) return 0;
  const key = maxHit + "|" + maxHp + "|" + eatAt;
  if (memo.has(key)) return memo.get(key);
  if (maxHp <= eatAt) return Math.max(0, (maxHit - maxHp + 1) / maxHit);
  const d = new Float64Array(maxHp + 1), n = new Float64Array(maxHp + 1); // chance to die / hits taken before you eat or die
  for (let hp = eatAt + 1; hp <= maxHp; hp++) {
    let dd = 0, nn = 0;
    for (let x = 1; x <= maxHit; x++) { const left = hp - x; if (left <= 0) { dd += maxHit - x + 1; break; } if (left > eatAt) { dd += d[left]; nn += n[left]; } }
    d[hp] = dd / maxHit; n[hp] = 1 + nn / maxHit;
  }
  const r = d[maxHp] / n[maxHp];
  if (memo.size > 5000) memo.clear();
  memo.set(key, r);
  return r;
}
// lowest Hitpoints level (10 HP each) where no single hit can kill you
const safeHpLevel = (maxHit, share) => { for (let l = 1; l <= 120; l++) if (Math.round(share * 10 * l) >= maxHit) return l; return null; };
// null when it's safe; else the biggest hit, hours between deaths (null when unknown), the HP where auto-eat starts (at the
// Hitpoints the plan has by then) and the Hitpoints level that makes it safe
function killRisk({ maxHit, hitsHr, maxHp, share }) {
  const eatAt = Math.round(share * maxHp);
  if (!(maxHit > eatAt)) return null;
  const p = hitsHr > 0 ? deathsPerHit(maxHit, maxHp, eatAt) * hitsHr : 0;
  return { hit: maxHit, everyH: p > 0 ? 1 / p : null, eatAt, safeHp: safeHpLevel(maxHit, share) };
}
module.exports = { autoEatShare, autoEatEff, deathsPerHit, safeHpLevel, killRisk };
