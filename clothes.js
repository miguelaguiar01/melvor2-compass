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
// what's worn in each slot these sets fit: today's gear, then the sets in `own`, best last
function wornIn(O, equipped, slots, own) {
  const out = new Map(), item = itemsOf(O);
  for (const id of equipped) { const T = belt(item.get(id)); if (T && slots.has(T.FitsInSlot)) out.set(T.FitsInSlot, id); }
  for (const s of setsOf(O)) if (own?.has(s.Id)) for (const p of s.pieces) if (slots.has(p.slot)) out.set(p.slot, p.id);
  return out;
}
// what putting a set on changes: its bonuses, less the ones of what it replaces, and the set bonuses gained or lost
function gives(O, BON, s, own) {
  const item = (id) => itemsOf(O).get(id), slots = new Set(s.pieces.map((p) => p.slot)), worn = wornIn(O, BON.equipped, slots, own), out = [];
  const of = (id, sign) => BON.bonusesOf(belt(item(id))?.Bonuses).map((b) => ({ ...b, value: sign * b.value }));
  const after = new Set(BON.equipped), before = new Set(BON.equipped);
  for (const id of BON.equipped) if (slots.has(belt(item(id))?.FitsInSlot)) { after.delete(id); before.delete(id); }
  for (const id of worn.values()) before.add(id);
  for (const p of s.pieces) { after.add(p.id); const w = worn.get(p.slot); if (w === p.id) continue; if (w) out.push(...of(w, -1)); out.push(...of(p.id, 1)); }
  const n = (st, eq) => (st.Items || []).filter((i) => eq.has(short(i))).length;
  for (const st of O.EquipmentSetBonus || []) {
    const a = n(st, before), b = n(st, after); if (a === b) continue;
    for (const t of st.Bonuses || []) if (a >= t.ItemCount !== b >= t.ItemCount) out.push(...BON.bonusesOf(t.Modifiers).map((x) => ({ ...x, value: (b >= t.ItemCount ? 1 : -1) * x.value })));
  }
  return out;
}
// put the sets a plan has bought on (mechanics.js bonusEngine): `equipped` is changed
function putOn(O, equipped, own) {
  for (const s of setsOf(O)) {
    if (!own.has(s.Id)) continue;
    const slots = new Set(s.pieces.map((p) => p.slot));
    for (const id of [...equipped]) if (slots.has(belt(itemsOf(O).get(id))?.FitsInSlot)) equipped.delete(id);
    for (const p of s.pieces) equipped.add(p.id);
  }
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
module.exports = { MARK, setsOf, isSet, forSale, gives, putOn, usedUp };
