// The game's own names. A data id is not a name ("NonCombatPotions" is Skilling Potions, "FarmersMarket" is Farmer's Market),
// so anything the page shows goes through nameOf(kind, id). gamedata.js fills the list on every thread that loads the data.
const short = (id) => String(id || "").replace(/^MelvorBase:/, "");
const spaced = (id) => short(id).replace(/([a-z])([A-Z0-9])/g, "$1 $2");
let BY = new Map(), O0 = null;
function fill(O) {
  O0 = O; BY = new Map();
  for (const k in O) if (Array.isArray(O[k])) { const m = new Map(); for (const x of O[k]) if (x?.Id && x.DisplayName) m.set(x.Id, x.DisplayName); if (m.size) BY.set(k, m); }
}
const pick = (d, n) => (typeof d === "string" ? d : (n > 1 && d?.Plural) || d?.Singular || null);
const nameOf = (kind, id, n = 1) => pick(BY.get(kind)?.get(short(id)), n) || spaced(id);
const RECIPES = ["ArtisanRecipe", "CookingRecipe", "HerbloreRecipe", "FiremakingRecipe", "WoodcuttingRecipe", "MiningRecipe", "FarmingRecipe"];
const recipeName = (id) => { for (const k of RECIPES) { const d = pick(BY.get(k)?.get(short(id)), 1); if (d) return d; } return spaced(id); };
// a category, place or item a bonus is about, whichever list it is in
const PLACES = ["RecipeCategory", "RecipeSubcategory", "FarmingCategory", "WoodcuttingRecipeCategory", "MiningRecipeCategory", "ThievingLocation", "HuntingLocation", "FishingLocation", "HerblorePotionGroup", "CombatStat", "Item", ...RECIPES];
const anyName = (id) => { for (const k of PLACES) { const d = pick(BY.get(k)?.get(short(id)), 1); if (d) return d; } return spaced(id); };
// "major node 2 of the Iridan star"
const majorName = (node) => {
  const id = short(node), c = (O0?.AstrologyConstellation || []).find((x) => (x.MajorNodes || []).some((n) => short(n) === id));
  return c ? `major node ${c.MajorNodes.findIndex((n) => short(n) === id) + 1} of the ${c.DisplayName} star` : spaced(id);
};
// something you see while studying: "Midnight Cove of Ameria". The nameless ones ("Ameria Observation") go by what they open
const eventName = (ev) => {
  const nm = nameOf("AstrologyObservationEvent", ev), c = (O0?.AstrologyConstellation || []).find((x) => short(ev).startsWith(x.Id));
  return (/ Observation$/.test(nm) ? "its sign" : nm) + (c ? " while studying " + c.DisplayName : "");
};
// "100 Black Dragons": the same rule as the page's plur
const foes = (n, name) => n + " " + (n === 1 || /fish$/i.test(name) ? name : /[Ww]olf$/.test(name) ? name.slice(0, -1) + "ves" : /(s|x|ch|sh)$/.test(name) ? name + "es" : /[^aeiou]y$/.test(name) ? name.slice(0, -1) + "ies" : /man$/.test(name) && !/shaman$/i.test(name) ? name.slice(0, -3) + "men" : /knife$/i.test(name) ? name.slice(0, -2) + "ves" : name + "s");
// what a lock asks for, in words. Kills, catches and clears are things to do (statReq in mechanics.js also knows how many you have)
const NEEDS = {
  Level: (D) => short(D.Component?.Entity) + " " + D.Level,
  MasteryGuildRank: (D) => "the guild rank " + nameOf("MasteryGuildRank", D.Rank),
  EnemyStatistic: (D) => { const n = D.Value || 1, e = nameOf("Enemy", D.Enemy); return /TasksCompleted$/.test(D.Statistic) ? `Finish ${n > 1 ? n : "a"} ${e} Slayer task${n > 1 ? "s" : ""}` : `Kill ${foes(n, e)}`; },
  HuntingAnimalSpecies: (D) => `Trap ${D.Value > 1 ? D.Value : "a"} ${nameOf("HuntingAnimalSpecies", D.Species)}`,
  DungeonStatistic: (D) => `Clear ${nameOf("Dungeon", D.Dungeon)} ${D.Value || 1} time${D.Value > 1 ? "s" : ""}`,
  ItemStatistic: (D) => (D.Value > 1 ? Number(D.Value).toLocaleString("en-GB") + " " + nameOf("Item", D.Item, D.Value) + " first" : "a " + nameOf("Item", D.Item)),
  ToolbeltItemEquipped: (D) => nameOf("Item", D.Item) + " on your toolbelt",
  ShopPurchase: (D) => nameOf("ShopPurchase", D.ShopPurchase) + " from the shop",
  AstrologyMajorNodeUnlocked: (D) => majorName(D.MajorNode),
  AgilityCourseStatistic: (D) => (D.Value || 1) + " run" + (D.Value > 1 ? "s" : "") + " of " + nameOf("AgilityCourse", D.Course),
  AstrologyEventStatistic: (D) => "to see " + eventName(D.Event),
  AgilityTechniqueLevel: (D) => nameOf("AgilityTechnique", D.Technique) + " technique " + D.Level,
  AnyOf: (D) => D.Any.map(needText).join(" or "),
};
const needText = (q) => { const f = NEEDS[short(q.Type)]; return f ? f(q.Data || {}) : short(q.Type); };
// what reqStatus finds missing, as one phrase after "needs": "Fishing 99 and you to finish 10 Slayer tasks from Zaos"
const andList = (L) => (L.length < 2 ? L.join("") : L.slice(0, -1).join(", ") + " and " + L[L.length - 1]);
const needList = (miss) => { const T = miss.map((m) => m.text || m), todo = T.filter((t) => /^you to /.test(t)).map((t) => t.slice(7)), have = T.filter((t) => !/^you to /.test(t)); return andList([...have, ...(todo.length ? ["you to " + andList(todo)] : [])]); };
module.exports = { fill, nameOf, anyName, recipeName, majorName, eventName, spaced, needText, needList, andList, foes };
