// Agility may never send you somewhere that can kill you. Every way it once did has a test here:
//   0.3.4  Agility trained on deadly courses with low Hitpoints          -> "every route is safe" (sweep)
//   0.3.6  waited for Hitpoints, with nothing safe to do until then       -> sweep: the safe part comes first
//   0.3.7  the Simple path warned for the Advanced one's hit              -> ui-check.js agilityPages
//   0.3.8  the Agility page and the Plan told you to run different courses -> ui-check.js agilityPages
//   0.3.8  after the wait, courses that still killed you every 9 to 45 h  -> sweep, e2e.js on two real saves
//   0.3.8  Arena, Guild page and quest runs without a warning             -> guild test below, agility-safety.js part 3
// Run: node --test test/agility.test.js (npm test runs it too)
const test = require("node:test"), assert = require("node:assert/strict");
const fs = require("fs"), path = require("path"), os = require("os");
const { Worker, isMainThread, parentPort, workerData } = require("worker_threads");
const ROOT = path.join(__dirname, ".."), FIX = path.join(__dirname, "fixtures", "saves", "fixture", "saves", "save_fixture.sav");
const T = require("./agility-safety"), { agilityProblems, coursePaths, worstHit, covers, XP } = T;
const OBJ = () => require(path.join(ROOT, "gamedata")).loadGameData().Objects;

// the fixture save as another player: Agility level, every technique's level, Hitpoints level
async function player({ ag, tech, hp }) {
  const c = (await require(path.join(ROOT, "melvor-save")).parseSave(FIX)).components, A = c["MelvorBase:Agility"], M = require(path.join(ROOT, "mechanics"));
  A.Experience = XP[ag]; c["MelvorBase:Hitpoints"].Experience = XP[hp];
  for (const t of OBJ().AgilityTechnique) (A.Techniques = A.Techniques || {})["MelvorBase:" + t.Id] = M.techniqueXp(typeof tech === "object" ? tech[t.Id] : tech);
  return c;
}
// the state the checker reads, with fights that take Hitpoints to `then` before Agility's turn
function stateOf(r, { hp, then }, rows) {
  const later = Math.max(0, ...r.scenarios[0].steps.filter((x) => !x.buy && !x.safeNow).map((x) => x.maxHit)), safe = !!r.scenarios[0].safeTo;
  let waitHp = 0; if (later > covers(0.25, hp)) for (waitHp = 1; covers(0.25, waitHp) < later;) waitHp++;
  return { status: "ok", health: { share: 0.25, eatAt: covers(0.25, hp) }, settings: { plan: { careful: true } }, skills: [{ name: "Hitpoints", level: hp, xp: XP[hp] }], agility: { status: "ok", ...r }, extras: [{ skill: "Agility", rows }],
    master: { status: "ok", steps: [...(safe ? [{ phase: 1, skill: "Agility", part: "safe" }] : []), { phase: 1, combat: true, skill: "Melee" }, { phase: 1, skill: "Agility", hp: then, ...(waitHp && waitHp <= then ? { waitHp } : {}), segments: [] }] },
    combatPlan: { styles: { Melee: { route: { steps: [{ hours: 1, hpXpHr: XP[then] - XP[hp] + 1 }] } } } } };
}
// [Agility, techniques, Hitpoints now, Hitpoints once the fights are done]
const PLAYERS = [[1, 1, 10, 99], [20, 8, 10, 99], [40, 15, 25, 60], [60, 20, 40, 88], [73, 25, 51, 99], [73, 25, 51, 83], [85, 30, 70, 99], [95, 38, 30, 99], [98, 35, 99, 99],
  [60, 20, 10, 10], [80, 10, 20, 20], [73, 25, 51, 51], // no fights to raise Hitpoints (combat off)
  [56, { Climbing: 17, Jumping: 15, Evading: 25, Balancing: 1, Rappelling: 1 }, 40, 40], [56, { Climbing: 17, Jumping: 15, Evading: 25, Balancing: 1, Rappelling: 1 }, 10, 20]]; // ... and techniques no safe course can train: 99 first, safely

if (!isMainThread) {
  (async () => {
    const O = OBJ(), A = require(path.join(ROOT, "agility")), { agility } = require(path.join(ROOT, "skills2")), M = require(path.join(ROOT, "mechanics")), { rowRisk } = require(path.join(ROOT, "danger"));
    for (;;) {
      const i = Atomics.add(new Int32Array(workerData.next), 0, 1); if (i >= PLAYERS.length) break;
      const [ag, tech, hp, then] = PLAYERS[i], c = await player({ ag, tech, hp }), first = [];
      const r = A.agilityPlan(O, c, { safeHit: covers(0.25, hp), laterHits: [...new Set([then, 99])].map((l) => covers(0.25, l)), onFirst: (x) => first.push(x) });
      const BON = M.bonusEngine(O, c, M.astrologyState(O, c)), rows = agility(O, c["MelvorBase:Agility"], ag, BON).rows, risk = rowRisk(O, BON, c, 10 * hp);
      for (const x of rows) x.risk = risk(x);
      for (const x of r.courses) x.risk = x.maxHit > covers(0.25, hp) ? {} : null; // server.js markAgility
      const bad = agilityProblems(O, stateOf(r, { hp, then }, rows), { marked: false });
      if (bad.length === 0 && !(bad.seen.steps > 8)) bad.push("only " + bad.seen.steps + " steps looked at");
      for (const s of r.scenarios) if (!s.done || s.final.L !== 99 || !Object.values(s.final.tl).every((l) => l >= 40)) bad.push(s.key + " never finishes");
      // with the fights still to come, there is something safe to run today (a wait with nothing to do was the 0.3.4 mistake)
      if (typeof tech === "object" && !bad.seen.forced) bad.push("this player should have met a technique no safe course trains");
      const s0 = r.scenarios[0], s1 = s0.steps.find((x) => !x.buy); if (s1.maxHit > covers(0.25, hp)) bad.push("nothing safe to start with: " + s1.name);
      if (JSON.stringify(first[0]?.scenarios[0]) !== JSON.stringify(s0)) bad.push("the route shown first isn't the final one");
      parentPort.postMessage({ i, bad: [...bad], worst: Math.max(...s0.steps.filter((x) => !x.buy).map((x) => x.maxHit)), hours: s0.hours });
    }
  })().catch((e) => { throw e; });
  return;
}

test("every route is safe, for players from Hitpoints 10 to 99, with and without fights to come", { timeout: 300000 }, async () => {
  const next = new SharedArrayBuffer(4), got = [], n = Math.max(1, Math.min(6, os.availableParallelism() - 2));
  await Promise.all(Array.from({ length: n }, () => new Promise((res, rej) => { const w = new Worker(__filename, { workerData: { next } }); w.on("message", (m) => got.push(m)); w.on("error", rej); w.on("exit", res); })));
  assert.equal(got.length, PLAYERS.length);
  for (const g of got) assert.deepEqual(g.bad, [], "Agility, techniques, Hitpoints, Hitpoints later: " + JSON.stringify(PLAYERS[g.i]));
});

test("running a course hit by hit: nobody dies when auto-eat covers its biggest hit, and people do one above it", () => {
  const { killRisk } = require(path.join(ROOT, "danger"));
  let seed = 7; const rnd = () => ((seed = (seed * 48271) % 2147483647) / 2147483647);
  const deaths = (maxHit, maxHp, heal, hits = 400000) => { // AgilityActionComponent: 1..damage per fail; FoodComponent.AutoEat: at the threshold, max(1, floor(missing / heal)) foods
    const eatAt = Math.round(0.25 * maxHp); let hp = maxHp, n = 0;
    for (let i = 0; i < hits; i++) { hp -= 1 + Math.floor(rnd() * maxHit); if (hp <= 0) { n++; hp = maxHp; } else if (hp <= eatAt) hp = Math.min(maxHp, hp + Math.max(1, Math.floor((maxHp - hp) / heal)) * heal); }
    return n;
  };
  for (const lv of [10, 25, 51, 83, 99]) for (const heal of [40, 120]) {
    const edge = covers(0.25, lv), risk = (hit) => killRisk({ maxHit: hit, hitsHr: 60, maxHp: 10 * lv, share: 0.25, heal });
    assert.equal(deaths(edge, 10 * lv, heal), 0, `Hitpoints ${lv}, hit ${edge}`); assert.equal(risk(edge), null);
    const over = Math.ceil(edge * 1.3); assert.ok(deaths(over, 10 * lv, heal) > 0, `Hitpoints ${lv}, hit ${over}`);
    const k = risk(edge + 1); assert.ok(k && k.hit === edge + 1 && covers(0.25, k.safeHp) >= edge + 1 && covers(0.25, k.safeHp - 1) < edge + 1, "one above the edge warns, with the level that makes it safe");
  }
});

test("guild tasks: a safe course is picked when one counts, and one that can kill you always says so", async () => {
  const O = OBJ(), G = require(path.join(ROOT, "guild")), { routeEnv } = require(path.join(ROOT, "planenv")), { rowRisk } = require(path.join(ROOT, "danger"));
  const game = require(path.join(ROOT, "gamedata")).loadGameData(), P = coursePaths(O);
  let safePicked = 0, warned = 0;
  for (const [ag, tech, hp] of [[60, 20, 10], [73, 10, 51], [80, 25, 40], [85, 20, 30], [99, 40, 10]]) {
    const c = await player({ ag, tech, hp }), { base } = routeEnv(game, { components: c, xpTable: XP }), risk = rowRisk(O, base.BON, c, 10 * hp);
    for (const m of base.extras) for (const r of m.rows || []) if (r.maxHit) r.risk = risk(r);
    const run = (careful) => G.guildModel(O, c, [...base.models, ...base.extras], null, base.skills, base.levelOf, XP, { only: "Agility", BON: base.BON, careful });
    const g = run(true), tl = Object.fromEntries(O.AgilityTechnique.map((t) => [t.Id, tech])), deadly = (n) => worstHit(P.get(n), tl) > covers(0.25, hp);
    const rows = base.extras.find((m) => m.skill === "Agility").rows;
    for (const t of g.rows.filter((x) => x.how && x.hours > 0)) {
      const named = [...P.keys()].filter((n) => new RegExp("(^|[^A-Za-z0-9])" + n + "($|[^A-Za-z0-9])").test(t.how)), bad = named.filter(deadly);
      if (bad.length) { warned++; assert.ok(t.risk?.hit > covers(0.25, hp), `Hitpoints ${hp}: "${t.what}" by "${t.how}" has no warning`); }
      // another open course that counts for the same task and can't kill you must be taken instead
      if (bad.length && named.length === 1 && t.rowFrac) for (const r of rows) if (r.unlocked && (t.rowFrac[r.pathId || r.id] ?? 0) > 0) assert.ok(deadly(r.name), `Hitpoints ${hp}: "${t.what}" runs ${named[0]}, but ${r.name} is safe`);
      // levels and marks come from any course: never a deadly one while a safe one is open
      if (bad.length && (t.type === "Level" || t.item === "MelvorBase:AgilityMark")) { const ok = rows.find((r) => r.unlocked && !/^Arena/.test(r.name) && r.xpPerHr > 0 && !deadly(r.name)); assert.ok(!ok, `Hitpoints ${hp}: "${t.what}" runs ${t.how}, but ${ok?.name} is safe`); }
      if (!bad.length && named.length === 1 && rows.some((r) => r.unlocked && deadly(r.name) && (t.rowFrac?.[r.pathId || r.id] || 0) > 1 + 1e-9)) safePicked++; // a quicker one can kill you
    }
    for (const a of g.activities) assert.ok(!a.risk && ![...P.keys()].some((n) => a.how.includes(n) && deadly(n)), `Hitpoints ${hp}: quick points by "${a.how}"`);
    // with Careful off the quickest way may be a deadly one: it still says so
    for (const t of run(false).rows.filter((x) => x.how && x.hours > 0)) if ([...P.keys()].some((n) => new RegExp("(^|[^A-Za-z0-9])" + n + "($|[^A-Za-z0-9])").test(t.how) && deadly(n))) assert.ok(t.risk, "Careful off: " + t.how);
  }
  assert.ok(safePicked > 0, "no task had a slower safe course to pick"); assert.ok(warned > 0, "no task had only deadly courses");
});

test("every Agility course in the game data has its hit in the skill's actions and is checked like the game does it", async () => {
  const O = OBJ(), P = coursePaths(O), { agility } = require(path.join(ROOT, "skills2")), M = require(path.join(ROOT, "mechanics")), { QM } = require(path.join(ROOT, "models"));
  for (const tech of [1, 25, 40]) {
    const c = await player({ ag: 99, tech, hp: 10 }), BON = M.bonusEngine(O, c, M.astrologyState(O, c)), tl = Object.fromEntries(O.AgilityTechnique.map((t) => [t.Id, tech]));
    const rows = []; for (const on of [false, true]) { QM.on = on; try { rows.push(...agility(O, c["MelvorBase:Agility"], 99, BON).rows); } finally { QM.on = false; } }
    for (const n of P.keys()) assert.ok(rows.some((r) => r.name === n), n + " is missing");
    for (const r of rows) {
      const hit = worstHit(P.get(r.name), tl); assert.equal(r.maxHit || 0, hit, `${r.name} with techniques ${tech}`);
      if (hit) { assert.ok(r.hitsHr > 0, r.name + ": no hits per hour"); assert.equal(r.eats, "Agility", r.name + ": eats another skill's food"); }
    }
  }
});
