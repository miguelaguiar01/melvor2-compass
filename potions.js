// Potions a skill can drink while it works: what each one does and how fast it gets used up. The Plan brews them where they save
// more time than they take to make (routes.js); combat potions aren't here.
// Rules from the game: one potion goes every time its action happens (ToolbeltCapability.ConsumesOn), unless the toolbelt's keep
// chance saves it (ActiveToolbeltSlot.EquippedConsumesOnActivatedHandler). A step you skip doesn't use one
// (ArtisanActionComponent raises StepPerformed once per step you work on).
const short = (s) => String(s || "").replace(/^MelvorBase:/, "");
const tb = (it) => it?.Capabilities?.["MelvorBase:Toolbelt"];
const CACHE = new WeakMap();
function dataOf(O) {
  if (CACHE.has(O)) return CACHE.get(O);
  const recipe = new Map((O.HerbloreRecipe || []).map((r) => [r.Id, r])), rock = new Map((O.MiningRecipe || []).map((r) => [r.Id, r])), bySkill = new Map(), all = new Map();
  for (const it of O.Item || []) {
    const T = tb(it), skill = /^([A-Za-z]+)Potion$/.exec(short(T?.FitsInSlot))?.[1]; if (!skill || skill === "Combat" || !recipe.has(it.Id)) continue;
    const on = (T.ConsumesOn || []).map((c) => ({ type: short(c.Type), chance: c.Data?.Chance ?? 1, category: short(c.Data?.Category), subcategory: short(c.Data?.Subcategory), recipe: short(c.Data?.Recipe), steps: c.Data?.MinRecipeSteps || 1 }));
    if (!on.length || on.some((c) => c.recipe)) continue; // made for one tree only
    const p = { id: "MelvorBase:" + it.Id, name: String(it.DisplayName?.Singular || it.DisplayName || it.Id).trim(), skill, on, gives: T.Bonuses, recipe: recipe.get(it.Id) };
    if (!bySkill.has(skill)) bySkill.set(skill, []); bySkill.get(skill).push(p); all.set(p.id, p);
  }
  const out = { bySkill, all, rock }; CACHE.set(O, out); return out;
}
const potionsOf = (O, skill) => dataOf(O).bySkill.get(skill) || [];
const isPotion = (O, id) => dataOf(O).all.has(id);

// how often an action happens in an hour, for a row at its rates with the potion on
function eventsHr(O, type, r) {
  switch (type) {
    case "WoodcuttingDamageTree": return r.hitMs > 0 ? 3600e3 / r.hitMs : 0;
    case "MiningMineRock": return r.breakChance > 0 ? (r.earlyHr || 0) / r.breakChance : 0; // every swing
    case "ArtisanPerformStep": return r.stepMs > 0 ? 3600e3 / r.stepMs : 0;
    case "ArtisanCreateRecipe": case "FiremakingBurnRecipe": case "AstrologyConstellationStudied": case "GainExperience": return r.perHr || 0;
    case "CookRecipe": case "ThievingActionPerformed": case "FishingFishRecipe": return r.actHr || (r.perHr || 0) / (r.successRate || 1);
    default: return 0; // plots, animals and courses
  }
}
// potions used in an hour of an action, before the keep chance (0 = this potion does nothing here)
function drinksHr(O, p, r) {
  const cat = short(r.category || dataOf(O).rock.get(r.id)?.Category), sub = short(r.subcategory);
  return p.on.reduce((a, c) => a + ((c.category && c.category !== cat) || (c.subcategory && c.subcategory !== sub) || (c.type === "ArtisanPerformStep" && (r.steps || 1) < c.steps) ? 0 : c.chance * eventsHr(O, c.type, r)), 0);
}
// what has to be brewed before a potion's recipe opens: [{id, need}], one level deep
const firstOf = (p) => (p.recipe.Requirements || []).filter((q) => short(q.Type) === "ItemStatistic").map((q) => ({ id: q.Data.Item, need: q.Data.Value, stat: q.Data.Statistic }));
const levelOf = (p) => (p.recipe.Requirements || []).find((q) => short(q.Type) === "Level")?.Data?.Level || 1;
// the recipe asks for nothing else than a level, earlier potions and shop purchases (Super Potion Research)
const plain = (p) => (p.recipe.Requirements || []).every((q) => /^(Level|ItemStatistic|ShopPurchase)$/.test(short(q.Type)));
const shopOf = (p) => (p.recipe.Requirements || []).filter((q) => short(q.Type) === "ShopPurchase").map((q) => short(q.Data.ShopPurchase));
// the herbs one of it takes: [{id, n}]
const herbsOf = (O, p, per) => (p.recipe.Ingredients?.Items || []).filter((i) => /Herb$/.test(i.Item)).map((i) => ({ id: i.Item, n: i.Quantity / (per || 1) }));

module.exports = { potionsOf, isPotion, potionOf: (O, id) => dataOf(O).all.get(id), drinksHr, firstOf, levelOf, shopOf, plain, herbsOf };
