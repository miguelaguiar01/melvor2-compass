// Runes and arrows for the Plan's combat steps: what each fight uses up, what your bank covers, and the actions that
// make the rest, with their hours and XP. The XP counts: crafting a few hundred thousand runes is most of
// Runecrafting to 99, and the Plan must not ask for both.
const { short } = require("./models");
const { autoEatShare, eatHeal, killRisk } = require("./danger");
const GP = "MelvorBase:GoldPieces";
const { andList } = require("./names");
const nice = (s) => short(s).replace(/([a-z])([A-Z0-9])/g, "$1 $2");

// build(): { BON, models, extras } at the plan's levels right now (master.js). comps: the plan's components (XP is
// credited there). pool: what's left of your bank, shared by every combat step.
function supplyPlanner({ O, comps, levelOf, XP_TABLE, bestGpHr, build, pool, wallet = null, did = () => {} }) {
  // did: told how much of each action the making took ({"Mining|Coal": rocks}), for that skill's guild tasks
  const lv = (sk) => levelOf(comps["MelvorBase:" + sk]?.Experience || 0);
  const itemName = (id) => { const it = O.Item.find((x) => "MelvorBase:" + x.Id === id); return it?.DisplayName?.Singular || it?.DisplayName || nice(id); };
  let E = null, at = "";
  const levelsNow = () => Object.entries(comps).filter(([, v]) => v && typeof v.Experience === "number").map(([, v]) => levelOf(v.Experience)).join(",");
  // the actions open right now, by what they make; built again only when a level moved
  const env = () => {
    const sig = levelsNow();
    if (E && sig === at) return E;
    const b = build(), by = new Map(), rows = [];
    const share = autoEatShare(O, b.BON), maxHp = 10 * lv("Hitpoints"), heal = eatHeal(O, b.BON, comps, "Thieving");
    for (const m of [...b.models, ...b.extras]) if (!m.error) for (const r0 of m.rows || []) {
      const r = r0.food ? { ...r0, inputs: r0.inputs.filter((i) => !i.food) } : r0; // what you eat while thieving is in the Thieving route, not here
      const x = { r, skill: m.skill, pas: !!m.passive, risk: r.maxHit ? killRisk({ maxHit: r.maxHit, hitsHr: r.hitsHr, maxHp, share, heal: r.food?.heal || heal }) : null };
      rows.push(x);
      for (const it of Object.keys(r.items || {})) { if (!by.has(it)) by.set(it, []); by.get(it).push(x); }
    }
    E = { by, rows, BON: b.BON, unit: new Map() }; at = sig;
    return E;
  };
  // the quickest way to make one of an item, its own materials included (routes.js unit() does the same for skill routes)
  function unit(item, seen = new Set()) {
    const e = env();
    if (e.unit.has(item)) return e.unit.get(item);
    if (seen.has(item) || seen.size > 5) return null;
    const s2 = new Set(seen); s2.add(item);
    let best = null;
    for (const { r, skill, pas, risk } of e.by.get(item) || []) {
      const per = (r.items || {})[item];
      if (pas || risk || !r.unlocked || !(per > 0) || !(r.perHr > 0) || (r.inputs || []).some((i) => i.Item === item)) continue;
      const made = r.perHr * per, acts = (r.perHr / (r.successRate || 1)) / made, own = 1 / made;
      let h = own, ok = true;
      for (const i of r.inputs || []) { const u = unit(i.Item, s2); if (!u) { ok = false; break; } h += acts * i.Quantity * u.h; }
      if (ok && (!best || h < best.h)) best = { h, own, xp: (r.xpPerHr || 0) / made, key: skill + "|" + (r.pathId || r.id), n: r.perHr / made, skill, action: r.name, from: (r.inputs || []).map((i) => ({ id: i.Item, per: acts * i.Quantity })) };
    }
    const b = shopUnit(item);
    if (b && (!best || b.h < best.h)) best = b;
    e.unit.set(item, best);
    return best;
  }
  // buying it for gold, at your best overnight GP/hr
  function shopUnit(item) {
    if (!(bestGpHr > 0)) return null;
    let best = null;
    for (const sp of O.ShopPurchase || []) {
      const got = (sp.Provides?.Items || []).find((i) => i.Item === item); if (!got || !(got.Quantity > 0) || (sp.Provides.Items || []).length > 1) continue;
      const cur = sp.Costs?.Currencies || [];
      if ((sp.Costs?.Items || []).length || !cur.length || cur.some((c) => c.Currency !== GP)) continue;
      const B = env().BON;
      const open = (sp.Requirements || []).every((q) => { const t = short(q.Type), D = q.Data || {};
        return t === "Level" ? lv(short(D.Component?.Entity)) >= D.Level : t === "ShopPurchase" ? B.ownedShop.has(short(D.ShopPurchase)) : t === "MasteryGuildRank" ? B.ranks.has(short(D.Rank)) : false; });
      if (!open) continue;
      const gp = cur.reduce((a, c) => a + c.Quantity, 0) / got.Quantity;
      if (!best || gp < best.gp) best = { h: gp / bestGpHr, own: gp / bestGpHr, xp: 0, gp, skill: "Shop", action: sp.DisplayName, from: [] };
    }
    return best;
  }
  // what keeps an item from being made: a level to train first, or a reason in words
  function blocker(item, depth = 0) {
    const all = (env().by.get(item) || []).filter((x) => !x.pas && ((x.r.items || {})[item] || 0) >= 0.5).sort((a, b) => (a.r.level || 0) - (b.r.level || 0));
    if (!all.length || depth > 5) return { why: "no way to make " + itemName(item) };
    let why = null;
    for (const { r, skill } of all) {
      if (r.level > lv(skill)) return { skill, level: r.level };
      if (!r.unlocked) { why = why || `${itemName(item)} is locked` + (r.otherReqs?.length ? ` (needs ${andList(r.otherReqs)})` : ""); continue; }
      for (const i of r.inputs || []) if (!unit(i.Item)) return blocker(i.Item, depth + 1);
    }
    return { why: why || "no way to make " + itemName(item) };
  }
  const credit = (sk, x) => { const c = comps["MelvorBase:" + sk]; if (c && x > 0) c.Experience += x; };
  // make qty of an item: bank first, then its materials, then the item itself; rows in the order you'd do them
  function make(item, qty, out) {
    const have = Math.max(0, Math.min(pool[item] || 0, qty)), miss = qty - have;
    if (have > 0) pool[item] -= have;
    if (miss <= 1e-6) return have;
    const u = unit(item); if (!u) return have;
    const plan = { ...u }; // the rates this batch was planned with (its own XP may unlock something quicker for the next one)
    for (const i of plan.from) make(i.id, miss * i.per, out);
    const k = item + "|" + plan.skill + "|" + plan.action, last = out.find((x) => x.key === k);
    // from: what one of it takes, so the page can work out what's still missing from your live bank
    const row = last || { key: k, kind: plan.skill === "Shop" ? "buy" : "make", id: short(item), item: itemName(item), qty: 0, hours: 0, xp: 0, skill: plan.skill, action: plan.action, from: plan.from.map((i) => ({ id: short(i.id), per: i.per })) };
    row.qty += miss; row.hours += miss * plan.own; row.xp += miss * plan.xp;
    // bought: the gold the plan has by then takes no time, only what's missing has to be earned
    if (plan.gp) { const gp = miss * plan.gp, pay = Math.min(gp, wallet?.coins[GP] || 0); row.gp = (row.gp || 0) + gp; if (pay > 0) { wallet.coins[GP] -= pay; row.hours -= pay / bestGpHr; } }
    if (!last) out.push(row);
    credit(plan.skill, miss * plan.xp); if (plan.key) did({ [plan.key]: miss * plan.n });
    return have;
  }
  // a level the recipe asks for: the action that gets there soonest, materials included
  function train(sk, to, out) {
    const need = XP_TABLE[to] - (comps["MelvorBase:" + sk]?.Experience || 0); if (!(need > 0)) return true;
    let best = null;
    for (const { r, skill, pas, risk } of env().rows) {
      if (skill !== sk || pas || risk || !r.unlocked || !(r.xpPerHr > 0)) continue;
      const acts = (r.perHr / (r.successRate || 1)) / r.xpPerHr; let h = 1 / r.xpPerHr, ok = true;
      for (const i of r.inputs || []) { const u = unit(i.Item); if (!u) { ok = false; break; } h += acts * i.Quantity * u.h; }
      if (ok && (!best || h < best.h)) best = { h, r, acts };
    }
    if (!best) return false;
    const from = lv(sk), { r, acts } = best;
    for (const i of r.inputs || []) make(i.Item, need * acts * i.Quantity, out);
    const left = XP_TABLE[to] - comps["MelvorBase:" + sk].Experience; // its materials may have trained it too
    if (left > 0) { out.push({ key: "train|" + sk + "|" + to, kind: "train", skill: sk, action: r.name, from, to, hours: left / r.xpPerHr, xp: left, xpPerHr: r.xpPerHr, mats: (r.inputs || []).map((i) => ({ id: short(i.Item), per: acts * i.Quantity })) }); credit(sk, left); did({ [sk + "|" + (r.pathId || r.id)]: (left / r.xpPerHr) * r.perHr }); }
    return true;
  }
  const levelOfItem = (item) => Math.min(...(env().by.get(item) || []).filter((x) => !x.pas).map((x) => x.r.level || 1), 999);
  // uses: [{id, qty}] -> { rows, hours, used: [{item, qty, bank}], stuck: [reason] }
  function forStep(uses) {
    const rows = [], used = [], stuck = [];
    for (const u of uses.slice().sort((a, b) => levelOfItem(a.id) - levelOfItem(b.id))) { // low recipes first: they level the skill for the next one
      let why = null;
      if ((pool[u.id] || 0) < u.qty) for (let g = 0; g < 8 && !unit(u.id); g++) {
        const b = blocker(u.id);
        if (!b.skill || !train(b.skill, b.level, rows)) { why = b.why || `${b.skill} ${b.level} is out of reach for now`; break; }
      }
      const bank = make(u.id, u.qty, rows);
      used.push({ id: short(u.id), item: itemName(u.id), qty: u.qty, bank });
      if (why) stuck.push(`${itemName(u.id)}: ${why}`);
    }
    for (const r of rows) delete r.key;
    return { rows, used, stuck, hours: rows.reduce((a, r) => a + r.hours, 0) };
  }
  // every skill that could end up making these items (whatever its level now): they come after the fights that feed them
  function feeders(items) {
    const out = new Set(), seen = new Set();
    const walk = (item) => {
      if (seen.has(item)) return; seen.add(item);
      const all = (env().by.get(item) || []).filter((x) => !x.pas && ((x.r.items || {})[item] || 0) >= 0.5).sort((a, b) => (a.r.level || 0) - (b.r.level || 0));
      const x = all.find((y) => y.r.unlocked) || all[0]; if (!x) return;
      out.add(x.skill); for (const i of x.r.inputs || []) walk(i.Item);
    };
    for (const i of items) walk(i);
    return out;
  }
  return { forStep, feeders };
}
// Hours to make one of each rune and arrow, materials included, whatever your levels are now (the plan trains the
// level first). combatplan.js weighs this when it picks spells and arrows.
function makingHours(O, models, extras) {
  const by = new Map();
  for (const m of [...models, ...extras]) if (!m.error && !m.passive) for (const r of m.rows || []) for (const it of Object.keys(r.items || {})) { if (!by.has(it)) by.set(it, []); by.get(it).push(r); }
  const memo = new Map();
  const unit = (item, seen) => {
    if (memo.has(item)) return memo.get(item);
    if (seen.includes(item) || seen.length > 5) return Infinity;
    let best = Infinity;
    for (const r of by.get(item) || []) {
      const per = r.items[item];
      if (!(per > 0) || !(r.perHr > 0) || (r.inputs || []).some((i) => i.Item === item)) continue;
      const acts = 1 / (r.successRate || 1) / per; let h = 1 / (r.perHr * per);
      for (const i of r.inputs || []) h += acts * i.Quantity * unit(i.Item, [...seen, item]);
      if (h < best) best = h;
    }
    if (!seen.length || isFinite(best)) memo.set(item, best);
    return best;
  };
  const ids = new Set((O.MagicSpell || []).flatMap((s) => (s.RuneCosts || []).map((r) => r.Item)));
  for (const i of O.Item || []) if (i.Capabilities?.["MelvorBase:Equipment"]?.AmmoType) ids.add("MelvorBase:" + i.Id);
  for (const i of O.Item || []) if (i.Capabilities?.["MelvorBase:Food"]?.BaseHealing) ids.add("MelvorBase:" + i.Id); // and each food
  for (const i of O.Item || []) if (i.Capabilities?.["MelvorBase:Equipment"]?.ConsumesOn?.some((x) => /CharacterDefended$/.test(x.Type || ""))) ids.add("MelvorBase:" + i.Id); // lit lanterns: one per hit you take
  const out = {};
  for (const id of ids) { const h = unit(id, []); if (isFinite(h)) out[id] = h; }
  return out;
}
// the Slayer route that fits your settings: after the Melee route, or with today's levels when Melee is left out
function slayerFor(sl, skip) {
  return sl?.today && skip?.has("Melee") && sl.afterMelee ? { ...sl, ...sl.today, after: null, afterMelee: false, full: { route: sl.route, stuck: sl.stuck, after: sl.after } } : sl?.full && !skip?.has("Melee") ? { ...sl, ...sl.full, afterMelee: true, full: undefined } : sl;
}
// the same for Prayer: after the other fights, or from today when one of them is left out
function prayerFor(pr, skip) {
  const out = ["Melee", "Ranged", "Magic"].some((s) => skip?.has(s));
  return pr?.today && out && pr.afterFights ? { ...pr, route: pr.today, along: null, afterFights: false, fullP: { route: pr.route, along: pr.along } } : pr?.fullP && !out ? { ...pr, ...pr.fullP, afterFights: true, fullP: undefined } : pr;
}
// what master.js needs from a combat plan: per style its fight hours, what each step and guild stop uses, and the
// combat XP the route gives. `sig` tells whether a whole-game plan was made with this combat plan's numbers.
// skip: styles you left out of the plan (Settings); they and anything waiting on them are dropped
function combatUse(cp, skip) {
  let styles = [];
  for (const [style, st] of Object.entries(cp?.styles || {})) {
    const R = st?.route; if (!R || R.error || !R.steps?.length) continue;
    styles.push({ style, skills: st.skills || [], to: 99, hours: R.totalHours, hpXp: R.steps.reduce((a, s) => a + (s.hpXpHr || 0) * (s.hours || 0) + (s.stopXp?.Hitpoints || 0), 0),
      gearFrom: R.gearFrom || {}, steps: R.steps.map((s) => ({ at: s.startFrom ?? s.from, uses: s.uses || [], stops: (s.detours || []).map((d) => d.uses || []) })) });
  }
  // Slayer (its tasks, with the gear the plan has by then) and Prayer, which counts on the prayers the other fights keep on
  const route = (style, steps, after) => { if (steps?.length) styles.push({ style, skills: [style], to: Math.max(...steps.map((s) => s.to)), hours: steps.reduce((a, s) => a + s.hours + (s.buy?.hours || 0) + (s.burnHours || 0), 0), burns: steps.some((s) => s.burn?.length) || undefined, hpXp: 0, after, coins: steps.reduce((a, s) => a + (s.coins || 0), 0) || undefined, steps: steps.map((s) => ({ uses: s.uses || [], stops: [] })) }); };
  const SL = slayerFor(cp?.slayer, skip); // planned with the levels and gear the Melee route ends on, so it comes after it
  route("Slayer", SL?.route, SL?.afterMelee ? styles.filter((s) => s.style === "Melee").map((s) => s.style) : []);
  const PR = prayerFor(cp?.prayer, skip);
  route("Prayer", PR?.route?.steps, PR?.afterFights || PR?.along?.gained > 0 ? styles.filter((s) => s.style !== "Slayer").map((s) => s.style) : []);
  if (skip?.size) { styles = styles.filter((s) => !skip.has(s.style)); for (const s of styles) if (s.after) s.after = s.after.filter((x) => !skip.has(x)); }
  const sig = styles.map((s) => [s.style, s.hours.toFixed(3), s.steps.length, Math.round(s.steps.reduce((a, q) => a + [...q.uses, ...q.stops.flat()].reduce((b, u) => b + u.qty, 0), 0))].join(":")).join("|");
  // toolbelt pieces enemies drop: the quickest style that isn't left out, at the Slayer level its place asks for
  const slayTo = Math.max(cp?.levels?.Slayer || 1, ...styles.filter((s) => s.style === "Slayer").map((s) => s.to));
  const permits = new Set((cp?.slayer?.route || []).flatMap((r) => r.buy?.permits || []));
  const best = (m, lv) => Object.fromEntries(Object.entries(m || {}).map(([id, by]) => [id, Object.values(by).filter((x) => !skip?.has(x.style) && (x.levels || []).every((n) => n.skill !== "Slayer" || n.level <= lv) && (x.permits || []).every((p) => slayTo > (cp?.levels?.Slayer || 1) && permits.has(p))).sort((a, b) => a.h - b.h)[0]]).filter(([, x]) => x));
  const gear = cp?.gear?.drops ? { now: best(cp.gear.drops.now, cp.levels?.Slayer || 1), later: best({ ...cp.gear.drops.now, ...cp.gear.drops.later }, slayTo) } : null;
  // every enemy and dungeon with something you miss (combatplan huntTable), at the quickest style that isn't left out; the
  // Slayer tasks' kills count too, and its best master says how fast Slayer Coins come in
  const whyT = {}, H = cp?.hunt, hunt = !H ? null : { why: { ...H.why }, dropP: H.dropP, dropAll: H.dropAll, kills: { ...H.kills }, rows: H.rows.map((r) => { const b = Object.entries(r.by).filter(([s]) => !skip?.has(s)).sort((a, b) => a[1].h - b[1].h)[0]; const { by, ...x } = r; return b ? { ...x, style: b[0], ...b[1] } : null; }).filter(Boolean).filter((r) => { const t = (r.tasks || []).find((t) => skip?.has("Slayer") || !(SL?.route || []).some((s) => short(s.master) === t.master)); if (t) for (const e of r.foes) whyT[e] = whyT[e] || `needs ${t.n} Slayer tasks from ${t.name}, which the plan doesn't do`; return !t; }) };
  if (hunt) hunt.why = { ...whyT, ...hunt.why };
  if (hunt && !skip?.has("Slayer")) for (const s of SL?.route || []) for (const e of s.foes || []) hunt.kills[e] = (hunt.kills[e] || 0) + (s.hours || 0) * (s.foeHr || 0);
  const coinHr = skip?.has("Slayer") ? 0 : Math.max(0, ...(SL?.route || []).map((s) => (s.hours > 0 && s.coins > 0 ? s.coins / s.hours : 0)));
  // the best XP an hour each fighting skill gets on the way (for its pet), and the gear the fights ask for: made or found by then
  const xpHr = {}, best1 = (sk, v) => { if (v > (xpHr[sk] || 0)) xpHr[sk] = v; }, worn = new Set();
  for (const [style, st] of Object.entries(cp?.styles || {})) if (!skip?.has(style)) for (const s of st.route?.steps || []) { for (const [sk, v] of Object.entries(s.fight?.xpHr || {})) best1(sk, v); for (const x of [s, ...(s.detours || [])]) for (const c of x.changes || []) if (c.id) worn.add(c.id); }
  if (!skip?.has("Slayer")) for (const s of SL?.route || []) best1("Slayer", s.xpHr);
  if (!skip?.has("Prayer")) for (const s of PR?.route?.steps || []) best1("Prayer", s.xpHr);
  for (const w of cp?.gear?.wear || []) for (const t of w.items || w.tasks || []) if (t.id || t.item) worn.add(t.id || t.item);
  if (hunt) { hunt.worn = [...worn]; hunt.permits = skip?.has("Slayer") ? [] : [...new Set((SL?.route || []).flatMap((s) => s.buy?.permits || []))]; }
  return { sig, styles, gear, hunt, coinHr, xpHr };
}
module.exports = { supplyPlanner, combatUse, slayerFor, prayerFor, makingHours };
