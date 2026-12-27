// Toolbelt gear you don't have yet, shaped like the shop upgrades on the Upgrades page: every lasting piece, the slot it goes in,
// how much faster it makes that skill today, where it comes from and what stops you from getting it or putting it on.
const { short } = require("./models");
const belt = require("./belt");

const GOT = new WeakMap(); // game data -> item id -> where it comes from (never changes)
function sourcesOf(O) {
  if (GOT.has(O)) return GOT.get(O);
  const want = new Set(belt.piecesOf(O).map((p) => p.item)), m = new Map([...want].map((id) => [id, { shop: null, quest: null, chest: null, inside: null }]));
  for (const it of O.Item || []) { const open = it.Capabilities?.["MelvorBase:Openable"]; if (!open) continue; const s = JSON.stringify(open); for (const id of want) if (s.includes(`"MelvorBase:${id}"`)) m.get(id).inside = m.get(id).inside || it.DisplayName?.Singular || it.DisplayName || it.Id; }
  for (const sp of O.ShopPurchase || []) for (const i of sp.Provides?.Items || []) { const id = short(i.Item || i); if (want.has(id) && !m.get(id).shop) m.get(id).shop = sp; }
  for (const q of O.Quest || []) { const s = JSON.stringify(q.Rewards || {}); for (const id of want) if (s.includes(`"MelvorBase:${id}"`)) m.get(id).quest = q.DisplayName || q.Id; }
  for (const d of O.Dungeon || []) { const s = JSON.stringify(d); for (const id of want) if (s.includes(`"MelvorBase:${id}"`)) m.get(id).chest = d.DisplayName || d.Id; }
  GOT.set(O, m); return m;
}

// what each piece changes only moves with your levels, gear and bonuses, and the page asks on every refresh
const NODE = { AstrologyMajorNodeUnlocked: "an Astrology major node", ShopPurchase: "a shop purchase", AgilityCourseStatistic: "an Agility course run first" }; // locks rows only name by kind
let kept = { key: null, O: null, v: new Map() };
const sorted = (x) => [...(x || [])].sort().join(",");

// env: from upgradePlan (value: a skill's best rates before and after a list of bonuses; farm: hours to get an item; costChain:
// what a purchase asks for; slotLock: what opens a slot). fights: combatplan's { drops: { now, from }, belt }
function gearUps({ O, BON, bank, models, extras, lvl, value, farm, costChain, slotLock, effectsOf, itemName, fights, planned }) {
  const D = belt.dataOf(O), all = belt.piecesOf(O), has = (id) => BON.equipped.has(id) || (bank["MelvorBase:" + id] || 0) > 0, src = sourcesOf(O);
  const key = [[...models, ...extras].map((m) => m.skill + lvl(m.skill)).join(","), sorted(BON.equipped), sorted(BON.ownedShop), sorted(BON.ranks), sorted(BON.nodes), sorted(BON.pets)].join("|");
  if (kept.key !== key || kept.O !== O) kept = { key, O, v: new Map() };
  const worth = (skill, id, bonuses) => { if (!kept.v.has(id)) kept.v.set(id, value(skill, bonuses())); return kept.v.get(id); };
  const rowsFor = new Map(); for (const m of [...models, ...extras]) for (const r of m.rows || []) for (const id of Object.keys(r.items || {})) if (r.items[id] > 0) { if (!rowsFor.has(id)) rowsFor.set(id, []); rowsFor.get(id).push({ skill: m.skill, r }); }
  const nm = (id) => itemName("MelvorBase:" + id), out = [];
  const quest = (t) => { const q = /^quest (\w+)$/.exec(t); return q ? "finish the quest " + ((O.Quest || []).find((x) => x.Id === q[1])?.DisplayName || q[1]) : t; };
  for (const p of all) {
    // the Agility planner buys its own clothes; the Thieving tool slot is for lockpicks and keys; what you have is on the lists of owned gear
    if (p.skill === "Agility" && src.get(p.item).shop || p.type === "ThievingTool" || has(p.item)) continue;
    if ([...belt.betterThan(O, BON, p.item)].some(has)) continue; // you have a better one of its kind
    const combat = p.skill === "Combat", slots = (D.slots.get(p.type) || []).map((s) => ({ s, need: slotLock({ UnlockRequirements: s.reqs }) }));
    const blockers = p.reqs.filter((q) => short(q.Type) === "Level" && lvl(short(q.Data?.Component?.Entity)) < q.Data.Level).map((q) => short(q.Data.Component.Entity) + " " + q.Data.Level);
    // the best place for it today: a free slot, or in place of what helps least there
    let best = null;
    for (const sp of belt.offers(O, BON, p.skill).filter((x) => x.gear === p.item)) {
      const v = combat ? null : worth(p.skill, sp.Id, () => belt.gives(O, BON, sp)), g = v ? (v.xpBefore > 0 ? v.xpAfter / v.xpBefore - 1 : 0) + 0.5 * (v.gpBefore > 0 ? v.gpAfter / v.gpBefore - 1 : 0) : 0;
      if (!best || g > best.g) best = { sp, v, g };
    }
    // no slot for it yet, or it would only take the place of something better: what it does in the next slot that opens
    const shut = slots.find((x) => x.need.length);
    if (!best || (best.sp.over && best.g <= 1e-4 && shut)) {
      blockers.push(...(shut?.need || ["a slot for it"]));
      best = { sp: null, v: combat ? null : worth(p.skill, p.item, () => BON.bonusesOf(D.item.get(p.item).Capabilities["MelvorBase:Toolbelt"].Bonuses)) };
    }
    const v = best.v || { xpBefore: 0, xpAfter: 0, gpBefore: 0, gpAfter: 0, bestBefore: null, bestAfter: null, valued: false, approx: false, unvalued: [] };
    let xpGain = v.xpBefore > 0 ? v.xpAfter / v.xpBefore - 1 : 0; const gpGain = v.gpBefore > 0 ? v.gpAfter / v.gpBefore - 1 : 0, gpSaved = v.gpBefore <= 0 && v.gpAfter > v.gpBefore ? v.gpAfter - v.gpBefore : 0;
    // on the combat belt: your routes' fights to 99 fought again with it on
    if (combat) { let h = 0, saved = 0; for (const l of Object.values(fights?.belt || {})) for (const x of l) if (x.id === p.item) { h += x.h; saved += x.saved; } if (h > saved && saved > 0) xpGain = h / (h - saved) - 1; }
    // where it comes from: the quickest thing you can do now, else what is still in the way
    const id = "MelvorBase:" + p.item, S = src.get(p.item), rows = (rowsFor.get(id) || []), open = rows.filter((x) => x.r.unlocked && !x.r.risk);
    let way = null, gp = 0, mats = null, hours = null, cantMake = [];
    const step = (skill, act, h) => { way = skill + ": " + act; hours = h; mats = [{ id, name: p.name, need: 1, have: 0, missing: 1, hours: h, steps: [{ item: id, name: p.name, qty: 1, hours: h, how: way }] }]; };
    const f = Object.values(fights?.drops?.now?.[id] || {}).sort((a, b) => a.h - b.h)[0], ff = fights?.drops?.from?.[id];
    const made = open.length ? farm(id, 1, { ...bank }) : null;
    if (made && isFinite(made.hours) && !(f && f.h < made.hours)) { hours = made.hours; way = made.steps[made.steps.length - 1]?.how; mats = [{ id, name: p.name, need: 1, have: 0, missing: 1, hours, steps: made.steps.map((x) => ({ ...x, qty: Math.ceil(x.qty) })) }]; }
    else if (f) step("Combat", f.how, f.h);
    else if (S.shop) {
      const c = costChain(S.shop); blockers.push(...c.blockers); way = "Shop";
      gp = (S.shop.Costs?.Currencies || []).filter((x) => /GoldPieces/.test(x.Currency)).reduce((a, x) => a + x.Quantity, 0);
      const M = (S.shop.Costs?.Items || []).map((i) => { const g = farm(i.Item, i.Quantity, { ...bank }), have = bank[i.Item] || 0; return { id: i.Item, name: itemName(i.Item), need: i.Quantity, have, missing: Math.max(0, i.Quantity - have), hours: isFinite(g.hours) ? g.hours : null, steps: g.steps.map((x) => ({ ...x, qty: Math.ceil(x.qty) })) }; });
      mats = M; if (M.every((m) => m.hours != null)) hours = M.reduce((a, m) => a + m.hours, 0); else cantMake = M.filter((m) => m.hours == null).map((m) => m.name);
    } else if (S.quest) { way = "Quest: " + S.quest; blockers.push("finish the quest " + S.quest); }
    else if (ff) { way = "Combat: " + ff.how; blockers.push(...(ff.need.length ? ff.need.map(quest) : ["more combat levels to be safe"])); }
    else if (rows.length) {
      // nothing open gives it: the lowest level that does, or what else that place wants
      const { skill, r } = rows.sort((a, b) => (a.r.level || 0) - (b.r.level || 0))[0]; way = skill + ": " + r.name;
      if (r.unlocked && r.risk) blockers.push("more Hitpoints (" + r.name + " can kill you)");
      else if (r.unlocked) cantMake = [...new Set((made?.steps || []).filter((x) => !x.how).map((x) => x.name))];
      else if (lvl(skill) < r.level) blockers.push(skill + " " + r.level);
      else blockers.push(...(r.otherReqs?.length ? r.otherReqs.map((x) => (/ /.test(x) ? x : NODE[x] || x.replace(/([a-z])([A-Z])/g, "$1 $2").toLowerCase())) : [r.name + " to open"]));
      if (r.unlocked && !cantMake.length && !r.risk) cantMake = [p.name];
    } else if (S.inside) { way = "Inside: " + S.inside; cantMake = [S.inside]; }
    else if (S.chest) { way = "Dungeon: " + S.chest; blockers.push(S.chest + " cleared"); }
    else cantMake = [p.name];
    // the Plan gets this one early: its time counts the food you eat there and what your bank covers
    const pl = planned?.get(id); if (pl && hours != null && pl.how === way) { hours = pl.hours; if (mats?.[0]?.id === id) { mats[0].hours = hours; mats[0].steps = [{ ...mats[0].steps[mats[0].steps.length - 1], hours }]; } }
    if (blockers.length || cantMake.length) hours = null;
    const second = best.sp && /2$/.test(best.sp.slot || "");
    out.push({
      kind: "gear", id: "gear:" + p.item, name: p.name, item: id, skill: p.skill, category: "Toolbelt", chain: [p.name], effects: effectsOf([BON.bonusesOf(D.item.get(p.item).Capabilities["MelvorBase:Toolbelt"].Bonuses)]).filter((e) => Math.abs(e.value) > 1e-9),
      what: best.sp?.over ? "in place of " + best.sp.overName : second ? "in your second utility slot" : "", way, gp, gpShort: 0, otherCur: [], mats: mats || [], blockers: [...new Set(blockers)], ready: false, hours, cantMake, gpHours: 0, matHours: hours,
      place: best.sp ? [p.skill, best.sp.over ? "over " + best.sp.over : p.type].join("|") : null, free: best.sp && !best.sp.over ? belt.slotsOpen(O, p.type, { ranks: BON.ranks, ownedShop: BON.ownedShop, nodes: BON.nodes }).length - [...belt.wornBy(O, BON)].filter((w) => belt.typeOf(O, w) === p.type).length : 1,
      xpBefore: v.xpBefore, xpAfter: v.xpAfter, xpGain, gpGain, gpSaved, gpBefore: v.gpBefore, gpAfter: v.gpAfter, bestBefore: v.bestBefore, bestAfter: v.bestAfter,
      valued: xpGain > 1e-4 || gpGain > 1e-4 || gpSaved > 0.5, approx: v.approx, unvalued: v.unvalued,
    });
  }
  // slots that are still shut: the second utility slot opens at the skill's Veteran rank
  const locked = []; for (const list of D.slots.values()) for (const s of list) { const need = slotLock({ UnlockRequirements: s.reqs }); if (need.length) locked.push({ skill: /^[A-Z][a-z]+/.exec(s.id)[0], name: s.name, need }); }
  return { gear: out, locked };
}
module.exports = { gearUps, sourcesOf };
