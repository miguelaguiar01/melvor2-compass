// Clothes and gloves the shop sells for Agility Marks (Novice, Intermediate and Elite sets, Crafting Gloves I...). The game
// sells each piece as an item, so they aren't upgrades like the others: a set only counts while it's on your toolbelt, and a
// better one takes its place. Here each set is one purchase, shaped like a ShopPurchase, that the Plan and Upgrades can buy.
const short = (s) => String(s || "").replace(/^MelvorBase:/, "");
const MARK = "MelvorBase:AgilityMark";
const belt = (it) => it?.Capabilities?.["MelvorBase:Toolbelt"];
const ITEMS = new WeakMap(), itemsOf = (O) => ITEMS.get(O) || ITEMS.set(O, new Map((O.Item || []).map((i) => [i.Id, i]))).get(O);

// every set the shop sells: { Id: "set:NoviceMining", DisplayName, skill, pieces: [{ id, slot, cost }], Requirements, order }
const SETS = new WeakMap();
function setsOf(O) {
  if (SETS.has(O)) return SETS.get(O);
  const item = itemsOf(O), by = new Map();
  for (const sp of O.ShopPurchase || []) {
    const cost = sp.Costs?.Items || [], got = sp.Provides?.Items || [];
    if (cost.length !== 1 || cost[0].Item !== MARK || got.length !== 1 || got[0].Quantity !== 1) continue; // charms and cheat sheets come by the 1,000
    const it = item.get(short(got[0].Item)), T = belt(it); if (!T?.FitsInSlot || T.ConsumesOn?.length) continue;
    const skill = short(T.Bonuses?.Component?.[0]?.LocalContext?.Component?.Entity); if (!skill) continue;
    const key = it.Id.replace(/(Hat|Body|Pants|Boots)$/, "");
    if (!by.has(key)) by.set(key, { Id: "set:" + key, skill, pieces: [], Requirements: [...(sp.Requirements || []), ...(T.Requirements || [])] });
    by.get(key).pieces.push({ id: it.Id, name: it.DisplayName?.Singular || it.Id, slot: T.FitsInSlot, cost: cost[0].Quantity });
  }
  const L = [...by.values()].map((s) => ({ ...s, level: Math.max(0, ...s.Requirements.map((r) => (short(r.Type) === "Level" ? r.Data.Level : 0))), marks: s.pieces.reduce((a, p) => a + p.cost, 0),
    DisplayName: s.pieces.length > 1 ? s.pieces[0].name.replace(/ [^ ]+$/, "") + " set" : s.pieces[0].name }));
  L.sort((a, b) => a.level - b.level); L.forEach((s, i) => (s.order = i)); // a later one is always the better one of its skill
  SETS.set(O, L);
  return L;
}
const isSet = (id) => String(id).startsWith("set:");

// the sets as purchases for this save: pieces you already have (worn or in the bank) cost nothing
function forSale(O, BON, have) {
  return setsOf(O).map((s) => {
    const miss = s.pieces.filter((p) => !BON.equipped.has(p.id) && !(have["MelvorBase:" + p.id] > 0)), q = miss.reduce((a, p) => a + p.cost, 0);
    return { ...s, missing: miss.map((p) => p.id), Subcategory: "AgilityMarkGear", Costs: { Items: q ? [{ Item: MARK, Quantity: q }] : [], Currencies: [] }, Provides: {} };
  });
}
// what the shop sells by the 1,000 for marks and gets used up: charms (fights) and cheat sheets (Agility)
function usedUp(O) {
  const item = itemsOf(O), out = [];
  for (const sp of O.ShopPurchase || []) {
    const c = sp.Costs?.Items || [], g = sp.Provides?.Items || []; if (c.length !== 1 || c[0].Item !== MARK || g.length !== 1) continue;
    const it = item.get(short(g[0].Item)), T = belt(it); if (!T?.ConsumesOn?.length) continue;
    const lv = (sp.Requirements || []).find((r) => short(r.Type) === "Level");
    out.push({ id: it.Id, name: it.DisplayName?.Singular || it.Id, slot: T.FitsInSlot, qty: g[0].Quantity, marks: c[0].Quantity, level: lv?.Data.Level || 1, on: T.ConsumesOn[0], bonuses: T.Bonuses });
  }
  return out;
}
module.exports = { MARK, setsOf, isSet, forSale, usedUp };
