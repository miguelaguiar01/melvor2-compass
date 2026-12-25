// The whole-game plan. Phase 1 takes every skill to 99, one after another: skills that unlock things for others
// first, then skills that use materials before the skills that gather them (smithing bars trains Mining). Each route
// is re-run with the levels reached by then, and its gathering is credited to the gathering skill.
// Phase 2 finishes every guild with all skills at 99, so level blockers are gone.
const M = require("./mechanics");
const { masterEnv } = require("./planenv");
const { routePlan, TARGET } = require("./routes");
const { supplyPlanner } = require("./supply");
const { stockItems } = require("./skills2");
const { wallet } = require("./upgrades");
const { combatState, quiver } = require("./combatstate");
const { autoEatShare, eatHeal, safeHpLevel } = require("./danger");
const clothes = require("./clothes");
const belt = require("./belt");

const SKILLS = ["Woodcutting", "Fishing", "Mining", "Astrology", "Smithing", "Crafting", "Fletching", "Runecrafting", "Beastcrafting", "Cooking", "Herblore", "Firemaking", "Thieving", "Agility", "Hunting", "Farming", "Ranching"];
const PASSIVE = new Set(["Farming", "Ranching"]);
// routes that bought materials last time, per phase: those are walked without shopping too
const SHOPS = new Set(["1Hunting", "2Cooking", "2Herblore", "2Hunting"]);
const SLOW = ["Crafting", "Mining", "Smithing", "Ranching", "Hunting", "Herblore"]; // the routes that take longest to plan, longest last

// a toolbelt piece: the item, where it comes from, its slot and what it replaces
const gearOf = (b) => (b.item ? { item: b.item, how: b.how, slot: b.slot, over: b.over, gain: b.gain, fight: b.fight, risk: b.risk || undefined } : {});
// a route's steps, trimmed to what the checklist shows (in order: buy, gather, guild tasks, train)
const segsOut = (segs) => (segs || []).map((sg) => ({
  from: sg.from, to: sg.to, action: sg.action, actionId: sg.actionId, xpPerHr: sg.xpPerHr, hours: sg.hours, risk: sg.risk || null, foods: sg.foods?.length ? sg.foods : undefined, icon: sg.icon || null,
  opens: sg.opens?.length ? sg.opens : undefined,
  gather: (sg.gather || []).map((g) => ({ id: g.id, item: g.item, how: g.how, qty: g.qty, h: g.h, plots: !!g.plots, risk: g.risk || null, gp: g.gp || 0 })),
  // what the step uses up in all, so the page can count your bank against it
  use: (sg.use || []).map((u) => ({ id: u.id, need: Math.ceil(u.need) })),
  buys: (sg.buys || []).map((b) => ({ id: b.id, name: b.name, wear: b.wear, gp: b.gp, hours: b.hours, guild: b.guild, ...gearOf(b), mats: (b.mats || []).map((m) => ({ id: m.id, item: m.item, qty: m.qty })) })),
  ranks: (sg.ranks || []).map((r) => ({ id: r.id, name: r.name, gives: r.gives })),
  unlocks: (sg.unlocks || []).map((u) => ({ name: u.name, by: u.by, qty: u.qty, item: u.item, hours: u.hours, key: u.key,
    // what it uses up (a chest key's lockpicks), and for a key how to tell from your bank that you have it
    use: u.use?.length ? u.use.map((x) => ({ id: x.id, item: x.item, need: Math.ceil(x.need), gather: x.gather || 0, how: x.how })) : undefined, id: u.id, keyItem: u.keyItem, gh: u.gh || undefined, along: u.along })),
  // a guild task's own materials (the whole amount): the Plan counts your bank against them, like the route page
  tasks: (sg.tasks || []).map((t) => ({ task: t.task, what: t.what, points: t.points, mode: t.mode, hours: t.hours, how: t.how, note: t.note, mats: t.mats || null, use: t.use?.length ? t.use.map((u) => ({ id: u.id, item: u.item, need: Math.ceil(u.need) })) : undefined, wait: t.wait || null, waitH: t.waitH || 0, ahead: t.ahead || 0, risk: t.risk || null, food: t.food || undefined, have: t.have, need: t.need, type: t.type, level: t.level })),
}));

function masterPlan({ game, components, guildRanks, xpTable, levelOf, bestGpHr, combat, routes0, agilityHours, agilityHits, agilitySplit, agilityTechs, agilityMarks, combatUse, plan, pool = null }) {
  const O = game.Objects;
  const comps = JSON.parse(JSON.stringify(components));
  const xpOf = (sk) => comps["MelvorBase:" + sk]?.Experience || 0;
  const skillsList = () => Object.entries(comps).filter(([, v]) => v && typeof v.Experience === "number").map(([k, v]) => ({ name: k.replace(/^MelvorBase:/, ""), xp: v.Experience }));
  const ranksGot = new Set(guildRanks || []), doneTasks = {}, preProgress = {}, shopGot = new Set();
  // gathering done for another skill also moves the gathering skill's guild tasks: skill -> { action: how much of it }, until
  // that skill's own route counts it (routes.js preActs)
  const preActs = {}, addActs = (a) => { for (const [k, n] of Object.entries(a || {})) { const [sk, row] = k.split("|"), o = (preActs[sk] = preActs[sk] || {}); o[row] = (o[row] || 0) + n; } };
  // toolbelt pieces enemies drop: hours for one at today's levels, or once the fights in the plan are done
  let fought = false;
  // toolbelt pieces from fights: at today's strength while there are fights left to do, and only the ones that won't be far quicker after them
  const gearFights = () => { const G = combatUse?.gear; return (!G ? null : fought ? G.later : Object.fromEntries(Object.entries(G.now).filter(([id, x]) => x.h < 0.5 || !(G.later[id]?.h < x.h / 2)))) || null; };
  let env0 = null; const build = () => (env0 = masterEnv(game, comps, levelOf, ranksGot, shopGot, env0));
  // One skill's route. The walk without shopping is made by a helper thread meanwhile, for the skills that tend to need it.
  const routeOf = (sk, env, o) => {
    const key = (o.stop99 ? 1 : 2) + sk;
    const opts = { XP_TABLE: xpTable, bestGpHr, combat, skills: skillsList(), noFast: true, doneTasks, preProgress, preActs, bag, plan, fights: gearFights(), ...o };
    const aside = pool && SHOPS.has(key) ? pool.startPieces("masterRoute", { opts: { ...opts, components: comps, walk: "noshop" }, ranks: [...ranksGot], shop: [...shopGot], skills: [sk] }, 1, true) : null;
    let used = false;
    const noShop = () => { used = true; SHOPS.add(key); return aside?.helped ? aside(() => routePlan({ ...env, ...opts, only: sk, walk: "noshop" }).routes[sk] || null).results[0] : null; };
    try { return routePlan({ ...env, ...opts, only: sk, noShop }).routes[sk]; } finally { if (!used) { SHOPS.delete(key); aside?.drop(); } }
  };
  // one bank and one wallet for the whole plan: what a step uses is gone for the steps after it
  const bag = { pool: stockItems(components), coins: wallet(components), produced: {} };
  const keepLeft = (left) => { if (!left) return; for (const k of Object.keys(bag.pool)) delete bag.pool[k]; Object.assign(bag.pool, left.pool); bag.coins = left.coins; bag.produced = left.produced; };
  // how hard a hit you can take today (routes.js deadlyNow)
  const BON0 = build().BON, now = { maxHp: 10 * levelOf(xpOf("Hitpoints")), share: autoEatShare(O, BON0), heal: eatHeal(O, BON0, components, "Thieving") };
  const runOne = (sk) => {
    return routeOf(sk, build(), { now, to99First: true, stop99: true });
  };
  // every guild on its own: they don't need each other, so the helper threads take some
  const guildsAlone = (env) => {
    const opts = { XP_TABLE: xpTable, bestGpHr, combat, skills: skillsList(), noFast: true, doneTasks, preProgress, preActs, bag, plan, fights: gearFights() };
    const order = routePlan({ ...env, ...opts, listSkills: true }); if (!pool) return routePlan({ ...env, ...opts }).routes;
    const list = order.slice().sort((a, b) => SLOW.indexOf(b) - SLOW.indexOf(a));
    const P = pool.runPieces("masterRoute", { opts: { ...opts, components: comps }, ranks: [...ranksGot], shop: [...shopGot], skills: list }, list.length, (i) => routePlan({ ...env, ...opts, only: list[i] }).routes[list[i]] || null);
    return Object.fromEntries(order.map((s) => [s, P.results[list.indexOf(s)]]).filter(([, r]) => r));
  };
  // Farming and Ranching train in the background: by now they've reached this level (their own route says when)
  const growPassive = (now) => {
    for (const sk of PASSIVE) {
      const c = comps["MelvorBase:" + sk], pace = routes0[sk]?.pace; if (!c || !pace) continue;
      let L = 0; for (const [l, at] of pace) if (at <= now + 1e-9) L = Math.max(L, Math.min(TARGET, l));
      if (L && xpTable[L] > (c.Experience || 0)) c.Experience = xpTable[L];
    }
  };
  const todo = SKILLS.filter((sk) => comps["MelvorBase:" + sk] && routes0[sk] && !routes0[sk].error);

  // hard: T before S when S has something locked behind T's level; soft: S before G when S gathers from G
  const hard = new Map(todo.map((s) => [s, new Set()])), soft = new Map(todo.map((s) => [s, new Set()]));
  const lvRx = new RegExp("\\b(" + SKILLS.join("|") + ") (\\d+)\\b", "g");
  for (const s of todo) {
    const r = routes0[s];
    for (const x of r.stillLocked || []) for (const n of x.needs || []) for (const m of n.matchAll(lvRx)) if (m[1] !== s && todo.includes(m[1]) && levelOf(xpOf(m[1])) < +m[2]) hard.get(s).add(m[1]);
    for (const sg of r.segments || []) for (const g of sg.gather || []) { const src = String(g.how || "").split(":")[0]; if (src !== s && todo.includes(src) && !PASSIVE.has(src)) soft.get(s).add(src); }
  }
  // combat styles (once the combat plan is in): they take their place by length like the skills, and come before the
  // skills that make their runes and arrows, because making those trains the skill (supply.js)
  const fights = new Map((combatUse?.styles || []).map((x) => ["c:" + x.style, x]));
  const pool0 = bag.pool;
  if (fights.size) for (const [id, q] of Object.entries(quiver(combatState(O, components)))) pool0[id] = (pool0[id] || 0) + q;
  const supply = fights.size ? supplyPlanner({ O, comps, levelOf, XP_TABLE: xpTable, bestGpHr, build, pool: pool0, did: addActs }) : null;
  for (const [k, x] of fights) {
    hard.set(k, new Set((x.after || []).map((s) => "c:" + s).filter((s) => fights.has(s))));
    if (x.burns && todo.includes("Firemaking") && levelOf(xpOf("Firemaking")) < TARGET) hard.get(k).add("Firemaking"); // its prayer points come from burning what the enemies drop
    soft.set(k, new Set([...supply.feeders(x.steps.flatMap((s) => [...s.uses, ...s.stops.flat()]).map((u) => u.id))].filter((s) => todo.includes(s))));
  }

  // careful (the default): the course planner only uses courses that are safe at the Hitpoints the fights lead to
  // (agility.js `cap`), so Agility waits here until the fights before it have raised Hitpoints that far. With no fight
  // left to raise Hitpoints, it goes by length (and the page warns).
  // The part of its route that is safe today (`agilitySplit`) comes first as its own step ("Agility:safe", by its own
  // length, no wait) and only the rest waits, for its own hits.
  let hpXp = xpOf("Hitpoints"), agiHp = 0, split = null;
  if (plan?.careful !== false && agilityHours > 0 && agilityHits?.length && todo.includes("Agility")) {
    const share = autoEatShare(O, M.bonusEngine(O, comps, M.astrologyState(O, comps), { guildRanks: new Set(ranksGot) }));
    const gate = (hits) => { let g = 0; for (const h of hits) { const l = safeHpLevel(h, share); if (l && l <= TARGET && l > levelOf(hpXp)) g = Math.max(g, l); } return g; };
    agiHp = gate(agilityHits);
    if (agiHp && agilitySplit?.safeTo > levelOf(xpOf("Agility")) && agilitySplit.safeHours > 0) { split = agilitySplit; agiHp = gate(split.restHits || []); }
  }
  if (split) { hard.set("Agility:safe", new Set(hard.get("Agility"))); soft.set("Agility:safe", new Set()); hard.get("Agility").add("Agility:safe"); }
  const lengthOf = (s) => (s === "Agility:safe" ? split.safeHours : s === "Agility" && split ? split.restHours : fights.has(s) ? fights.get(s).hours : routes0[s].hoursTo99) ?? 1e9;
  const hpOk = (s) => s !== "Agility" || !agiHp || levelOf(hpXp) >= agiHp || ![...left].some((t) => fights.get(t)?.hpXp > 0);
  // order: the quickest skill to 99 whose blockers are done and that no remaining skill gathers from
  // (that skill will train it for free); loosen the gathering rule, then the blockers, if nothing qualifies
  const order = [], left = new Set([...todo.filter((s) => !PASSIVE.has(s)), ...fights.keys(), ...(split ? ["Agility:safe"] : [])]);
  const fedBy = (g) => [...left].filter((s) => s !== g && soft.get(s).has(g));
  while (left.size) {
    const all = [...left], hardOk = all.filter((s) => hpOk(s) && [...hard.get(s)].every((t) => !left.has(t)));
    const both = hardOk.filter((s) => !fedBy(s).length);
    const pool = both.length ? both : hardOk.length ? hardOk : all;
    pool.sort((a, b) => lengthOf(a) - lengthOf(b));
    order.push(pool[0]); left.delete(pool[0]);
    if (fights.has(pool[0])) hpXp += fights.get(pool[0]).hpXp || 0;
  }

  // skills that can't be planned from today's levels are tried again last, once other skills have raised what they
  // need; any still stuck keep a step with the reason (never dropped silently)
  order.push(...SKILLS.filter((sk) => comps["MelvorBase:" + sk] && routes0[sk]?.error && !PASSIVE.has(sk) && !order.includes(sk)));

  // phase 1: one skill at a time to 99
  const steps = []; let clock = 0;
  // one combat style: the runes or arrows each step (and each guild stop) still needs, made right before it
  const fightStep = (k) => {
    const x = fights.get(k), xp0 = {}, levels = {}; // levels: what you have when this style's turn comes (its gear is planned with them)
    for (const [id, v] of Object.entries(comps)) if (v && typeof v.Experience === "number") { xp0[id] = v.Experience; levels[id.replace(/^MelvorBase:/, "")] = Math.min(TARGET, levelOf(v.Experience)); }
    const sup = x.steps.map((s) => ({ stops: s.stops.map((u) => (u.length ? supply.forStep(u) : null)), main: s.uses.length ? supply.forStep(s.uses) : null }));
    const supplyHours = sup.reduce((a, s) => a + [...s.stops, s.main].reduce((b, q) => b + (q?.hours || 0), 0), 0);
    const gained = Object.entries(xp0).filter(([id, v]) => comps[id].Experience > v + 1).map(([id, v]) => ({ skill: id.replace(/^MelvorBase:/, ""), xp: comps[id].Experience - v, from: Math.min(99, levelOf(v)), to: Math.min(99, levelOf(comps[id].Experience)) }));
    // the fights themselves: this style at 99, and the Hitpoints they give (more HP makes more Thieving targets safe)
    for (const sk of x.skills) { const c = comps["MelvorBase:" + sk]; if (c) c.Experience = Math.max(c.Experience || 0, xpTable[x.to || TARGET]); }
    const hp = comps["MelvorBase:Hitpoints"]; if (hp) hp.Experience += x.hpXp;
    clock += x.hours + supplyHours;
    steps.push({ phase: 1, combat: true, skill: x.style, hours: x.hours + supplyHours, fightHours: x.hours, supplyHours, clock, gained, levels, supply: sup });
  };
  const trainTechs = () => {
    if (!(agilityHours > 0) || !agilityTechs) return;
    const A = comps["MelvorBase:Agility"], T = (A.Techniques = { ...(A.Techniques || {}) });
    for (const [id, x] of Object.entries(agilityTechs)) T["MelvorBase:" + id] = Math.max(typeof T["MelvorBase:" + id] === "number" ? T["MelvorBase:" + id] : 0, x);
  };
  // Clothes for Agility Marks: the gathering skills work for every other skill, so their sets go on as soon as the marks and
  // the level are there, not when that skill's own turn comes. Marks you hold only compete with other sets: of each skill's
  // best set you can pay for, the one that saves the most hours per mark comes first. The next step lists them (`early`)
  const GATHER = ["Mining", "Woodcutting", "Fishing"], MARK = clothes.MARK;
  const lastSet = new Map(), unworn = (sk) => { const u = lastSet.get(sk); return u && u.xp === xpOf(sk) ? u : null; };
  const dress = () => {
    const out = [];
    for (;;) {
      const { BON, models, extras } = build(), marks = bag.pool[MARK] || 0, best = new Map();
      for (const s of clothes.forSale(O, BON, stock0).reverse()) {
        const q = s.Costs.Items[0]?.Quantity || 0, back = unworn(s.skill)?.q || 0, m = [...models, ...extras].find((x) => x.skill === s.skill);
        if (!GATHER.includes(s.skill) || best.has(s.skill) || shopGot.has(s.Id) || q > marks + back || !m?.rerate || levelOf(xpOf(s.skill)) < s.level || s.pieces.every((p) => BON.equipped.has(p.id))) continue;
        const top = (rs) => Math.max(0, ...rs.filter((r) => r.unlocked).map((r) => r.xpPerHr || 0)), a = top(m.rerate([])), b = top(m.rerate(belt.gives(O, BON, s)));
        const saves = a > 0 && b > a * 1.0001 ? (routes0[s.skill]?.hours || 0) * (1 - a / b) : 0;
        if (saves > 0) best.set(s.skill, { s, q, gain: b / a - 1, worth: q ? saves / q : Infinity });
      }
      const top = [...best.values()].sort((x, y) => y.worth - x.worth)[0]; if (!top) return out;
      // the set before it never got used (not one XP in that skill since): skip it and go straight to this one
      const u = unworn(top.s.skill); if (u) { u.L.splice(u.L.indexOf(u.x), 1); shopGot.delete(u.x.id); top.gain = (1 + u.x.gain) * (1 + top.gain) - 1; }
      belt.takeOff(O, BON, top.s.Id, shopGot, bag.pool); shopGot.add(top.s.Id); bag.pool[MARK] = marks + (u?.q || 0) - top.q;
      const x = { id: top.s.Id, name: top.s.DisplayName, skill: top.s.skill, gp: 0, hours: 0, gain: top.gain, ...(top.s.missing.length ? {} : { wear: true }), mats: top.q ? [{ id: MARK, item: "Agility Mark", qty: top.q }] : [] };
      out.push(x); lastSet.set(top.s.skill, { L: out, x, q: top.q, xp: xpOf(top.s.skill) });
    }
  };
  // The rest of the toolbelt (gloves, rings, tools...) for the same skills: stealing or making a piece takes time, so it has to
  // save more than that. Looked at again when a level or a rank that could open one has changed
  const asked = new Map();
  const gearUp = () => {
    const out = [], unused = [...lastSet].filter(([k, u]) => u.xp === xpOf(k)); // getting materials for a ring doesn't make a set worth its marks
    for (const sk of GATHER) {
      const c = comps["MelvorBase:" + sk], r0 = routes0[sk]; if (!c || !r0 || r0.error) continue;
      const hoursLeft = levelOf(c.Experience) >= TARGET ? (r0.hours || 0) - (r0.hoursTo99 || 0) : r0.hours || 0; if (!(hoursLeft > 0)) continue;
      const sig = [sk, "Thieving", "Crafting", "Beastcrafting", "Smithing", "Fishing"].map((s) => Math.floor(levelOf(xpOf(s)) / 5)).join() + "|" + ranksGot.size + "|" + fought; if (asked.get(sk) === sig) continue; asked.set(sk, sig);
      const r = routeOf(sk, build(), { now, dress: hoursLeft }); if (!r?.dress || !r.buys.length) continue;
      for (const [src, x] of Object.entries(r.trained)) { const o = comps["MelvorBase:" + src]; if (o && x > 0) o.Experience += x; }
      c.Experience = Math.max(c.Experience, r.xp); addActs(r.acts); keepLeft(r.left); clock += r.hours;
      for (const b of r.buys) { shopGot.add(b.id); out.push({ id: b.id, name: b.name, skill: sk, gp: 0, hours: b.hours, gain: b.gain, ...(b.wear ? { wear: true } : {}), ...gearOf(b), mats: (b.mats || []).map((m) => ({ id: m.id, item: m.item, qty: m.qty })) }); }
      const rest = r.hours - r.buys.reduce((a, b) => a + b.hours, 0); if (rest > 1e-6) out[out.length - 1].hours += rest; // levels trained to make them
    }
    for (const [k, u] of unused) u.xp = xpOf(k);
    return out;
  };
  const stock0 = stockItems(components), early = []; // [which step comes next, what to buy before it]
  for (const sk of order) {
    growPassive(clock);
    { const L = dress(); L.push(...gearUp()); if (L.length) early.push([steps.length, L]); }
    if (fights.has(sk)) { fightStep(sk); fought = ![...fights.keys()].some((k) => !steps.some((s) => s.combat && "c:" + s.skill === k)); continue; }
    // Agility on courses that are safe now: the course planner's levels and hours (its guild tasks come with the rest)
    if (sk === "Agility:safe") {
      const a = comps["MelvorBase:Agility"], from = levelOf(a.Experience);
      a.Experience = Math.max(a.Experience, xpTable[split.safeTo]); clock += split.safeHours; bag.pool[MARK] = (bag.pool[MARK] || 0) + (agilityMarks?.safe || 0);
      steps.push({ phase: 1, skill: "Agility", part: "safe", from, to: split.safeTo, hours: split.safeHours, clock, alone: split.safeHours, gained: [] });
      continue;
    }
    const lv0 = levelOf(xpOf(sk));
    // the safe part already took Agility to 99: what's left are the techniques no safe course could train (agility.js `end`)
    if (sk === "Agility" && split && lv0 >= TARGET) {
      trainTechs(); clock += split.restHours; bag.pool[MARK] = (bag.pool[MARK] || 0) + (agilityMarks?.rest || 0);
      steps.push({ segments: [], phase: 1, skill: sk, from: lv0, to: lv0, hours: split.restHours, clock, alone: split.restHours, gained: [], hp: levelOf(xpOf("Hitpoints")), techs: true });
      continue;
    }
    if (lv0 >= TARGET) { steps.push({ phase: 1, skill: sk, from: lv0, to: lv0, hours: 0, clock, already: true }); continue; }
    const r = runOne(sk);
    if (!r || r.error) { steps.push({ phase: 1, skill: sk, from: lv0, error: r?.error || "no route" }); continue; }
    // Agility: the Agility planner (techniques, obstacle fails) beats the generic route
    const h = sk === "Agility" && agilityHours > 0 ? (split ? split.restHours : agilityHours) : r.hoursTo99 ?? r.hours;
    // gathering done for this skill trains the gathering skills: the same XP the route itself counted on the way to 99
    // (each skill in a chain gets its own part: cutting the logs, then burning them)
    const gained = [];
    for (const [src, x] of Object.entries(r.at99?.trained || {})) {
      const c = comps["MelvorBase:" + src]; if (!c || !(x > 0)) continue;
      const before = levelOf(c.Experience);
      c.Experience += x; const after = levelOf(c.Experience);
      gained.push({ skill: src, xp: x, from: Math.min(99, before), to: Math.min(99, after) });
    }
    comps["MelvorBase:" + sk].Experience = Math.max(xpOf(sk), xpTable[TARGET]);
    // the course route trains the techniques too (every one to 40 on the live save): phase 2 starts from there
    if (sk === "Agility") trainTechs();
    // what the way to 99 already did for the guild: finished tasks, part-done ones, ranks reached
    if (r.at99) { doneTasks[sk] = [...(doneTasks[sk] || []), ...r.at99.done]; preProgress[sk] = r.at99.progress; delete preActs[sk]; addActs(r.at99.acts); }
    for (const sg of r.segments) if (sg.from < TARGET) { for (const k of sg.ranks || []) ranksGot.add(k.id); for (const b of sg.buys || []) shopGot.add(b.id); }
    keepLeft(r.at99?.left);
    if (sk === "Agility") bag.pool[MARK] = (bag.pool[MARK] || 0) + ((split ? agilityMarks?.rest : agilityMarks?.all) || 0);
    clock += h;
    // Agility: the Hitpoints it's done with (its risks are worked out at that level), and the level it waited for
    const hpAt = sk === "Agility" ? levelOf(xpOf("Hitpoints")) : 0;
    steps.push({ segments: segsOut(r.segments.filter((x) => x.from < TARGET)), phase: 1, skill: sk, from: lv0, to: TARGET, hours: h, clock, alone: sk === "Agility" && agilityHours > 0 ? h : routes0[sk].hoursTo99, gained, firstAction: r.segments.find((x) => x.action)?.action || null,
      ...(hpAt ? { hp: hpAt } : {}), ...(hpAt && agiHp && hpAt >= agiHp ? { waitHp: agiHp } : {}) });
  }
  { const L = dress(); L.push(...gearUp()); if (L.length) early.push([steps.length, L]); }
  // phase 2: quickest guild first. Each is planned twice: on its own for the order, then in that order with what the
  // guilds before it left in the bank
  growPassive(clock);
  const env2 = build(), { models, extras } = env2;
  const points0 = {}, all = guildsAlone(env2); for (const [s, r] of Object.entries(all)) if (r.startPoints != null) points0[s] = r.startPoints;
  const guildHours = (s) => Math.max(0, all[s].hours - (all[s].hoursTo99 || 0));
  const turns = order.filter((x) => !fights.has(x) && !PASSIVE.has(x) && all[x] && !all[x].error).sort((a, b) => guildHours(a) - guildHours(b)); // listed in this same order: each one counts on what the ones before left
  for (const s of turns) {
    const r = routeOf(s, env2, { points0 }); if (!r || r.error) continue;
    all[s] = r; keepLeft(r.left); addActs(r.acts);
  }
  const skillOrder = order.filter((s) => !fights.has(s) && s !== "Agility:safe");
  const p2 = skillOrder.filter((s) => !PASSIVE.has(s) && all[s] && !all[s].error).map((s) => ({ skill: s, hours: guildHours(s), points: all[s].finalPoints, total: all[s].totalPoints, start: all[s].startPoints, rank: all[s].finalRank, alone: Math.max(0, (routes0[s].hours || 0) - (routes0[s].hoursTo99 || 0)), outside: all[s].outsidePoints, outsideTasks: all[s].outside }))
    .sort((a, b) => turns.indexOf(a.skill) - turns.indexOf(b.skill));
  // Plots grow all the time, not only while a task waits for them: a phase 2 task that waits for herbs or crops can have
  // them grown ahead, in plot time earlier steps left free. Each kind of plot (herbs, allotments, trees..., and animals)
  // keeps its own free time; a chain whose plots aren't named ("Cooking: Carrot Cake") counts against every kind, so it
  // never claims more than the real plots can do. Only from when Farming reaches the crop's level (its route says when).
  const farmRows = new Map([...(extras || []), ...(models || [])].filter((m) => m.skill === "Farming").flatMap((m) => m.rows || []).map((r) => [r.name, r]));
  const farmPace = routes0.Farming?.pace || [], farm0 = levelOf(components["MelvorBase:Farming"]?.Experience || 0);
  const farmAt = (L) => { if (farm0 >= L) return 0; for (const [l, at] of farmPace) if (l >= L) return at; return Infinity; };
  const GROWN = / \((grows in your plots|from your animals)\)$/;
  const cropOf = (how) => farmRows.get(String(how || "").replace(/^Farming: /, "").replace(GROWN, ""));
  // the kinds of plot a chain grows in: follow the recipe's inputs back to the crops and animals that make them
  const allRows = [...(extras || []), ...(models || [])].flatMap((m) => (m.rows || []).map((r) => ({ r, sk: m.skill })));
  const makerOf = new Map(); for (const x of allRows) for (const id of Object.keys(x.r.items || {})) if (!makerOf.has(id) || x.sk === "Farming" || x.sk === "Ranching") makerOf.set(id, x);
  const kindsOfItem = (id, d = 0) => { const x = makerOf.get(id); if (!x || d > 4) return ["*"]; if (x.sk === "Farming") return [x.r.category || "*"]; if (x.sk === "Ranching") return ["Ranching"]; const L = (x.r.inputs || []).flatMap((i) => kindsOfItem(i.Item, d + 1)).filter((k) => k !== "none"); return L.length ? L : ["none"]; };
  const kindsOf = (how) => {
    const s = String(how || ""), sk = s.split(": ")[0], name = s.split(": ").slice(1).join(": ").replace(GROWN, "");
    if (sk === "Ranching") return ["Ranching"]; if (sk === "Farming") return [cropOf(s)?.category || "*"];
    const x = allRows.find((y) => y.sk === sk && y.r.name === name); if (!x) return ["*"];
    const L = [...new Set((x.r.inputs || []).flatMap((i) => kindsOfItem(i.Item)).filter((k) => k !== "none"))]; return L.length ? L : ["*"];
  };
  const kindOf = (how) => kindsOf(how);
  // the Farming level it takes: the crop's own, or for a chain ("Cooking: Carrot Cake") the highest of the crops behind it
  const lvOfItem = (id, d = 0) => { const x = makerOf.get(id); return !x || d > 4 || x.sk === "Ranching" ? 0 : x.sk === "Farming" ? x.r.level || 0 : Math.max(0, ...(x.r.inputs || []).map((i) => lvOfItem(i.Item, d + 1))); };
  const cropLv = (how) => {
    const c = cropOf(how); if (c) return c.level || 0;
    const s = String(how || ""), x = allRows.find((y) => y.sk === s.split(": ")[0] && y.r.name === s.split(": ").slice(1).join(": ").replace(GROWN, ""));
    return x ? Math.max(0, ...(x.r.inputs || []).map((i) => lvOfItem(i.Item))) : 0;
  };
  const plotUse = []; // {at, h, k}: plot hours of kind k already spoken for, from that clock on ("*" = any kind)
  for (const st of steps) for (const sg of st.segments || []) {
    const at = (st.clock || 0) - (st.hours || 0);
    for (const g of sg.gather || []) if (g.plots && g.h > 0) for (const k of kindOf(g.how)) plotUse.push({ at, h: g.h, k });
    for (const t of sg.tasks || []) if (t.waitH > 0) for (const k of new Set((t.mats || []).filter((m) => m.plots).flatMap((m) => kindOf(m.how)))) plotUse.push({ at, h: t.hours, k });
  }
  const kinds = () => [...new Set(plotUse.map((u) => u.k).filter((k) => k !== "*")), "Ranching", "MelvorBase:Herbs"];
  const usedSince = (t0, k) => plotUse.reduce((a, u) => a + (u.at >= t0 && (k === "*" || u.k === k || u.k === "*") ? u.h : 0), 0);
  const freeOf = (now, from, ks) => Math.max(0, Math.min(...ks.flatMap((k) => (k === "*" ? kinds() : [k]).map((kk) => Math.min(now - usedSince(0, kk), now - from - usedSince(from, kk))))));
  const ahead = new Map(); // item -> {item, qty, for: skill, at}
  // each skill's walk starts at the hour its own turn comes: the end of phase 1 plus the guilds before it (after their cuts)
  let p2At = clock;
  for (const p of p2) {
    let now = p2At, cutAll = 0;
    for (const sg of all[p.skill].segments || []) for (const t of sg.tasks || []) {
      const pm = (t.mats || []).filter((m) => m.plots);
      if (!(t.waitH > 0) || !pm.length) { now += t.hours || 0; continue; }
      const lv = Math.max(0, ...pm.map((m) => cropLv(m.how))), ks = [...new Set(pm.flatMap((m) => kindOf(m.how)))];
      const from = farmAt(lv);
      const free = Number.isFinite(from) ? freeOf(now, from, ks) : 0;
      const cut = Math.min(t.waitH, free);
      for (const k of ks) plotUse.push({ at: Number.isFinite(from) ? from : now, h: t.hours, k });
      if (cut > 0.01) {
        t.waitH -= cut; t.hours -= cut; t.ahead = cut; cutAll += cut;
        if (!(t.waitH > 20 && t.waitH > t.hours - t.waitH)) t.wait = null;
        for (const m of pm) { const k = m.item, a = ahead.get(k) || { item: m.item, how: m.how, qty: 0, for: p.skill, at: now }; a.qty += m.qty * (cut / (cut + t.waitH)); ahead.set(k, a); }
      }
      now += t.hours || 0;
    }
    p.hours = Math.max(0, p.hours - cutAll);
    p2At += p.hours;
  }
  for (const p of p2) { clock += p.hours; steps.push({ phase: 2, ...p, clock, segments: segsOut(all[p.skill].segments) }); }
  for (const [i, L] of early) if (L.length) { const s = steps.slice(i).find((x) => !x.already && !x.error); if (s) { s.early = [...(s.early || []), ...L]; const h = L.reduce((a, x) => a + (x.hours || 0), 0); s.hours += h; if (h > 0) s.earlyHours = (s.earlyHours || 0) + h; } }
  const passive = SKILLS.filter((s) => PASSIVE.has(s) && comps["MelvorBase:" + s] && routes0[s]).map((s) => { const r = routes0[s]?.error ? all[s] : routes0[s]; return r && !r.error ? { skill: s, hours: r.hours, to99: r.hoursTo99 } : { skill: s, error: (r || routes0[s])?.error || "no route" }; });
  const sumAlone99 = skillOrder.reduce((a, s) => a + (s === "Agility" && agilityHours > 0 ? agilityHours : routes0[s]?.hoursTo99 || 0), 0);
  const sumAloneAll = skillOrder.reduce((a, s) => a + (routes0[s]?.hours || 0) - (s === "Agility" && agilityHours > 0 ? (routes0[s]?.hoursTo99 || 0) - agilityHours : 0), 0);
  const to99 = steps.filter((x) => x.phase === 1 && !x.error).reduce((a, x) => a + (x.hours || 0), 0);
  return {
    steps, passive, to99, total: clock, marksLeft: Math.floor(bag.pool[MARK] || 0), growAhead: [...ahead.values()].sort((a, b) => a.at - b.at).map((a) => ({ ...a, qty: Math.ceil(a.qty) })), sumAlone99, sumAloneAll, order: skillOrder, useSig: combatUse ? combatUse.sig : null,
    blockers: Object.fromEntries([...hard.entries()].filter(([, v]) => v.size).map(([k, v]) => [k, [...v]])),
    feeds: Object.fromEntries([...soft.entries()].filter(([, v]) => v.size).map(([k, v]) => [k, [...v]])),
  };
}
module.exports = { masterPlan };
