// Agility route planner.
// Every course path is simulated exactly as the game runs it (read from the game code):
//  - success: shortcut 1; trap clamp(0.8 + trap bonus, 0, 0.95); otherwise d = max(0, difficulty - technique level + 1),
//    chance = 1 if d <= 0 else 0.95^(d/2)
//  - a technique whose level >= an obstacle's difficulty adds its "difficulty met" bonus to that obstacle
//  - fail: lose the lap's pending mark roll, take 1..damage (unless avoided), then repeat the obstacle (repeat chance) or restart
//  - success: collect the lap's pending mark roll if it sits on this obstacle; the NEXT obstacle may be skipped (auto-completed, no time, no chained skip)
//  - lap: path XP x (1 + XP bonus); technique XP = path technique XP (x0.25 if not the course's own technique, min 1)
// The expected time / marks / damage of a lap come from solving that Markov chain exactly.
// Route: from your current save, a greedy search that values each hour by how much end-game grind it saves
// (dual prices of an end-game linear program) plus marks at the post-99 farming rate, re-deciding at every level-up.
const M = require("./mechanics");
const { stats } = require("./models");
const short = (id) => String(id || "").replace(/^MelvorBase:/, "");

const XP_T = [0, 0];
{ let p = 0; for (let l = 1; l < 120; l++) { p += Math.floor(l + 300 * Math.pow(2, l / 7)); XP_T[l + 1] = Math.floor(p / 4); } }
const agLevel = (xp) => { let l = 1; while (l < 99 && XP_T[l + 1] <= xp) l++; return l; };
const tLevel = (xp) => M.levelFrom(M.techniqueXp, xp, 40);
const TXP40 = M.techniqueXp(40);
const clamp = (x, a = 0, b = 1) => Math.max(a, Math.min(b, x));

// ---- game data ----
function lvlReq(reqs) {
  const r = (reqs || []).find((q) => short(q.Type) === "Level" && q.Data?.Component?.Entity === "MelvorBase:Agility");
  return r ? r.Data.Level : 1;
}
function addBonuses(bag, list) {
  for (const b of list || []) {
    const lc = b.LocalContext?.Component;
    if (lc && lc.Entity !== "MelvorBase:Agility") continue;
    const n = b.Stat?.Name; if (!n) continue;
    put(bag, n, b.LocalContext, b.Value);
  }
  return bag;
}
// a bonus for one technique or place only keeps its own key ("FlatObstacleDifficulty@Climbing", a cheat sheet)
function put(bag, name, ctx, value) {
  if (ctx?.Course || ctx?.Path || ctx?.Obstacle || ctx?.Item) return;
  const k = name + (ctx?.Technique ? "@" + short(ctx.Technique) : ctx?.Location ? "@" + short(ctx.Location) : "");
  bag[k] = (bag[k] || 0) + value;
}
// every Agility bonus you have right now, as a bag for evalPath (extra = bonuses you could buy)
function skillBag(BON, extra = []) {
  const bag = {};
  for (const s of BON.activeFor("Agility")) if (s.b.type !== "Experience" || s.b.name === "PercentXPGained") put(bag, s.b.name, s.b.ctx, s.value);
  for (const b of extra) if (short(b.ctx?.Component?.Entity) === "Agility") put(bag, b.name, b.ctx, b.value);
  return bag;
}
// The part of those bonuses the route doesn't change as it goes: Astrology nodes, the pet, tools. It leaves out guild
// ranks (the route reaches them itself), the four clothing slots (bagFor picks the best of what you have), and potions and
// other things that run out, which can't be counted on for hundreds of hours.
function steadyBonuses(O, D, BON, owned, level) {
  const items = Object.fromEntries(O.Item.map((i) => [i.Id, i])), belt = (id) => items[id]?.Capabilities?.["MelvorBase:Toolbelt"];
  const slots = D.sets.light.pieces.map((p) => belt(p.id).FitsInSlot), base = {};
  const simulated = new Set([...D.sets.light.pieces, ...D.sets.swift.pieces].map((p) => p.id));
  for (const s of BON.activeFor("Agility")) {
    if (s.kind === "guild" || s.kind === "set" || (s.b.type === "Experience" && s.b.name !== "PercentXPGained")) continue;
    if (s.kind === "item" && (slots.includes(belt(s.id)?.FitsInSlot) || belt(s.id)?.ConsumesOn)) continue;
    put(base, s.b.name, s.b.ctx, s.value);
  }
  // other clothes you own (Graceful, the Gilded sets, Padded Headwear), per slot
  const other = slots.map((slot) => O.Item.filter((i) => belt(i.Id)?.FitsInSlot === slot && !simulated.has(i.Id) && (BON.equipped.has(i.Id) || (owned(i.Id) && lvlReq(belt(i.Id).Requirements) <= level)))
    .map((i) => ({ id: i.Id, name: i.DisplayName?.Singular || i.Id, bonus: addBonuses({}, belt(i.Id).Bonuses?.Component) })));
  const sets = O.EquipmentSetBonus.filter((s) => (s.Items || []).some((i) => slots.includes(belt(short(i))?.FitsInSlot)))
    .map((s) => ({ items: new Set(s.Items.map(short)), tiers: s.Bonuses.map((b) => ({ need: b.ItemCount, bonus: addBonuses({}, b.Modifiers.Component) })) }));
  return { base, other, sets, gear: new Map() };
}
// the best clothes from `light` Light pieces, `swift` Swift pieces and the others you own, set bonuses included: { bag, score, ids }
function bestGear(D, light, swift) {
  const X = D.steady, key = light + "|" + swift;
  if (X.gear.has(key)) return X.gear.get(key);
  const opts = D.sets.light.pieces.map((p, i) => [null, ...(i < light ? [p] : []), ...(i < swift ? [D.sets.swift.pieces[i]] : []), ...X.other[i]]);
  let best = null;
  const walk = (i, worn) => {
    if (i < opts.length) { for (const p of opts[i]) walk(i + 1, p ? [...worn, p] : worn); return; }
    const bag = {}, add = (b) => { for (const [k, v] of Object.entries(b)) bag[k] = (bag[k] || 0) + v; };
    for (const p of worn) add(p.bonus);
    for (const s of X.sets) { const n = worn.filter((p) => s.items.has(p.id)).length; for (const t of s.tiers) if (n >= t.need) add(t.bonus); }
    const score = (1 + (bag.PercentXPGained || 0)) / (1 + (bag.PercentInterval || 0)) + 0.001 * (bag.AvoidDamageChance || 0);
    if (!best || score > best.score + 1e-12) best = { bag, score, ids: worn.map((p) => p.id) };
  };
  walk(0, []);
  X.gear.set(key, best);
  return best;
}
function buildData(O) {
  const ob = Object.fromEntries(O.AgilityObstacle.map((o) => [o.Id, o]));
  const pathById = Object.fromEntries(O.AgilityCoursePath.map((p) => [p.Id, p]));
  const techs = O.AgilityTechnique.map((t) => ({ id: t.Id, name: t.DisplayName, icon: t.Icon, unlock: lvlReq(t.UnlockRequirements), loc: t.TrainingLocation, met: addBonuses({}, t.DifficultyMetBonuses) }));
  const techByLoc = Object.fromEntries(techs.map((t) => [short(t.loc), t.id]));
  const loc = Object.fromEntries(O.AgilityLocation.map((l) => [l.Id, l]));
  const ticketGp = (O.ShopPurchase.find((s) => s.Id === "ArenaEntryTicket")?.Costs?.Currencies || [])[0]?.Quantity || 750;
  const courses = O.AgilityCourse.map((c) => {
    const L = loc[short(c.Location)] || {};
    const items = (c.Requirements || []).filter((r) => short(r.Type) === "ItemStatistic").map((r) => r.Data.Item);
    const tickets = (c.EntryCost?.Items || []).filter((i) => /ArenaEntryTicket/.test(i.Item)).reduce((a, i) => a + i.Quantity, 0);
    const tokens = (c.CompletionRewards?.Items || []).filter((i) => /ArenaRewardToken/.test(i.Item)).reduce((a, i) => a + i.Quantity, 0);
    const course = {
      id: c.Id, name: c.DisplayName, location: short(c.Location), level: Math.max(lvlReq(c.Requirements), lvlReq(L.Requirements)),
      needsItems: items, locationReqs: (L.Requirements || []).filter((r) => short(r.Type) !== "Level"),
      primary: techByLoc[short(c.Location)] || null, givesTxp: !!c.GivesTechniqueXP, tickets, tokens,
    };
    course.paths = (c.Paths || []).map((pid) => {
      const p = pathById[short(pid)];
      const mk = (p.RandomObstacleProducts || []).find((x) => /AgilityMark$/.test(x.Item));
      const kind = /Advanced/.test(p.Id) ? "Advanced" : "Simple";
      return {
        id: p.Id, course, kind, name: c.DisplayName + " " + kind, xp: p.BaseExperience, txp: p.BaseTechniqueExperience,
        mark: mk ? { q: mk.Quantity, c: mk.Chance } : null,
        obs: p.Obstacles.map((o) => ob[short(o)]).map((o) => ({ tech: short(o.Technique) || null, diff: o.Difficulty, dmg: o.Damage, ms: o.BaseInterval, trap: !!o.IsTrap })),
      };
    });
    return course;
  });
  // gear sets bought with arena tokens
  const setOf = (id) => {
    const s = O.EquipmentSetBonus.find((x) => x.Id === id);
    const pieces = s.Items.map((i) => {
      const it = O.Item.find((x) => "MelvorBase:" + x.Id === i);
      const sp = O.ShopPurchase.find((x) => x.Provides?.Items?.some((p) => p.Item === i));
      return { id: short(i), name: it.DisplayName?.Singular || short(i), bonus: addBonuses({}, it.Capabilities?.["MelvorBase:Toolbelt"]?.Bonuses?.Component), tokens: sp?.Costs?.Items?.[0]?.Quantity || 0, level: lvlReq(sp?.Requirements) };
    });
    return { id, name: s.DisplayName, pieces, need: s.Bonuses[0].ItemCount, bonus: addBonuses({}, s.Bonuses[0].Modifiers.Component) };
  };
  const sets = { light: setOf("LightSet"), swift: setOf("SwiftSet") };
  const stewItem = O.Item.find((x) => x.Id === "MulletStew");
  const stew = { heal: stewItem.Capabilities["MelvorBase:Food"].BaseHealing, bonus: addBonuses({}, stewItem.Capabilities["MelvorBase:Food"].Bonuses.Modifiers.Component) };
  const ranks = O.MasteryGuildRank.slice(O.MasteryGuildRank.findIndex((r) => r.Id === "AgilityInitiate"), O.MasteryGuildRank.findIndex((r) => r.Id === "AgilityInitiate") + 7);
  const rankBonus = O.MasteryGuildBonus.filter((b) => /^AgilityRank\d/.test(b.Id)).map((b) => ({
    id: b.Id, rank: short(b.Requirements?.[0]?.Data?.Rank), bonus: addBonuses({}, b.Rewards?.Bonuses?.Component),
  }));
  return { techs, courses, paths: courses.flatMap((c) => c.paths), sets, stew, ranks, rankBonus, ticketGp };
}

// ---- one lap of a path: exact expectation via the obstacle Markov chain ----
const EVAL_CACHE = new Map();
function evalPath(P, st) {
  const key = P.id + "|" + st.techs.map((t) => (st.unlocked.has(t.id) ? st.tl[t.id] : 0)).join(",") + "|" + JSON.stringify(st.bag);
  let e = EVAL_CACHE.get(key);
  if (!e) { if (EVAL_CACHE.size > 200000) EVAL_CACHE.clear(); e = evalPathRaw(P, st); EVAL_CACHE.set(key, e); }
  return e;
}
function evalPathRaw(P, st) {
  const n = P.obs.length, bag0 = st.bag;
  const p = [], t = [], s = [], r = [], m = [], h = [];
  let maxHit = 0;
  P.obs.forEach((o, k) => {
    const B = { ...bag0 };
    for (const at of [o.tech, P.course.location]) if (at) for (const [kk, v] of Object.entries(bag0)) if (kk.endsWith("@" + at)) { const n = kk.slice(0, -at.length - 1); B[n] = (B[n] || 0) + v; }
    const D = o.diff + (B.FlatObstacleDifficulty || 0);
    for (const tc of st.techs) if (st.unlocked.has(tc.id) && st.tl[tc.id] >= D) for (const [kk, v] of Object.entries(tc.met)) B[kk] = (B[kk] || 0) + v;
    let pk;
    if (o.trap) pk = clamp(0.8 + (B.FlatTrapSuccessChance || 0), 0, 0.95);
    else if (!o.tech) pk = 0.6;
    else { const d = Math.max(0, D - (st.tl[o.tech] || 1) + 1); pk = d <= 0 ? 1 : Math.pow(0.95, d / 2); }
    p[k] = clamp(pk);
    t[k] = Math.floor((o.ms + (B.FlatInterval || 0)) * (1 + (B.PercentInterval || 0))) / 1000; // AgilityActionStats.GetInterval
    s[k] = clamp(B.SkipObstacleChance || 0);
    r[k] = clamp(B.RepeatFailedObstacleChance || 0);
    const q = P.mark ? Math.max(1, Math.trunc((P.mark.q + (B.FlatObstacleRewardQuantity || 0)) * (1 + (B.PercentObstacleRewardQuantity || 0)))) : 0;
    m[k] = P.mark ? clamp(P.mark.c + (B.FlatObstacleRewardChance || 0)) * q : 0;
    const dmg = Math.max(1, Math.floor(o.dmg * (1 + (B.PercentDamageTaken || 0))));
    h[k] = ((1 + dmg) / 2) * (1 - clamp(B.AvoidDamageChance || 0));
    if (p[k] < 1) maxHit = Math.max(maxHit, dmg);
  });
  // E_k = att_k + p_k (succ_k + cont_k) + (1-p_k)(fail_k + r_k E_k + (1-r_k) E_0), cont = next obstacle (maybe skipped)
  const solve = (att, succ, fail) => {
    const a = new Array(n + 2).fill(0), b = new Array(n + 2).fill(0);
    for (let k = n - 1; k >= 0; k--) {
      let ca = 0, cb = 0;
      if (k < n - 1) {
        const sk = s[k + 1], last = k + 1 === n - 1;
        ca = (1 - sk) * a[k + 1] + sk * (succ[k + 1] + (last ? 0 : a[k + 2]));
        cb = (1 - sk) * b[k + 1] + sk * (last ? 0 : b[k + 2]);
      }
      const den = 1 - (1 - p[k]) * r[k];
      if (den <= 0) return Infinity;
      a[k] = (att[k] + p[k] * (succ[k] + ca) + (1 - p[k]) * fail[k]) / den;
      b[k] = (p[k] * cb + (1 - p[k]) * (1 - r[k])) / den;
    }
    return b[0] >= 1 - 1e-12 ? Infinity : a[0] / (1 - b[0]);
  };
  const Z = new Array(n).fill(0);
  const sec = solve(t, Z, Z), hp = solve(Z, Z, h), fails = solve(Z, Z, p.map((x) => 1));
  // marks: each lap ends by rolling ONE reward on a random obstacle; it is paid when that obstacle is cleared,
  // and any failure before then wipes it. So marks/lap = (1/n) * sum_j reward_j * P(clear obstacle j with no failure yet).
  // With KeepObstacleRewardOnFail (an Astrology node) a fail no longer wipes it: OnObstacleFailed.
  let marks = 0;
  if (bag0.KeepObstacleRewardOnFail > 0) marks = m.reduce((a, v) => a + v, 0) / n;
  else { let att = 1, skp = 0;
    for (let k = 0; k < n; k++) {
      const clean = att * p[k] + skp;
      marks += clean * m[k] / n;
      const viaAtt = att * p[k], sk = k + 1 < n ? s[k + 1] : 0;
      att = viaAtt * (1 - sk) + skp; skp = viaAtt * sk;
    } }
  const xp = P.xp * (1 + (bag0.PercentXPGained || 0));
  const txp = {};
  if (P.course.givesTxp) for (const tc of st.techs) if (st.unlocked.has(tc.id) && P.obs.some((o) => o.tech === tc.id)) txp[tc.id] = Math.max(1, P.txp * (tc.id === P.course.primary ? 1 : 0.25));
  const perHr = isFinite(sec) && sec > 0 ? 3600 / sec : 0;
  return { sec, laps: perHr, xp, txp, marks, hp, fails, maxHit, minP: Math.min(...p), tokens: P.course.tokens, tickets: P.course.tickets * (1 - clamp((bag0.EntryCostPreservationChance || 0) + (bag0["EntryCostPreservationChance@" + P.course.location] || 0))) };
}

// ---- tiny simplex: max b.y  s.t.  A y <= 1, y >= 0  (dual of "cover the remaining needs in the fewest hours") ----
function lpDual(A, b) {
  const m = A.length, n = b.length, W = n + m + 1;
  const T = A.map((row, i) => { const r = new Array(W).fill(0); row.forEach((v, j) => (r[j] = v)); r[n + i] = 1; r[W - 1] = 1; return r; });
  const z = new Array(W).fill(0); b.forEach((v, j) => (z[j] = -v));
  const basis = A.map((_, i) => n + i);
  for (let it = 0; it < 500; it++) {
    let col = -1; for (let j = 0; j < W - 1; j++) if (z[j] < -1e-12) { col = j; break; }
    if (col < 0) break;
    let row = -1, best = Infinity;
    for (let i = 0; i < m; i++) if (T[i][col] > 1e-12) { const q = T[i][W - 1] / T[i][col]; if (q < best - 1e-12) { best = q; row = i; } }
    if (row < 0) return null;
    const pv = T[row][col]; for (let j = 0; j < W; j++) T[row][j] /= pv;
    for (let i = 0; i < m; i++) if (i !== row && T[i][col]) { const f = T[i][col]; for (let j = 0; j < W; j++) T[i][j] -= f * T[row][j]; }
    { const f = z[col]; for (let j = 0; j < W; j++) z[j] -= f * T[row][j]; }
    basis[row] = col;
  }
  const y = new Array(n).fill(0); basis.forEach((bv, i) => { if (bv < n) y[bv] = T[i][W - 1]; });
  return y;
}

// ---- state ----
function bagFor(D, state, opt, rankIdx) {
  const bag = { ...D.steady.base };
  for (const [k, v] of Object.entries(bestGear(D, state.lightPieces, state.swiftPieces).bag)) bag[k] = (bag[k] || 0) + v;
  for (const rb of D.rankBonus) { const ri = D.ranks.findIndex((r) => r.Id === rb.rank); if (ri >= 0 && ri <= rankIdx) for (const [k, v] of Object.entries(rb.bonus)) bag[k] = (bag[k] || 0) + v; }
  if (opt.stew) for (const [k, v] of Object.entries(D.stew.bonus)) bag[k] = (bag[k] || 0) + v;
  return bag;
}
function derive(D, G, state, opt) {
  const L = agLevel(state.xp);
  const tl = {}; for (const t of D.techs) tl[t.id] = tLevel(state.txp[t.id] || 0);
  const unlocked = new Set(D.techs.filter((t) => L >= t.unlock).map((t) => t.id));
  const pts = G.points(state, L, tl);
  const rankIdx = G.rankIdx(pts);
  return { L, tl, unlocked, techs: D.techs, pts, rankIdx, bag: bagFor(D, state, opt, rankIdx) };
}

// guild tasks evaluated against the simulated stats
function guildSim(O, D, components, S) {
  const { decodeGuild } = require("./guild");
  const comp = components["MelvorBase:Agility"];
  const live = comp?.MasteryGuild?._raw ? decodeGuild(comp.MasteryGuild._raw) : {};
  const BP = Object.fromEntries(O.MasteryGuildCategory.map((c) => ["MelvorBase:" + c.Id, c.BasePoints]));
  const tasks = O.MasteryGuildTask.filter((t) => /^Agility(Pet)?Task\d+$/.test(t.Id) && live[t.Id]);
  const total = tasks.reduce((a, t) => a + (BP[t.Category] || 0), 0);
  const conds = tasks.map((t) => {
    const g = t.ConditionGoal || t.Goal || t.TriggerGoal, d = g?.Data || {}, ty = short(g?.Type);
    const pts = BP[t.Category] || 0;
    if (ty === "Level") return { pts, f: (s, L) => L >= d.Level };
    if (ty === "AgilityTechniqueLevel") return { pts, f: (s, L, tl) => (tl[short(d.Technique)] || 1) >= d.Level };
    if (ty === "AgilityNumTechniquesLevel") return { pts, f: (s, L, tl) => Object.values(tl).filter((v) => v >= d.Level).length >= d.NumTechniques };
    if (ty === "ItemStatistic" && /AgilityItemGained/.test(d.Statistic)) return { pts, f: (s) => (s.gained[d.Item] || 0) >= d.Value };
    if (ty === "AgilityCourseStatistic") return { pts, f: (s) => (s.done[d.Course] || 0) >= d.Value };
    const now = ty === "ItemStatistic" ? ((S[d.Statistic] || {})[d.Item] || 0) >= d.Value : false; // shortcuts, pet: only if already done
    return { pts, f: () => now, fixed: true };
  });
  const thresholds = D.ranks.map((r) => Math.ceil((r.PointPercentRequired || 0) * total - 1e-9));
  return {
    total, thresholds,
    points: (s, L, tl) => conds.reduce((a, c) => a + (c.f(s, L, tl) ? c.pts : 0), 0),
    rankIdx: (pts) => { let i = 0; thresholds.forEach((th, k) => { if (pts >= th) i = k; }); return i; },
  };
}

function available(D, st, info, P) {
  const c = P.course;
  if (c.level > st.L) return false;
  if (/AbyssalVault|TheSunkenTower/.test(c.location)) return false; // dungeon-only courses
  if (c.needsItems.some((it) => !(info.found[it] > 0))) return false;
  if (c.locationReqs.some((r) => short(r.Type) === "AstrologyMajorNodeUnlocked" && !info.majors.has(r.Data.MajorNode))) return false;
  return true;
}

// would the whole set beat the clothes you have? (not worth buying Light or Swift when you own Graceful)
const betterWith = (D, state, light, swift) => bestGear(D, light, swift).score > bestGear(D, state.lightPieces, state.swiftPieces).score + 1e-9;

// ---- the search ----
function runRoute(D, G, init, info, opt, ctl = {}) {
  const state = JSON.parse(JSON.stringify(init));
  const steps = [], ranks = [];
  let hours = 0, marks = 0, hp = 0, gp = 0, stews = 0, guard = 0;
  const end = ctl.end || endgame(D, G, info, opt);
  let decL = -1, chosen = null;
  let lastRank = derive(D, G, state, opt).rankIdx;
  const done = (st) => st.L >= 99 && D.techs.every((t) => (state.txp[t.id] || 0) >= TXP40);
  const acc = (P, e, dt, st, why) => {
    const last = steps[steps.length - 1];
    let r = last && last.path === P.id && !last.buy ? last : null;
    if (!r) { r = { path: P.id, name: P.name, course: P.course.name, kind: P.kind, startLevel: st.L, startTl: { ...st.tl }, hours: 0, marks: 0, hp: 0, laps: 0, gp: 0, tokens: 0, maxHit: 0, why }; steps.push(r); }
    r.hours += dt; r.laps += e.laps * dt; r.marks += e.marks * e.laps * dt; r.hp += e.hp * e.laps * dt;
    r.gp += (e.tickets || 0) * D.ticketGp * e.laps * dt; r.tokens += (e.tokens || 0) * e.laps * dt;
    r.maxHit = Math.max(r.maxHit, e.maxHit);
    r.ranks = r.ranks || [];
    return r;
  };
  const apply = (P, e, dt) => {
    const laps = e.laps * dt;
    state.xp += e.xp * laps;
    for (const [k, v] of Object.entries(e.txp)) state.txp[k] = Math.min(TXP40 * 1.0000001, (state.txp[k] || 0) + v * laps);
    state.done["MelvorBase:" + P.course.id] = (state.done["MelvorBase:" + P.course.id] || 0) + laps;
    state.gained["MelvorBase:AgilityMark"] = (state.gained["MelvorBase:AgilityMark"] || 0) + e.marks * laps;
    if (e.tokens) { state.gained["MelvorBase:ArenaRewardToken"] = (state.gained["MelvorBase:ArenaRewardToken"] || 0) + e.tokens * laps; state.tokens += e.tokens * laps; }
    hours += dt; marks += e.marks * laps; hp += e.hp * laps; gp += (e.tickets || 0) * D.ticketGp * laps;
    const last = steps[steps.length - 1];
    if (last && !last.buy) { last.endTl = Object.fromEntries(D.techs.map((t) => [t.id, tLevel(state.txp[t.id] || 0)])); last.endTxp = Object.fromEntries(D.techs.map((t) => [t.id, state.txp[t.id] || 0])); last.endL = agLevel(state.xp); }
    if (opt.stew) stews += (e.hp * laps) / D.stew.heal;
  };
  const stepDt = (st, e, extra = Infinity) => {
    let dt = Math.min(2, extra);
    const xpH = e.xp * e.laps;
    if (st.L < 99 && xpH > 0) dt = Math.min(dt, (XP_T[st.L + 1] - state.xp) / xpH + 1e-9);
    for (const [k, v] of Object.entries(e.txp)) { const L = st.tl[k]; if (L < 40) dt = Math.min(dt, (M.techniqueXp(L + 1) - (state.txp[k] || 0)) / (v * e.laps) + 1e-9); }
    return Math.max(dt, 1e-6);
  };
  const buy = (set, st) => {
    let bought = 0, spent = 0;
    const key = set === D.sets.swift ? "swiftPieces" : "lightPieces";
    while (state[key] < set.pieces.length) {
      const pc = set.pieces[state[key]];
      if (st.L < pc.level || state.tokens < pc.tokens - 1e-6) break;
      state.tokens -= pc.tokens; spent += pc.tokens; state[key]++; bought++;
    }
    if (bought) steps.push({ buy: true, name: "Buy " + set.name.replace(" Set", "") + " pieces", detail: bought + " piece" + (bought > 1 ? "s" : "") + " for " + Math.round(spent).toLocaleString("en-US") + " tokens", startLevel: st.L, hours: 0, marks: 0, hp: 0, gp: 0 });
    return bought;
  };
  while (guard++ < 20000) {
    let st = derive(D, G, state, opt);
    if (st.rankIdx > lastRank) { for (let k = lastRank + 1; k <= st.rankIdx; k++) ranks.push({ rank: D.ranks[k].DisplayName || D.ranks[k].Id, level: st.L, hours, bonus: (D.rankBonus.find((b) => b.rank === D.ranks[k].Id) || {}).bonus }); lastRank = st.rankIdx; }
    if (done(st) || (ctl.stopL && st.L >= ctl.stopL)) break;
    // gear: Light first (cheap), Swift when the scenario says so
    if (state.lightPieces < D.sets.light.pieces.length && state.swiftPieces < D.sets.swift.need && betterWith(D, state, D.sets.light.pieces.length, state.swiftPieces)) {
      if (buy(D.sets.light, st)) continue;
      const need = D.sets.light.pieces.slice(state.lightPieces).filter((p) => p.level <= st.L).reduce((a, p) => a + p.tokens, 0);
      if (need > 0 && opt.lightGrind !== false) {
        const ar = bestArena(D, st, info, opt);
        if (ar) { const dt = stepDt(st, ar.e, (need - state.tokens) / (ar.e.tokens * ar.e.laps) + 1e-9); acc(ar.P, ar.e, dt, st, "tokens for the Light set"); apply(ar.P, ar.e, dt); continue; }
      }
    }
    if (opt.swiftAt && st.L >= opt.swiftAt && state.swiftPieces < D.sets.swift.pieces.length && betterWith(D, state, state.lightPieces, D.sets.swift.pieces.length)) {
      if (buy(D.sets.swift, st)) continue;
      const need = D.sets.swift.pieces.slice(state.swiftPieces).reduce((a, p) => a + p.tokens, 0);
      const ar = bestArena(D, st, info, opt);
      if (ar) { const dt = stepDt(st, ar.e, (need - state.tokens) / (ar.e.tokens * ar.e.laps) + 1e-9); acc(ar.P, ar.e, dt, st, "tokens for the Swift set"); apply(ar.P, ar.e, dt); continue; }
    }
    // progress per hour = end-game hours it saves (LP dual prices of the remaining needs);
    // cost per hour = 1 minus the marks it earns valued at the post-99 farming rate (so farming time is free)
    const remaining = [Math.max(0, XP_T[99] - state.xp), ...D.techs.map((t) => Math.max(0, TXP40 - (state.txp[t.id] || 0)))];
    const y = end.prices(remaining);
    const cands = [];
    for (const P of D.paths) {
      if (P.course.tokens || P.course.tickets || !available(D, st, info, P)) continue;
      const e = evalPath(P, st);
      if (!e.laps) continue;
      // careful now: only courses whose failed obstacles can't hit harder than auto-eat covers at today's Hitpoints
      if (opt.hitCap != null && e.maxHit > opt.hitCap) continue;
      const prog = e.laps * (y[0] * (st.L < 99 ? e.xp : 0) + D.techs.reduce((a, t, j) => a + y[j + 1] * (st.tl[t.id] < 40 ? e.txp[t.id] || 0 : 0), 0));
      if (prog <= 0) continue;
      cands.push({ P, e, v: prog / Math.max(0.05, 1 - (e.marks * e.laps) / end.markRate) });
    }
    cands.sort((a, b) => b.v - a.v);
    let best = cands[0] || null;
    let scripted = null;
    while (ctl.script && ctl.script.length) {
      const sc = ctl.script[0];
      const met = sc.untilL ? st.L >= sc.untilL : sc.untilTech ? sc.untilTech.every((t) => st.tl[t] >= 40) : true;
      if (met) { ctl.script.shift(); continue; }
      const P = D.paths.find((p) => p.id === sc.path);
      if (P && available(D, st, info, P)) { scripted = { P, e: evalPath(P, st) }; if (ctl.trace && sc.ix != null && ctl.trace[sc.ix] == null) ctl.trace[sc.ix] = st.L; }
      break;
    }
    if (scripted) best = scripted;
    else if (ctl.commit && st.L < ctl.commit.untilL) {
      best = cands.find((c) => c.P.id === ctl.commit.pathId) || best;
    } else if (ctl.improve && st.L < 99 && cands.length > 1) {
      // lookahead: try the top few courses until the next Agility level, finish greedily, keep the fastest
      if (decL !== st.L) {
        decL = st.L; let bestEff = Infinity;
        const top = cands.slice(0, ctl.k || 4);
        for (const c of top) {
          const r = runRoute(D, G, state, info, opt, { end, commit: { pathId: c.P.id, untilL: st.L + 1 } });
          const eff = r.done ? r.hours - r.marks / end.markRate : Infinity;
          if (eff < bestEff) { bestEff = eff; chosen = c.P.id; }
        }
      }
      best = cands.find((c) => c.P.id === chosen) || best;
    }
    if (!best) break;
    const dt = stepDt(st, best.e);
    acc(best.P, best.e, dt, st);
    apply(best.P, best.e, dt);
  }
  // annotate each step with where it ends
  let t = 0;
  const fin = derive(D, G, state, opt);
  for (let i = 0; i < steps.length; i++) {
    const s = steps[i]; t += s.hours; s.endHours = t;
    s.endLevel = i + 1 < steps.length ? steps[i + 1].startLevel : fin.L;
  }
  return { steps, ranks, hours, marks, hp, gp, stews, final: { L: fin.L, tl: fin.tl }, done: done(fin), ...(ctl.keepState ? { state } : {}) };
}

function bestArena(D, st, info, opt = {}) {
  let best = null;
  for (const P of D.paths) {
    if (!P.course.tokens || !available(D, st, info, P)) continue;
    const e = evalPath(P, st);
    if (opt.hitCap != null && e.maxHit > opt.hitCap) continue;
    const v = e.tokens * e.laps;
    if (!best || v > best.v) best = { P, e, v };
  }
  return best;
}

// end-game rates (Agility 99, every technique 40) -> LP dual prices per unit of each resource, and the marks/h benchmark
function endgame(D, G, info, opt) {
  const st = { L: 99, tl: Object.fromEntries(D.techs.map((t) => [t.id, 40])), unlocked: new Set(D.techs.map((t) => t.id)), techs: D.techs };
  const fake = { swiftPieces: opt.swiftAt ? 4 : 0, lightPieces: 4 };
  st.bag = bagFor(D, fake, opt, D.ranks.length - 1);
  const rows = [], farm = [];
  for (const P of D.paths) {
    if (P.course.tokens || P.course.tickets || !available(D, st, info, P)) continue;
    const e = evalPath(P, st);
    if (!e.laps) continue;
    rows.push([e.xp * e.laps / 1e4, ...D.techs.map((t) => (e.txp[t.id] || 0) * e.laps / 1e4)]);
    farm.push({ name: P.name, marksHr: e.marks * e.laps });
  }
  farm.sort((a, b) => b.marksHr - a.marksHr);
  const markRate = farm[0]?.marksHr || 300;
  return {
    markRate, farm,
    prices: (need) => {
      const y = lpDual(rows, need.map((v) => v / 1e4)) || need.map(() => 0);
      return y.map((v) => v / 1e4);
    },
  };
}

// ---- local search over a plan: [{path, untilL | untilTech}] ----
// score = hours - w * marks / (post-99 marks per hour); w = 1 is the guide's rule, w ~ 0 is "fastest"
function planScore(D, G, init, info, opt, end, plan, trace, w = 1) {
  const r = runRoute(D, G, init, info, opt, { end, script: plan.map((x, ix) => ({ ...x, ix })), trace });
  return { r, f: r.done ? r.hours - (w * r.marks) / end.markRate : Infinity };
}
function optimizePlan(D, G, init, info, opt, end, seed, budgetMs = 15000, w = 1) {
  const t0 = Date.now();
  let plan = seed.map((x) => ({ ...x }));
  let trace = [];
  let cur = planScore(D, G, init, info, opt, end, plan, trace, w);
  const L0 = agLevel(init.xp);
  const tryPlan = (p) => { const tr = []; const sc = planScore(D, G, init, info, opt, end, p, tr, w); if (sc.f < cur.f - 1e-6) { plan = p; cur = sc; trace = tr; return true; } return false; };
  let improved = true, passes = 0;
  while (improved && Date.now() - t0 < budgetMs && passes++ < 6) {
    improved = false;
    for (let i = 0; i < plan.length && Date.now() - t0 < budgetMs; i++) {
      const seg = plan[i];
      const startL = trace[i] ?? (plan.slice(0, i).reverse().find((x) => x.untilL)?.untilL || L0);
      if (seg.untilL && seg.untilL <= L0) continue;
      // 1. different course for this segment
      const cands = D.paths.filter((P) => !P.course.tokens && !P.course.tickets && P.course.level <= startL && P.course.level >= startL - 30 && P.id !== seg.path && available(D, { L: startL }, info, P))
        .sort((a, b) => b.course.level - a.course.level || b.xp - a.xp).slice(0, 10);
      for (const P of cands) if (tryPlan(plan.map((x, k) => (k === i ? { ...x, path: P.id } : x)))) { improved = true; break; }
      // 2. move where the segment ends
      if (plan[i].untilL) for (const d of [1, -1, 2, -2, 3, -3]) {
        const u = plan[i].untilL + d;
        const prev = plan.slice(0, i).reverse().find((x) => x.untilL)?.untilL || L0;
        const next = plan.slice(i + 1).find((x) => x.untilL)?.untilL || 100;
        if (u <= prev || u >= next || u > 99) continue;
        if (tryPlan(plan.map((x, k) => (k === i ? { ...x, untilL: u } : x)))) { improved = true; break; }
      }
      // 3. drop the segment
      if (plan.length > 1 && tryPlan(plan.filter((_, k) => k !== i))) { improved = true; i--; }
    }
  }
  return { plan, r: cur.r, f: cur.f, ms: Date.now() - t0, passes };
}
const GUIDE = {
  start: [["Climb 1 Simple", 10], ["Climb 3 Advanced", 25], ["Evade 1 Simple", 30], ["Jump 2 Advanced", 40], ["Evade 2 Simple", 45], ["Jump 3 Advanced", 55], ["Balance 1 Simple", 60], ["Evade 3 Advanced", 65], ["Jump 4 Advanced", 70], ["Rappell 1 Simple", 75], ["Balance 2 Advanced", 80], ["Evade 4 Advanced", 83], ["Climb 6 Advanced", 85]],
  light: [["Jump 5 Advanced", 87], ["Rappell 2 Advanced", 90], ["Climb 7 Advanced", 94], ["Balance 4 Advanced", null, ["Balancing", "Evading"]], ["Rappell 3 Advanced", null, ["Rappelling"]], ["Balance 4 Advanced", 99]],
  swift: [["Jump 5 Advanced", 87], ["Rappell 2 Advanced", 90], ["Climb 7 Advanced", 93], ["Evade 5 Advanced", 94], ["Balance 4 Advanced", null, ["Balancing", "Evading"]], ["Rappell 3 Advanced", null, ["Rappelling"]], ["Jump 6 Advanced", null, ["Jumping"]], ["Balance 4 Advanced", 99]],
};
function guidePlan(D, kind) {
  return [...GUIDE.start, ...GUIDE[kind]].map(([n, L, t]) => ({ path: D.paths.find((p) => p.name === n)?.id, untilL: L || undefined, untilTech: t })).filter((x) => x.path);
}
function stepsToPlan(steps) {
  return steps.filter((s) => !s.buy && s.path && !s.why).map((s) => ({ path: s.path, untilL: s.endLevel })).filter((x, i, a) => !(a[i + 1] && a[i + 1].untilL === x.untilL));
}

// ---- entry point ----
const SAFE_SLACK = 1.25; // safe courses first while they take at most this much longer than the fast route
function agilityPlan(O, components, opts = {}) {
  const { D, G, init, info, now0, bank, stewOn } = setup(O, components);

  const budget = opts.budgetMs ?? 12000;
  // scenarios: {Light only, buy Swift} x {fastest, most marks value}; Mullet Stew re-simulates the same plan
  const scen = [], guide = {};
  for (const swift of [false, true]) {
    const kind = swift ? "swift" : "light";
    let opt = {};
    const end = endgame(D, G, info, swift ? { swiftAt: 1 } : {});
    if (swift) {
      if (init.swiftPieces >= D.sets.swift.pieces.length) opt = { swiftAt: 1 };
      else {
        let best = null;
        for (const at of [60, 65, 70, 75, 80, 85, 90]) {
          const o = { swiftAt: Math.max(at, now0.L) };
          if (best && best.o.swiftAt === o.swiftAt) continue;
          const sc = planScore(D, G, init, info, o, end, guidePlan(D, kind), null, 0.02);
          if (!best || sc.f < best.f) best = { f: sc.f, o };
        }
        opt = best.o;
      }
    }
    const g0 = planScore(D, G, init, info, opt, end, guidePlan(D, kind)).r;
    guide[kind] = { hours: g0.hours, marks: g0.marks, hp: g0.hp };
    for (const [goal, w] of [["fast", 0.02], ["marks", 1]]) {
      const o = optimizePlan(D, G, init, info, opt, end, guidePlan(D, kind), budget, w);
      for (const stew of [false, true]) {
        const r = stew ? planScore(D, G, init, info, { ...opt, stew }, endgame(D, G, info, { ...opt, stew }), o.plan).r : o.r;
        scen.push({ key: kind + "-" + goal + (stew ? "-stew" : ""), swift, goal, stew, swiftAt: opt.swiftAt, ...r });
      }
    }
  }
  // Careful, with Hitpoints still low (opts.safeHit = the biggest hit auto-eat covers today): courses whose failed
  // obstacles can't hit harder than that come first, as far as they take at most a quarter longer than the fast route over
  // the same levels; from there the fast route takes over (its risky steps then wait for Hitpoints in the Plan)
  const fast = scen.find((x) => x.key === "light-fast");
  if (opts.safeHit != null && fast && fast.steps.some((x) => !x.buy && x.maxHit > opts.safeHit)) {
    const end = endgame(D, G, info, {}), cap = { hitCap: opts.safeHit };
    const xpAt = (L) => XP_T[Math.min(99, Math.max(1, L))];
    // hours the fast route takes from today to level L (part of a step by its XP)
    const fastTo = (L) => {
      let h = 0;
      for (const x of fast.steps) {
        if (x.buy || !(x.hours > 0)) continue;
        if (x.endLevel <= L) { h += x.hours; continue; }
        if (x.startLevel < L) h += x.hours * (xpAt(L) - xpAt(x.startLevel)) / Math.max(1, xpAt(x.endLevel) - xpAt(x.startLevel));
        break;
      }
      return h;
    };
    const safe = runRoute(D, G, init, info, cap, { end, improve: true, k: 3 });
    // the cut is tested at every level, also inside a step (one step can run many levels: 66 to 80 once missed it by
    // a quarter of an hour at its end, though most of the way was well inside)
    let cutL = null, h = 0;
    for (const x of safe.steps) {
      if (!x.buy && x.hours > 0) for (let L = Math.max(x.startLevel + 1, now0.L + 1); L <= x.endLevel; L++) {
        const hL = h + x.hours * (xpAt(L) - xpAt(x.startLevel)) / Math.max(1, xpAt(x.endLevel) - xpAt(x.startLevel));
        if (hL <= SAFE_SLACK * fastTo(L) + 1e-9) cutL = L;
      }
      h += x.hours;
    }
    if (cutL) {
      const A = runRoute(D, G, init, info, cap, { end, improve: true, k: 3, stopL: cutL, keepState: true });
      const o = optimizePlan(D, G, A.state, info, {}, end, guidePlan(D, "light"), Math.round(budget / 2), 0.02);
      const B = o.r;
      scen.push({ key: "light-safe", swift: false, goal: "fast", stew: false, safeTo: A.final.L, safeHours: A.hours,
        hours: A.hours + B.hours, marks: A.marks + B.marks, hp: A.hp + B.hp, gp: A.gp + B.gp, stews: 0, done: B.done, final: B.final,
        steps: [...A.steps.map((x) => ({ ...x, safeNow: true })), ...B.steps], ranks: [...A.ranks, ...B.ranks.map((k) => ({ ...k, hours: k.hours + A.hours }))] });
    }
  }
  const out = report(D, G, init, info, now0, bank, stewOn, scen);
  out.guide = guide;
  return out;
}

function setup(O, components) {
  const D = buildData(O);
  EVAL_CACHE.clear();
  const A = components["MelvorBase:Agility"];
  const S = {}; for (const c of Object.values(components)) if (c && c.Statistics) Object.assign(S, stats(c));
  const { bankItems } = require("./skills2");
  const bank = bankItems(components);
  const tb = Object.values(A.Toolbelt || {}).map((v) => (v && v._raw ? Buffer.from(v._raw, "hex").toString("latin1") : "")).join(" ");
  const owned = (id) => (bank["MelvorBase:" + id] || 0) > 0 || tb.includes("MelvorBase:" + id + "\u0000") || new RegExp("MelvorBase:" + id + "(?![A-Za-z])").test(tb);
  const count = (set) => set.pieces.filter((p) => owned(p.id)).length;
  const astro = M.astrologyState(O, components);
  D.steady = steadyBonuses(O, D, M.bonusEngine(O, components, astro), owned, agLevel(A.Experience || 0));
  const majors = new Set(Object.values(astro).flatMap((a) => a.majors || []));
  const info = { found: S["MelvorBase:BankItemFound"] || {}, majors };
  const init = {
    xp: A.Experience || 0,
    txp: Object.fromEntries(D.techs.map((t) => [t.id, (A.Techniques || {})["MelvorBase:" + t.id] || 0])),
    tokens: bank["MelvorBase:ArenaRewardToken"] || 0,
    lightPieces: count(D.sets.light), swiftPieces: count(D.sets.swift),
    done: { ...(S["MelvorBase:AgilityCourseCompleted"] || {}) },
    gained: { ...(S["MelvorBase:AgilityItemGained"] || {}) },
  };
  const G = guildSim(O, D, components, S);
  const foodRaw = A.Food?._raw ? Buffer.from(A.Food._raw, "hex").toString("latin1") : "";
  const stewOn = /MulletStew/.test(foodRaw);
  const now0 = derive(D, G, init, { stew: stewOn });
  return { D, G, init, info, now0, bank, stewOn };
}

function report(D, G, init, info, now0, bank, stewOn, scen) {
  const tname = Object.fromEntries(D.techs.map((t) => [t.id, t.name]));
  const strip = (r) => {
    let t = 0;
    for (const s of r.steps) {
      delete s.path;
      if (s.buy) { s.until = s.detail; continue; }
      t += s.hours; s.endHours = t;
      if (s.endL != null) s.endLevel = s.endL;
      const parts = [];
      if (s.why) parts.push(s.why);
      else {
        if (s.endLevel > s.startLevel) parts.push("Agility " + s.endLevel);
        const t40 = Object.keys(s.endTl || {}).filter((k) => s.endTl[k] >= 40 && (s.startTl?.[k] ?? 0) < 40).map((k) => tname[k] + " 40");
        if (t40.length) parts.push(t40.join(" + "));
      }
      s.until = parts.join(", ") || "a short top-up";
      s.ranks = [];
      delete s.startTl; delete s.endL;
    }
    r.ranks = r.ranks.filter((k, i, a) => a.findIndex((x) => x.rank === k.rank) === i);
    for (const k of r.ranks) { const st = r.steps.find((x) => !x.buy && x.endHours >= k.hours - 1e-6) || r.steps[r.steps.length - 1]; if (st) (st.ranks = st.ranks || []).push(k.rank); }
    return r;
  };
  scen.forEach(strip);

  // every course at your current state
  const courseTable = D.paths.filter((P) => available(D, now0, info, P) || P.course.level <= now0.L + 15).map((P) => {
    const e = evalPath(P, now0);
    return {
      name: P.name, course: P.course.name, kind: P.kind, level: P.course.level, unlocked: available(D, now0, info, P),
      xpHr: e.xp * e.laps, txpHr: Object.fromEntries(Object.entries(e.txp).map(([k, v]) => [k, v * e.laps])), marksHr: e.marks * e.laps,
      hpHr: e.hp * e.laps, maxHit: e.maxHit, lapSec: e.sec, minP: e.minP, tokensHr: e.tokens * e.laps, gpHr: e.tickets * D.ticketGp * e.laps,
    };
  }).sort((a, b) => b.xpHr - a.xpHr);

  const endLight = endgame(D, G, info, { stew: false });
  const endSwift = endgame(D, G, info, { stew: false, swiftAt: 1 });
  return {
    now: {
      level: now0.L, xp: init.xp, techs: D.techs.map((t) => ({ id: t.id, name: t.name, level: now0.tl[t.id], xp: init.txp[t.id], unlocked: now0.unlocked.has(t.id), unlock: t.unlock })),
      tokens: init.tokens, lightPieces: init.lightPieces, swiftPieces: init.swiftPieces, guildPoints: now0.pts, guildTotal: G.total,
      rank: D.ranks[now0.rankIdx]?.DisplayName || "", stewEquipped: stewOn, marks: (bank["MelvorBase:AgilityMark"] || 0),
      bag: now0.bag,
    },
    sets: { light: D.sets.light.pieces.map((p) => ({ name: p.name, tokens: p.tokens, level: p.level })), swift: D.sets.swift.pieces.map((p) => ({ name: p.name, tokens: p.tokens, level: p.level })) },
    ticketGp: D.ticketGp,
    scenarios: scen.map((s) => ({ key: s.key, ...(s.safeTo ? { safeTo: s.safeTo, safeHours: s.safeHours } : {}), goal: s.goal, stew: s.stew, swift: s.swift, swiftAt: s.swiftAt, hours: s.hours, marks: s.marks, hp: s.hp, gp: s.gp, stews: s.stews, done: s.done, final: s.final, steps: s.steps, ranks: s.ranks.map((r) => ({ rank: r.rank, level: r.level, hours: r.hours, bonus: r.bonus })) })),
    courses: courseTable,
    farm: { light: endLight.farm.slice(0, 6), swift: endSwift.farm.slice(0, 6) },
    txp40: TXP40,
  };
}

module.exports = { agilityPlan, skillBag, setup, optimizePlan, guidePlan, stepsToPlan, planScore, buildData, evalPath, agLevel, tLevel, lpDual, endgame, guildSim, runRoute, derive, available };
