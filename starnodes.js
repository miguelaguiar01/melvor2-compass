"use strict";
// Star nodes as upgrades: for each constellation, the next nodes worth having and what they ask of you.
// Rules (ActiveAstrologyConstellation.UnlockMinorNode / UnlockMajorNode): the nth minor node needs the nth knowledge mark,
// and each node its own level (Fletching 20); any order. Every MinorNodesPerMajorNode minors give a major node of your choice.
const M = require("./mechanics");
const { short } = require("./models");
const MELEE = ["Attack", "Strength", "Defence"], FIGHT = new Set([...MELEE, "Ranged", "Magic", "Prayer", "Slayer", "Hitpoints", "Combat"]);

// value(skill, bonuses): upgrades.js, the skill's best XP and GP/hr before and after. fights: combatplan.js nodeGains, what a
// node does to your fights on the way to 99, from now and from the levels nodes ask for. hoursTo(skill, level): your own time to that level, null when it can't be timed.
const { anyName, nameOf } = require("./names"), nice = (id) => (id ? anyName(id) : "");
// one node's effects, in effLabel's shape; `of` words the ones whose stat name alone doesn't say what they help
function nodeEffects(BON, n) {
  const seen = new Set(), out = [];
  for (const b of BON.bonusesOf(n.Bonuses)) {
    const C = b.ctx || {}, sk = short(C.Component?.Entity), at = nice(C.Category || C.Recipe || C.Item || "");
    const of = b.name === "PercentXPGained" ? sk + " XP" : C.CombatLevel ? nameOf("CombatLevel", C.CombatLevel) + " level in fights" : C.CombatStat ? nice(C.CombatStat).toLowerCase() : b.name === "FoodPreservationChance" && sk !== "Ranching" ? "keep food in fights" : undefined;
    const e = { stat: b.name, value: b.value, of, where: of ? "" : at || (FIGHT.has(sk) ? "" : sk) }, k = JSON.stringify(e);
    if (!seen.has(k)) { seen.add(k); out.push(e); }
  }
  return out;
}
// the levels a node still asks for, by skill (null: something else is missing too, which can't be planned here)
function levelsFor({ O, components, BON, lvl }, n) {
  const lv = {};
  for (const r of n.UnlockRequirements || []) { if (short(r.Type) !== "Level") { if (!M.statReq(O, r, BON.statOf, components)?.ok) return null; continue; } const s = short(r.Data?.Component?.Entity); if (lvl(s) < r.Data.Level) lv[s] = Math.max(lv[s] || 0, r.Data.Level); }
  return lv;
}
// what a node adds to your fights once you've trained to lv: { skill: gain }
const fightGain = (fights, id, lv) => { const g = { ...(fights?.now?.[id] || {}) }; for (const [s, l] of Object.entries(lv)) { const at = l && fights?.[s + " " + l]; if (at) g[s] = at[id]?.[s] || 0; } return g; };
const showNode = (BON, n) => ({ name: n.DisplayName, effects: nodeEffects(BON, n), text: n.Description ? n.Description.replace(/\[[^\]]*\]/g, "").trim() : null });
// every node you don't have yet, for the Plan (the page puts each one right where the plan reaches its level): the levels it
// asks for and its gain per skill ({ skill: [XP/hr, GP/hr] }), with each constellation's knowledge, marks and study speed
function starMap(env) {
  const { O, components, BON, study, value, fights } = env, A = M.astrologyState(O, components), byId = new Map((O.AstrologyNode || []).map((n) => [n.Id, n])), seen = new Map(), out = [];
  const skillGains = (n) => {
    const k = JSON.stringify(n.Bonuses); if (seen.has(k)) return seen.get(k);
    const by = {}, g = {}; seen.set(k, g);
    for (const b of BON.bonusesOf(n.Bonuses)) { const s = short(b.ctx?.Component?.Entity); if (s && !FIGHT.has(s)) (by[s] = by[s] || []).push(b); }
    for (const [s, bon] of Object.entries(by)) { const v = value(s, bon), x = v.xpBefore > 0 ? v.xpAfter / v.xpBefore - 1 : 0, p = v.gpBefore > 0 ? v.gpAfter / v.gpBefore - 1 : 0; if (x > 1e-3 || p > 1e-3) g[s] = [Math.max(0, x), Math.max(0, p)]; }
    return g;
  };
  for (const K of O.AstrologyConstellation || []) {
    const st = A[K.Id], row = study?.(K); if (!st) continue;
    const have = new Set([...st.minors, ...st.majors].map(short)), open = (ids) => (ids || []).map((id) => byId.get(short(id))).filter((n) => n && !have.has(n.Id)).map((n) => {
      const lv = levelsFor(env, n); if (!lv) return null;
      const gain = { ...skillGains(n) }; for (const [s, x] of Object.entries(fightGain(fights, n.Id, lv))) if (x > 1e-3) gain[s] = [x, 0];
      return { ...showNode(BON, n), lv, gain };
    }).filter(Boolean);
    out.push({ id: K.Id, name: K.DisplayName, level: row?.level || 1, knowledge: st.knowledge, marks: K.MinorNodeUnlockKnowledge || [], per: K.MinorNodesPerMajorNode || 4, minorsHave: st.minors.length, majorsHave: st.majors.length, perHr: row?.knowledgeHr || 0, nodePerHr: row?.nodeKnowledgeHr || 0, minors: open(K.MinorNodes), majors: open(K.MajorNodes) });
  }
  return out;
}
function nodePlans({ O, components, BON, study, lvl, value, fights, hoursTo }) {
  const A = M.astrologyState(O, components), byId = new Map((O.AstrologyNode || []).map((n) => [n.Id, n])), out = [];
  const rated = new Map();
  // what a set of nodes does once you've trained to lv: [{ skill, xpGain, gpGain, ...v }], best first
  const gainsOf = (nodes, lv) => {
    const bySk = {}, list = [], fight = {};
    for (const n of nodes) {
      for (const b of BON.bonusesOf(n.Bonuses)) { const sk = short(b.ctx?.Component?.Entity); if (sk && !FIGHT.has(sk)) (bySk[sk] = bySk[sk] || []).push(b); }
      for (const [sk, g] of Object.entries(fightGain(fights, n.Id, lv))) fight[sk] = (1 + (fight[sk] || 0)) * (1 + g) - 1;
    }
    for (const [skill, bon] of Object.entries(bySk)) {
      const v = value(skill, bon), xpGain = v.xpBefore > 0 ? v.xpAfter / v.xpBefore - 1 : 0, gpGain = v.gpBefore > 0 ? v.gpAfter / v.gpBefore - 1 : 0;
      if (xpGain > 1e-4 || gpGain > 1e-4) list.push({ skill, xpGain: Math.max(0, xpGain), gpGain: Math.max(0, gpGain), xpBefore: v.xpBefore, xpAfter: v.xpAfter, gpBefore: v.gpBefore, gpAfter: v.gpAfter, bestAfter: v.bestAfter });
    }
    // a fight trains one melee skill at a time: what helps all three counts once, as their average
    const melee = MELEE.filter((s) => fight[s] > 1e-4).sort((a, b) => fight[b] - fight[a]);
    if (melee.length) list.push(melee.length > 1 ? { skill: "Melee", xpGain: melee.reduce((a, s) => a + fight[s], 0) / 3, gpGain: 0 } : { skill: melee[0], xpGain: fight[melee[0]], gpGain: 0 });
    for (const s of ["Ranged", "Magic", "Prayer", "Slayer"]) if (fight[s] > 1e-4) list.push({ skill: s, xpGain: fight[s], gpGain: 0 });
    return list.sort((a, b) => worth(b) - worth(a));
  };
  const worth = (g) => g.xpGain + 0.25 * g.gpGain, total = (list) => list.reduce((a, g) => a + worth(g), 0);
  // the nodes of a row are the same four times over, so each kind is worked out once
  const rate = (n, lv) => { const k = JSON.stringify([n.Bonuses, fightGain(fights, n.Id, lv)]); if (!rated.has(k)) rated.set(k, total(gainsOf([n], lv))); return rated.get(k); };
  const best = (l, lv) => l.map((x) => ({ ...x, w: rate(x.n, lv) })).sort((a, b) => b.w - a.w);
  for (const K of O.AstrologyConstellation || []) {
    const st = A[K.Id], row = study?.(K); if (!st || (!row?.unlocked && !st.knowledge)) continue;
    const have = new Set([...st.minors, ...st.majors].map(short)), open = (ids) => (ids || []).map((id) => byId.get(short(id))).filter((n) => n && !have.has(n.Id));
    const minors = open(K.MinorNodes), majorNodes = open(K.MajorNodes).map((n) => ({ n })), marks = K.MinorNodeUnlockKnowledge || [], per = K.MinorNodesPerMajorNode || 4, m = st.minors.length;
    const needs = (n) => levelsFor({ O, components, BON, lvl }, n);
    const cand = minors.map((n) => ({ n, lv: needs(n) })).filter((x) => x.lv);
    const levels = {}; for (const x of cand) for (const [s, l] of Object.entries(x.lv)) (levels[s] = levels[s] || new Set([0])).add(l);
    // hours of study to reach a number of minor nodes: each one on the way adds its own knowledge bonus
    const studyH = (n) => {
      let h = 0, at = st.knowledge;
      for (let i = m; i < m + n; i++) { const t = marks[i]; if (t == null) return Infinity; if (t <= at) continue; const r = row?.unlocked ? row.knowledgeHr + (i - m) * (row.nodeKnowledgeHr || 0) : 0; if (!(r > 0)) return Infinity; h += (t - at) / r; at = t; }
      return h;
    };
    let top = null;
    const tryAt = (lv) => {
      const free = best(cand.filter((x) => Object.entries(x.lv).every(([s, l]) => (lv[s] || 0) >= l)), lv), majors = best(majorNodes, lv), train = Object.entries(lv).filter(([, l]) => l);
      let th = 0; for (const [s, l] of train) { const h = hoursTo(s, l); if (h == null || !isFinite(h)) return; th += h; }
      for (let n = 0; n <= free.length; n++) {
        const pick = free.slice(0, n), major = majors.slice(0, Math.max(0, Math.floor((m + n) / per) - st.majors.length));
        if (!n && !major.length) continue;
        if (train.some(([s, l]) => !pick.some((x) => x.lv[s] === l))) continue; // trained for nothing
        const sh = studyH(n); if (!isFinite(sh)) break;
        const w = pick.reduce((a, x) => a + x.w, 0) + major.reduce((a, x) => a + x.w, 0), score = w / (th + sh + 0.25);
        if (w > 1e-3 && (!top || score > top.score * 1.0001)) top = { pick, major, train, sh, th, score, lv };
      }
    };
    const skills = Object.keys(levels), walk = (i, lv) => { if (i === skills.length) return tryAt(lv); for (const l of levels[skills[i]]) walk(i + 1, { ...lv, [skills[i]]: l }); };
    walk(0, {});
    if (!top) continue;
    // majors with no rate to compare: yours to choose, so none is named
    const show = (n) => showNode(BON, n);
    const nodes = [...top.pick, ...top.major.filter((x) => x.w > 1e-4)].map((x) => x.n), any = top.major.length - (nodes.length - top.pick.length), gains = gainsOf(nodes, top.lv), g = gains[0]; if (!g) continue;
    const hours = top.th + top.sh, after = m + top.pick.length, left = per - (after % per);
    out.push({
      kind: "node", id: "node-" + K.Id, constellation: K.DisplayName, conId: K.Id, name: K.DisplayName, skill: g.skill, gains,
      nodes: nodes.map((n, i) => ({ ...show(n), major: i >= top.pick.length })), anyMajor: any ? { n: any, of: majorNodes.filter((x) => !nodes.includes(x.n)).map((x) => show(x.n)) } : null,
      train: top.train.map(([skill, to]) => ({ skill, from: lvl(skill), to, hours: hoursTo(skill, to) })),
      study: top.sh > 0 ? { hours: top.sh, from: Math.floor(st.knowledge), to: marks[after - 1] } : null,
      nextMajor: after < (K.MinorNodes || []).length ? left : null, // minors to go after these until you pick a major
      effects: nodes.flatMap((n) => nodeEffects(BON, n)), what: "", hours, ready: hours === 0, score: total(gains) / (hours + 0.25),
      xpGain: g.xpGain, gpGain: g.gpGain, gpSaved: 0, xpBefore: g.xpBefore, xpAfter: g.xpAfter, gpBefore: g.gpBefore, gpAfter: g.gpAfter, bestAfter: g.bestAfter, valued: true,
      blockers: [], mats: [], otherCur: [], cantMake: [],
    });
  }
  return out.sort((a, b) => b.score - a.score);
}

// your own time to a level: the skill's planned route (materials and the guild tasks on the way included), or for combat
// skills today's best fight
function hoursToLevel({ routes, combatPlan, xpOf, XP }) {
  return (skill, level) => {
    const xp = xpOf(skill), goal = XP[level]; if (goal == null) return null; if (xp >= goal) return 0;
    const at = (r) => (r > 0 ? (goal - xp) / r : null), styles = combatPlan?.styles || {};
    if (skill === "Hitpoints") return at(Math.max(0, ...Object.values(styles).map((s) => s.now?.fight?.xpHr?.Hitpoints || 0)));
    if (skill === "Prayer" || skill === "Slayer") {
      // step by step with today's levels and gear, like the page's window for that level
      const L = skill === "Prayer" ? combatPlan?.prayer?.today?.steps : combatPlan?.slayer?.today?.route;
      let h = 0, x = xp, last = 0;
      for (const s of L || []) { if (!(s.hours > 0)) continue; const a = Math.max(xp, XP[s.from] || 0), b = XP[s.to]; if (b <= x) continue; last = (b - a) / s.hours; const to = Math.min(goal, b); if (to > x) h += (to - x) / last; x = Math.max(x, to); if (x >= goal) return h; }
      return last > 0 ? h + (goal - x) / last : null;
    }
    for (const s of Object.values(styles)) if (s.perSkill?.[skill]) return at(s.perSkill[skill].fight?.xpHr?.[skill]);
    // a stretch's purchases come first, in full (the same sum as the page's lvHours)
    const segs = routes?.[skill]?.segments || [], skip = skipBuys(segs, xp, level, XP);
    let before = 0, off = 0;
    for (const s of segs) {
      let buy = 0; for (const b of s.buys || []) if (skip.has(b)) off += b.hours || 0; else buy += b.hours || 0;
      const clock = s.clock - off;
      if (s.to >= level) { const a = Math.max(xp, XP[s.from] || 0), b = XP[s.to], q = Math.min(buy, clock - before); return before + q + (clock - before - q) * (b > a ? Math.min(1, Math.max(0, (goal - a) / (b - a))) : 1); }
      before = clock;
    }
    return null;
  };
}
// what a route buys for later: on the way to one level, whatever costs more hours than it saves by then is left out
// (lvSkip in dashboard.html is the same rule)
function skipBuys(segs, xp, level, XP) {
  const out = new Set(), cost = (s) => (s.buys || []).reduce((a, b) => a + (b.hours || 0), 0);
  let end = 0;
  for (const s of segs) {
    if (s.from >= level) break;
    const b = XP[s.to] || 0, a = Math.max(xp, XP[s.from] || 0), q = cost(s);
    end = level >= s.to ? s.clock : end + q + ((s.clock - end - q) * Math.max(0, XP[level] - a)) / Math.max(1, b - a);
  }
  let c = 0;
  for (const s of segs) {
    const by = new Map((s.buys || []).map((b) => [b.name, b])), left = end - c - cost(s), sum = new Map();
    // an earlier tier is bought for the one it opens
    const top = (b, n = 0) => (b.unlocks && n < 9 && by.get(b.unlocks) ? top(by.get(b.unlocks), n + 1) : b);
    for (const b of s.buys || []) sum.set(top(b), (sum.get(top(b)) || 0) + (b.hours || 0));
    for (const b of s.buys || []) { const t = top(b); if (sum.get(t) > 0.02 && sum.get(t) > (t.gain || 0) * Math.max(0, left)) out.add(b); }
    c = s.clock ?? c;
  }
  return out;
}
module.exports = { nodePlans, starMap, hoursToLevel };
