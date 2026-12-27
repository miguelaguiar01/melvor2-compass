// What you wear on a skill's toolbelt: the slots, the pieces that last (gloves, rings, tools...) and what putting one on
// changes. The Plan and Upgrades treat each piece like a purchase whose price is the time it takes to get one: stolen, fished,
// crafted, or dropped by an enemy. Things that get used up (potions, nails, scarecrows) aren't here.
const { setsOf, isSet } = require("./clothes");
const short = (s) => String(s || "").replace(/^MelvorBase:/, "");
const tb = (it) => it?.Capabilities?.["MelvorBase:Toolbelt"];
const CACHE = new WeakMap();
function dataOf(O) {
  if (CACHE.has(O)) return CACHE.get(O);
  const item = new Map((O.Item || []).map((i) => [i.Id, i])), slots = new Map(), inSet = new Set(setsOf(O).flatMap((s) => s.pieces.map((p) => p.id)));
  const skills = [...new Set((O.ToolbeltSlot || []).map((s) => /^([A-Z][a-z]+)Potion$/.exec(s.Id)?.[1]).filter(Boolean))]; // each skill has one potion slot
  for (const s of O.ToolbeltSlot || []) { const t = short(s.FitsType); if (!slots.has(t)) slots.set(t, []); slots.get(t).push({ id: s.Id, name: s.DisplayName, reqs: s.UnlockRequirements || [] }); }
  const pieces = [];
  for (const it of O.Item || []) {
    const T = tb(it); if (!T?.FitsInSlot || T.ConsumesOn?.length || inSet.has(it.Id) || !hasBonus(T.Bonuses) || it.Id === "ToolbeltOPnessItem") continue; // the last one is the game's own test item
    const type = short(T.FitsInSlot), skill = skills.find((s) => type.startsWith(s)); if (!skill || !slots.has(type)) continue;
    pieces.push({ item: it.Id, name: it.DisplayName?.Singular || it.DisplayName || it.Id, type, skill, reqs: T.Requirements || [] });
  }
  const bySkill = new Map(); for (const p of pieces) { if (!bySkill.has(p.skill)) bySkill.set(p.skill, []); bySkill.get(p.skill).push(p); }
  const out = { item, slots, pieces, bySkill }; CACHE.set(O, out); return out;
}
const hasBonus = (b) => !!b && /"Value":/.test(JSON.stringify(b));
const piecesOf = (O, skill) => (skill ? dataOf(O).bySkill.get(skill) || [] : dataOf(O).pieces);
const typeOf = (O, id) => short(tb(dataOf(O).item.get(id))?.FitsInSlot);
// the slots of a kind you can use: the second utility slot opens at the skill's Veteran rank, the combat ones come from the shop
const slotOpen = (s, have) => s.reqs.every((q) => { const t = short(q.Type), D = q.Data || {}; return t === "MasteryGuildRank" ? have.ranks.has(short(D.Rank)) : t === "ShopPurchase" ? have.ownedShop.has(short(D.ShopPurchase)) : t === "AstrologyMajorNodeUnlocked" ? have.nodes.has(short(D.MajorNode)) : false; });
const slotsOpen = (O, type, have) => (dataOf(O).slots.get(type) || []).filter((s) => slotOpen(s, have));

// ids a plan keeps next to its shop purchases: "gear:BanditGloves@0" (into a free slot) or "gear:AstralGoldTopazRing<BushyAxe" (in its place)
const isGear = (id) => String(id).startsWith("gear:"), isWorn = (id) => isSet(id) || isGear(id);
const parse = (id) => { const m = /^gear:([^<@]+)(?:<(.+)|@\d+)?$/.exec(id); return { item: m[1], over: m[2] || null }; };
const itemOf = (id) => (isGear(id) ? parse(id).item : null);
// put on what a plan got, in the order it got it: `on` (a Set of item ids) is changed
function putOn(O, on, ids) {
  for (const id of ids) {
    if (isSet(id)) {
      const s = setsOf(O).find((x) => x.Id === id); if (!s) continue;
      const types = new Set(s.pieces.map((p) => short(p.slot)));
      for (const w of [...on]) if (types.has(typeOf(O, w))) on.delete(w);
      for (const p of s.pieces) on.add(p.id);
    } else if (isGear(id)) {
      const { item, over } = parse(id), type = typeOf(O, item);
      if ((dataOf(O).slots.get(type) || []).length < 2) { for (const w of [...on]) if (typeOf(O, w) === type) on.delete(w); } else if (over) on.delete(over);
      on.add(item);
    }
  }
  return on;
}
// what's on your belts by now: today's gear and what the bonuses already count, then the rest of `own`
const wornBy = (O, BON, own) => putOn(O, new Set(BON.equipped), own ? [...own].filter((id) => isWorn(id) && !BON.ownedShop.has(id)) : []);
// the difference in bonuses, set bonuses included (slot: where the piece goes, for places that want their own clothes there)
function change(O, BON, before, after) {
  const out = [], item = dataOf(O).item, of = (id, sign) => BON.bonusesOf(tb(item.get(id))?.Bonuses).map((b) => ({ ...b, value: sign * b.value, slot: typeOf(O, id) }));
  for (const id of before) if (!after.has(id)) out.push(...of(id, -1));
  for (const id of after) if (!before.has(id)) out.push(...of(id, 1));
  const n = (st, eq) => (st.Items || []).filter((i) => eq.has(short(i))).length;
  for (const st of O.EquipmentSetBonus || []) {
    const a = n(st, before), b = n(st, after); if (a === b) continue;
    for (const t of st.Bonuses || []) if (a >= t.ItemCount !== b >= t.ItemCount) out.push(...BON.bonusesOf(t.Modifiers).map((x) => ({ ...x, value: (b >= t.ItemCount ? 1 : -1) * x.value })));
  }
  return out;
}
// what a set or a piece changes against what you wear by then
function gives(O, BON, sp, own) { const before = wornBy(O, BON, own); return change(O, BON, before, putOn(O, new Set(before), [sp.Id])); }

// what comes off when a set goes on, back into your bank: it can go on again later for nothing
function takeOff(O, BON, id, own, pool) { if (!isSet(id)) return; const on = wornBy(O, BON, own), then = putOn(O, new Set(on), [id]); for (const w of on) if (!then.has(w)) pool["MelvorBase:" + w] = Math.max(1, pool["MelvorBase:" + w] || 0); }

// the pieces of the same kind that give everything this one does, and more of it (Striped Beast camo against Fur)
const BETTER = new WeakMap();
function betterThan(O, BON, id) {
  if (!BETTER.has(O)) {
    const all = piecesOf(O).map((p) => { const by = new Map(); for (const { value, ...b } of BON.bonusesOf(tb(dataOf(O).item.get(p.item)).Bonuses)) { const k = JSON.stringify(b); by.set(k, (by.get(k) || 0) + value); } return { p, by }; });
    const beats = (a, b) => a !== b && a.p.type === b.p.type && [...b.by].every(([k, v]) => a.by.has(k) && Math.sign(a.by.get(k)) === Math.sign(v) && Math.abs(a.by.get(k)) >= Math.abs(v)) && (a.by.size > b.by.size || [...b.by].some(([k, v]) => a.by.get(k) !== v));
    BETTER.set(O, new Map(all.map((b) => [b.p.item, new Set(all.filter((a) => beats(a, b)).map((a) => a.p.item))])));
  }
  return BETTER.get(O).get(id) || new Set();
}
// pieces that share a set bonus with this one (a set's bonus comes with its second or third piece)
const mates = (O, id) => new Set((O.EquipmentSetBonus || []).filter((s) => (s.Items || []).some((i) => short(i) === id)).flatMap((s) => s.Items.map(short)));
// the pieces a skill could put on by now, shaped like shop purchases: one per free slot, or one per piece it could replace
function offers(O, BON, skill, { own = null, ranks = BON.ranks, ownedShop = own || BON.ownedShop } = {}) {
  const on = wornBy(O, BON, own), have = { ranks, ownedShop, nodes: BON.nodes }, out = [], item = dataOf(O).item, nm = (id) => { const x = item.get(id)?.DisplayName; return x?.Singular || x || id; };
  for (const p of piecesOf(O, skill)) {
    if (on.has(p.item) || /Tool$/.test(p.type) && skill === "Thieving") continue; // that one holds your lockpicks and chest keys (routes.js deals with those)
    const open = slotsOpen(O, p.type, have); if (!open.length) continue;
    const worn = [...on].filter((w) => typeOf(O, w) === p.type);
    for (const over of worn.length < open.length ? [null] : worn) if (!own?.has("gear:" + over + "<" + p.item)) out.push( // never back to a piece this one just took the place of
     { Id: "gear:" + p.item + (over ? "<" + over : "@" + worn.length), DisplayName: p.name, skill, gear: p.item, over, overName: over ? nm(over) : null, slot: open[Math.min(worn.length, open.length - 1)].name,
      Requirements: p.reqs, Costs: { Items: [{ Item: "MelvorBase:" + p.item, Quantity: 1 }], Currencies: [] }, Provides: {} });
  }
  return out;
}
module.exports = { takeOff, mates, betterThan, piecesOf, slotsOpen, typeOf, isGear, isWorn, itemOf, putOn, wornBy, change, gives, offers, dataOf };
