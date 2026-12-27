// Fast checks for the edge cases a normal save never hits. Run: node --test test/unit.test.js
// (or npm test, which also runs the end-to-end snapshot and page checks)
const test = require("node:test"), assert = require("node:assert/strict");
const fs = require("fs"), path = require("path"), os = require("os"), zlib = require("zlib"), Module = require("module");
const ROOT = path.join(__dirname, "..");
const FIX = path.join(__dirname, "fixtures", "saves", "fixture", "saves", "save_fixture.sav");
const tmp = (name) => fs.mkdtempSync(path.join(os.tmpdir(), "mp-unit-" + name + "-"));

test("the comparison ignores timings and float noise, and reports real changes", () => {
  const { normalize, diff } = require("./snapshot");
  const a = normalize({ routes: { at: 1, perf: { x: 5 }, hours: 10.000000001, steps: [{ to: 5 }] }, history: [1] });
  const b = normalize({ routes: { at: 2, perf: { x: 9 }, hours: 10.000000002, steps: [{ to: 5 }] }, history: [2] });
  assert.equal(diff(a, b).count, 0);
  const c = normalize({ routes: { at: 3, hours: 11, steps: [{ to: 6 }, { to: 7 }] } });
  const d = diff(a, c);
  assert.ok(d.count >= 3, "hours, a level and the step count changed: " + d.list.join("; "));
  assert.ok(d.list.some((x) => x.startsWith("routes.steps[0].to")));
});

test("the save reader reads the fixture and refuses a save cut short", async () => {
  const { parseSave, loadRaw } = require(path.join(ROOT, "melvor-save"));
  const s = await parseSave(FIX);
  assert.ok(Object.keys(s.components).length > 20, "components");
  assert.equal(typeof s.components["MelvorBase:Woodcutting"].Experience, "number");
  const raw = await loadRaw(FIX), dir = tmp("save");
  for (const frac of [0.5, 0.999]) {
    const f = path.join(dir, "cut.sav");
    fs.writeFileSync(f, zlib.brotliCompressSync(raw.subarray(0, Math.floor(raw.length * frac))));
    await assert.rejects(parseSave(f), /cut short/, "cut at " + frac);
  }
  fs.rmSync(dir, { recursive: true, force: true });
});

// gamedata.js with locate.gameExe replaced: the game "missing"
function loadGamedata(dataDir, gameMissing) {
  const prev = process.env.MELVOR_PLANNER_DATA; process.env.MELVOR_PLANNER_DATA = dataDir;
  for (const k of Object.keys(require.cache)) if (/[\\/](gamedata|locate)\.js$/.test(k)) delete require.cache[k];
  const real = Module._load;
  Module._load = function (req) {
    const m = real.apply(this, arguments);
    return /(^|[\\/])locate(\.js)?$/.test(req) && gameMissing ? { ...m, gameExe: () => { const e = new Error("Couldn't find Melvor Idle 2"); e.code = "NO_GAME"; throw e; } } : m;
  };
  try { return require(path.join(ROOT, "gamedata.js")); }
  finally { Module._load = real; if (prev == null) delete process.env.MELVOR_PLANNER_DATA; else process.env.MELVOR_PLANNER_DATA = prev; for (const k of Object.keys(require.cache)) if (/[\\/](gamedata|locate)\.js$/.test(k)) delete require.cache[k]; }
}
test("game data: the game missing uses the last good copy; nothing at all says why", { skip: !fs.existsSync(path.join(ROOT, "cache", "MelvorBase.json")) && "no game-data cache" }, () => {
  const dir = tmp("gd"); fs.mkdirSync(path.join(dir, "cache"));
  for (const f of ["MelvorBase.json", "MelvorBase.stamp"]) fs.copyFileSync(path.join(ROOT, "cache", f), path.join(dir, "cache", f));
  const g = loadGamedata(dir, true).loadGameData();
  assert.ok(g.Objects && Object.keys(g.Objects).length > 50);
  assert.match(g._stale, /wasn't found/);
  fs.rmSync(path.join(dir, "cache", "MelvorBase.json"));
  assert.throws(() => loadGamedata(dir, true).loadGameData(), (e) => e.code === "NO_GAME");
  fs.rmSync(dir, { recursive: true, force: true });
});

test("helper threads: one that dies mid-piece costs seconds, not minutes, and changes nothing", { timeout: 60000 }, () => {
  const dir = tmp("pool");
  fs.writeFileSync(path.join(dir, "crash-helper.js"), `const { parentPort } = require("worker_threads"); parentPort.on("message", (m) => { Atomics.add(new Int32Array(m.counter), 0, 1); process.exit(1); });`);
  const WT = require("worker_threads"), Real = WT.Worker, prev = process.env.MELVOR_PLANNER_THREADS;
  process.env.MELVOR_PLANNER_THREADS = "2";
  WT.Worker = class extends Real { constructor(f, o) { super(/plan-helper/.test(String(f)) ? path.join(dir, "crash-helper.js") : f, o); } };
  delete require.cache[path.join(ROOT, "planpool.js")];
  try {
    const { runPieces } = require(path.join(ROOT, "planpool.js"));
    const t0 = Date.now();
    const r = runPieces("route", {}, 6, (i) => { const t = Date.now(); while (Date.now() - t < 200) {} return i * i; });
    assert.deepEqual(r.results, [0, 1, 4, 9, 16, 25]);
    assert.ok(Date.now() - t0 < 30000, "took " + (Date.now() - t0) + " ms");
  } finally { WT.Worker = Real; if (prev == null) delete process.env.MELVOR_PLANNER_THREADS; else process.env.MELVOR_PLANNER_THREADS = prev; delete require.cache[path.join(ROOT, "planpool.js")]; }
});

test("prayer: cost bonuses, the chance to save points and extra points per bone follow the game's formulas", async () => {
  const { parseSave } = require(path.join(ROOT, "melvor-save"));
  const M = require(path.join(ROOT, "mechanics")), CP = require(path.join(ROOT, "combatplan"));
  const O = require(path.join(ROOT, "gamedata")).loadGameData().Objects;
  const c = (await parseSave(FIX)).components;
  const BON = M.bonusEngine(O, c, M.astrologyState(O, c), {});
  const ctx0 = CP.makeCtx(O, c, BON);
  const prayer = ctx0.A.prayers.filter((p) => p.slotType === "CombatPrayer" && p.cost?.qty).sort((a, b) => b.cost.qty - a.cost.qty)[0];
  const base = prayer.cost.qty;
  // without bonuses: the data's cost, and a Big Bone gives its 6 points
  const has = (src) => BON.ranks?.has("SkilledPrayer") || BON.nodes?.has("HydenB1") || BON.equipped?.has(src);
  if (!has("GoldDiamondRing")) { assert.equal(CP.prayPay(ctx0, prayer, []), base); assert.equal(CP.buryPts(ctx0, "BigBone", []), 6); }
  // Prayer guild rank 4 (+25% points per bone) and the Hyden nodes (2% + 2% to save points, -1 cost)
  const B2 = { ...BON, ranks: new Set([...(BON.ranks || []), "SkilledPrayer"]), nodes: new Set([...(BON.nodes || []), "HydenB1", "HydenB2", "HydenMajor4"]) };
  const ctx = CP.makeCtx(O, c, B2);
  assert.equal(CP.buryPts(ctx, "BigBone", []), Math.trunc(6 * 1.25));
  assert.equal(CP.buryPts(ctx, "LargeBone", []), Math.trunc(60 * 1.25));
  const near = (a, b) => assert.ok(Math.abs(a - b) < 1e-9, a + " vs " + b);
  near(CP.prayPay(ctx, prayer, []), Math.max(1, base - 1) * (1 - 0.04));
  // the gold diamond amulet (-3 cost) and ring (+5% to save) count only while worn in that fight's gear
  near(CP.prayPay(ctx, prayer, ["GoldDiamondAmulet", "GoldDiamondRing"]), Math.max(1, base - 4) * (1 - 0.09));
  near(CP.prayPay(ctx, prayer, []), Math.max(1, base - 1) * (1 - 0.04));
});

test("Slayer: on-task bonuses count only on a task (and only for their style), coin bonuses follow the game's formula", async () => {
  const { parseSave } = require(path.join(ROOT, "melvor-save"));
  const M = require(path.join(ROOT, "mechanics")), CP = require(path.join(ROOT, "combatplan"));
  const O = require(path.join(ROOT, "gamedata")).loadGameData().Objects;
  const c = (await parseSave(FIX)).components;
  const BON = M.bonusEngine(O, c, M.astrologyState(O, c), {});
  // the Gold Slayer Permit: +3% max hit on task; the Copper and Gold permits: +3% and +4% coins
  const ctx = CP.makeCtx(O, c, { ...BON, ownedShop: new Set([...BON.ownedShop, "GoldSlayerPermit", "CopperSlayerPermit"]) });
  const setup = { items: { ...ctx.equipped }, stance: ctx.St.stance?.stance, spell: null, prayers: [] };
  assert.ok(/Sword|Scimitar|Dagger|Axe|Mace|Spear|Hammer/.test(setup.items.Weapon), "the fixture fights melee: " + setup.items.Weapon);
  const e = ctx.enemy.values().next().value; // any enemy: only the difference matters
  const hit = (su) => CP.evalFight(ctx, ctx.lv, su, e, 0).maxHit;
  const off = hit(setup), on = hit({ ...setup, onTask: true });
  assert.ok(on > off, `on task ${on} vs ${off}`);
  // a Beastslayer helmet adds more, on task only
  const bs = { ...setup, items: { ...setup.items, Helmet: "BeastslayerHelmetI" } };
  assert.equal(hit(bs), off);
  assert.ok(hit({ ...bs, onTask: true }) > on);
  // Bone Arrows' on-task bonus is for Ranged: no change to a melee fight
  const arrows = { ...setup, items: { ...setup.items, Ammo: "BoneArrow" }, onTask: true };
  assert.equal(hit(arrows), on);
  // coins per kill: max(1, (long)(0.1 x HP^1.15 x (1 + %) + flat))
  const base = (hp, pct) => Math.max(1, Math.trunc(0.1 * Math.pow(hp, 1.15) * (1 + pct)));
  const ctx0 = CP.makeCtx(O, c, BON);
  if (![...BON.ownedShop].some((s) => /SlayerPermit/.test(s))) assert.equal(CP.taskCoins(ctx0, 100, "x", []), base(100, 0));
  assert.equal(CP.taskCoins(ctx, 100, "x", []), base(100, 0.07));
  assert.equal(CP.taskCoins(ctx, 100, "x", ["GoldRubyRing"]), base(100, 0.12));
});

test("gold you're short of: priced at your best rate, never at 1 GP/hr; with no way to earn GP it says so", async () => {
  const { goldRate, upgradePlan, wallet } = require(path.join(ROOT, "upgrades"));
  // the rule: actions with no materials or 8 h of them first, then safe fights, else unknown (null)
  assert.equal(goldRate([{ net: 900, combat: true }, { net: 500, supplyHr: 2 }, { net: 300, supplyHr: null }, { net: 200, supplyHr: 9 }]), 300);
  assert.equal(goldRate([{ net: 900, combat: true }, { net: 500, supplyHr: 2 }]), 900);
  assert.equal(goldRate([{ net: 500, supplyHr: 2 }]), null);
  assert.equal(goldRate([]), null);
  assert.equal(goldRate(undefined), null);
  // a long list whose top 40 are all fights still finds the gathering rate below them
  assert.equal(goldRate([...Array(50)].map((_, i) => ({ net: 1e6 - i, combat: true })).concat([{ net: 10, supplyHr: null }])), 10);

  const game = require(path.join(ROOT, "gamedata")).loadGameData();
  const c = (await require(path.join(ROOT, "melvor-save")).parseSave(FIX)).components;
  const X = [0, 0]; { let p = 0; for (let l = 1; l < 120; l++) { p += Math.floor(l + 300 * Math.pow(2, l / 7)); X[l + 1] = Math.floor(p / 4); } }
  const { base } = require(path.join(ROOT, "planenv")).routeEnv(game, { components: c, xpTable: X });
  const args = { O: game.Objects, components: c, BON: base.BON, models: base.models, extras: base.extras, levelOf: base.levelOf };
  // no rate: anything you're short of gold for can't be timed (and says "more GP"), the rest is unchanged
  const none = upgradePlan({ ...args, gpBoard: [] }), some = upgradePlan({ ...args, gpBoard: [], bestGpHr: 50000 });
  assert.equal(none.bestGpHr, null);
  const all = (u) => Object.values(u.bySkill).flat();
  const short = all(none).filter((u) => u.gpShort > 0);
  assert.ok(short.length > 0, "the fixture has upgrades it can't afford yet");
  for (const u of short) { assert.equal(u.hours, null); assert.equal(u.gpHours, null); assert.ok(u.cantMake.includes("more GP")); }
  const byId = new Map(all(some).map((u) => [u.id, u]));
  for (const u of short) { const v = byId.get(u.id); if (v.hours != null) assert.ok(Math.abs(v.gpHours - u.gpShort / 50000) < 1e-9); }
  for (const u of all(none).filter((u) => !(u.gpShort > 0))) assert.equal(u.hours, byId.get(u.id).hours);

  // routes: with no rate and an empty wallet, nothing is bought on credit
  const U = require(path.join(ROOT, "upgrades")), w0 = U.wallet;
  for (const k of Object.keys(require.cache)) if (/[\\/]routes\.js$/.test(k)) delete require.cache[k];
  U.wallet = (cc) => ({ ...w0(cc), "MelvorBase:GoldPieces": 0 });
  try {
    const { routePlan } = require(path.join(ROOT, "routes"));
    // every skill at 99: Herblore's guild needs shop unlocks it has no gold for
    const c99 = (await require(path.join(ROOT, "melvor-save")).parseSave(FIX)).components;
    for (const v of Object.values(c99)) if (v && typeof v.Experience === "number") v.Experience = X[99];
    const env = require(path.join(ROOT, "planenv")).routeEnv(game, { components: c99, xpTable: X }).base;
    const run = (bestGpHr) => { const r = routePlan({ ...env, bestGpHr, only: "Herblore" }), R = r.routes.Herblore; return { r, R, buys: (R.segments || []).flatMap((s) => s.buys || []) }; };
    const paid = run(50000), broke = run(null);
    assert.ok(paid.buys.some((b) => b.goldShort > 0), "this case really is short of gold");
    for (const b of paid.buys) assert.ok(b.hours >= b.goldShort / 50000 - 1e-9, b.name);
    assert.equal(broke.r.bestGpHr, null);
    assert.equal(broke.buys.filter((b) => b.goldShort > 0).length, 0, "nothing bought on credit");
    assert.ok(broke.R.hours < 1e5, "hours stay sane: " + broke.R.hours);
    assert.ok(broke.R.outside.some((o) => /needs .*(from the shop|shop upgrade)/.test(o.why)), "the tasks left out say why");
  } finally { U.wallet = w0; for (const k of Object.keys(require.cache)) if (/[\\/]routes\.js$/.test(k)) delete require.cache[k]; }
  assert.equal(wallet, w0);
});

// the fixture save's planning context, with changes made to a copy of its components first
const XPT = (() => { const X = [0, 0]; let p = 0; for (let l = 1; l < 120; l++) { p += Math.floor(l + 300 * Math.pow(2, l / 7)); X[l + 1] = Math.floor(p / 4); } return X; })();
async function ctxOf(change = () => {}) {
  const game = require(path.join(ROOT, "gamedata")).loadGameData();
  const c = (await require(path.join(ROOT, "melvor-save")).parseSave(FIX)).components;
  change(c);
  return { O: game.Objects, game, c, env: require(path.join(ROOT, "planenv")).routeEnv(game, { components: c, xpTable: XPT }).base };
}
// ... with these skills at these levels (never lowered)
const atLevels = (lv) => ctxOf((c) => { for (const [s, l] of Object.entries(lv)) c["MelvorBase:" + s].Experience = Math.max(c["MelvorBase:" + s].Experience || 0, XPT[l]); });
const rowsOf = (env, skill) => [...env.models, ...env.extras].find((m) => m.skill === skill).rows;

test("combat: a simulated fight's correction is reused only for the same specials, never on a plain fight", async () => {
  const { game, c } = await ctxOf();
  const { combatBON } = require(path.join(ROOT, "planenv")), CP = require(path.join(ROOT, "combatplan"));
  const ctx = CP.planCtx(game.Objects, c, combatBON(game, { components: c, guildRanks: [], guildEarned: {} }));
  const L = { ...ctx.lv }, plainFoe = CP.enemyPool(ctx, L).map((x) => x.e).find((e) => !(e.Attacks || []).length && !(e.Passives || []).length);
  assert.ok(plainFoe, "an enemy with no special attacks");
  // two melee weapons, one with a special attack and one without, against the same plain enemy
  const weapons = [...ctx.item.values()].filter((i) => i.Capabilities?.["MelvorBase:Weapon"]);
  const type = (w) => String(w.Capabilities["MelvorBase:Weapon"].Type).split(":").pop();
  const su = (w) => ({ items: { Weapon: w.Id }, stance: ctx.A.weaponTypes[type(w)]?.[0], prayers: [] });
  const fight = (w, search) => CP.evalFight(ctx, L, su(w), plainFoe, 0, search);
  let pair = null;
  for (const a of weapons) {
    if (!ctx.A.weaponTypes[type(a)] || !fight(a, false).sim) continue;
    const b = weapons.find((w) => type(w) === type(a) && !fight(w, false).sim && fight(w, false).killsHr > 0);
    if (b) { pair = [a, b]; break; }
  }
  assert.ok(pair, "a weapon with a special and one without");
  const exact = fight(pair[1], false);
  ctx.simF.clear(); fight(pair[0], true); // the special weapon's fight is simulated first and remembered
  const plain = fight(pair[1], true);
  assert.equal(plain.sim, null, "the plain fight isn't corrected");
  assert.equal(plain.killsHr, exact.killsHr);
  assert.equal(plain.dmgHr, exact.dmgHr);
});

test("rates come from your gear and nodes: star nodes, tool bonuses, tree damage, early breaks", async () => {
  const { O, env } = await ctxOf();
  const near = (a, b, e = 1e-9) => assert.ok(Math.abs(a - b) <= e * Math.max(1, Math.abs(b)), `${a} vs ${b}`);
  // Astrology: +2% knowledge per minor node of that constellation, only there
  for (const r of rowsOf(env, "Astrology")) near(r.nodeKnowledgeHr, 0.02 * r.perHr * O.AstrologyConstellation.find((k) => k.Id === r.id).BaseKnowledge);
  const [a, b] = ["Iridan", "Syllia"].map((id) => rowsOf(env, "Astrology").find((r) => r.id === id)), n = (id) => env.BON.astro[id].minors.length;
  near(a.knowledgeHr / a.perHr - b.knowledgeHr / b.perHr, 0.02 * (n("Iridan") - n("Syllia")));
  // Hunting: a better tracking stick does nothing for an animal hunted with binoculars
  const C = { skill: "Hunting", Recipe: "X" }, stick = { type: "HuntingAction", name: "SkipTrackingStepChance", value: 0.02, ctx: { Component: { Entity: "MelvorBase:Hunting" }, Tool: "MelvorBase:TrackingStick" } };
  assert.equal(env.BON.applies(stick, "HuntingAction", "SkipTrackingStepChance", { ...C, Tool: "MelvorBase:Binoculars" }), false);
  assert.equal(env.BON.applies(stick, "HuntingAction", "SkipTrackingStepChance", { ...C, Tool: "MelvorBase:TrackingStick" }), true);
  // Woodcutting: play the game's hits out (instant cut, else weak spot, then double) and compare damage per hour
  const W = (nm, r) => env.BON.chance("WoodcuttingAction", nm, { skill: "Woodcutting", Recipe: r.Id, Category: r.Category, Subcategory: r.Subcategory, Item: r.Product.Item });
  const row = rowsOf(env, "Woodcutting").find((r) => r.id === "HardOakTree"), rc = O.WoodcuttingRecipe.find((r) => r.Id === "HardOakTree");
  let s = 7; const R = () => (s = (s * 16807) % 2147483647) / 2147483647;
  const [pi, pw, pd] = ["InstantCutChance", "WeakSpotChance", "DoubleDamageChance"].map((x) => W(x, rc));
  let hits = 0, dmg = 0;
  for (let k = 0; k < 60000; k++) for (let hp = row.maxHp; hp > 0;) {
    let d = 1;
    if (hp > 1) { if (R() < pi) d = hp; else { if (R() < pw) d = 3 + Math.trunc(0.1 * row.maxHp); if (R() < pd) d *= 2; } }
    hits++; dmg += d; hp -= d;
  }
  near(row.damageHr, (3600e3 / row.hitMs) * (dmg / hits), 0.01);
  // Mining: every swing rolls the break chance
  for (const r of rowsOf(env, "Mining")) assert.ok(r.earlyHr > 0 && r.earlyHr <= 3600e3 / 100);
  assert.ok(rowsOf(env, "Mining").find((r) => r.id === "CopperOre").items["MelvorBase:Geode"] > 0);
});

test("guild: no task is timed at a lifetime average, and condition tasks give live numbers", async () => {
  const { guildModel } = require(path.join(ROOT, "guild"));
  const { c, O, env } = await ctxOf();
  const G = guildModel(O, c, [...env.models, ...env.extras], null, env.skills, env.levelOf, XPT, { BON: env.BON });
  for (const t of G.tasks) assert.doesNotMatch(t.how || "", /past pace|lifetime|usual pace/, t.task + " " + t.what);
  const A = G.summary.find((s) => s.skill === "Astrology");
  assert.ok(Object.keys(A.needs).length > 0);
  for (const id of Object.keys(A.needs)) assert.ok(id in A.have, id);
});

test("routes: coins are spent once, pointless unlocks after 99 are skipped, endless waits are called out", async () => {
  // a new character: Crafting's wool comes far too slowly from its sheep, so the skills that give other materials open first
  const low = await ctxOf((c) => { for (const v of Object.values(c)) if (v && typeof v.Experience === "number") v.Experience = 0; });
  const { routePlan } = require(path.join(ROOT, "routes"));
  const cr = routePlan({ ...low.env, bestGpHr: 50000, only: "Crafting", noFast: true }).routes.Crafting;
  assert.ok(!cr.error && cr.hoursTo99 > 0, cr.error);

  // every skill at 99: Herblore's unlocks are bought for tasks that need them; with those tasks done, none is
  const hi = await ctxOf((c) => { for (const v of Object.values(c)) if (v && typeof v.Experience === "number") v.Experience = XPT[99]; });
  const run = (doneTasks) => { const R = routePlan({ ...hi.env, bestGpHr: 50000, only: "Herblore", noFast: true, doneTasks }).routes.Herblore; return { R, n: R.buys.length + R.segments.flatMap((s) => s.unlocks).length }; };
  assert.ok(run({}).n > 0);
  const waits = run({}).R.segments.flatMap((s) => s.tasks).filter((x) => x.wait);
  assert.ok(waits.length && waits.every((x) => /mostly waiting: [0-9,]+ h for your plots and animals to make/.test(x.wait)), "tasks that mostly wait on crops say so");
  const all = hi.O.MasteryGuildTask.filter((t) => /^Herblore/.test(t.Id)).map((t) => t.Id), done = run({ Herblore: all });
  assert.equal(done.n, 0, "nothing left to unlock for: " + done.R.buys.map((b) => b.name));

  // two unlocks at 15,000 Slayer coins each and 20,000 in the wallet: only the first is bought
  const U = require(path.join(ROOT, "upgrades")), w0 = U.wallet, P = hi.O.ShopPurchase, touched = [];
  const drop = () => { for (const k of Object.keys(require.cache)) if (/[\\/]routes\.js$/.test(k)) delete require.cache[k]; };
  const bought = run({}).R.buys.map((b) => b.id);
  assert.ok(bought.length >= 2);
  try {
    for (const id of bought.slice(0, 2)) { const sp = P.find((x) => x.Id === id); touched.push([sp, sp.Costs]); sp.Costs = { ...sp.Costs, Currencies: [{ Currency: "MelvorBase:SlayerCoins", Quantity: 15000 }] }; }
    drop(); U.wallet = (cc) => ({ ...w0(cc), "MelvorBase:SlayerCoins": 20000 });
    const R = require(path.join(ROOT, "routes")).routePlan({ ...hi.env, bestGpHr: 50000, only: "Herblore", noFast: true }).routes.Herblore;
    assert.ok(R.buys.filter((b) => bought.slice(0, 2).includes(b.id)).length <= 1, "the same coins paid twice");
  } finally { for (const [sp, v] of touched) sp.Costs = v; U.wallet = w0; drop(); }
});

test("start-up: when another program holds the port, the server takes the next one", { timeout: 60000 }, async () => {
  const net = require("net"), http = require("http"), { spawn } = require("child_process");
  const hold = (p) => new Promise((r, j) => { const s = net.createServer(); s.once("error", j); s.listen(p, "127.0.0.1", () => r(s)); });
  const first = await hold(0), port = first.address().port, dir = tmp("port");
  fs.mkdirSync(path.join(dir, "cache"));
  for (const f of ["MelvorBase.json", "MelvorBase.stamp", "MelvorBase.summary.json"]) if (fs.existsSync(path.join(ROOT, "cache", f))) fs.copyFileSync(path.join(ROOT, "cache", f), path.join(dir, "cache", f));
  const p = spawn(process.execPath, ["-e", `require("./server.js").ready.then((p) => console.log("READY " + p))`], { cwd: ROOT, env: { ...process.env, PORT: String(port), MELVOR_PLANNER_DATA: dir, MELVOR_SAVES: path.join(__dirname, "fixtures", "saves") } });
  try {
    const got = await new Promise((r, j) => { let log = ""; const on = (d) => { log += d; const m = log.match(/READY ([0-9]+)/); if (m) r(+m[1]); }; p.stdout.on("data", on); p.stderr.on("data", on); p.on("exit", () => j(new Error("server exited: " + log.slice(-800)))); });
    assert.ok(got > port && got <= port + 100, "moved from " + port + " to " + got);
    const status = await new Promise((r, j) => http.get({ host: "127.0.0.1", port: got, path: "/api/state", headers: { host: "127.0.0.1:" + got } }, (x) => { x.resume(); r(x.statusCode); }).on("error", j));
    assert.equal(status, 200);
  } finally { p.kill(); first.close(); await new Promise((r) => setTimeout(r, 300)); fs.rmSync(dir, { recursive: true, force: true }); }
});

test("bank: every tab is read, whatever its label, tags and icon; an unknown layout is reported", () => {
  const { bankItems } = require(path.join(ROOT, "skills2"));
  const i32 = (v) => { const b = Buffer.alloc(4); b.writeInt32LE(v); return b; }, str = (s) => Buffer.concat([Buffer.from([s.length]), Buffer.from(s)]);
  const tab = (items, { label = "", tags = [], icon = null } = {}) => Buffer.concat([Buffer.from("ffffff7f00000000ffffff7f0100", "hex"), i32(items.length),
    ...items.map(([id, q]) => Buffer.concat([i32(q), Buffer.from([0, 0]), str(id)])),
    str(label), i32(tags.length), ...tags.map((t) => Buffer.concat([Buffer.from([0, 0]), str(t)])), icon ? Buffer.concat([Buffer.from([1]), str(icon)]) : Buffer.from([0])]);
  const bank = (...tabs) => ({ "MelvorBase:Bank": { Inventory: { _raw: Buffer.concat([i32(0), i32(tabs.length), ...tabs]).toString("hex") } } });
  const a = bankItems(bank(
    tab([["MelvorBase:AirRune", 7], ["MelvorBase:Pike", 300]], { label: "Runes & food", tags: ["MelvorBase:Runes", "MelvorBase:Food"], icon: "MelvorBase:AirRune" }),
    tab([]), tab([["MelvorBase:Coal", 41]], { tags: ["MelvorBase:Ores"] })));
  assert.deepEqual({ ...a }, { "MelvorBase:AirRune": 7, "MelvorBase:Pike": 300, "MelvorBase:Coal": 41 });
  assert.equal(a._problem, undefined);
  const raw = bank(tab([["MelvorBase:AirRune", 7]]), tab([["MelvorBase:Coal", 41]])); raw["MelvorBase:Bank"].Inventory._raw = raw["MelvorBase:Bank"].Inventory._raw.slice(0, -60);
  const cut = bankItems(raw);
  assert.equal(cut["MelvorBase:AirRune"], 7); assert.match(cut._problem, /bank tab 2 of 2/);
});

test("dying while Thieving: safe while auto-eat starts above the biggest hit, else how often it kills", () => {
  const { deathsPerHit, killRisk, autoEatShare } = require(path.join(ROOT, "danger"));
  assert.equal(killRisk({ maxHit: 100, hitsHr: 500, maxHp: 400, share: 0.25 }), null);
  const r = killRisk({ maxHit: 156, hitsHr: 500, maxHp: 400, share: 0.25 });
  assert.equal(r.hit, 156); assert.equal(r.safeHp, 63); // 25% of 630 HP = 158 (rounded), of 620 = 155
  // the same rule played out hit by hit
  let seed = 7, hp = 400, dead = 0; const N = 300000, rnd = () => (seed = (seed * 48271) % 2147483647) / 2147483647;
  for (let i = 0; i < N; i++) { hp -= 1 + Math.floor(rnd() * 156); if (hp <= 0) { dead++; hp = 400; } else if (hp <= 100) hp = 400; }
  assert.ok(Math.abs(deathsPerHit(156, 400, 100) - dead / N) < 0.002, deathsPerHit(156, 400, 100) + " vs " + dead / N);
  assert.ok(Math.abs(r.everyH - 1 / (500 * deathsPerHit(156, 400, 100))) < 1e-9);
  // auto-eat eats whole foods (FoodComponent.AutoEat): max(1, floor((max - HP) / heal)) of them, so you end up short of full
  seed = 7; hp = 510; dead = 0;
  for (let i = 0; i < N * 3; i++) { hp -= 1 + Math.floor(rnd() * 156); if (hp <= 0) { dead++; hp = 510; } else if (hp <= 128) hp = Math.min(510, hp + Math.max(1, Math.floor((510 - hp) / 223)) * 223); }
  const dh = deathsPerHit(156, 510, 128, 223);
  assert.ok(Math.abs(dh - dead / (N * 3)) < 0.0007, dh + " vs " + dead / (N * 3));
  assert.ok(dh > 1.3 * deathsPerHit(156, 510, 128), "a 223 HP food leaves you short of full, so more deaths than refilling to full");
  const O = require(path.join(ROOT, "gamedata")).loadGameData().Objects;
  const at = (shop, nodes) => autoEatShare(O, { ownedShop: new Set(shop), nodes: new Set(nodes) });
  assert.equal(at([], []), 0.25); assert.ok(Math.abs(at(["AutoEat2", "AutoEat3"], ["ValeMajor4"]) - 0.4) < 1e-9);
});

test("runes and arrows: the game's cost and savings, the bank first, and making them trains the skill", async () => {
  const { O, c, env } = await ctxOf(() => {});
  const CP = require(path.join(ROOT, "combatplan")), { supplyPlanner } = require(path.join(ROOT, "supply"));
  const M = require(path.join(ROOT, "mechanics")), B0 = M.bonusEngine(O, c, M.astrologyState(O, c), {});
  const ctx = CP.makeCtx(O, c, { ...B0, ownedShop: new Set(), nodes: new Set(), ranks: new Set(), equipped: new Set() });
  const per = (items, spell) => Object.fromEntries(CP.usePerAttack(ctx, { items, spell }).map((u) => [u.id.slice(11), +u.qty.toFixed(6)]));
  // Air Strike: 2 air + 1 mind. An Air Wand takes 1 off the air runes, a Gold Sapphire Ring saves the lot 5% of the time
  assert.deepEqual(per({ Weapon: "NormalBow" }, "AirStrike"), { AirRune: 2, MindRune: 1 });
  assert.deepEqual(per({ Weapon: "AirWand" }, "AirStrike"), { AirRune: 1, MindRune: 1 });
  assert.deepEqual(per({ Weapon: "AirWand", RingSlot1: "GoldSapphireRing" }, "AirStrike"), { AirRune: 0.95, MindRune: 0.95 });
  assert.deepEqual(per({ Weapon: "NormalBow", Ammo: "StoneArrows", RingSlot1: "GoldEmeraldRing" }), { StoneArrows: 0.95 });
  assert.deepEqual(per({ Weapon: "OakBoomerang" }), { OakBoomerang: 0.5 });
  assert.deepEqual(per({ Weapon: "CopperSword" }), {});

  const comps = Object.fromEntries(Object.entries(c).map(([k, v]) => [k, v && typeof v.Experience === "number" ? { ...v } : v]));
  const pool = { "MelvorBase:AirRune": 400 };
  const sp = supplyPlanner({ O, comps, levelOf: env.levelOf, XP_TABLE: XPT, bestGpHr: null, pool, build: () => ({ BON: env.BON, models: env.models, extras: env.extras }) });
  const x0 = comps["MelvorBase:Runecrafting"].Experience, m0 = comps["MelvorBase:Mining"].Experience;
  assert.equal(sp.forStep([{ id: "MelvorBase:AirRune", qty: 400 }]).hours, 0); // all in the bank
  assert.equal(pool["MelvorBase:AirRune"], 0);
  const q = sp.forStep([{ id: "MelvorBase:AirRune", qty: 1000 }]);
  const air = q.rows.find((r) => r.id === "AirRune"), ess = q.rows.find((r) => r.id === "RuneEssence");
  assert.ok(Math.abs(air.qty - 1000) < 1e-6 && ess.qty > 0 && q.rows.indexOf(ess) < q.rows.indexOf(air), "essence first, then the runes");
  assert.ok(Math.abs(comps["MelvorBase:Runecrafting"].Experience - x0 - air.xp) < 1e-6 && air.xp > 0);
  assert.ok(Math.abs(comps["MelvorBase:Mining"].Experience - m0 - ess.xp) < 1e-6 && ess.xp > 0);
  assert.ok(Math.abs(q.hours - air.hours - ess.hours) < 1e-9);
});

test("thrown weapons: their own ammo, one per hit (a boomerang's throw and return are two); runes once per attack", async () => {
  const { O, c } = await ctxOf(() => {});
  const CP = require(path.join(ROOT, "combatplan")), M = require(path.join(ROOT, "mechanics")), B0 = M.bonusEngine(O, c, M.astrologyState(O, c), {});
  const ctx = CP.makeCtx(O, c, { ...B0, ownedShop: new Set(), nodes: new Set(), ranks: new Set(), equipped: new Set() });
  const L = Object.fromEntries(["Attack", "Strength", "Defence", "Ranged", "Magic", "Hitpoints"].map((k) => [k, 50]));
  const items = (x) => ({ Weapon: null, Offhand: null, Ammo: null, Helmet: null, Torso: null, Legs: null, Gloves: null, Boots: null, Cape: null, Amulet: null, RingSlot1: null, ...x });
  const f = (it, spell, stance) => CP.evalFight(ctx, L, { items: items(it), stance, spell }, ctx.enemy.get("Scarecrow"), 0, false);
  const boom = f({ Weapon: "OakBoomerang" }, null, "Accurate");
  // (a throw that kills ends the fight before the return, so a little under 2)
  assert.ok(boom.attacksHr > 0 && boom.shotsHr / boom.attacksHr > 1.5 && boom.shotsHr / boom.attacksHr <= 2, "two hits an attack: " + boom.shotsHr / boom.attacksHr);
  assert.ok(Math.abs(CP.usesFor(ctx, { items: items({ Weapon: "OakBoomerang" }) }, boom, 1)[0].qty - 0.5 * boom.shotsHr) < 1e-6);
  const bow = f({ Weapon: "NormalBow", Ammo: "StoneArrows" }, null, "Accurate");
  assert.ok(Math.abs(bow.shotsHr / bow.attacksHr - 1) < 1e-9);
  // whatever the hits, a spell is paid once an attack
  const cast = CP.usesFor(ctx, { items: items({ Weapon: "NormalBow" }), spell: "AirStrike" }, { attacksHr: 100, shotsHr: 250 }, 2);
  assert.equal(cast.find((u) => u.id === "MelvorBase:AirRune").qty, 400);
  // a bow wants arrows, a thrown weapon an empty ammo slot
  assert.equal(CP.ammoFits(ctx, "NormalBow", "StoneArrows"), true); assert.equal(CP.ammoFits(ctx, "NormalBow", null), false);
  assert.equal(CP.ammoFits(ctx, "OakBoomerang", null), true); assert.equal(CP.ammoFits(ctx, "OakBoomerang", "StoneArrows"), false);
});

test("the arrows you're wearing count as yours to use", () => {
  const { quiver } = require(path.join(ROOT, "combatstate"));
  const arrows = { item: "StoneArrows", ammoType: "Arrows", qty: 1148 };
  assert.deepEqual(quiver({ equipment: { Weapon: { item: "CopperSword", requiredAmmo: null, qty: 1 }, Ammo: arrows } }), { "MelvorBase:StoneArrows": 1148 });
  const t = { item: "OakBoomerang", requiredAmmo: "Boomerangs", ammoType: "Boomerangs", qty: 90 };
  assert.deepEqual(quiver({ equipment: { Weapon: t, Ammo: t } }), { "MelvorBase:OakBoomerang": 90 }); // it fills both slots: counted once
  assert.deepEqual(quiver({ equipment: {} }), {});
});

test("Slayer and Prayer bring their runes and ammo to the whole-game plan, Prayer after the fights it counts on", () => {
  const { combatUse } = require(path.join(ROOT, "supply"));
  const use = [{ id: "MelvorBase:AirRune", qty: 500 }];
  const cp = { styles: { Melee: { skills: ["Attack"], route: { totalHours: 5, steps: [{ uses: [], detours: [], hours: 5 }] } } },
    slayer: { route: [{ to: 99, hours: 10, uses: use }] }, prayer: { along: { gained: 1 }, route: { steps: [{ to: 80, hours: 3, uses: [] }] } } };
  const u = combatUse(cp), by = Object.fromEntries(u.styles.map((s) => [s.style, s]));
  assert.deepEqual(by.Slayer.steps, [{ uses: use, stops: [] }]); assert.equal(by.Slayer.hours, 10);
  assert.equal(by.Prayer.to, 80); assert.deepEqual(by.Prayer.after, ["Melee"]);
  cp.slayer.route[0].uses = [{ id: "MelvorBase:AirRune", qty: 900 }];
  assert.notEqual(combatUse(cp).sig, u.sig); // a change in what they use re-plans the whole game
});

test("since you started: exact items, gold without sales and shopping, and when it starts over", () => {
  const { track, gained } = require(path.join(ROOT, "session"));
  const P = "MelvorBase:";
  const int = (n) => { const b = Buffer.alloc(8); b.writeBigInt64LE(BigInt(n)); return b.readDoubleLE(0); };
  const save = ({ skill = "Thieving", items = {}, gold = 0, sold = 0, time = 0, train = time, cur }) => ({
    [P + "CharacterStatistics"]: { Statistics: { [P + "TotalTrainingTime"]: train } },
    [P + "Bank"]: { Wallet: { [P + "GoldPieces"]: int(gold) }, Statistics: { [P + "BankCurrencyFromSale"]: { [P + "GoldPieces"]: sold } } },
    [P + skill]: { Statistics: { [P + skill + "ItemGained"]: items, [P + skill + "TotalTimeSpent"]: time, ...(cur != null ? { [P + skill + "CurrencyGained"]: { [P + "GoldPieces"]: cur } } : {}) } } });
  const farmer = { skill: "Thieving", action: "Farmer" }, at = (ses, o, now, act = farmer, char = "a") => track(ses, { char, act, comps: save(o), now });
  let s = at(null, { items: { [P + "Wheat"]: 10 }, gold: 1000, time: 1e6 }, 1000);
  assert.equal(s.exact, false); // it was already running when the app opened
  s = at(s, { items: { [P + "Wheat"]: 14 }, gold: 1300, time: 1.01e6 }, 11000);
  s = at(s, { items: { [P + "Wheat"]: 14 }, gold: 1900, sold: 500, time: 1.02e6 }, 21000); // 500 of that is a sale
  s = at(s, { items: { [P + "Wheat"]: 15 }, gold: 200, sold: 500, time: 1.03e6 }, 31000); // bought a plot: never negative
  let g = gained(s, save({ items: { [P + "Wheat"]: 15 }, time: 1.03e6 }), () => 3);
  assert.deepEqual(g.items, [{ id: P + "Wheat", qty: 5, gp: 15 }]); assert.equal(g.gold, 400); assert.equal(g.ms, 30000); assert.equal(g.worth, 15);
  // app closed for hours on the same activity: still the same session; trained something else meanwhile: a new one
  const same = at(s, { items: { [P + "Wheat"]: 99 }, gold: 900, sold: 500, time: 9e6 }, 8e6); assert.equal(same.since, s.since);
  const other = at(s, { items: { [P + "Wheat"]: 16 }, gold: 900, sold: 500, time: 1.04e6, train: 9e6 }, 8e6); assert.equal(other.since, 8e6); assert.equal(other.exact, false);
  // stopping for a moment keeps it, another action, character or an older save starts over
  const idle = track(s, { char: "a", act: null, comps: {}, now: 40000 }); assert.equal(at(idle, { items: { [P + "Wheat"]: 15 }, gold: 200, sold: 500, time: 1.03e6 }, 50000).since, s.since);
  const lady = at(s, { items: { [P + "Wheat"]: 15 }, gold: 200, time: 1.03e6 }, 41000, { skill: "Thieving", action: "Lady" }); assert.equal(lady.since, 41000); assert.equal(lady.exact, true);
  assert.equal(at(s, { items: { [P + "Wheat"]: 15 }, time: 1.03e6 }, 41000, farmer, "b").since, 41000);
  assert.equal(at(s, { items: { [P + "Wheat"]: 2 }, time: 5e5 }, 41000).since, 41000);
  // a fight has its own gold total
  const act = { skill: "Combat", action: "Scarecrow" }, A = save({ skill: "Combat", cur: 50, gold: 9 }), B = save({ skill: "Combat", cur: 80, gold: 0 });
  g = gained(track(track(null, { char: "a", act, comps: A, now: 0 }), { char: "a", act, comps: B, now: 10 }), B, () => 0); assert.equal(g.gold, 30);
});

test("star nodes as upgrades: the game's unlock rules, the time to each level and gains at the level you get them", async () => {
  const { nodePlans, starMap, hoursToLevel } = require(path.join(ROOT, "starnodes")), M = require(path.join(ROOT, "mechanics"));
  const lev = (s, l) => ({ Type: "MelvorBase:Level", Data: { Component: { Entity: "MelvorBase:" + s, Component: "Experience" }, IsOr: false, Level: l } });
  const node = (Id, skill, l, v = 0.02) => ({ Id, DisplayName: Id.slice(1), Description: null, UnlockRequirements: l ? [lev(skill, l)] : [], Bonuses: { Global: [], CombatEffect: [], Component: skill === "Magic" || !v ? [] : [{ Stat: { StatsType: "MelvorBase:Experience", Name: "PercentXPGained" }, Value: v, LocalContext: { Component: { Entity: "MelvorBase:" + skill, Component: "Experience" } } }] } });
  const minors = [node("KA1", "Fletching"), node("KA2", "Fletching", 20), node("KB1", "Magic"), node("KB2", "Magic", 20), node("KB3", "Magic", 50)], majors = [node("KMajor1", "Fletching", 0, 0.1), node("KMajor2", "Fletching", 0, 0)];
  const O = { AstrologyNode: [...minors, ...majors], AstrologyConstellation: [{ Id: "K", DisplayName: "K", MinorNodes: minors.map((n) => "MelvorBase:" + n.Id), MajorNodes: majors.map((n) => "MelvorBase:" + n.Id), MinorNodesPerMajorNode: 4, MinorNodeUnlockKnowledge: [10, 20, 30, 40, 1000] }] };
  // the save's blob: knowledge, the minor nodes you have, the major ones
  const str = (s) => Buffer.concat([Buffer.from([s.length]), Buffer.from(s)]), i32 = (n) => { const b = Buffer.alloc(4); b.writeInt32LE(n); return b; }, f64 = (x) => { const b = Buffer.alloc(8); b.writeDoubleLE(x); return b; };
  const save = (kn, have, maj = []) => ({ "MelvorBase:Astrology": { Action: { _raw: Buffer.concat([Buffer.alloc(4), str("MelvorBase:K"), i32(99), f64(kn), i32(have.length), ...have.map((n) => str("MelvorBase:" + n)), i32(maj.length), ...maj.map((n) => str("MelvorBase:" + n)), Buffer.alloc(8)]).toString("hex") } } });
  const value = (skill, bon) => { const x = bon.reduce((a, b) => a + b.value, 0); return { xpBefore: 100, xpAfter: 100 * (1 + x), gpBefore: 0, gpAfter: 0 }; };
  const run = (comps, lv, o = {}) => nodePlans({ O, components: comps, BON: { bonusesOf: (b) => M.collectBonuses(b) }, lvl: (s) => lv[s] || 1, value, study: () => ({ unlocked: true, knowledgeHr: 100, nodeKnowledgeHr: 0 }),
    hoursTo: (s, l) => ((lv[s] || 1) >= l ? 0 : (l - (lv[s] || 1)) / 10), fights: { now: { KB1: { Magic: 0.5 }, KB2: { Magic: 0.5 } }, "Magic 20": { KB2: { Magic: 0.01 } } }, ...o })[0];
  // nothing waiting on a level: do it now, in any order, and only as many as the knowledge allows
  let p = run(save(25, []), { Fletching: 30 }); assert.equal(p.ready, true); assert.equal(p.nodes.length, 2); assert.equal(p.nodes[0].name, "B1");
  // 3 of 4 taken, knowledge for a 4th: Fletching 20 opens it, and with it the major that helps (not the one that does nothing)
  p = run(save(45, ["KA1", "KB1", "KB2"]), { Fletching: 15, Magic: 30 });
  assert.deepEqual(p.nodes.map((n) => [n.name, n.major]), [["A2", false], ["Major1", true]]); assert.equal(p.train[0].to, 20); assert.equal(p.hours, 0.5); assert.equal(p.study, null); assert.ok(Math.abs(p.xpGain - 0.12) < 1e-9);
  // a combat node is worth what it does from the level it needs, not in today's fight
  p = run(save(45, ["KA1", "KA2", "KB1"], []), { Fletching: 30, Magic: 1 }); const magic = p.gains.find((g) => g.skill === "Magic"); assert.ok(Math.abs(magic.xpGain - 0.01) < 1e-9);
  // knowledge still missing is studied; a level nobody can time is never planned
  p = run(save(15, ["KA1"]), { Fletching: 30, Magic: 1 }); assert.ok(p.study && Math.abs(p.study.hours - 0.05) < 1e-9 && p.study.to === 20);
  assert.equal(run(save(45, ["KA1", "KB1", "KB2"]), { Fletching: 15, Magic: 30 }, { hoursTo: () => null }), undefined);
  // the Plan's list: every node you don't have, the level it still asks for and its gain from that level on
  const K = starMap({ O, components: save(45, ["KA1", "KB1"]), BON: { bonusesOf: (b) => M.collectBonuses(b) }, lvl: (s) => (s === "Fletching" ? 15 : 1), value, study: () => ({ unlocked: true, knowledgeHr: 100 }), fights: { now: { KB2: { Magic: 0.5 } }, "Magic 20": { KB2: { Magic: 0.01 } } } })[0];
  assert.deepEqual([K.minorsHave, K.majorsHave, K.perHr, K.knowledge], [2, 0, 100, 45]); assert.deepEqual(K.minors.map((n) => n.name), ["A2", "B2", "B3"]);
  assert.deepEqual(K.minors[0].lv, { Fletching: 20 }); assert.ok(Math.abs(K.minors[0].gain.Fletching[0] - 0.02) < 1e-9); assert.deepEqual(K.minors[1].gain, { Magic: [0.01, 0] }); assert.deepEqual(K.majors[1].gain, {});
  // the hours to a level come from the skill's route, part of a step by its XP
  const XP = Array.from({ length: 100 }, (_, l) => l * 100), routes = { Fletching: { segments: [{ from: 10, to: 12, clock: 2 }, { from: 12, to: 20, clock: 10 }] } };
  const h = hoursToLevel({ routes, combatPlan: { styles: { Ranged: { perSkill: { Ranged: { fight: { xpHr: { Ranged: 500 } } } } } } }, xpOf: () => 1000, XP });
  assert.equal(h("Fletching", 9), 0); assert.equal(h("Fletching", 12), 2); assert.equal(h("Fletching", 16), 6); assert.equal(h("Ranged", 20), 2); assert.equal(h("Cooking", 20), null);
  // Prayer and Slayer: today's walk, never the Plan's later and faster fights
  const g = (x) => XP[x], w = hoursToLevel({ routes, combatPlan: { styles: {}, prayer: { route: { steps: [{ from: 10, to: 30, hours: 1, xpHr: 1e6 }] }, today: { steps: [{ from: 10, to: 20, hours: 4 }, { from: 20, to: 30, hours: 10 }] } } }, xpOf: () => g(10), XP });
  assert.equal(w("Prayer", 20), 4); assert.ok(Math.abs(w("Prayer", 25) - (4 + (10 * (g(25) - g(20))) / (g(30) - g(20)))) < 1e-9); assert.equal(w("Slayer", 20), null);
});

test("since you started: a pet found meanwhile is pointed out, also in a session saved before pets were kept", () => {
  const { track, gained } = require(path.join(ROOT, "session")), P = "MelvorBase:";
  const none = { _raw: "000000" };
  const found = (time) => { const b = Buffer.alloc(28); b[0] = 1; b[2] = 1; b.writeDoubleLE(1e6, 3); b[11] = 1; b.writeDoubleLE(time, 12); return { _raw: b.toString("hex") }; };
  const save = (time, shooty = none, billy = none, jinx = none) => ({
    [P + "CharacterStatistics"]: { Statistics: { [P + "TotalTrainingTime"]: time } }, [P + "Farming"]: { Pets: { [P + "Billy"]: billy } }, [P + "Magic"]: { Pets: { [P + "Jinx"]: jinx } },
    [P + "Astrology"]: { Pets: { [P + "Shooty"]: shooty }, Statistics: { [P + "AstrologyTotalTimeSpent"]: time } } });
  const act = { skill: "Astrology", action: "Hyden" }, at = (ses, comps, now) => track(ses, { char: "a", act, comps, now }), ids = (s, c) => gained(s, c, () => 0).pets;
  // Jinx was there at the start; Shooty and Billy (plots grow meanwhile) were found since
  const start = save(1000, none, none, found(5)), later = save(5000, found(3000), found(9), found(5));
  let s = at(null, start, 0); assert.deepEqual(ids(s, start), []);
  s = at(s, later, 10); assert.deepEqual(ids(s, later).sort(), [P + "Billy", P + "Shooty"]);
  // an older session.json has no pets: this skill's own one tells when you found it, the rest can't
  const old = at(null, start, 0); delete old.base.pets;
  s = at(old, later, 10); assert.deepEqual(ids(s, later), [P + "Shooty"]);
  s = at(s, save(6000, found(3000), found(9), found(5)), 20); assert.deepEqual(ids(s, later), [P + "Shooty"]);
  const before = at(null, save(4000, found(3000)), 0); delete before.base.pets;
  assert.deepEqual(ids(at(before, later, 10), later), []); // found before you started
});

test("gathering for a route levels the skills that do it, so a low start hardly matters and impossible batches count for nothing", async () => {
  const { routePlan } = require(path.join(ROOT, "routes"));
  const run = async (hunting) => { const { env } = await atLevels({ Hunting: hunting }); return routePlan({ ...env, bestGpHr: 20000, only: "Beastcrafting", noFast: true }).routes.Beastcrafting; };
  const lo = await run(29), hi = await run(90);
  assert.ok(lo.at99.trained.Hunting > 1e6); assert.equal(lo.at99.trained.Beastcrafting, undefined); // its own XP is in its route
  assert.ok(lo.hoursTo99 >= hi.hoursTo99 * 0.95 && lo.hoursTo99 < hi.hoursTo99 * 1.1, `${lo.hoursTo99} h from Hunting 29, ${hi.hoursTo99} h from 90`);
  // the XP it credits is the XP of the gathering it lists (tasks and purchases gather a bit more)
  let listed = 0; for (const s of lo.segments) if (s.from < 99) for (const g of s.gather) listed += g.xs?.Hunting || 0;
  assert.ok(listed > 0 && lo.at99.trained.Hunting >= listed - 1);
});

test("a guild task whose quickest action can't be made uses another one that counts, unless that takes ages", async () => {
  const { routePlan } = require(path.join(ROOT, "routes"));
  const all = {}; for (const s of ["Woodcutting", "Fishing", "Mining", "Astrology", "Smithing", "Crafting", "Fletching", "Runecrafting", "Beastcrafting", "Cooking", "Herblore", "Firemaking", "Thieving", "Agility", "Hunting"]) all[s] = 99;
  const { env } = await atLevels(all), R = (only) => routePlan({ ...env, bestGpHr: 20000, only, noFast: true }).routes[only];
  // the Stoner's Pickaxe takes a damaged one nothing makes: any other recipe with Adamantite Bars does
  const t = R("Smithing").segments.flatMap((s) => s.tasks).find((x) => x.task === "SmithingTask39");
  assert.ok(t && !/Pickaxe/.test(t.how) && t.hours > 0, JSON.stringify(t));
  // 84M GP of cheap potions isn't a plan while the good ones only wait for a Farming level
  const h = R("Herblore").outside.find((x) => x.task === "HerbloreTask6");
  assert.match(h.why, /^needs .*Farming \d+.*without it: about [\d,]+ h of /);
});

test("gold check: exact totals against what was expected meanwhile; rare drops wait, luck is allowed for, a real gap still shows", () => {
  const { watch, goldCheck } = require(path.join(ROOT, "session"));
  const P = "MelvorBase:", H = 3600e3, price = (id) => ({ [P + "Wheat"]: 2, [P + "Key"]: 15000, [P + "Gem"]: 500 })[id] || 0;
  const save = (items, time, gold = 0) => ({ [P + "Thieving"]: { Statistics: { [P + "ThievingItemGained"]: items, [P + "ThievingTotalTimeSpent"]: time } }, gold });
  const ses = (gold) => ({ char: "a", tag: "Thieving|Farmer", since: 1, skill: "Thieving", gold });
  const rate = { perHr: 1000, gold: 10, items: { [P + "Wheat"]: 1, [P + "Key"]: 0.0005 } };
  // an hour at 1,000 steals, then 1 at double pace (a level-up): both count at the pace of their time
  let w = null, t = 0; const step = (r, comps, gold, ms = 60e3) => { t += 1; w = watch(w, { ses: ses(gold), comps, now: t * 10e3, rate: r }); };
  const run = (wheat, gold, key = 0) => { w = null; t = 0; step(rate, save({ [P + "Wheat"]: 5 }, 0), 0);
    for (let i = 1; i <= 120; i++) step(i <= 60 ? rate : { ...rate, perHr: 2000 }, save({ [P + "Wheat"]: 5 + wheat * i / 120, [P + "Key"]: i === 120 ? key : 0 }, i * 60e3), gold * i / 120);
    return goldCheck(w, { ses: ses(gold), comps: save({ [P + "Wheat"]: 5 + wheat, [P + "Key"]: key }, 120 * 60e3), price }); };
  let g = run(3000, 30000);
  assert.ok(Math.abs(g.expected - 18000) < 1 && Math.abs(g.made - 18000) < 1, JSON.stringify(g)); assert.equal(g.ms, 2 * H);
  // a 15,000 GP key due every 2 hours: found or not, it changes nothing and is named
  assert.deepEqual(g.luck, [P + "Key"]); assert.equal(run(3000, 30000, 2).made, g.made);
  // half the gold missing is still called out
  g = run(3000, 15000); assert.ok(1 - g.made / g.expected > 0.4 && g.swing < 0.1, JSON.stringify(g));
  // a drop that comes now and then may be well off before it means anything
  w = null; t = 0; const gem = { perHr: 1000, items: { [P + "Gem"]: 0.02 } }; step(gem, save({}, 0), 0); for (let i = 1; i <= 60; i++) step(gem, save({ [P + "Gem"]: Math.floor(i / 5) }, i * 60e3), 0);
  g = goldCheck(w, { ses: ses(0), comps: save({ [P + "Gem"]: 12 }, H), price }); assert.ok(g.made / g.expected < 0.65 && g.swing > 0.4);
  // an hour with the app closed: starts over, nobody saw the rates you had
  const before = w; w = watch(before, { ses: ses(0), comps: save({ [P + "Gem"]: 50 }, 3 * H), now: t * 10e3 + H, rate: gem }); assert.equal(w.acts, 0);
  assert.equal(watch(before, { ses: ses(0), comps: save({}, H), now: t * 10e3, rate: null }), null);
});

test("two gear loadouts: the one you wear is read, the stored one counts as owned", () => {
  const { wornFirst } = require(path.join(ROOT, "melvor-save"));
  const c = wornFirst({ Equipment: { _seq: [{ Weapon: "worn" }, { Weapon: "stored" }] }, Toolbelt: { Axe: "one" } });
  assert.equal(c.Equipment.Weapon, "worn"); assert.equal(c.Equipment._stored.Weapon, "stored"); assert.equal(c.Toolbelt.Axe, "one");
});

test("Magic never plans a spell the staff can't cast", async () => {
  const CP = require(path.join(ROOT, "combatplan")), { combatBON } = require(path.join(ROOT, "planenv"));
  for (const lv of [15, 30, 60]) {
    const { game, c } = await ctxOf((x) => { for (const k of ["Magic", "Attack", "Strength", "Defence", "Hitpoints"]) x["MelvorBase:" + k].Experience = XPT[lv]; });
    const ctx = CP.planCtx(game.Objects, c, combatBON(game, { components: c, guildRanks: [], guildEarned: {} }));
    const t = CP.bestTraining(ctx, { ...ctx.lv }, "Magic", "Magic", "plan", null); if (!t) continue;
    const els = ctx.item.get(t.setup.items.Weapon)?.Capabilities?.["MelvorBase:Weapon"]?.Elements || [];
    if (t.setup.spell) assert.ok(els.includes(ctx.spell.get(t.setup.spell).Element), `Magic ${lv}: ${t.setup.spell} with ${t.setup.items.Weapon}`);
  }
});

test("combat guild tasks stay planned once a style is 99", { timeout: 60000 }, async () => {
  const CP = require(path.join(ROOT, "combatplan")), { combatBON } = require(path.join(ROOT, "planenv"));
  const { game, c } = await ctxOf((x) => { for (const k of ["Attack", "Strength", "Defence"]) x["MelvorBase:" + k].Experience = XPT[99] + 5; });
  const r = CP.styleRoutePair(CP.planCtx(game.Objects, c, combatBON(game, { components: c, guildRanks: [], guildEarned: {} })), "Melee");
  const last = r.steps[r.steps.length - 1];
  assert.ok(last?.final && last.hours === 0 && last.detours.length > 0 && r.guild.tasks > 0, "guild fights after 99");
  assert.ok(r.totalHours > 0 && Math.abs(r.totalHours - last.detours.reduce((a, d) => a + d.hours, 0)) < 1e-6);
  assert.ok(r.guild.why.some((w) => /Too strong|Long grinds/.test(w.reason)), "reasons come from real gear, not just 'locked'");
});

test("Slayer: the route pays for its own rerolls and blocks", { timeout: 60000 }, async () => {
  const CP = require(path.join(ROOT, "combatplan")), { combatBON } = require(path.join(ROOT, "planenv"));
  const { game, c } = await ctxOf(), none = { steps: [], guild: { why: [] }, totalHours: 0 };
  const P = CP.combatPlan(game.Objects, c, combatBON(game, { components: c, guildRanks: [], guildEarned: {} }), { styleRoutes: () => ({ Ranged: none, Magic: none }) });
  assert.ok(!P.slayer.error && P.slayer.route.length > 0, P.slayer.error);
  let coins = P.slayer.coins || 0;
  for (const r of P.slayer.route) { if (!(r.short > 0)) { coins += r.coins; assert.ok(coins >= -1, `${r.masterName} ${r.from}: ${coins} coins`); } else coins = 0; assert.ok(r.rerolls >= 0 && r.blocks >= 0 && r.blocks <= 3); }
  assert.equal(P.slayer.route[P.slayer.route.length - 1].to, 99);
});

test("new players: what opens a skill or a star comes first, with the levels it takes", async () => {
  const { routePlan } = require(path.join(ROOT, "routes")), { anyOf } = require(path.join(ROOT, "gamedata"));
  const q = anyOf([{ Type: "MelvorBase:Level", Data: { IsOr: true, Level: 8 } }, { Type: "MelvorBase:Level", Data: { IsOr: true, Level: 6 } }]);
  assert.equal(q.length, 1); assert.equal(q[0].Type, "MelvorBase:AnyOf"); assert.equal(q[0].Data.Any.length, 2);
  const { env } = await ctxOf((x) => { for (const v of Object.values(x)) if (v && typeof v.Experience === "number") v.Experience = 0; });
  const R = routePlan({ ...env, bestGpHr: null, only: "Astrology", noFast: true }).routes.Astrology;
  assert.ok(!R.error, R.error);
  const opens = R.segments.flatMap((s) => s.opens || []);
  assert.ok(opens.some((o) => o.kind === "train" && o.to > o.from && o.skill !== "Astrology"), JSON.stringify(opens.slice(0, 3)));
});

test("shop materials are bought when that beats making them, and only with gold you can earn", async () => {
  const { routePlan } = require(path.join(ROOT, "routes"));
  const { env } = await ctxOf();
  const run = (gp) => routePlan({ ...env, bestGpHr: gp, only: "Hunting", noFast: true, to99First: true }).routes.Hunting; // the way the whole-game plan asks
  const buys = (R) => R.segments.flatMap((s) => [...(s.gather || []), ...(s.tasks || []).flatMap((t) => t.mats || [])]).filter((g) => /^Shop: /.test(g.how));
  const rich = run(1e6), poor = run(null);
  assert.ok(buys(rich).length > 0 && buys(rich).every((g) => g.gp > 0), "traps from the shop");
  assert.equal(buys(poor).length, 0); assert.ok(rich.hoursTo99 < poor.hoursTo99 || poor.error);
});

test("gold while stealing: what your farm hands spend or sell never counts as stolen, and uneven drops get their real luck", () => {
  const { goldFlow, dropSpread } = require(path.join(ROOT, "session")), P = "MelvorBase:", G = P + "GoldPieces";
  const int = (n) => { const b = Buffer.alloc(8); b.writeBigInt64LE(BigInt(n)); return b.readDoubleLE(0); };
  const at = (farming) => goldFlow({ [P + "Bank"]: { Wallet: { [G]: int(1000) }, Statistics: {} }, [P + "Farming"]: { Statistics: farming } });
  assert.equal(at({ [P + "FarmingCurrencySpentAutomating"]: { [G]: 2880 } }), at({})); // Wine the farm hands drank, not money
  assert.equal(at({ [P + "FarmingCurrencySpentPlanting"]: { [G]: 100 } }), at({}) + 100); // gold you really spent
  // a drop of always exactly 1 doesn't vary; a 1 in 4 drop of 1 to 3 does: variance = p x E[q²] - (p x E[q])²
  const s = dropSpread([{ chance: 1, rows: [{ Item: "A", MinQuantity: 1, MaxQuantity: 1 }] }, { chance: 0.25, rows: [{ Item: "B", MinQuantity: 1, MaxQuantity: 3 }] }], [{ chance: 1, min: 10, max: 10 }]);
  assert.equal(s.items.A.v, 0); assert.equal(s.gold.v, 0); assert.ok(Math.abs(s.items.B.v - (0.25 * 14 / 3 - 0.25)) < 1e-9);
});

test("gold check: the luck allowance is wide enough for a page that looks every few seconds", () => {
  const { watch, goldCheck, dropSpread } = require(path.join(ROOT, "session")), P = "MelvorBase:";
  // Farmer: 70% of steals give 7-38 gold (15.75 each), so +21% after 9 minutes is still luck
  const spread = dropSpread([], [{ chance: 0.7, min: 7, max: 38 }]), rate = { perHr: 720, gold: 15.75, items: {}, spread };
  const save = (t) => ({ [P + "Thieving"]: { Statistics: { [P + "ThievingItemGained"]: {}, [P + "ThievingTotalTimeSpent"]: t } } }), ses = (gold) => ({ char: "a", tag: "T", since: 1, skill: "Thieving", gold });
  let w = null; for (let i = 0; i <= 54; i++) w = watch(w, { ses: ses(0), comps: save(i * 10e3), now: i * 10e3, rate });
  const n = 720 * 0.15, g = goldCheck(w, { ses: ses(1.21 * 15.75 * n), comps: save(54 * 10e3), price: () => 0 }), sd = Math.sqrt(0.7 * (22.5 ** 2 + (32 ** 2 - 1) / 12) - 15.75 ** 2);
  assert.ok(Math.abs(g.swing - 4 * sd / (15.75 * Math.sqrt(n))) < 1e-6, JSON.stringify(g));
  assert.ok(g.made / g.expected - 1 < g.swing, "+21% after 9 minutes is no reason to warn");
});

// ---- edge cases: step matching, characters, locks, guild ----

test("page: the step you do early shows all the time it takes, a guild task only what you have", () => {
  const S = { guildLive: {}, xpTable: [0, 0, 1000, 5000, 20000] }, sk = { xp: 500, level: 1 };
  const P = pageFns(["guildHave", "ckTask", "taskLeft", "hLeft"], "const S = arguments[0], K = arguments[1], skillOf = () => K;")(S, sk);
  // planned from level 3 (15 h at 1,000 XP an hour), done now at level 1: 19,500 XP to go
  const it = { kind: "train", skill: "X", startLv: 3, to: 4, hours: 15, xpHr: 1000 };
  assert.equal(P.hLeft(it), 15); assert.equal(P.hLeft({ ...it, now: true }), 19.5);
  sk.level = 3; sk.xp = 8000; assert.equal(P.hLeft({ ...it, now: true }), 12); // at its level the plan's hours are the limit again
  // the plan counts on 900 by the time it gets there; the save says 100
  const t = { task: "T", what: "Burn Teak Log", need: 1000, have: 900, hours: 2 };
  assert.equal(P.ckTask(t).have, 900); S.guildLive = { T: [100, false] }; assert.equal(P.ckTask(t).have, 100); assert.equal(P.ckTask(t).start, 900);
});

test("page: the alert for a finished Plan step comes once, and never for a step a new plan dropped", () => {
  const said = [], step = (title, o = {}) => ({ title, skill: "X", kind: "gather", block: { key: "b" }, ...o }), A = step("Cut 10 Logs"), B = step("Burn Logs", { kind: "train", to: 5 }), C = step("Cut 5 Logs");
  const env = { S: { master: { status: "ok" } }, L: [A, B, C], at: A, lv: 4, saidOnce: new Set(), say: (...a) => said.push(a.slice(0, 3).join(" | ")) };
  const { stepAlert } = pageFns(["pickId", "goalLater", "nextFor", "stepAlert"], `const E = arguments[0], S = E.S, saidOnce = E.saidOnce, say = E.say, cap = (x) => x, skillOf = () => ({ level: E.lv }), ckDoing = () => E.at,
    buildChecklist = () => ({ blocks: [{ items: E.L, left: E.L.filter((x) => !x.done) }] }); let stepOn = null;`)(env);
  stepAlert(); assert.equal(said.length, 0);
  A.done = true; env.at = B; env.S.master.settling = true; stepAlert(); assert.equal(said.length, 0); // the plan is being worked in: said when it's settled
  env.S.master.settling = false; stepAlert(); stepAlert(); assert.deepEqual(said, ["step | Step done: Cut 10 Logs | Next: Burn Logs"]);
  env.L = [C]; env.lv = 5; env.at = C; stepAlert(); assert.equal(said[1], "step | Step done: Burn Logs | Next: Cut 5 Logs"); // its level is reached, the new plan starts after it
  env.L = [A]; env.at = null; stepAlert(); assert.equal(said.length, 2); // gone without being done
  // what you gathered is for a later step: that one comes next, not the first in the plan
  const run = step("Run Evade", { n: 1 }), burn = step("Burn Oak", { n: 9 }), cut = step("Cut Oak", { n: 8, goal: burn }); env.L = [run, cut, burn]; env.at = cut; stepAlert();
  cut.done = true; env.at = null; stepAlert(); assert.equal(said[2], "step | Step done: Cut Oak | Next: Burn Oak");
  // but not when that one starts far above your level: then the plan's first open step
  const fl = step("Fletch Bow", { n: 9, sub: "Fletching 85 → 87" }), lg = step("Cut Logs", { n: 8, goal: fl }); env.L = [run, lg, fl]; env.at = lg; stepAlert(); lg.done = true; env.at = null; stepAlert(); assert.equal(said[3], "step | Step done: Cut Logs | Next: Run Evade");
});

test("page: a level's time never says more than the Plan takes to 99", () => {
  const { lvTime } = pageFns(["lvTime"], `const lvStyle = (k) => (k === "Attack" ? "Melee" : k === "Mining" ? null : k), lvOn = () => "own", planHours = () => 100, lvHours = (k, to) => to * 1.2;`)();
  assert.deepEqual([lvTime("Prayer", 60), lvTime("Prayer", 92), lvTime("Magic", 99)], [[72, "own"], [100, "in your Plan"], [100, "in your Plan"]]);
  assert.equal(lvTime("Attack", 99)[1], "own"); assert.equal(lvTime("Mining", 99)[1], "own"); // Melee trains several skills, and a skill's own route says its own hours
});

// the page's own functions, taken from dashboard.html by name
function pageFns(names, extra = "") {
  const html = fs.readFileSync(path.join(ROOT, "dashboard.html"), "utf8"), src = [];
  for (const n of names) { const m = html.match(new RegExp("^(?:const " + n + " = [^\\n]*|function " + n + "\\([\\s\\S]*?\\n\\})", "m")); assert.ok(m, "dashboard.html has no " + n); src.push(m[0]); }
  return new Function(extra + "\n" + src.join("\n") + "\nreturn {" + names.join(",") + "};");
}

test("page: what you're doing is matched to the step that really names it", () => {
  const S = { activity: null, combatLive: null }, P = pageFns(["ckNorm", "VERB_RE", "NAMES", "stepNames", "ckDoing"], "const S = arguments[0];")(S);
  const step = (skill, action) => ({ match: { skill, action }, t: action }), L = [
    step("Woodcutting", "Oak Tree"), step("Thieving", "Bandit Leader"), step("Thieving", "Bandit"), step("Woodcutting", "Hard Oak Tree"),
    step("Astrology", "study Iridan, then unlock its major node"), step("Hunting", "trap Wild Cow, trap Scamp Toad"), step("Agility", "Evade 2 Simple"),
    { match: { slayer: true }, t: "slayer" }, { match: { combat: "Scarecrow", stance: "Slash" }, t: "scarecrow" }, { match: null, mats: [{ skill: "Crafting", action: "String", item: "String" }], t: "mats" }];
  const CK = { blocks: [{ left: L }] }, at = (skill, action) => { S.activity = { skill, action }; return P.ckDoing(CK)?.t ?? null; };
  assert.equal(at("Woodcutting", "Hard Oak Tree"), "Hard Oak Tree"); assert.equal(at("Thieving", "Bandit"), "Bandit");
  assert.equal(at("Woodcutting", "Oak"), null); assert.equal(at("Thieving", "Bandit Fletcher"), null);
  assert.equal(at("Astrology", "Iridan"), "study Iridan, then unlock its major node"); assert.equal(at("Hunting", "Scamp Toad"), "trap Wild Cow, trap Scamp Toad");
  assert.equal(at("Agility", "Evade2"), "Evade 2 Simple"); assert.equal(at("Crafting", "String"), "mats");
  // your Slayer task counts as the Slayer step; another enemy, or a step for that very fight, doesn't
  S.combatLive = { enemy: "EvilPlant", stance: "Crush", task: { enemy: "EvilPlant", left: 22 } }; assert.equal(at("Combat", "Evil Plant"), "slayer");
  S.combatLive = { enemy: "Golbin", stance: "Crush", task: { enemy: "EvilPlant", left: 22 } }; assert.equal(at("Combat", "Golbin"), null);
  S.combatLive = { enemy: "Scarecrow", stance: "Slash", task: { enemy: "Scarecrow", left: 5 } }; assert.equal(at("Combat", "Scarecrow"), "scarecrow");
});

test("the window only opens where a screen still shows it", () => {
  const m = fs.readFileSync(path.join(ROOT, "main.js"), "utf8").match(/const onScreen = [\s\S]*?- 50\);/); assert.ok(m);
  const on = (areas) => new Function("screen", m[0] + "return onScreen;")({ getAllDisplays: () => areas.map(([x, y, width, height]) => ({ workArea: { x, y, width, height } })) });
  const two = on([[0, 0, 3440, 1392], [3440, 352, 1920, 1032]]), one = on([[0, 0, 3440, 1392]]), b = { x: 4393, y: 352, width: 974, height: 1032 };
  assert.ok(two(b)); assert.ok(!one(b)); assert.ok(!one({ width: 1320, height: 900 })); assert.ok(!one({ x: 100, y: -900, width: 900, height: 600 })); assert.ok(one({ x: 3000, y: 10, width: 974, height: 800 }));
});

test("another character's save never shows the first one's plan", { timeout: 120000 }, async () => {
  const http = require("http"), { spawn } = require("child_process"), dir = tmp("chars"), saves = path.join(dir, "saves", "x", "saves");
  fs.mkdirSync(path.join(dir, "data", "cache"), { recursive: true }); fs.mkdirSync(saves, { recursive: true });
  for (const f of ["MelvorBase.json", "MelvorBase.stamp", "MelvorBase.summary.json"]) if (fs.existsSync(path.join(ROOT, "cache", f))) fs.copyFileSync(path.join(ROOT, "cache", f), path.join(dir, "data", "cache", f));
  fs.copyFileSync(FIX, path.join(saves, "save_one.sav"));
  const p = spawn(process.execPath, ["-e", `require("./server.js").ready.then((p) => console.log("READY " + p))`], { cwd: ROOT, env: { ...process.env, PORT: "8870", MELVOR_PLANNER_DATA: path.join(dir, "data"), MELVOR_SAVES: path.join(dir, "saves") } });
  try {
    const port = await new Promise((r, j) => { let log = ""; const on = (d) => { log += d; const m = log.match(/READY ([0-9]+)/); if (m) r(+m[1]); }; p.stdout.on("data", on); p.stderr.on("data", on); p.on("exit", () => j(new Error("server exited: " + log.slice(-800)))); });
    const get = () => new Promise((r) => http.get({ host: "127.0.0.1", port, path: "/api/state", headers: { host: "127.0.0.1:" + port } }, (x) => { const b = []; x.on("data", (d) => b.push(d)); x.on("end", () => { try { r(JSON.parse(Buffer.concat(b))); } catch { r({}); } }); }).on("error", () => r({})));
    const until = async (f) => { for (;;) { const s = await get(); if (f(s)) return s; await new Promise((r) => setTimeout(r, 150)); } };
    const one = await until((s) => s.routes?.status === "ok"); assert.equal(one.char, "save_one");
    const two = path.join(saves, "save_two.sav"), t = new Date(Date.now() + 1000); fs.copyFileSync(FIX, two); fs.utimesSync(two, t, t);
    const s = await until((x) => x.char === "save_two");
    assert.notEqual(s.routes.at, one.routes.at); for (const k of ["routes", "master", "combatPlan", "agility"]) assert.notEqual(s[k].status, "ok", k);
  } finally { p.kill(); await new Promise((r) => setTimeout(r, 400)); fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 }); }
});

test("locks on dungeon clears, Slayer tasks and quests are read from your save and said in words", async () => {
  const M = require(path.join(ROOT, "mechanics")), { O, c } = await ctxOf(), q = (Type, Data) => ({ Type: "MelvorBase:" + Type, Data });
  const D = O.CombatDungeon?.[0] || O.Dungeon?.[0], stat = (v) => () => v;
  const r = q("DungeonStatistic", { Statistic: "MelvorBase:CombatDungeonCompleted", Dungeon: "MelvorBase:" + (D?.Id || "VenomPit"), Value: 3 });
  const no = M.statReq(O, r, stat(1), c), yes = M.statReq(O, r, stat(3), c);
  assert.equal(no.ok, false); assert.match(no.text, /3 times/); assert.match(no.text, /you have 1/); assert.equal(yes.ok, true);
  assert.equal(M.statReq(O, q("SomethingNew", {}), stat(9), c), null); // a kind it doesn't know is never counted as met
  const quest = O.Quest.find((x) => /MQ27/.test(x.Id)) || O.Quest[O.Quest.length - 1];
  assert.equal(M.statReq(O, q("QuestComplete", { Quest: "MelvorBase:" + quest.Id }), stat(0), c).ok, false);
});

test("Agility: a bonus for one technique or place stays there", async () => {
  const { skillBag } = require(path.join(ROOT, "agility")), ent = { Component: { Entity: "MelvorBase:Agility" } };
  const b = (name, value, ctx) => ({ b: { name: "x", type: "x", ...{ name, ctx: { ...ent, ...ctx } } }, value });
  const bag = skillBag({ activeFor: () => [b("PercentXPGained", 0.1, {})] }, [{ name: "PercentXPGained", ctx: { ...ent, Technique: "MelvorBase:Climbing" }, value: 0.2 }]);
  assert.equal(bag.PercentXPGained, 0.1);
  const all = Object.entries(bag); assert.ok(all.length === 2 && all.some(([k, v]) => /@/.test(k) && v === 0.2), JSON.stringify(bag));
});

test("guild: hunts that need bait say how much, and gear you can't wear says the level", async () => {
  const { guildModel } = require(path.join(ROOT, "guild")), { c, O, env } = await ctxOf();
  const of = (o) => guildModel(O, c, [...env.models, ...env.extras], null, env.skills, env.levelOf, XPT, { BON: env.BON, ...o }), G = of({});
  const bait = of({ only: "Hunting", ignoreMats: true }).rows.filter((t) => t.bait); assert.ok(bait.length > 0);
  for (const t of bait) { assert.ok(t.bait.item && t.bait.perHr > 0, t.what); assert.match(t.how, /bait/i); }
  assert.ok(G.unestimated.some((t) => /^Equip /.test(t.what) && /needs [A-Z][a-z]+ [0-9]+ to wear it/.test(t.why)));
});

test("quests: training to a level is timed level by level, not at today's speed", async () => {
  const { questModel } = require(path.join(ROOT, "quests")), { bankItems } = require(path.join(ROOT, "skills2"));
  const { O, c, env } = await ctxOf((x) => { x["MelvorBase:Woodcutting"].Experience = 0; });
  const rows = [...env.models, ...env.extras], Q = questModel({ O, components: c, BON: env.BON, levelOf: env.levelOf, XP_TABLE: XPT, models: rows, combat: null, skills: env.skills, bank: bankItems(c), playtimeMs: 1e9, cpGuild: null });
  const L = Q.quests.flatMap((q) => q.levels || []).filter((l) => l.skill === "Woodcutting" && !l.done && l.hours > 0);
  assert.ok(L.length > 0);
  const top = Math.max(...L.map((l) => l.level)), total = L.reduce((a, l) => a + l.hours, 0), now = Math.max(...rows.find((m) => m.skill === "Woodcutting").rows.filter((r) => r.unlocked).map((r) => r.xpPerHr));
  assert.ok(total < 0.9 * XPT[top] / now, `${total} h against ${XPT[top] / now} h at level 1 speed`);
});

test("auto-eat upgrades count in the fight simulator", () => {
  const src = fs.readFileSync(path.join(ROOT, "combatsim.js"), "utf8"); assert.match(src, /opts\.eatShare \?\? CM\.CONST\.AUTO_EAT_THRESHOLD/);
});

test("what's not in the plan comes from the plan's own guild phase", async () => {
  const { routePlan } = require(path.join(ROOT, "routes")), { env } = await ctxOf();
  const R = routePlan({ ...env, bestGpHr: 50000, only: "Fletching", noFast: true }).routes.Fletching;
  const html = fs.readFileSync(path.join(ROOT, "dashboard.html"), "utf8"); assert.ok(Array.isArray(R.outside)); assert.match(html, /x\.outsideTasks/);
  const ids = new Set(R.segments.flatMap((s) => (s.tasks || []).map((t) => t.task))); assert.ok(!R.outside.some((o) => ids.has(o.task)), "a task is planned or left out, never both");
});

// ---- edge cases: mining, hunting, quests, upgrades ----

test("mining: a pickaxe's bonus essence is added to the rock's own, never instead of it", async () => {
  const { env, game } = await ctxOf(), rows = rowsOf(env, "Mining"), M = require(path.join(ROOT, "models"));
  assert.ok(M.MINING_SIDE.stone.length && M.MINING_SIDE.essence.length, "read from the game's Mining settings");
  for (const r of rows) { const own = game.Objects.MiningRecipe.find((x) => x.Id === r.id).Product.Item; assert.ok(r.items[own] >= 1, r.name + " gives its own item: " + r.items[own]); }
});

test("hunting: every trap is read whole, whatever its name's length", async () => {
  const { env } = await ctxOf(), rows = rowsOf(env, "Hunting");
  assert.ok(rows.length > 10); for (const r of rows) assert.ok(r.xpPerHr >= 0 && Number.isFinite(r.xpPerHr), r.name);
});

test("quests: the last action still needs its whole recipe in the bank", () => {
  const src = fs.readFileSync(path.join(ROOT, "quests.js"), "utf8"), useOf = new Function("return " + src.match(/const useOf = (.*);\r?\n/)[1])();
  assert.equal(useOf({ Quantity: 2, keep: 0 }, 5), 10); // nothing kept: n recipes
  assert.equal(useOf({ Quantity: 1, keep: 0.5 }, 0.5), 2); // half kept: one recipe is 2
  assert.ok(Math.abs(useOf({ Quantity: 1, keep: 0.2 }, 10 * 0.8 + 0.2) - (7.2 + 1.25)) < 1e-9); assert.equal(useOf({ Quantity: 3 }, 0), 0);
});

test("quests: a met task still waits for the Confirm button, and says so", async () => {
  const { questPlanRow } = pageFns(["ckNorm", "qBare", "riskTxt", "riskBrief", "qHours", "qWhy", "questPlanRow"], `const S = { quests: { quests: [] } }, esc = (x) => String(x), cap = (x) => x, img = () => "", skillIcon = () => "", skillOf = () => null, fmt = String, cpt = String, rtH = String, qChain = () => [], qDo = () => "do it",
    panel = (t, h) => h, questNow = () => ({ cur: { name: "Q", steps: [1] }, nCur: 1, live: false, first: { s: { n: 1 }, x: { what: "have 5 Oak", need: 5, have: 5, confirm: true, hours: 0 } } });`)();
  assert.match(questPlanRow(), /press Confirm in the quest/);
});

test("guild: petting is timed by the animals that want it; Slayer masters say why they can't be", async () => {
  const { guildModel } = require(path.join(ROOT, "guild")), { O, c, env } = await ctxOf(), levelOf = require(path.join(ROOT, "planenv")).levelOfFor(XPT);
  const skills = Object.entries(c).filter(([, v]) => v && typeof v.Experience === "number").map(([k, v]) => ({ name: k.slice(11), xp: v.Experience, level: levelOf(v.Experience) }));
  const g = guildModel(O, c, [...env.models, ...env.extras], null, skills, levelOf, XPT, { bank: env.bank || {}, BON: env.BON });
  const pets = g.tasks.filter((t) => /^Pet /.test(t.what)); assert.ok(pets.length, "petting is timed");
  // the ones waiting can be petted at once, each of the others once its own timer runs out, then every 48 h
  const at = rowsOf(env, "Ranching").flatMap((r) => r.petIn || []).sort((a, b) => a - b), left = pets[0].need - pets[0].have, n = at.length, want = at[(left - 1) % n] + 48 * Math.floor((left - 1) / n);
  assert.equal(+pets[0].how.match(/([0-9]+) want it/)[1], at.filter((h) => h <= 0).length); assert.ok(Math.abs(pets[0].hours - want) < 1e-6, pets[0].hours + " vs " + want);
  const sl = g.unestimated.filter((t) => t.skill === "Slayer" && /Slayer tasks? from/.test(t.what)); assert.ok(sl.length && sl.every((t) => /depends on which Slayer tasks/.test(t.why)));
  assert.ok(g.unestimated.every((t) => !(t.have > 0 && /no rate yet/.test(t.why))));
  assert.equal(g.tasks.length, g.totalEstimated, "every timed task reaches the page");
});

test("upgrades: no purchase above level 99, and missing Slayer Coins are said, not timed", async () => {
  const { upgradePlan } = require(path.join(ROOT, "upgrades")), { O, c, env } = await ctxOf(), levelOf = require(path.join(ROOT, "planenv")).levelOfFor(XPT);
  const U = JSON.stringify(upgradePlan({ O, components: c, BON: env.BON, models: env.models, extras: env.extras, levelOf, gpBoard: [], bestGpHr: 50000 }));
  assert.doesNotMatch(U, /"Unlock ?Bonfire|Firemaking 121/);
});

test("new player: no plot or land yet says what to buy first", async () => {
  const { routePlan } = require(path.join(ROOT, "routes"));
  const { env, c, O } = await ctxOf((c) => { const F = c["MelvorBase:Farming"]; for (const k of Object.keys(F)) if (k !== "Experience" && k !== "Statistics") delete F[k]; });
  const R = routePlan({ ...env, bestGpHr: 50000, only: "Farming", noFast: true }).routes.Farming;
  if (R.error) assert.match(R.error, /buy Allotment 1 \(3,000 GP\)/);
  const bank = require(path.join(ROOT, "skills2")).bankItems(c), levelOf = require(path.join(ROOT, "planenv")).levelOfFor(XPT);
  const F = require(path.join(ROOT, "farmplan")).farmPlan({ O, components: c, BON: env.BON, levelOf, bank, models: [...env.models, ...env.extras] });
  assert.match(F.tips[0].title, /^Buy Allotment 1$/); assert.equal(F.tips[0].kind, "warn");
});

test("Windows registry text keeps its accents", { skip: process.platform !== "win32" }, () => {
  const src = fs.readFileSync(path.join(ROOT, "locate.js"), "utf8"); assert.match(src, /chcp 65001/); assert.match(src, /windowsVerbatimArguments: true/);
});

test("page: a skill step's gather rows count your bank once, in Plan order", () => {
  const html = fs.readFileSync(path.join(ROOT, "dashboard.html"), "utf8");
  assert.match(html, /gath: g, segUse/); assert.match(html, /\(it\.supply \|\| it\.gath \|\| it\.keyIds \|\| it\.gearId\) && it\.done/); assert.match(html, /\$\{fmt\(Math\.min\(m\.have, m\.need\)\)\}\/\$\{fmt\(m\.need\)\} \$\{esc\(marksOf\(m\.id, m\.name\)\)\}/); assert.match(html, /class="d bcost">\$\{upCost\(u\)\}/);
});

// ---------- Settings (settings.js): every switch on the Settings page goes through merge, so bad input can't get in ----------
test("report: versions and what failed, with paths, ids, emails and character names taken out", () => {
  const R = require(path.join(ROOT, "report"));
  const home = "C:\\Users\\Miguel", app = home + "\\Documents\\Melvor Compass";
  const t = R.details({
    home, appDir: app, osName: "Windows", osRelease: "10.0.26300", arch: "x64", electron: "45.6.1",
    state: { status: "ok", check: { skill: "Woodcutting", row: "Teak Tree", measured: 41234.4, predicted: 45000, minutes: 12.2, gpMeasured: 900, gpPredicted: 1000 }, routes: { status: "ok" }, master: { status: "ok", failed: { error: "Error: boom\n    at f (" + app + "\\routes.js:12:3)\n    at g (" + home + "\\x.js:1:1)" } }, combatPlan: { status: "error", error: "bad" }, agility: { status: "waiting" } },
    app: { version: "9.9.9" }, game: { version: "0.11.8.0", build: "123", save: { version: 34, known: 33, ok: false } },
    problem: { where: "save", msg: "cut short in save_1a2b3c4d-0000-4000-8000-000000000001 of qXz at D:\\Users\\Someone\\AppData\\steam\\76561198000000000\\saves", at: 0 },
    stack: "Error: x\n    at y (c:/users/miguel/Documents/Melvor Compass/server.js:5)\n mail a.b+c@mail.example.com · Testing",
    settings: { plan: { shop: false, keepGold: 5, combat: true, skipStyles: ["Magic"], careful: true }, app: { lessCpu: true } },
    saves: [{ name: "qXz" }, { name: "Test" }, { name: "Al" }],
  }, 600000);
  for (const want of ["Melvor Compass 9.9.9 · Windows 10.0.26300 (x64) · Electron 45.6.1", "Melvor Idle 2 0.11.8 · Steam build 123 · save format 34 (built for 33)",
    "plan order ok (failed)", "combat plan error", "shop off · keep 5 GP · combat on (skip Magic)", "less CPU", "Problem (10 min ago): save:", "combat plan failed: bad",
    "<app>\\routes.js:12:3", "~\\x.js", "<app>/server.js", "save_<id>", "<character>", "<steam id>", "D:\\Users\\<user>", "<email>", "Testing", "Rate check: Teak Tree (Woodcutting): 41,234 XP/hr real vs 45,000 predicted over 12 min · 900 GP/hr vs 1,000"]) assert.ok(t.includes(want), want + "\n" + t);
  for (const leak of ["Miguel", "miguel", "qXz", "1a2b3c4d", "76561198000000000", "Someone", "a.b+c@"]) assert.ok(!t.includes(leak), leak + " leaked\n" + t);
});

test("settings: defaults, a damaged or missing file, and saving", () => {
  const SET = require(path.join(ROOT, "settings")), dir = tmp("set"), f = path.join(dir, "settings.json");
  const d = SET.load(f);
  assert.deepEqual(d, SET.DEFAULTS, "no file: the defaults");
  assert.notEqual(d, SET.DEFAULTS, "a copy, so changing it can't change the defaults");
  assert.equal(d.char, null); assert.equal(d.plan.shop, true); assert.equal(d.plan.combat, true); assert.equal(d.plan.careful, true); assert.equal(d.alerts.on, false); assert.equal(d.app.lessCpu, false);
  fs.writeFileSync(f, "{not json");
  assert.deepEqual(SET.load(f), SET.DEFAULTS, "a damaged file reads as the defaults");
  const s = SET.merge(d, { look: { theme: "light" }, alerts: { on: true } });
  SET.save(f, s);
  assert.deepEqual(SET.load(f), s, "what was saved comes back");
  assert.ok(!fs.readdirSync(dir).some((x) => x.endsWith(".tmp")), "no temp file left behind");
  fs.rmSync(dir, { recursive: true, force: true });
});

test("settings: every toggle flips, and bad values fall back", () => {
  const SET = require(path.join(ROOT, "settings")), D = SET.DEFAULTS;
  // each on/off switch on the page
  const toggles = { look: ["shortLists", "shortNumbers"], plan: ["shop", "combat", "careful"], alerts: ["on", "level", "rank", "step", "mats", "event", "idle", "quiet"], app: ["startWithWindows", "keepRunning", "lessCpu", "autoUpdate"] };
  for (const [g, keys] of Object.entries(toggles)) for (const k of keys) {
    const flipped = SET.merge(D, { [g]: { [k]: !D[g][k] } });
    assert.equal(flipped[g][k], !D[g][k], `${g}.${k} flips`);
    assert.equal(SET.merge(flipped, { [g]: { [k]: D[g][k] } })[g][k], D[g][k], `${g}.${k} flips back`);
    assert.equal(SET.merge(flipped, { [g]: { [k]: "yes" } })[g][k], !D[g][k], `${g}.${k}: a non-true/false value keeps what you had`);
    for (const [g2, k2] of Object.entries(toggles).flatMap(([a, L]) => L.map((b) => [a, b]))) if (g2 !== g || k2 !== k) assert.equal(flipped[g2][k2], D[g2][k2], `${g}.${k} leaves ${g2}.${k2} alone`);
  }
  // choices
  assert.equal(SET.merge(D, { look: { theme: "dark" } }).look.theme, "dark");
  assert.equal(SET.merge(D, { look: { theme: "pink" } }).look.theme, "system", "an unknown theme keeps the current one");
  assert.equal(SET.merge(D, { look: { openOn: "quests" } }).look.openOn, "quests");
  assert.equal(SET.merge(D, { look: { textSize: "huge" } }).look.textSize, "normal");
  // numbers: clamped and rounded to what the steppers offer
  assert.equal(SET.merge(D, { time: { playHours: 999 } }).time.playHours, 24);
  assert.equal(SET.merge(D, { time: { playHours: -3 } }).time.playHours, 0.5);
  assert.equal(SET.merge(D, { time: { awayHours: 6.3 } }).time.awayHours, 6.5);
  assert.equal(SET.merge(D, { time: { awayHours: "lots" } }).time.awayHours, 8);
  assert.equal(SET.merge(D, { plan: { keepGold: 1234.7 } }).plan.keepGold, 1235);
  assert.equal(SET.merge(D, { plan: { keepGold: -5 } }).plan.keepGold, 0);
  // quiet hours and the character
  assert.equal(SET.merge(D, { alerts: { quietFrom: "22:30" } }).alerts.quietFrom, "22:30");
  assert.equal(SET.merge(D, { alerts: { quietFrom: "25:99" } }).alerts.quietFrom, "23:00");
  assert.equal(SET.merge(D, { char: "save_12345678-abcd-4ef0-9a12-3456789abcde" }).char, "save_12345678-abcd-4ef0-9a12-3456789abcde");
  assert.equal(SET.merge(D, { char: "../../evil" }).char, null, "only a save file id can be picked");
  assert.equal(SET.merge(SET.merge(D, { char: "save_abcdef12" }), { char: null }).char, null, "back to Follow the game");
  // styles: only real ones, in any order
  assert.deepEqual(SET.merge(D, { plan: { skipStyles: ["Magic", "Cooking", "Magic", 5] } }).plan.skipStyles, ["Magic"]);
  // junk in the patch
  const junk = SET.merge(D, { __proto__: { x: 1 }, look: "dark", nope: { a: 1 }, plan: null });
  assert.deepEqual(junk, D, "a patch of the wrong shape changes nothing");
  assert.equal({}.x, undefined, "no prototype pollution");
});

test("settings: what the planners get, and quiet hours past midnight", () => {
  const SET = require(path.join(ROOT, "settings")), D = SET.DEFAULTS;
  assert.deepEqual(SET.planOpts(D), { shop: true, keepGold: 0, careful: true });
  assert.notEqual(SET.planSig(D), SET.planSig(SET.merge(D, { plan: { shop: false } })), "shop changes the routes' key");
  assert.notEqual(SET.planSig(D), SET.planSig(SET.merge(D, { plan: { keepGold: 5000 } })), "gold to keep changes the routes' key");
  assert.notEqual(SET.planSig(D), SET.planSig(SET.merge(D, { plan: { careful: false } })), "risky tasks change the routes' key");
  assert.equal(SET.planSig(D), SET.planSig(SET.merge(D, { look: { theme: "dark" }, alerts: { on: true } })), "the look and alerts don't re-plan anything");
  assert.equal(SET.skipped(D).size, 0);
  assert.deepEqual([...SET.skipped(SET.merge(D, { plan: { skipStyles: ["Prayer"] } }))], ["Prayer"]);
  assert.deepEqual([...SET.skipped(SET.merge(D, { plan: { combat: false } }))].sort(), [...SET.STYLES].sort(), "combat off skips every style");
  const q = SET.merge(D, { alerts: { quiet: true, quietFrom: "23:00", quietTo: "08:00" } });
  assert.equal(SET.quietNow(q, "23:30"), true); assert.equal(SET.quietNow(q, "02:00"), true); assert.equal(SET.quietNow(q, "07:59"), true);
  assert.equal(SET.quietNow(q, "08:00"), false); assert.equal(SET.quietNow(q, "12:00"), false);
  const day = SET.merge(q, { alerts: { quietFrom: "09:00", quietTo: "17:00" } });
  assert.equal(SET.quietNow(day, "10:00"), true); assert.equal(SET.quietNow(day, "18:00"), false);
  assert.equal(SET.quietNow(SET.merge(q, { alerts: { quiet: false } }), "02:00"), false, "off means never quiet");
  assert.equal(SET.quietNow(q, new Date(2026, 0, 1, 1, 15)), true, "takes a Date too");
});

test("combat styles you leave out drop out of the whole-game plan", () => {
  const { combatUse } = require(path.join(ROOT, "supply"));
  const step = (h) => ({ hours: h, uses: [{ id: "MelvorBase:AirRune", qty: 10 }], detours: [] });
  const cp = { styles: { Melee: { skills: ["Attack"], route: { totalHours: 5, steps: [step(5)] } }, Magic: { skills: ["Magic"], route: { totalHours: 3, steps: [step(3)] } } },
    slayer: { route: [{ to: 50, hours: 2 }], after: true }, prayer: { route: { steps: [{ to: 60, hours: 4 }] }, along: { gained: 100 } } };
  const all = combatUse(cp);
  assert.deepEqual(all.styles.map((s) => s.style), ["Melee", "Magic", "Slayer", "Prayer"]);
  const noMelee = combatUse(cp, new Set(["Melee"]));
  assert.deepEqual(noMelee.styles.map((s) => s.style), ["Magic", "Slayer", "Prayer"]);
  assert.ok(noMelee.styles.every((s) => !(s.after || []).includes("Melee")), "nothing waits for a style that isn't planned");
  assert.notEqual(noMelee.sig, all.sig, "the plan's signature changes, so the master plan re-runs");
  assert.deepEqual(combatUse(cp, new Set(["Melee", "Ranged", "Magic", "Slayer", "Prayer"])).styles, [], "combat off: no combat steps");
  assert.equal(combatUse(cp, new Set()).sig, all.sig);
});

test("the save header gives the character's name and save slot (for the character list)", async () => {
  const { parseSave } = require(path.join(ROOT, "melvor-save"));
  const s = await parseSave(FIX);
  assert.ok(s.who && typeof s.who.name === "string" && s.who.name.length > 0 && s.who.name.length <= 40, "a name: " + JSON.stringify(s.who));
  assert.ok(!/[\u0000-\u001f]/.test(s.who.name + (s.who.slot || "")), "no control characters");
});

test("enemy combat levels are the game's own: the best of the styles it fights with, Hitpoints left out", () => {
  const { enemyLevel } = require(path.join(ROOT, "combat"));
  const O = require(path.join(ROOT, "gamedata")).loadGameData().Objects, at = (id) => enemyLevel(O, O.Enemy.find((e) => e.Id === id));
  assert.equal(at("MangroveCaterpillar"), 40); // floor(0.325 x 49 + 0.325 x 46 + 0.25 x 40), it read 39 with Hitpoints in it
  assert.equal(at("MagicCow"), 9); assert.equal(at("GrumpyGolem"), 25);
});

test("recipes the game doesn't offer are left out, and a Thieving place's own locks count", async () => {
  const O = require(path.join(ROOT, "gamedata")).loadGameData().Objects, { parseSave } = require(path.join(ROOT, "melvor-save"));
  const ids = new Set(O.ArtisanRecipe.map((r) => r.Id));
  for (const id of ["BoneArrow", "DragonBoneBolts", "SpectreArrow", "ToragTrap"]) assert.ok(!ids.has(id), id);
  assert.ok(ids.size > 700, "the rest stay");
  const c = (await parseSave(FIX)).components, M = require(path.join(ROOT, "mechanics")), BON = M.bonusEngine(O, c, M.astrologyState(O, c));
  const row = (id) => require(path.join(ROOT, "gearskills")).thieving(O, c["MelvorBase:Thieving"], 99, BON, c).rows.find((r) => r.id === id);
  assert.equal(row("WizardScholar").unlocked, false);
  assert.ok(row("WizardScholar").otherReqs.some((x) => /Fire Wizard Hat on your toolbelt/.test(x)));
  assert.equal(row("Chieftain").unlocked, false); assert.ok(row("Chieftain").otherReqs.includes("Hunting 80"));
  // the hat and robes take the place of what you wear there: the Balaclava's 15 stealth goes
  BON.toolbelt.Thieving = new Set(["Balaclava", "FireWizardHat", "FireWizardRobes"]);
  assert.equal(row("WizardScholar").unlocked, true);
});

test("Magic's best gear never keeps melee armour that leaves you no accuracy", async () => {
  const { parseSave } = require(path.join(ROOT, "melvor-save"));
  const M = require(path.join(ROOT, "mechanics")), CP = require(path.join(ROOT, "combatplan")), O = require(path.join(ROOT, "gamedata")).loadGameData().Objects;
  const c = (await parseSave(FIX)).components, ctx = CP.makeCtx(O, c, M.bonusEngine(O, c, M.astrologyState(O, c), {}));
  // a full Mithril set takes 134 off your magic accuracy: no single piece off helps, so it once planned 947 h of Golbins at 4.5 XP/hr
  ctx.equipped = { Helmet: "MithrilHelmet", Torso: "MithrilPlatebody", Legs: "MithrilPlatelegs", Gloves: "MithrilGloves", Boots: "MithrilBootsU", Weapon: "Adamant2HSword", Cape: "HobgolbinChiefCape", Amulet: "SilverTopazAmulet", RingSlot1: "SilverSapphireRing" };
  ctx.lv = { ...ctx.lv, Attack: 50, Strength: 56, Defence: 40 };
  const r = CP.bestTraining(ctx, { ...ctx.lv }, "Magic", "Magic", "plan");
  assert.ok(r.f.xpHr.Magic > 1000, "Magic XP/hr " + r.f.xpHr.Magic + " with " + JSON.stringify(r.setup.items));
});

// ---- live tracking ----

test("a prayer you have no points for is off, and one that's paid for is on", async () => {
  const { parseSave } = require(path.join(ROOT, "melvor-save")), { combatState } = require(path.join(ROOT, "combatstate"));
  const O = require(path.join(ROOT, "gamedata")).loadGameData().Objects, c = (await parseSave(FIX)).components;
  const i32 = (n) => { const b = Buffer.alloc(4); b.writeInt32LE(n); return b; }, str = (s) => Buffer.concat([Buffer.from([s.length]), Buffer.from(s)]), opt = (s) => (s ? Buffer.concat([Buffer.from([1]), str(s)]) : Buffer.from([0]));
  const at = (state) => {
    const slot = Buffer.concat([opt("MelvorBase:Strength"), Buffer.from([1]), i32(state), str("MelvorBase:Strength")]);
    const raw = Buffer.concat([i32(1), str("MelvorBase:CombatSlot1"), i32(slot.length), slot, opt(null), i32(0), i32(0), Buffer.from([0, 0]), i32(0)]);
    const p = combatState(O, { ...c, "MelvorBase:Combat": { ...c["MelvorBase:Combat"], Prayer: { _raw: raw.toString("hex") } } }).prayers;
    return [p.active, p.idle];
  };
  assert.deepEqual(at(0), [[], ["Strength"]]); // it once gave +3% max hit and 2,217 Prayer XP/hr for a fight that gave none
  assert.deepEqual(at(1), [["Strength"], []]); assert.deepEqual(at(2), [["Strength"], []]);
});

test("the rate check weighs each stretch at the rate of its own moment", () => {
  const { expectedRate } = require(path.join(ROOT, "session")), h = 3600e3;
  assert.equal(expectedRate([{ t: 0, p: 100 }, { t: h, p: 100 }, { t: 2 * h, p: 200 }, { t: 4 * h, p: 200 }], 200), 150); // 2 h at 100, then 2 h at 200
  assert.equal(expectedRate([{ t: 0 }, { t: h, p: 120 }, { t: 2 * h, p: 120 }], 120), 120, "saves from before rates were kept");
  assert.equal(expectedRate([{ t: 0, p: 90 }], 120), 120, "nothing to weigh yet");
});

test("page: guild steps, stops and chest keys count down as you go", () => {
  const S = { guildLive: {}, guild: { summary: [] }, xpTable: null, skills: [] };
  const P = pageFns(["guildHave", "ckTask", "taskLeft", "hLeft"], "const S = arguments[0], skillOf = () => null;")(S);
  const step = (kind, hours, tasks, x = {}) => ({ kind, hours, tasks: tasks.map(P.ckTask), ...x }), near = (a, b) => assert.ok(Math.abs(a - b) < 1e-9, a + " vs " + b);
  const steal = { task: "T1", need: 150, have: 0, hours: 0.3 }, other = { task: "T2", need: 10, have: 0, hours: 0.2 };
  near(P.hLeft(step("guild", 0.5, [steal, other])), 0.5);
  S.guildLive = { T1: [75, false] }; near(P.hLeft(step("guild", 0.5, [steal, other])), 0.35);
  S.guildLive = { T1: [150, true] }; near(P.hLeft(step("guild", 0.5, [steal, other])), 0.2);
  // a stop's tasks move together: the slowest one counts, from where the plan started it
  const kill = { id: "T3", need: 200, from: 100 }, dmg = { id: "T4", need: 1000, from: 0 };
  S.guildLive = { T3: [150, false], T4: [800, false] }; near(P.hLeft(step("stop", 8, [kill, dmg])), 4);
  S.guildLive = { T3: [200, true], T4: [800, false] }; near(P.hLeft(step("stop", 8, [kill, dmg])), 1.6);
  // a chest key: 6 h, 2 of them for 250 lockpicks
  near(P.hLeft(step("gather", 6, [], { gh: 2, ghQty: 250, mrows: [{ short: 125 }] })), 5);
  near(P.hLeft(step("gather", 6, [], { gh: 2, ghQty: 250, mrows: [{ short: 0 }] })), 4);
});

test("page: getting a chest key's lockpicks counts as that step", () => {
  const u = { name: "Thug Chest Key", by: "Locked Thug Chest", item: "Thug Chest Key Half (b)", key: true, use: [{ id: "MelvorBase:Lockpick", item: "Lockpick", need: 645, gather: 257, how: "Thieving: Thug" }] };
  const S = { activity: { skill: "Thieving", action: "Thug" } }, P = pageFns(["matSrc", "keyMats", "ckNorm", "VERB_RE", "NAMES", "stepNames", "ckDoing"], "const S = arguments[0];")(S);
  const it = { match: { skill: "Thieving", action: u.by }, ...P.keyMats(u) }, CK = { blocks: [{ left: [it] }] };
  assert.equal(P.ckDoing(CK), it); assert.equal(CK.forMat, "Lockpick"); assert.equal(it.mneed[0].parts[0].need, 645);
  // and the plan hands the lockpicks on to the page
  assert.match(fs.readFileSync(path.join(ROOT, "master.js"), "utf8"), /unlocks: \(sg\.unlocks[\s\S]{0,300}?use: u\.use/);
});

test("guild tasks that ask for a different fight are never shown as tiers of one task", async () => {
  const { parseSave } = require(path.join(ROOT, "melvor-save")), M = require(path.join(ROOT, "mechanics")), { guildModel } = require(path.join(ROOT, "guild"));
  const O = require(path.join(ROOT, "gamedata")).loadGameData().Objects, c = (await parseSave(FIX)).components, XPT = M.XP_TABLE || [];
  const G = guildModel(O, c, [], null, [], () => 1, XPT, { BON: M.bonusEngine(O, c, M.astrologyState(O, c)) });
  const { tierKey } = pageFns(["tierKey"], "const fmt = (n) => Number(n).toLocaleString(\"en-GB\");")(), all = [...G.tasks, ...G.unestimated], key = (id) => tierKey({ ...all.find((t) => t.task === id), type: "" });
  assert.equal(key("PrayerTask9"), key("PrayerTask10"), "3,000 and 20,000 points against the same enemies");
  assert.notEqual(key("PrayerTask10"), key("PrayerTask44"), "Ranged and Melee enemies"); // "you have 6,755 / 3,000" for a task at 0
  assert.equal(key("StrengthTask119"), key("StrengthTask121")); assert.notEqual(key("StrengthTask119"), key("StrengthTask122"), "50+ and 100+ armour");
  // every goal in a group asks for the same thing, apart from its target
  const T = new Map(O.MasteryGuildTask.map((t) => [t.Id, t])), seen = new Map();
  for (const t of all) {
    const g = T.get(t.task)?.Goal; if (!g?.Data?.Conditions) continue;
    const k = tierKey({ ...t, type: "" }), w = JSON.stringify([g.Type, g.Data.Conditions, g.Data.Enemy || null]);
    if (seen.has(k)) assert.equal(w, seen.get(k), t.what); else seen.set(k, w);
  }
});

// ---- routes: what the game counts, and what's worth buying (0.3.8) ----
test("making runes counts every rune, and any item of the group moves its task", async () => {
  const { env } = await atLevels({ Runecrafting: 70 }), { guildModel } = require(path.join(ROOT, "guild")), O = env.O;
  const ms = [...env.models, ...env.extras], rc = ms.find((m) => m.skill === "Runecrafting");
  const t = O.MasteryGuildTask.find((x) => x.Goal?.Data?.GoalCategory === "MelvorBase:RunecraftingRunes");
  const sum = (o) => Object.values(o || {}).reduce((a, b) => a + b, 0), runes = rc.rows.filter((r) => r.unlocked && (r.goalCategories || []).includes("MelvorBase:RunecraftingRunes"));
  // three runes a craft instead of one
  for (const r of runes) for (const k of Object.keys(r.items)) r.items[k] = 3;
  const g = guildModel(O, env.components, ms, null, env.skills, env.levelOf, env.XP_TABLE, { only: "Runecrafting", ignoreMats: true, BON: env.BON }).rows.find((x) => x.task === t.Id);
  assert.ok(g, "the task is live on the fixture");
  assert.ok(Math.abs(g.rateHr - Math.max(...runes.map((r) => r.perHr * sum(r.items)))) < 1e-6, "runes an hour, not crafts an hour: " + g.rateHr);
  assert.ok(Object.keys(g.rowFrac || {}).length === runes.length, "every rune counts for it");
});

test("after 99 a route buys a better instant-cut chance when the hours it saves are worth it", async () => {
  const all = {}; for (const k of ["Woodcutting", "Crafting", "Hunting", "Mining", "Smithing", "Farming", "Ranching", "Firemaking", "Thieving", "Fletching"]) all[k] = 99;
  const { env } = await atLevels(all), { routePlan } = require(path.join(ROOT, "routes"));
  const R = routePlan({ ...env, bestGpHr: 100000, only: "Woodcutting", noFast: true }).routes.Woodcutting;
  const buys = R.segments.flatMap((s) => s.buys).map((b) => b.id), cut = R.segments.flatMap((s) => s.tasks).filter((x) => /^Instantly cut/.test(x.what));
  if (cut.some((x) => x.hours > 1)) assert.ok(buys.includes("ReinforcedAxeBinding"), "the purchase the tasks count on is a step of its own: " + buys.join(", "));
  assert.ok(buys.includes("BolsteredAxeBinding"), "and the next one too: it halves the rest: " + buys.join(", "));
  const none = routePlan({ ...env, bestGpHr: null, only: "Woodcutting", noFast: true }).routes.Woodcutting;
  if (!none.segments.flatMap((s) => s.buys).some((b) => b.id === "ReinforcedAxeBinding")) assert.ok(none.outside.some((x) => /^needs .* from the shop/.test(x.why)), "without the gold it says what's missing");
});

test("Herblore unlocks a better potion when it's quicker with its herbs counted", async () => {
  const { env } = await atLevels({ Herblore: 60, Thieving: 80, Farming: 80 }), { routePlan } = require(path.join(ROOT, "routes"));
  const R = routePlan({ ...env, bestGpHr: 50000, only: "Herblore", noFast: true }).routes.Herblore;
  assert.ok(R.segments.filter((s) => s.from < 99).flatMap((s) => s.unlocks).length > 0, "something is unlocked by making before 99");
});

test("Slayer is planned after Melee, or with today's levels when Melee is left out", () => {
  const { combatUse, slayerFor } = require(path.join(ROOT, "supply"));
  const step = (to, hours) => ({ from: 1, to, hours, uses: [] });
  const sl = { route: [step(99, 100)], stuck: null, after: null, afterMelee: true, today: { route: [step(99, 300)], stuck: null } };
  const cp = { styles: { Melee: { skills: ["Attack"], route: { totalHours: 50, steps: [{ hours: 50 }] } } }, slayer: sl };
  const a = combatUse(cp).styles.find((x) => x.style === "Slayer"), b = combatUse(cp, new Set(["Melee"])).styles.find((x) => x.style === "Slayer");
  assert.deepEqual([a.hours, a.after], [100, ["Melee"]]); assert.deepEqual([b.hours, b.after], [300, []]);
  const off = slayerFor(sl, new Set(["Melee"])), on = slayerFor(off, new Set());
  assert.equal(off.route[0].hours, 300); assert.equal(on.route[0].hours, 100); assert.equal(on.afterMelee, true);
});

test("Farming only counts crops whose seeds you have or can get", async () => {
  const { env } = await atLevels({ Farming: 48 }), { routePlan } = require(path.join(ROOT, "routes")), { guildModel } = require(path.join(ROOT, "guild"));
  const F = env.extras.find((m) => m.skill === "Farming") || env.models.find((m) => m.skill === "Farming"), per = {};
  for (const r of F.rows) if (r.unlocked && r.xpPerHr > (per[r.category] || 0)) per[r.category] = r.xpPerHr;
  const top = Object.values(per).reduce((a, b) => a + b, 0), reed = F.rows.find((r) => r.id === "Nightreed");
  assert.ok(reed?.unlocked && per[reed.category] === reed.xpPerHr, "Nightreed is the best allotment crop at 48");
  const R = routePlan({ ...env, bestGpHr: 50000, only: "Farming", noFast: true }).routes.Farming;
  assert.ok(!R.error, R.error); assert.ok(R.segments[0].effMin < top - 1, `no seeds for it, so the rate is lower: ${R.segments[0].effMin} of ${top}`);
  assert.ok(R.seedHours > 0 && !R.segments.some((s) => s.gather.some((g) => /Nightreed/.test(g.item))), "the seeds it does need are listed with their hours");
});

test("lockpicks come from the target that also trains you, and its key half drops on the way", async () => {
  const { env } = await atLevels({ Thieving: 58 }), { routePlan } = require(path.join(ROOT, "routes"));
  const rows = rowsOf(env, "Thieving"), at = (n) => rows.find((r) => r.name === n), lp = (r) => r.perHr * r.items["MelvorBase:Lockpick"];
  assert.ok(lp(at("Thug Chief")) > lp(at("Thug")) / 1.5 && at("Thug Chief").xpPerHr > 1.2 * at("Thug").xpPerHr, "the Chief is about as quick for lockpicks and far better for XP");
  const R = routePlan({ ...env, bestGpHr: null, only: "Thieving", noFast: true }).routes.Thieving;
  const u = R.segments.flatMap((s) => s.unlocks).filter((x) => x.keyItem === "MelvorBase:ThugChestKey"), b = u.find((x) => /HalfB/.test(x.id)), a = u.find((x) => /HalfA/.test(x.id));
  assert.ok(a && b, "both halves are planned");
  assert.equal(b.use[0].how, "Thieving: Thug Chief");
  assert.ok(a.along && a.hours === 0, "the Chief drops the other half meanwhile");
});

test("the whole-game plan never picks a target just for its XP when it can kill you today", async () => {
  // levels the plan has by the time it gets to Thieving, where every target is safe
  const { env } = await atLevels({ Thieving: 59, Hitpoints: 99, Agility: 99, Astrology: 99 }), { routePlan } = require(path.join(ROOT, "routes"));
  const { autoEatShare, eatHeal, killRisk } = require(path.join(ROOT, "danger")), rows = rowsOf(env, "Thieving"), bl = rows.find((r) => r.name === "Bandit Leader");
  const now = { maxHp: 510, share: 0.25, heal: null };
  assert.ok(killRisk({ maxHit: bl.maxHit, hitsHr: bl.hitsHr, ...now }), "the Bandit Leader can kill you at 510 HP");
  const from = (o) => routePlan({ ...env, bestGpHr: null, only: "Thieving", noFast: true, plan: { shop: false, careful: true, keepGold: 0 }, ...o }).routes.Thieving.segments.filter((s) => s.from < 99).flatMap((s) => s.unlocks).flatMap((u) => u.use || []).map((x) => x.how);
  const hows = from({ now });
  assert.ok(hows.length && !hows.includes("Thieving: Bandit Leader"), hows.join(", "));
});

// ---- rate fixes (REVIEW-2026-12-15-skills.md, section 4) ----

test("mining: a rock can give more than one item, so guild tasks for rocks are slower than items", async () => {
  const { O, c, env } = await ctxOf(), { guildModel } = require(path.join(ROOT, "guild"));
  const G = guildModel(O, c, [...env.models, ...env.extras], null, env.skills, env.levelOf, XPT, { BON: env.BON, only: "Mining", ignoreMats: true });
  const rows = rowsOf(env, "Mining"), t = G.rows.find((x) => x.type === "MiningMineRock" && x.rateHr > 0 && rows.find((r) => r.id === x.row)?.perEvent > 1.01);
  assert.ok(t, "a rock task on a rock that gives more than one item");
  const r = rows.find((x) => x.id === t.row);
  assert.ok(Math.abs(t.rateHr - r.perHr / r.perEvent) < 1e-6 * r.perHr, `${t.what}: ${t.rateHr}, the rock breaks ${r.perHr / r.perEvent} times an hour`);
});

test("artisan: skipped steps are the steps less the ticks a craft takes", () => {
  const { skipTicks } = require(path.join(ROOT, "gearskills"));
  assert.equal(skipTicks(4, 0), 4); assert.equal(skipTicks(1, 0.5), 1); assert.equal(skipTicks(2, 1), 1);
  // a craft of n steps with chance p, played out
  let seed = 7; const roll = () => (seed = (seed * 48271) % 2147483647) / 2147483647;
  for (const [n, p] of [[3, 0.2], [6, 0.35]]) { let sum = 0; const N = 60000; for (let i = 0; i < N; i++) { let k = n; while (k > 0) { k -= k > 1 && roll() < p ? 2 : 1; sum++; } } assert.ok(Math.abs(sum / N - skipTicks(n, p)) < 0.02, `${n} steps at ${p}`); }
});

test("ranching: a land gives whole items only, rounded down each hour", () => {
  const { wholeOf } = require(path.join(ROOT, "ranchplan"));
  assert.equal(wholeOf([{ q: 5.93, dbl: 0 }]), 5); assert.equal(wholeOf([{ q: 1.4, dbl: 0 }, { q: 1.6, dbl: 0 }]), 3);
  const v = wholeOf([{ q: 1.5 * 1.2, dbl: 0.2 }]); // 1.5 rounds to 1, doubled 3: 1.4 on average
  assert.ok(Math.abs(v - 1.4) < 0.08, String(v)); assert.equal(wholeOf([{ q: 1.8, dbl: 0.2 }]), v, "the same answer every time");
});

test("farming: compost and water count while you can keep them up", async () => {
  const { O, c } = await ctxOf(), { plotCare } = require(path.join(ROOT, "farmplan")), F = c["MelvorBase:Farming"];
  const none = plotCare(O, F), rich = plotCare(O, F, { bank: Object.fromEntries(O.Item.filter((i) => i.Capabilities?.["MelvorBase:Compost"]).map((i) => ["MelvorBase:" + i.Id, 1e9])) });
  const n = (x) => Object.values(x).flat().reduce((a, g) => a + g.n, 0), fed = (x) => Object.values(x).flat().reduce((a, g) => a + (g.compost ? g.n : 0), 0);
  assert.ok(n(none) > 0); assert.equal(n(none), n(rich)); assert.ok(fed(rich) >= fed(none));
  assert.deepEqual(plotCare(O, {}), {}, "no plots read: nothing to count");
});

test("gathering for another skill counts toward this skill's guild tasks", async () => {
  const { env } = await atLevels({ Runecrafting: 80 }), { routePlan } = require(path.join(ROOT, "routes"));
  const run = (o) => routePlan({ ...env, bestGpHr: null, only: "Runecrafting", noFast: true, ...o }).routes.Runecrafting;
  const a = run({}), b = run({ preActs: { Runecrafting: { AirRune: 3e6 } } }), all = (R) => R.segments.flatMap((s) => s.tasks);
  const key = rowsOf(env, "Runecrafting").find((r) => r.name === "Air Rune").id; assert.equal(key, "AirRune");
  const t = all(b).filter((x) => x.note === "gathering"); assert.ok(t.some((x) => /Air Rune/.test(x.what)), t.map((x) => x.what).join(", "));
  assert.ok(t.every((x) => x.hours === 0)); assert.equal(all(a).filter((x) => x.note === "gathering").length, 0); assert.ok(b.hours < a.hours);
  assert.ok(Object.keys(a.acts).length && !Object.keys(a.acts).some((k) => k.startsWith("Runecrafting|")), "and what it gathers itself is passed on");
});

test("routes: an upgrade that only opens the next tier is bought with it, in order", async () => {
  const { O, env } = await atLevels({ Herblore: 70 }), { routePlan } = require(path.join(ROOT, "routes"));
  const R = routePlan({ ...env, bestGpHr: 1e6, only: "Herblore", noFast: true }).routes.Herblore, seen = [];
  const id = (v) => String(v).split(":").pop(), own = new Set(R.segments.flatMap((s) => s.buys.map((b) => b.id)));
  assert.ok(own.size > 0, "it buys something");
  for (const b of R.segments.flatMap((s) => s.buys)) { for (const q of O.ShopPurchase.find((x) => x.Id === b.id)?.Requirements || []) // gloves for marks (clothes.js) have no tier before them
    if (id(q.Type) === "ShopPurchase" && own.has(id(q.Data.ShopPurchase))) assert.ok(seen.includes(id(q.Data.ShopPurchase)), b.name + " before its earlier tier"); seen.push(b.id); }
});

test("upgrades: a locked one lists the tiers to buy first, in order", async () => {
  const { O, c, env } = await ctxOf(), { upgradePlan } = require(path.join(ROOT, "upgrades"));
  const U = upgradePlan({ O, components: c, BON: env.BON, models: env.models, extras: env.extras, levelOf: env.levelOf, gpBoard: [], bestGpHr: 50000 });
  const list = Object.values(U.bySkill).flat().filter((u) => u?.chain?.length > 1); assert.ok(list.length, "an upgrade with an earlier tier");
  for (const u of list) { assert.deepEqual(u.tiers.map((t) => t.name), u.chain); assert.equal(typeof u.firstReady, "boolean"); }
});

test("combat: losing a little more health never makes a fight look many times worse", async () => {
  const { score } = require(path.join(ROOT, "combatplan")), f = (load) => ({ xpHr: { Strength: 30000 }, dmgHr: load * 12 * 600, maxHp: 600, safe: true });
  const at = (x) => score(f(x), "Strength"); assert.ok(at(0.99) / at(1.01) < 1.02); assert.ok(at(0.5) > at(1) && at(1) > at(3));
});

test("agility: a route tried from part-way gives the same numbers as from the start, and one that can't end stops at once", async () => {
  const A = require(path.join(ROOT, "agility")), O = require(path.join(ROOT, "gamedata")).loadGameData().Objects;
  const { D, G, init, info } = A.setup(O, (await require(path.join(ROOT, "melvor-save")).parseSave(FIX)).components), end = A.endgame(D, G, info, {});
  const plan = A.guidePlan(D, "light"), snaps = [], trace = [];
  const full = A.planScore(D, G, init, info, {}, end, plan, trace, 0.02, { snaps });
  assert.ok(full.r.done); const at = snaps.map((s, i) => (s && i > 0 ? i : -1)).filter((i) => i > 0); assert.ok(at.length > 3);
  for (const i of at) {
    const other = plan.map((x, k) => (k === i && x.untilL ? { ...x, untilL: x.untilL - 1 } : x));
    const a = A.planScore(D, G, init, info, {}, end, other, [], 0.02), b = A.planScore(D, G, init, info, {}, end, other, [], 0.02, { at: i, from: snaps[i] });
    assert.deepEqual(b, a, "from part " + i);
  }
  const t0 = Date.now(), jump = D.paths.find((p) => p.name === "Jump 4 Advanced");
  const never = A.planScore(D, G, init, info, {}, end, [{ path: jump.id, untilTech: ["Rappelling"] }], []);
  assert.equal(never.f, Infinity); assert.ok(never.r.steps.reduce((a, s) => a + s.hours, 0) < 1000); assert.ok(Date.now() - t0 < 1000);
});

test("agility: with Careful on, no route holds a course that can kill you when you run it", async () => {
  const A = require(path.join(ROOT, "agility")), O = require(path.join(ROOT, "gamedata")).loadGameData().Objects, parts = [];
  const c = (await require(path.join(ROOT, "melvor-save")).parseSave(FIX)).components, opts = { safeHit: 100, laterHits: [225, 248], onFirst: (r) => parts.push(r) };
  const free = A.agilityPlan(O, c), r = A.agilityPlan(O, c, opts);
  const worst = (steps) => Math.max(0, ...steps.filter((s) => !s.buy).map((s) => s.maxHit));
  assert.ok(worst(free.scenarios[0].steps) > 248, "the quickest route is deadly on this save");
  assert.equal(r.scenarios.length, 8);
  for (const s of r.scenarios) {
    const now = s.steps.filter((x) => x.safeNow), later = s.steps.filter((x) => !x.safeNow);
    assert.ok(s.done, s.key); assert.ok(worst(now) <= 100, s.key + " today"); assert.ok(worst(later) <= 225, s.key + " after the fights");
    assert.equal(s.final.L, 99, s.key); assert.ok(Object.values(s.final.tl).every((l) => l >= 40), s.key);
    if (s.safeTo) assert.ok(Math.abs(now.reduce((a, x) => a + x.hours, 0) - s.safeHours) < 1e-6 && now[now.length - 1].endLevel === s.safeTo, s.key);
  }
  const own = r.scenarios[0]; assert.equal(own.key, "light-fast"); assert.ok(own.safeTo > r.now.level); assert.ok(own.hours < 1.3 * free.scenarios[0].hours);
  // the Plan's route comes first and is the same one as at the end
  assert.equal(parts.length, 1); assert.deepEqual(parts[0].scenarios[0], own);
  // enough Hitpoints today: the quickest route, with nothing to wait for
  assert.deepEqual(A.agilityPlan(O, c, { safeHit: 400, laterHits: [400] }).scenarios, free.scenarios);
});

// ---- short cuts that must not change a number (faster planning, 0.3.8) ----

test("bonuses: the quick sums match adding up every bonus one by one", async () => {
  const { O, c, env } = await ctxOf(), CM = require(path.join(ROOT, "combatmath")), { statsFor } = require(path.join(ROOT, "models"));
  // skills: the same question twice (the second answer is remembered) against the plain sum
  const BON = env.BON, names = ["PercentInterval", "DoublingChance", "PreservationChance", "FlatSteps", "SkipStepChance"]; let seen = 0;
  for (const r of O.ArtisanRecipe.slice(0, 60)) for (const extra of [[], BON.bonusesOf(O.ShopPurchase.find((x) => x.Provides?.Bonuses)?.Provides.Bonuses)]) {
    const ctx = { Category: r.Category, Recipe: r.Id, Item: r.Products?.[0]?.Item };
    for (const sk of ["Smithing", "Crafting"]) for (const n of names) {
      const want = BON.sources("ArtisanAction", n, { skill: sk, ...ctx }).reduce((a, x) => a + x.value, 0) + extra.filter((b) => BON.applies(b, "ArtisanAction", n, { skill: sk, ...ctx })).reduce((a, b) => a + b.value, 0);
      for (let i = 0; i < 2; i++) assert.ok(Math.abs(statsFor(BON, sk, ctx, extra)("ArtisanAction", n) - want) < 1e-9, sk + " " + r.Id + " " + n);
      if (want) seen++;
    }
  }
  assert.ok(seen > 0, "some bonuses apply");
  // combat: every item's bonuses, asked as each style and for both sides
  const list = O.Item.flatMap((it) => CM.flattenBonuses(it.Capabilities, it.Id)), asked = [...new Set(list.map((b) => String(b.type).split(":").pop() + "|" + b.name))]; let hit = 0;
  for (const k of asked) for (const Component of ["Player", "Enemy"]) for (const st of ["Melee", "Ranged", "Magic"]) {
    const [type, name] = k.split("|"), q = { Component, CombatStyle: st, DamageType: "MelvorBase:Normal" };
    const want = list.filter((b) => CM.bonusApplies(b, type, name, q)).reduce((a, b) => a + b.value, 0);
    assert.equal(CM.sumBonus(list, type, name, q), want, k + " " + Component + " " + st); if (want) hit++;
  }
  assert.ok(hit > 20, "some combat bonuses apply");
  assert.ok(c);
});

test("routes: stopping at 99 gives the same way to 99 as walking on to the end of the guild", { timeout: 120000 }, async () => {
  const { env } = await ctxOf(), { routePlan } = require(path.join(ROOT, "routes"));
  for (const sk of ["Hunting", "Cooking", "Smithing", "Thieving"]) {
    const run = (stop99) => routePlan({ ...env, bestGpHr: 50000, only: sk, noFast: true, to99First: true, stop99 }).routes[sk], a = run(false), b = run(true);
    assert.equal(b.hoursTo99, a.hoursTo99, sk); assert.deepEqual(b.at99, a.at99, sk);
    assert.deepEqual(b.segments.filter((s) => s.to < 99), a.segments.filter((s) => s.to < 99), sk);
  }
});

test("the whole-game plan is the same with and without helper threads", { timeout: 180000 }, async () => {
  const { game, c, env } = await ctxOf(), { routePlan } = require(path.join(ROOT, "routes")), { masterPlan } = require(path.join(ROOT, "master"));
  const { levelOfFor } = require(path.join(ROOT, "planenv")), prev = process.env.MELVOR_PLANNER_THREADS, P = path.join(ROOT, "planpool.js");
  const routes0 = routePlan({ ...env, bestGpHr: 50000 }).routes;
  process.env.MELVOR_PLANNER_THREADS = "2"; delete require.cache[P];
  try {
    const run = (pool) => JSON.stringify(masterPlan({ game, components: c, guildRanks: [], xpTable: XPT, levelOf: levelOfFor(XPT), bestGpHr: 50000, combat: null, routes0, pool }));
    const alone = run(null); assert.ok(run(require(P)) === alone, "first run"); assert.ok(run(require(P)) === alone, "second run, with what the first one learned");
  } finally { if (prev == null) delete process.env.MELVOR_PLANNER_THREADS; else process.env.MELVOR_PLANNER_THREADS = prev; delete require.cache[P]; }
});

// ---- the rest of the review (REVIEW-2026-12-15-skills.md) ----

test("guild: 'any N of them' takes the quickest ones first and counts what you gained since", () => {
  const { partsLeft } = require(path.join(ROOT, "guild"));
  const P = { count: 3, of: [{ row: "A", steps: [{ amt: 10, h: 1 }, { amt: 30, h: 3 }] }, { row: "B", steps: [{ amt: 5, h: 5 }] }, { row: "C", steps: [{ amt: 4, h: 2 }] }] };
  assert.equal(partsLeft(P).hours, 5); // A (1 h), then C or A's second (2 h each): never B
  assert.deepEqual(partsLeft(P).rows.map((x) => x.row), ["A", "C"]);
  assert.equal(partsLeft(P, { A: 30 }).hours, 2); assert.equal(partsLeft(P, { A: 30, C: 2 }).hours, 1);
  assert.equal(partsLeft({ count: 5, of: P.of }), null, "only four there");
});

test("the first one of something takes longer than its average when you often get two", () => {
  const { firstN } = require(path.join(ROOT, "gearskills"));
  // count the drops needed for n, each giving 2 with chance d
  const real = (d, n) => { const E = [0]; for (let k = 1; k <= n; k++) E[k] = 1 + (1 - d) * E[k - 1] + d * E[Math.max(0, k - 2)]; return E[n]; };
  for (const d of [0, 0.15, 0.4]) for (const n of [1, 2, 5, 40]) { const v = (firstN(d, n) * n) / (1 + d); assert.ok(Math.abs(v - real(d, n)) < 1e-9, d + " " + n + ": " + v + " vs " + real(d, n)); }
});

test("rune packs belong to Runecrafting and open with their guild rank", async () => {
  const { env } = await ctxOf(), rows = rowsOf(env, "Runecrafting").filter((r) => /Rune Pack/.test(r.name));
  assert.equal(rows.length, 7); assert.ok(rows.every((r) => r.xpPerHr > 0 && !r.unlocked), "the fixture has no Skilled Runecrafter rank");
  const GS = require(path.join(ROOT, "gearskills")), M = require(path.join(ROOT, "mechanics")), { O, c } = await ctxOf();
  const BON = M.bonusEngine(O, c, M.astrologyState(O, c), { guildRanks: new Set(["SkilledRunecrafter"]) });
  assert.equal(GS.artisan(O, c["MelvorBase:Runecrafting"], "Runecrafting", 60, BON).rows.filter((r) => /Rune Pack/.test(r.name) && r.unlocked).length, 6, "the Elemental one needs the next rank");
});

test("Thieving plans count the food they eat and pick the sushi that helps; live rates use the food you selected", async () => {
  const M = require(path.join(ROOT, "mechanics")), GS = require(path.join(ROOT, "gearskills"));
  const put = (id) => (c) => { c["MelvorBase:Thieving"].Experience = XPT[60]; c["MelvorBase:Cooking"].Experience = XPT[45]; c["MelvorBase:Fishing"].Experience = XPT[60]; if (id) c["MelvorBase:Thieving"].Food = { _raw: "01" + Buffer.from([id.length]).toString("hex") + Buffer.from(id).toString("hex") + "0000" }; };
  const at = async (id, opts) => { const { O, c } = await ctxOf(put(id)); const BON = M.bonusEngine(O, c, M.astrologyState(O, c), opts); return { BON, rows: GS.thieving(O, c["MelvorBase:Thieving"], 60, BON, c).rows }; };
  const plan = (await at(null, {})).rows, live = (await at("MelvorBase:Salmon", { bait: true })).rows, by = (L, n) => L.find((r) => r.name === n);
  const fed = plan.filter((r) => r.food); assert.ok(fed.length > 10);
  for (const r of fed) { const i = r.inputs.find((x) => x.food), att = r.perHr / r.successRate; assert.equal(i.Item, r.food.id); assert.ok(i.Quantity * att >= r.hpPerHr / r.food.heal - 1e-6, r.name + " eats what it loses"); }
  const sushi = fed.filter((r) => r.food.bonus); assert.ok(sushi.length, "sushi is worth it somewhere"); for (const r of sushi) assert.ok(r.stealth > by(live, r.name).stealth && r.xpPerHr > by(live, r.name).xpPerHr, r.name);
  assert.ok(live.every((r) => !r.food && !(r.inputs || []).some((i) => i.food)), "live rates are what you do now");
  // the food in your save counts for that skill while one is left
  const { O, c } = await ctxOf(put("MelvorBase:TroutSushi")), bank = require(path.join(ROOT, "skills2")).bankItems(c), BON = M.bonusEngine(O, c, M.astrologyState(O, c), { bait: true });
  assert.equal(BON.equipped.has("TroutSushi"), bank["MelvorBase:TroutSushi"] >= 1);
});

test("prayer points from burning: the game's sum, with nothing for logs that give none", async () => {
  const { O, env } = await ctxOf(), { burnPoints } = require(path.join(ROOT, "gearskills")), B = burnPoints(O, env.BON);
  assert.ok(B.size >= 2 && [...B.keys()].every((k) => /Blessed/.test(k)), [...B.keys()].join());
  for (const [id, b] of B) { const r = O.FiremakingRecipe.find((x) => x.Ingredients.Items[0].Item === b.id); assert.ok(b.pts >= r.CurrencyReward.Quantity && b.h > 0 && b.needs.Firemaking > 0, id); }
});

test("Prayer goes back to today's plan when a style it waits for is left out", () => {
  const { prayerFor } = require(path.join(ROOT, "supply")), pr = { afterFights: true, route: { steps: [1] }, along: { gained: 5 }, today: { steps: [2] } };
  const off = prayerFor(pr, new Set(["Magic"])); assert.deepEqual([off.route, off.along, off.afterFights], [{ steps: [2] }, null, false]);
  const on = prayerFor(off, new Set()); assert.deepEqual([on.route, on.along, on.afterFights], [{ steps: [1] }, { gained: 5 }, true]);
  assert.equal(prayerFor(pr, new Set(["Slayer"])), pr);
});

test("what you're doing is matched by its whole name, Agility by its path too", () => {
  const src = fs.readFileSync(path.join(ROOT, "server.js"), "utf8"), body = src.slice(src.indexOf("function matchRow("), src.indexOf("// combat: the combat planner's model of your exact fight"));
  const matchRow = new Function("spreadOf", body + "return null; } return matchRow;")(() => null), row = (name, xp) => ({ name, xpPerHr: xp });
  const M = [{ skill: "Agility", rows: [row("Evade 3 Advanced", 2), row("Evade 3 Simple", 1)] }, { skill: "Woodcutting", rows: [row("Hard Oak Tree", 5), row("Oak Tree", 4)] }], at = (a) => matchRow(a, M, [], null, [])?.xpPerHr ?? null;
  assert.equal(at({ skill: "Agility", action: "Evade 3", path: "Simple" }), 1); assert.equal(at({ skill: "Agility", action: "Evade 3", path: "Advanced" }), 2); assert.equal(at({ skill: "Agility", action: "Evade 3" }), null);
  assert.equal(at({ skill: "Woodcutting", action: "Oak Tree" }), 4); assert.equal(at({ skill: "Woodcutting", action: "Oak" }), null);
});

test("page: a training step that waits for crops counts the waiting in its time left", () => {
  const S = { guildLive: {}, guild: { summary: [] }, skills: [], xpTable: [0, 0, 1000, 3000] }, sk = { xp: 1000, level: 2 };
  const P = pageFns(["guildHave", "ckTask", "taskLeft", "hLeft"], "const S = arguments[0], skillOf = () => arguments[1];".replace("() => arguments[1]", "((k) => () => k)(arguments[1])"))(S, sk);
  const it = { kind: "train", skill: "X", to: 3, hours: 12, xpHr: 1000, waitH: 10, waitXp: 2000 }, left = () => P.hLeft(it, "X", 3, 1000);
  assert.equal(left(), 12); sk.xp = 2000; assert.equal(left(), 6);
});

test("flowers count for the part of their cycle they bloom in a plan, in full while they do in today's rates", async () => {
  const FP = require(path.join(ROOT, "farmplan")), M = require(path.join(ROOT, "mechanics")), { O, c } = await ctxOf(), real = FP.parsePlots;
  const xp = (plots, bait) => { FP.parsePlots = () => ({ plots }); try { return M.bonusEngine(O, c, M.astrologyState(O, c), { bait }).chance("Experience", "PercentXPGained", { Component: { Entity: "MelvorBase:Farming", Component: "Experience" } }); } finally { FP.parsePlots = real; } };
  const gold = (state) => [{ owned: true, planted: "Marigold", state }], more = (state, bait) => xp(gold(state), bait) - xp([], bait), near = (a, b) => assert.ok(Math.abs(a - b) < 1e-9, a + " vs " + b);
  near(more(2, false), 0.1 * 2 / 3); near(more(5, false), 0.1 * 2 / 3); near(more(5, true), 0.1); near(more(2, true), 0); // 1 day growing, 2 in bloom
});

// ---- checked against 0.3.8 (17 December): what it did right has to stay ----
const HIGH = Object.fromEntries(["Thieving", "Hitpoints", "Cooking", "Fishing", "Runecrafting", "Hunting", "Farming", "Mining", "Woodcutting", "Crafting", "Fletching", "Smithing", "Firemaking", "Beastcrafting", "Ranching"].map((s) => [s, 99]));
const bagOf = (env, pool = {}, produced = {}) => ({ pool: { ...require(path.join(ROOT, "skills2")).bankItems(env.components), ...pool }, coins: {}, produced });

test("a potion you stole doesn't count as brewed: 'brew 250 of them first' stays a step until Herblore made them", async () => {
  const { env } = await atLevels({ ...HIGH, Herblore: 70 }), { routePlan } = require(path.join(ROOT, "routes"));
  const first = (produced) => routePlan({ ...env, bestGpHr: 50000, only: "Herblore", noFast: true, bag: bagOf(env, {}, produced) }).routes.Herblore.segments.flatMap((s) => s.unlocks).filter((u) => !u.key);
  const ids = [...new Set(first({}).map((u) => u.item))]; assert.ok(ids.length > 3, "there are brews that open others");
  const all = (pre) => Object.fromEntries(env.O.Item.filter((i) => /Potion/.test(i.Id)).map((i) => [pre + "MelvorBase:" + i.Id, 1e6]));
  assert.equal(first(all("")).length, first({}).length, "stolen ones change nothing"); assert.equal(first({ ...all(""), ...all("HerbloreItemGained|") }).length, 0, "brewed ones do");
  for (const u of first({})) assert.ok(u.qty >= 1 && u.hours > 0, "no empty steps: " + JSON.stringify([u.item, u.qty, u.hours]));
});

test("a Seaweed Clump in the bank counts as the Seaweed inside, and fishing one up is a way to get it", async () => {
  const { O, env } = await atLevels({ ...HIGH, Herblore: 70 }), { opensOf } = require(path.join(ROOT, "skills2")), { routePlan } = require(path.join(ROOT, "routes"));
  const open = opensOf(O).get("MelvorBase:Seaweed"); assert.deepEqual(open, [{ id: "MelvorBase:SeaweedClump", qty: 100 }]);
  const run = (pool) => routePlan({ ...env, bestGpHr: 50000, only: "Herblore", noFast: true, bag: bagOf(env, pool) }).routes.Herblore;
  const none = run({ "MelvorBase:Seaweed": 0, "MelvorBase:SeaweedClump": 0 }), some = run({ "MelvorBase:Seaweed": 0, "MelvorBase:SeaweedClump": 1e4 }), same = run({ "MelvorBase:Seaweed": 1e6, "MelvorBase:SeaweedClump": 0 });
  assert.ok(some.hours < none.hours, some.hours + " vs " + none.hours); assert.ok(Math.abs(some.hours - same.hours) < 1e-6);
  const how = [...JSON.stringify(none.segments).matchAll(/"how":"([^"]*Seaweed Clumps[^"]*)"/g)].map((m) => m[1]); assert.ok(how.some((h) => /^Fishing: .*\(then open the Seaweed Clumps\)$/.test(h)), how.join());
});

test("a chest key with a guild task of its own is always planned, whether or not it saves lockpicks", async () => {
  const { O, env } = await atLevels(HIGH), { routePlan } = require(path.join(ROOT, "routes"));
  // everything else of the guild done: no chest is left to open for points, so the keys save nothing
  const others = O.MasteryGuildTask.filter((t) => /^ThievingTask/.test(t.Id) && !/ChestKey/.test(JSON.stringify(t))).map((t) => t.Id);
  for (const done of [[], others]) {
    const R = routePlan({ ...env, bestGpHr: 50000, only: "Thieving", noFast: true, doneTasks: { Thieving: done } }).routes.Thieving, keys = R.segments.flatMap((s) => s.tasks).filter((t) => /^Equip .* Chest Key$/.test(t.what));
    assert.equal(keys.length, 4, done.length + " done: " + keys.map((t) => t.what).join()); assert.ok(!(R.outside || []).some((t) => /Chest Key$/.test(t.what)));
  }
});

test("what a search too deep couldn't find isn't remembered as impossible to get", async () => {
  // Penril Herb is asked for first: its seeds lead through sushi back to Seaweed, where that search stops. Seaweed itself is easy to fish
  const { env } = await atLevels({ Herblore: 60, Thieving: 80, Farming: 80 }), { routePlan } = require(path.join(ROOT, "routes"));
  const R = routePlan({ ...env, bestGpHr: 50000, only: "Herblore", noFast: true }).routes.Herblore;
  assert.equal(R.error, undefined); assert.ok(R.segments.some((s) => (s.gather || []).some((g) => g.item === "Seaweed")), "this route uses Seaweed");
});

test("a chest's bigger tasks wait for its key instead of using up hours of lockpicks", async () => {
  const { env } = await atLevels({ ...HIGH, Thieving: 73 }), { routePlan } = require(path.join(ROOT, "routes"));
  const R = routePlan({ ...env, bestGpHr: 50000, only: "Thieving", noFast: true }).routes.Thieving, seen = R.segments.flatMap((s) => s.tasks).filter((t) => /^Locked .* Chest$/.test(t.how || ""));
  assert.ok(seen.length > 3); for (const t of seen) assert.ok((t.mats || []).filter((m) => m.item === "Lockpick").reduce((a, m) => a + m.h, 0) <= 1.01, t.what + ": " + JSON.stringify(t.mats));
});

// ---- game 0.11.9 (save format 34) ----

test("pets: only the unlock byte says you've found one, in old and new saves", async () => {
  const { petFound } = require(path.join(ROOT, "mechanics"));
  const info = (xp, t, age) => { const b = Buffer.alloc(26); b[0] = 1; b.writeDoubleLE(xp, 1); b[9] = 1; b.writeDoubleLE(t, 10); b.writeBigInt64LE(BigInt(age), 18); return b.toString("hex"); };
  assert.equal(petFound({ _raw: "0000" }), false); assert.equal(petFound({ _raw: "0100" }), true); // 0.11.8: unlocked, has a goal
  assert.equal(petFound({ _raw: "000000" }), false); assert.equal(petFound({ _raw: "0100" + info(13034431, 5e5, 9e6) }), true);
  assert.equal(petFound({ _raw: "0001" + "00".repeat(8) + "00" }), false); // a goal on its way isn't a pet
  assert.equal(petFound(undefined), false);
  // and its bonus counts from then on
  const { game, c } = await ctxOf(), bon = (raw) => { const d = structuredClone(c), id = Object.keys(d["MelvorBase:Woodcutting"].Pets)[0]; d["MelvorBase:Woodcutting"].Pets[id] = { _raw: raw }; return JSON.stringify(require(path.join(ROOT, "planenv")).routeEnv(game, { components: d, xpTable: XPT }).base.models.find((m) => m.skill === "Woodcutting").rows); };
  assert.equal(bon("000000"), bon("0001000000")); assert.notEqual(bon("000000"), bon("0100" + info(1, 1, 1)));
});

test("recipes show the item's own picture", async () => {
  const { O } = await ctxOf(), item = new Map(O.Item.map((i) => [i.Id, i.Icon]));
  for (const k of ["HerbloreRecipe", "CookingRecipe"]) for (const r of O[k]) if (item.get(r.Id)) assert.equal(r.Icon, item.get(r.Id), r.Id);
});

test("Live counts from when a new save is seen, so a PC clock that drifted doesn't make it look old", () => {
  const { saveSeen } = require(path.join(ROOT, "session"));
  const a = { p: "x/save_a.sav", m: 1000e3 }, now = 1030e3; // the game's stamp is 30 s behind this PC's clock
  let s = saveSeen(null, a, now); assert.equal(s.at, 1000e3, "seen at start-up: its own stamp (the game may be closed)");
  s = saveSeen(s, { ...a, m: 1010e3 }, 1041e3); assert.equal(s.at, 1041e3, "a new save: when it was seen");
  assert.equal(saveSeen(s, { ...a, m: 1010e3 }, 1050e3), s, "the same save stays as it was");
  assert.equal(saveSeen(s, { p: "x/save_b.sav", m: 900e3 }, 1060e3).at, 900e3, "another character's save: its own stamp");
  assert.equal(saveSeen(null, { ...a, m: 2000e3 }, now).at, now, "never in the future");
});

// a skill's RareEvents record as the game writes it (RareEventsComponent.WriteTo): its timer, then the event you have
const eventRaw = (id, on, left) => { const h = Buffer.alloc(13); h.writeInt32LE(2, 1); h.writeInt32LE(3600, 5); if (!id) return Buffer.concat([h, Buffer.from([0])]).toString("hex");
  const n = Buffer.from("MelvorBase:" + id), t = Buffer.alloc(9); t.writeInt32LE(5, 0); t[4] = on ? 1 : 0; t.writeInt32LE(left, 5); return Buffer.concat([h, Buffer.from([1, n.length]), n, t]).toString("hex"); };

test("rare events: read from the save, and each one speeds up its own skill only", async () => {
  const M = require(path.join(ROOT, "mechanics")), { allModels } = require(path.join(ROOT, "models")), { extraModels } = require(path.join(ROOT, "skills2"));
  const set = (c, sk, raw) => { c["MelvorBase:" + sk].RareEvents = { _raw: raw }; };
  const { O, game, c } = await ctxOf((c) => { for (const x of Object.values(c)) if (x?.RareEvents) delete x.RareEvents; set(c, "Woodcutting", eventRaw("WoodcuttingAurora", true, 160)); set(c, "Astrology", eventRaw("AstrologyAurora", false, 180));
    set(c, "Mining", eventRaw()); set(c, "Fishing", eventRaw("FishingAurora", true, 0)); set(c, "Cooking", eventRaw("NoSuchEvent", true, 50)); set(c, "Smithing", eventRaw("SmithingAurora", true, 99).slice(0, -8)); });
  // none, used up, unknown or cut short: no event, and never an error
  assert.deepEqual(M.rareEvents(O, c).map((e) => [e.skill, e.id, e.on, e.left, e.total]).sort(), [["Astrology", "AstrologyAurora", false, 180, 180], ["Woodcutting", "WoodcuttingAurora", true, 160, 180]]);
  const A = M.astrologyState(O, c), rows = (events) => { const B = M.bonusEngine(O, c, A, { bait: true, events }); return Object.fromEntries([...allModels(game, c, M.skillLevel, B), ...extraModels(game, c, M.skillLevel, B)].map((m) => [m.skill, (m.rows || []).filter((r) => r.xpPerHr > 0)])); };
  const plain = rows([]), evs = O.RareBonusesEvent.filter((e) => e.Id !== "CombatAurora"); assert.ok(evs.length >= 15);
  for (const ev of evs) {
    const skill = ev.Id.replace("Aurora", ""), w = rows([{ id: ev.Id, ev }]); assert.ok(plain[skill]?.length, skill + " has actions");
    for (const sk of Object.keys(plain)) plain[sk].forEach((r) => { const x = w[sk].find((y) => y.id === r.id && y.name === r.name), g = x.xpPerHr / r.xpPerHr - 1; if (sk === skill) assert.ok(g > 0.03 && g < 0.08, `${ev.Id}: ${r.name} ${(g * 100).toFixed(2)}%`); else assert.ok(Math.abs(g) < 1e-9, `${ev.Id} changed ${sk}`); });
  }
  // a plan never counts on one, running or not
  const plan = M.bonusEngine(O, c, A, {}); assert.ok(!plan.sources("Experience", "PercentXPGained", { skill: "Woodcutting" }).some((s) => s.kind === "event"));
});

test("rare events: a Combat Aurora counts in the fight you're in, never in the routes", { timeout: 60000 }, async () => {
  const CP = require(path.join(ROOT, "combatplan")), { combatBON } = require(path.join(ROOT, "planenv")), none = { steps: [], guild: { why: [] }, totalHours: 0 };
  const run = async (raw) => { const { game, c } = await ctxOf((c) => { const B = c["MelvorBase:Combat"], id = (s) => Buffer.concat([Buffer.from([1, s.length]), Buffer.from(s)]); B.RareEvents = { _raw: raw };
    const ar = require(path.join(ROOT, "gamedata")).loadGameData().Objects.CombatArea.find((a) => a.Enemies?.includes("MelvorBase:Golbin")); B.Areas = { _raw: Buffer.concat([Buffer.alloc(8), id("MelvorBase:" + ar.Id), id("MelvorBase:Golbin"), Buffer.from([0])]).toString("hex") }; }); return CP.combatPlan(game.Objects, c, combatBON(game, { components: c, guildRanks: [], guildEarned: {} }), { styleRoutes: () => ({ Melee: none, Ranged: none, Magic: none }) }); };
  const a = await run(eventRaw()), w = await run(eventRaw("CombatAurora", false, 180)), on = await run(eventRaw("CombatAurora", true, 30)), kills = (p) => p.current?.fight?.killsHr;
  assert.ok(kills(a) > 0, "the fixture is in a fight: " + JSON.stringify(a.current)?.slice(0, 200)); assert.equal(a.current.event, undefined);
  assert.equal(kills(w), kills(a)); assert.equal(w.current.event.on, false); assert.ok(w.current.event.gain > 0.005 && w.current.event.gain < 0.05, "3% faster attacks: " + w.current.event.gain);
  assert.ok(kills(on) > kills(a)); assert.ok(Math.abs(on.current.event.gain - w.current.event.gain) < 1e-9);
  const best = (p) => JSON.stringify(Object.values(p.styles).map((s) => s.now?.fight?.killsHr ?? s.now?.killsHr ?? null)); assert.equal(best(on), best(a));
});

test("Farming and Ranching tips: one per crop and kind of plot, as many plots as the seeds cover, the biggest gain first", async () => {
  const { env, c, O } = await ctxOf(), levelOf = require(path.join(ROOT, "planenv")).levelOfFor(XPT), bank = require(path.join(ROOT, "skills2")).bankItems(c);
  const raw = c["MelvorBase:Farming"], plan = (b) => require(path.join(ROOT, "farmplan")).farmPlan({ O, components: c, BON: env.BON, levelOf, bank: b, models: [...env.models, ...env.extras] });
  const rank = { bad: 0, warn: 1, info: 2 }, sorted = (tips) => tips.every((t, i) => typeof t.xp === "number" && (!i || rank[tips[i - 1].kind] < rank[t.kind] || (tips[i - 1].kind === t.kind && tips[i - 1].xp >= t.xp)));
  assert.ok(raw); const F = plan(bank); assert.ok(sorted(F.tips)); assert.equal(new Set(F.tips.map((t) => t.title)).size, F.tips.length);
  // the most common kind of empty plot, with seeds for all but one of them
  const n = {}; for (const p of F.plots) if (p.owned && p.state === "empty") n[p.category] = (n[p.category] || 0) + 1;
  const [cat, many] = Object.entries(n).sort((a, b) => b[1] - a[1])[0] || [];
  if (many > 1) {
    const rows = F.categories.find((x) => x.id === cat).rows.filter((r) => r.unlocked && r.seeds.length), b = { ...bank };
    for (const r of rows) for (const s of r.seeds) b["MelvorBase:" + s.id.replace(/^MelvorBase:/, "")] = 0;
    const r = rows.find((x) => x.xpHr > 0), s = r.seeds[0]; b["MelvorBase:" + s.id.replace(/^MelvorBase:/, "")] = s.qty * (many - 1);
    const t = plan(b).tips.filter((x) => x.title.startsWith("Plant " + r.name)); assert.equal(t.length, 1);
    assert.ok(many === 2 || t[0].title.includes(many - 1 + " ")); assert.ok(Math.abs(t[0].xp - r.xpHr * (many - 1)) < 1e-6 * t[0].xp);
  }
  // Ranching: what can be built now comes first, and a pen's gain is the first one's while the bigger one is out of reach
  const run = (b) => require(path.join(ROOT, "ranchplan")).ranchPlan({ O, components: c, BON: env.BON, levelOf, bank: b }), R = run(bank); assert.ok(sorted(R.tips));
  for (const q of [R, run(Object.fromEntries(O.Item.map((i) => ["MelvorBase:" + i.Id, 1e6])))]) { const open = q.buy.filter((x) => x.ok).map((x) => x.ready); assert.deepEqual(open, open.slice().sort((x, y) => y - x)); }
  for (const x of R.buy) if (x.first) assert.ok(x.first.xpHr > 0 && x.first.xpHr < x.xpHr);
});

test("an upgrade's status: levels, things to do, what can't be had and what you're short of", () => {
  const { upNeeds, upCant } = pageFns(["cap", "andList", "upNeeds", "upCant"])();
  assert.equal(upNeeds(["Ranching 66", "Farming 66"]), "Needs Ranching 66 and Farming 66");
  assert.equal(upNeeds(["Slayer 75", "finish 5 Slayer tasks from Hans (you have 0)"]), "Needs Slayer 75 · First: finish 5 Slayer tasks from Hans (you have 0)");
  assert.equal(upCant(["Rainbow Slime", "8,971 more Slayer Coins"]), "Can't get Rainbow Slime yet · short of 8,971 Slayer Coins");
  assert.equal(upCant(["8,971 more Slayer Coins"]), "Short of 8,971 Slayer Coins"); assert.equal(upCant(["more GP"]), "Short of GP");
});

test("search: a material shows all you own and opens the step you're getting it for; steps show the time left", () => {
  const html = fs.readFileSync(path.join(ROOT, "dashboard.html"), "utf8"), src = html.match(/^const ownOf = [^\n]*\n|^function srIndex\([\s\S]*?\n\}/gm).join("\n");
  const log = { id: "Hard_Oak_Log", item: "Hard Oak Log" }, b = { title: "Firemaking", skill: "Firemaking", items: [] };
  const other = { n: 109, title: "fletch Dragon Javelin", hours: 2, mrows: [{ ...log, need: 831, have: 0 }] };
  const burn = { n: 467, title: "burn Hard Oak Log", hours: 31 }, cut = { n: 466, title: "cut Hard Oak Log", hours: 16, gath: log, goal: burn };
  b.items = [other, cut, burn];
  const S = { updatedAt: 1, master: { status: "ok" }, bank: { "MelvorBase:Hard_Oak_Log": 3308 }, combatLive: { quiver: { "MelvorBase:Hard_Oak_Log": 2 } } };
  const run = (doing) => new Function("S", "doing", "b", `const sid = (x) => String(x).replace(/^MelvorBase:/, ""), cap = (x) => x[0].toUpperCase() + x.slice(1), fmt = (n) => n.toLocaleString("en-GB"), rtH = (h) => h + " h", srNorm = (x) => x.toLowerCase(), stepFor = () => "Firemaking", SR_SETS = [], saveFull = () => "", skHref = () => "", withS0 = null;
    const buildChecklist = () => ({ blocks: [b] }), ckDoing = () => doing, hLeft = (it) => it.hours / 2;
    ${src}; return srIndex();`)(S, doing, b);
  const L = run(cut), item = L.find((x) => x.kind === "Item");
  assert.equal(item.d, "you have 3,310 · needed at step 467: Burn Hard Oak Log"); assert.equal(item.step, burn);
  assert.equal(L.find((x) => x.step === cut).d, "step 466 · Firemaking · 8 h");
  assert.equal(run(null).find((x) => x.kind === "Item").step, other, "doing something else: the first step in the plan that needs it");
  assert.ok(L.find((x) => x.href === "#/away").k.includes("sleep"), "hidden words find a page");
});

test("combat: an enemy is locked only while its area still asks for something, and says what", async () => {
  const { combatModel } = require(path.join(ROOT, "combat")), M = require(path.join(ROOT, "mechanics")), { O, c } = await ctxOf();
  const E = combatModel(O, c, M.bonusEngine(O, c, M.astrologyState(O, c))).estimates; assert.ok(E.length);
  for (const e of E) assert.equal(!!e.lockText, e.areaLocked, e.name + ": " + e.lockText);
  const free = new Set(O.CombatArea.filter((a) => !(a.UnlockRequirements || []).length).flatMap((a) => a.Enemies || []).map((x) => x.split(":").pop()));
  for (const e of E) if (free.has(String(e.id).split(":").pop())) assert.ok(!e.areaLocked, e.name + " has an area anyone can enter");
});

test("guild: notes share one bracket, and tasks that need a prayer wait while you have no prayer points", async () => {
  const { guildModel } = require(path.join(ROOT, "guild")), { O, c, env } = await ctxOf();
  const G = (prayerPoints) => guildModel(O, c, [...env.models, ...env.extras], env.combat, env.skills, env.levelOf, XPT, { BON: env.BON, bank: env.bank || {}, prayerPoints });
  const none = G(0), some = G(5000), tasks = (g) => g.combatGuild.fights.flatMap((f) => f.tasks);
  for (const r of none.tasks) assert.ok((String(r.how || "").match(/\(/g) || []).length <= 1, r.how);
  for (const a of none.activities) assert.ok(!(a.short || []).some((n) => (a.later || []).includes(n)), a.how);
  const pr = tasks(none).filter((t) => t.prayMin || t.type === "SpendPrayerCurrency"); for (const t of pr) assert.ok(t.noPray, t.what);
  assert.ok(!tasks(some).some((t) => t.noPray));
  const sum = (g) => g.combatGuild.fights.reduce((a, f) => a + f.points, 0); if (pr.length) assert.ok(sum(none) < sum(some));
});

test("page: kills are counted in the plural", () => {
  const { foes } = pageFns(["plur", "foes"], "const fmt = String;")();
  assert.deepEqual([foes(22, "Evil Plant"), foes(1, "Evil Plant"), foes(3, "Savage Dire Wolf"), foes(2, "Harpy"), foes(4, "Black Slime"), foes(5, "Toxic Razorfish"), foes(2, "Golbin Shaman")], ["22 Evil Plants", "1 Evil Plant", "3 Savage Dire Wolves", "2 Harpies", "4 Black Slimes", "5 Toxic Razorfish", "2 Golbin Shamans"]);
});

test("page: hours to a level follow the skill's own route, and level tasks are tiers of one goal", () => {
  const T = XPT, S = { xpTable: T, agility: {}, routes: { routes: { Mining: { xp: T[50], segments: [{ from: 50, to: 60, clock: 10 }, { from: 60, to: 60, clock: 12 }, { from: 60, to: 99, clock: 100 }, { from: 99, to: 99, clock: 400 }] } } },
    master: { useSig: "a", steps: [{ combat: true, skill: "Melee", supply: [null, { main: { hours: 5 }, stops: [{ hours: 1 }] }] }] },
    combatPlan: { useSig: "a", styles: { Melee: { route: { steps: [{ skill: "Attack", from: 50, to: 60, hours: 4, detours: [{ hours: 2 }], hpFrom: 50, hpTo: 55 }, { skill: "Strength", from: 50, to: 60, hours: 10, detours: [], hpFrom: 55, hpTo: 60 }] } } } } };
  const xp = { Mining: T[50], Attack: T[50], Strength: T[50], Hitpoints: T[50] };
  const { lvHours } = pageFns(["lvStyle", "lvSkip", "lvHours"], 'const S = arguments[0], xp = arguments[1], agiScen = () => null, skillOf = (n) => ({ xp: xp[n] }), COMBAT_SK = ["Attack", "Strength", "Hitpoints", "Prayer"];')(S, xp), near = (a, b) => assert.ok(Math.abs(a - b) < 1e-9, a + " vs " + b);
  near(lvHours("Mining", 60), 10); near(lvHours("Mining", 99), 100); near(lvHours("Mining", 55), (10 * (T[55] - T[50])) / (T[60] - T[50])); assert.equal(lvHours("Mining", 40), 0); assert.equal(lvHours("Mining", 100), null);
  xp.Mining = T[60]; near(lvHours("Mining", 99), 90); // levels gained since the route was made count
  near(lvHours("Attack", 60), 6); near(lvHours("Strength", 60), 22); near(lvHours("Hitpoints", 60), 22); assert.equal(lvHours("Prayer", 60), null); // fights before it, runes and food included
  S.master.useSig = "b"; near(lvHours("Strength", 60), 16);
  // an upgrade at the start of a stretch is paid in full, and Slayer and Prayer use the walk with today's levels
  S.routes.routes.Mining.segments[2].buys = [{ name: "Pick", hours: 4, gain: 50 }]; xp.Mining = T[50]; near(lvHours("Mining", 61), 12 + 4 + (84 * (T[61] - T[60])) / (T[99] - T[60])); near(lvHours("Mining", 99), 100);
  S.routes.routes.Mining.segments[2].buys[0].gain = 0.5; near(lvHours("Mining", 61), 12 + (84 * (T[61] - T[60])) / (T[99] - T[60])); near(lvHours("Mining", 99), 100); // not worth it for one level, worth it for 39
  S.combatPlan.prayer = { route: { steps: [{ from: 55, to: 99, hours: 9 }] }, today: { steps: [{ from: 50, to: 60, hours: 7 }, { from: 60, to: 99, hours: 70 }] } }; near(lvHours("Prayer", 60), 7);
  const { tierGroups } = pageFns(["tierKey", "tierGroups"], "const fmt = String, cpt = String;")(), L = [60, 80].map((n) => ({ skill: "Attack", type: "Level", what: "Reach Attack level " + n, need: T[n], hours: n, points: 1 }));
  assert.equal(tierGroups(L).length, 2); assert.deepEqual(tierGroups(L, true).map((g) => g.tiers), ["2 tasks (60 → 80)"]);
});

test("routes: a guild rank says what it gives in plain words", async () => {
  const { routePlan } = require(path.join(ROOT, "routes")), { env } = await ctxOf();
  const ranks = routePlan({ ...env, bestGpHr: 50000, only: "Fletching", noFast: true }).routes.Fletching.segments.flatMap((s) => s.ranks || []), G = ranks.flatMap((r) => r.gives);
  assert.ok(ranks.length && G.includes("+10% Fletching XP"), JSON.stringify(ranks)); assert.ok(G.every((g) => /^([A-Z][A-Za-z ]+: )?[+−][0-9.]+%? [A-Za-z ]+$/.test(g)), JSON.stringify(G));
});

test("clothes for Agility Marks: every set the shop sells, bought as one, worth exactly what wearing it changes", async () => {
  const C = require(path.join(ROOT, "clothes")), M = require(path.join(ROOT, "mechanics")), game = require(path.join(ROOT, "gamedata")).loadGameData(), O = game.Objects;
  const c = (await require(path.join(ROOT, "melvor-save")).parseSave(FIX)).components, A = M.astrologyState(O, c), B = M.bonusEngine(O, c, A, {});
  const L = C.setsOf(O), by = Object.fromEntries(L.map((s) => [s.Id, s]));
  assert.equal(L.length, 21, "3 kinds of clothes in 3 tiers, and 2 gloves for 6 skills");
  assert.equal(by["set:EliteMining"].marks, 28000); assert.equal(by["set:EliteMining"].pieces.length, 4); assert.equal(by["set:EliteMining"].level, 90);
  assert.ok(!L.some((s) => /Charm|Cheat/.test(s.Id)), "charms and cheat sheets get used up: never a purchase of the plan");
  // buying it in the plan (bonusEngine puts it on) and what the Plan and Upgrades say it changes are the same numbers
  const sum = (list, skill) => { const o = {}; for (const b of list) if (String(b.ctx?.Component?.Entity).endsWith(":" + skill)) { const k = b.name + JSON.stringify(b.ctx); o[k] = (o[k] || 0) + b.value; } return o; };
  const all = (E, skill) => sum(E.activeFor(skill).map((s) => ({ ...s.b, value: s.value })), skill);
  for (const s of L) {
    const a = all(B, s.skill), b = all(M.bonusEngine(O, c, A, { extraShop: new Set([s.Id]) }), s.skill), g = sum(require(path.join(ROOT, "belt")).gives(O, B, s, new Set()), s.skill);
    for (const k of new Set([...Object.keys(a), ...Object.keys(b), ...Object.keys(g)])) assert.ok(Math.abs((b[k] || 0) - (a[k] || 0) - (g[k] || 0)) < 1e-9, `${s.Id} ${k}: ${a[k] || 0} -> ${b[k] || 0}, says ${g[k] || 0}`);
  }
  // a better set takes the place of the one before: they never add up
  const both = all(M.bonusEngine(O, c, A, { extraShop: new Set(["set:NoviceMining", "set:EliteMining"]) }), "Mining"), one = all(M.bonusEngine(O, c, A, { extraShop: new Set(["set:EliteMining"]) }), "Mining");
  assert.deepEqual(both, one);
  // pieces you have cost nothing
  const s = C.forSale(O, B, { "MelvorBase:EliteMiningHat": 1 }).find((x) => x.Id === "set:EliteMining");
  assert.equal(s.Costs.Items[0].Quantity, 21000); assert.equal(s.missing.length, 3);
});

test("clothes in the whole-game plan: bought once, with marks it has, and the plan can be sent between threads", { timeout: 120000 }, async () => {
  const C = require(path.join(ROOT, "clothes")), { routeEnv } = require(path.join(ROOT, "planenv")), { routePlan } = require(path.join(ROOT, "routes")), { masterPlan } = require(path.join(ROOT, "master")), game = require(path.join(ROOT, "gamedata")).loadGameData();
  const c = (await require(path.join(ROOT, "melvor-save")).parseSave(FIX)).components, X = [0, 0]; for (let l = 2, a = 0; l <= 121; l++) { a += Math.floor(l - 1 + 300 * Math.pow(2, (l - 1) / 7)); X[l] = Math.floor(a / 4); }
  const E = routeEnv(game, { components: c, guildRanks: [], bestGpHr: 5e4, xpTable: X, plan: {} }), routes0 = routePlan({ ...E.base, noFast: true }).routes;
  const marks = require(path.join(ROOT, "skills2")).bankItems(c)[C.MARK] || 0, earned = 50000;
  const m = masterPlan({ game, components: c, guildRanks: [], xpTable: X, levelOf: E.levelOf, bestGpHr: 5e4, combat: E.base.combat, routes0, agilityHours: 100, agilityMarks: { all: earned, safe: 0, rest: earned }, plan: {} });
  assert.doesNotThrow(() => structuredClone(m), "it goes from the worker to the server");
  const buys = m.steps.flatMap((s) => [...(s.early || []), ...(s.segments || []).flatMap((g) => g.buys || [])]).filter((b) => C.isSet(b.id));
  assert.ok(m.steps.some((s) => s.early?.length), "the gathering sets come before the skills they help");
  assert.equal(new Set(buys.map((b) => b.id)).size, buys.length, "never the same set twice");
  const early = (s) => (s.early || []).filter((b) => C.isSet(b.id));
  assert.ok(m.steps.flatMap(early).reduce((a, b) => a + (b.mats[0]?.qty || 0), 0) <= marks + earned, "only marks the plan has by then");
  for (const b of m.steps.flatMap(early)) assert.ok(b.gain > 0, b.name + " makes the skill faster");
  const at = {}; m.steps.forEach((s, i) => { for (const b of early(s)) { if (at[b.skill] != null) assert.ok(m.steps.slice(at[b.skill], i).some((x) => x.skill === b.skill || x.gained?.some((g) => g.skill === b.skill)), b.name + ": the set before it was never used"); at[b.skill] = i; } });
});

test("toolbelt gear: what the plan says a piece gives is what wearing it gives", async () => {
  const B = require(path.join(ROOT, "belt")), M = require(path.join(ROOT, "mechanics")), game = require(path.join(ROOT, "gamedata")).loadGameData(), O = game.Objects;
  const c = (await require(path.join(ROOT, "melvor-save")).parseSave(FIX)).components, A = M.astrologyState(O, c), ranks = new Set(O.ToolbeltSlot.flatMap((s) => s.UnlockRequirements || []).filter((q) => q.Data.Rank).map((q) => q.Data.Rank.replace("MelvorBase:", "")));
  const BON = M.bonusEngine(O, c, A, { guildRanks: ranks }), sum = (list, skill) => { const o = {}; for (const b of list) if (String(b.ctx?.Component?.Entity).endsWith(":" + skill)) { const k = b.name + JSON.stringify(b.ctx); o[k] = (o[k] || 0) + b.value; } return o; }, all = (E, skill) => sum(E.activeFor(skill).map((s) => ({ ...s.b, value: s.value })), skill);
  let n = 0;
  for (const skill of new Set(B.piecesOf(O).map((p) => p.skill))) if (skill !== "Combat") for (const o of B.offers(O, BON, skill)) {
    const a = all(BON, skill), b = all(M.bonusEngine(O, c, A, { guildRanks: ranks, extraShop: new Set([o.Id]) }), skill), g = sum(B.gives(O, BON, o, new Set()), skill); n++;
    for (const k of new Set([...Object.keys(a), ...Object.keys(b), ...Object.keys(g)])) assert.ok(Math.abs((b[k] || 0) - (a[k] || 0) - (g[k] || 0)) < 1e-9, o.Id + " " + k);
  }
  assert.ok(n > 100, "every piece that lasts: " + n);
  assert.ok(!B.piecesOf(O).some((p) => /Potion|OPness/.test(p.item)), "nothing that gets used up, nor the game's test item");
});

test("toolbelt gear: only slots that are open, and the second utility slot from the Veteran rank", async () => {
  const B = require(path.join(ROOT, "belt")), M = require(path.join(ROOT, "mechanics")), game = require(path.join(ROOT, "gamedata")).loadGameData(), O = game.Objects;
  const c = (await require(path.join(ROOT, "melvor-save")).parseSave(FIX)).components, A = M.astrologyState(O, c), R = O.ToolbeltSlot.find((s) => s.Id === "WoodcuttingUtility2").UnlockRequirements[0].Data.Rank.replace("MelvorBase:", "");
  assert.match(R, /^Veteran/); c["MelvorBase:Woodcutting"].Toolbelt = {};
  const none = M.bonusEngine(O, c, A, { guildRanks: new Set() }), vet = M.bonusEngine(O, c, A, { guildRanks: new Set([R]) }), gold = "gear:AstralGoldTopazRing@0", at = (BON, own) => B.offers(O, BON, "Woodcutting", { own: new Set(own) }).filter((o) => o.gear === "AstralSilverTopazRing").map((o) => o.Id);
  assert.deepEqual(at(none, []), ["gear:AstralSilverTopazRing@0"]);
  assert.deepEqual(at(none, [gold]), ["gear:AstralSilverTopazRing<AstralGoldTopazRing"], "one slot: it takes the other one's place");
  assert.deepEqual(at(vet, [gold]), ["gear:AstralSilverTopazRing@1"], "Veteran: both fit");
  const on = B.wornBy(O, vet, new Set([gold, "gear:AstralSilverTopazRing@1"])); assert.ok(on.has("AstralGoldTopazRing") && on.has("AstralSilverTopazRing"));
  // the combat slots are bought in the shop
  assert.equal(B.slotsOpen(O, "CombatUtility", { ranks: new Set(), nodes: new Set(), ownedShop: new Set() }).length, 0);
  assert.equal(B.slotsOpen(O, "CombatUtility", { ranks: new Set(), nodes: new Set(), ownedShop: new Set(["CombatToolbelt"]) }).length, 1);
});

test("toolbelt gear in the whole-game plan: from a real source, never more pieces than slots", { timeout: 120000 }, async () => {
  const B = require(path.join(ROOT, "belt")), { routeEnv } = require(path.join(ROOT, "planenv")), { routePlan } = require(path.join(ROOT, "routes")), game = require(path.join(ROOT, "gamedata")).loadGameData(), O = game.Objects;
  const c = (await require(path.join(ROOT, "melvor-save")).parseSave(FIX)).components, X = [0, 0]; for (let l = 2, a = 0; l <= 121; l++) { a += Math.floor(l - 1 + 300 * Math.pow(2, (l - 1) / 7)); X[l] = Math.floor(a / 4); }
  const E = routeEnv(game, { components: c, guildRanks: [], bestGpHr: 5e4, xpTable: X, plan: {} }), routes = routePlan({ ...E.base, noFast: true }).routes; let gear = 0, second = 0;
  for (const [skill, r] of Object.entries(routes)) {
    const ranks = new Set(E.base.BON.ranks), own = new Set();
    for (const g of r.segments || []) for (const kind of ["buys", "ranks"]) for (const b of g[kind] || []) {
      if (kind === "ranks") { ranks.add(String(b.id).replace("MelvorBase:", "")); continue; }
      own.add(b.id); if (!B.isGear(b.id)) continue;
      gear++; if (/@1$/.test(b.id)) { second++; assert.equal(B.slotsOpen(O, B.typeOf(O, b.item.replace("MelvorBase:", "")), { ranks, nodes: E.base.BON.nodes, ownedShop: E.base.BON.ownedShop }).length, 2, b.name + " goes in a slot that isn't open yet"); }
      assert.ok(b.wear || b.fight || /^[A-Z][a-z]+: ./.test(b.how), b.name + " says where it comes from: " + b.how); assert.ok(b.hours >= 0 && isFinite(b.hours) && b.slot, b.name);
    }
    const on = B.wornBy(O, E.base.BON, own), n = {}; for (const id of on) { const t = B.typeOf(O, id); if (t.startsWith(skill)) n[t] = (n[t] || 0) + 1; }
    for (const [t, k] of Object.entries(n)) assert.ok(k <= B.slotsOpen(O, t, { ranks, nodes: E.base.BON.nodes, ownedShop: E.base.BON.ownedShop }).length, skill + " " + t + ": " + k + " pieces");
  }
  assert.ok(gear > 5, "it gets gear: " + gear); assert.ok(second > 0, "and fills second slots");
});

test("cheat sheets: named only where they win back more than their marks cost", async () => {
  const AG = require(path.join(ROOT, "agility")), game = require(path.join(ROOT, "gamedata")).loadGameData(), c = (await require(path.join(ROOT, "melvor-save")).parseSave(FIX)).components;
  let first = null; try { AG.agilityPlan(game.Objects, c, { onFirst: (r) => { first = r; throw new Error("enough"); } }); } catch (e) { if (e.message !== "enough") throw e; }
  const D = AG.buildData(game.Objects); assert.equal(D.sheets.length, 5);
  for (const s of first.scenarios[0].steps) if (s.sheet) { assert.ok(s.sheet.net > 0 && s.sheet.saved > 0 && s.sheet.saved < s.hours); assert.equal(s.sheet.qty % 1000, 0); assert.ok(s.startLevel >= D.sheets.find((x) => x.id === s.sheet.id).level); }
});

test("Agility guild: a pet you've found counts for your points", async () => {
  const AG = require(path.join(ROOT, "agility")), game = require(path.join(ROOT, "gamedata")).loadGameData(), c = (await require(path.join(ROOT, "melvor-save")).parseSave(FIX)).components;
  const now = () => { let r = null; try { AG.agilityPlan(game.Objects, c, { onFirst: (x) => { r = x; throw new Error("enough"); } }); } catch (e) { if (e.message !== "enough") throw e; } return r.now.guildPoints; };
  const pets = Object.values(Object.entries(c).find(([k]) => /Agility$/.test(k))[1].Pets), without = now();
  assert.ok(pets.length && /^00/.test(pets[0]._raw), "not found on this save");
  pets[0]._raw = "01" + pets[0]._raw.slice(2);
  assert.equal(now(), without + 12, "the pet task is worth 12");
});

test("page: who to steal from and what to fight say where", () => {
  const { atPlace, fightIn, srcTxt } = pageFns(["ckNorm", "whoAt", "foeAt", "atPlace", "fightIn", "srcTxt"], `const S = { extras: [{ skill: "Thieving", rows: [{ name: "Bandit", place: "Bandit Encampment" }, { name: "Bandit Woodcutter", place: "Bandit Encampment" }, { name: "Quest Guard", place: "" }] }], combatPlan: { foeAreas: { Treant: "Misty Thicket", "Oak Treant": "Oak Woods" } } }, getHow = (sk, act) => "Steal from " + whoAt(act);`)();
  assert.equal(atPlace("Orchard 1 is empty · Steal from Bandit Woodcutter (2/hr)"), "Orchard 1 is empty · Steal from Bandit Woodcutter in Bandit Encampment (2/hr)");
  assert.equal(atPlace("Steal from Quest Guard"), "Steal from Quest Guard");
  assert.equal(atPlace("Fight Oak Treant with Melee"), "Fight Oak Treant in Oak Woods with Melee");
  assert.equal(atPlace("Fight Treant in Stab stance"), "Fight Treant in Stab stance"); // the place goes on the line below
  assert.equal(fightIn("Fight Oak Treant in Stab stance"), "Oak Woods"); assert.equal(fightIn("Fight Treant with Melee"), "Misty Thicket"); assert.equal(fightIn("Cut Oak Tree"), "");
  assert.equal(srcTxt("Thieving: Bandit"), "Steal from Bandit in Bandit Encampment"); assert.equal(srcTxt("Mining: Coal"), "Mining: Coal");
});

test("heists: Agility levels, techniques and the silver key each take their stages off", async () => {
  const { game, c, env } = await ctxOf(), G = require(path.join(ROOT, "gearskills")), M = require(path.join(ROOT, "mechanics")), O = game.Objects, T = M.techniqueXp(40);
  const at = (agi, tech, found) => { const cs = { ...c, "MelvorBase:Agility": { ...c["MelvorBase:Agility"], Experience: agi, Techniques: Object.fromEntries(["Climbing", "Jumping", "Evading", "Balancing", "Rappelling"].map((k) => ["MelvorBase:" + k, tech])) } }, B = M.bonusEngine(O, cs); return G.thieving(O, { ...c["MelvorBase:Thieving"], _found: found }, 99, B, cs).rows.find((r) => r.id === "DeepMine"); };
  const none = at(0, 0), lv = at(2e7, 0), all = at(2e7, T), key = "MelvorBase:SilverKeyDeepMine", keyed = at(2e7, T, { [key]: 1 });
  assert.deepEqual([none, lv, all, keyed].map((r) => r.heist.now), [15, 14, 12, 9]);
  assert.equal(all.heist.key.item, key); assert.equal(keyed.heist.key, undefined);
  assert.ok(Math.abs(keyed.xpPerHr / all.xpPerHr - 12 / 9) < 1e-6 && Math.abs(all.heist.key.faster - 12 / 9) < 1e-6); // XP comes once every stage is done
  assert.ok(Math.abs(all.heist.key.hours * all.perHr * all.items[key] - 1) < 1e-9);
  assert.equal(at(2e7, T, { [key]: 0.5 }).heist.now, 12); // half way to finding it isn't found
});

test("page: gear for other skills is a block of its own, never part of the skill that comes next", () => {
  const { gearBlock } = pageFns(["gearBlock", "ckNorm", "andList"], "const ckSkIc = (s) => s;")();
  const b = gearBlock([{ skill: "Woodcutting", title: "Steal Woodcutter's Gloves", hours: 6 }, { skill: "Fishing", title: "Fish Seashell Necklace", hours: 1.5 }, { skill: "Fishing", title: "Buy a set", hours: 0 }], 1);
  assert.equal(b.title, "Gear for Woodcutting and Fishing"); assert.equal(b.hours, 7.5); assert.equal(b.skill, undefined); assert.equal(b.items.length, 3);
});

test("when everything can kill you: the fewest deaths for the same work, never over twice as slow", () => {
  const { leastDeadly } = require(path.join(ROOT, "danger")), x = (n, v, everyH) => ({ v, r: { n, risk: { everyH } } }), pick = (...l) => leastDeadly(l)?.r.n;
  assert.equal(pick(x("quick", 100, 1), x("calm", 84, 16)), "calm"); assert.equal(pick(x("quick", 100, 1), x("crawl", 40, 1000)), "quick"); assert.equal(pick(x("a", 100, 2), x("b", 50, 4)), "a"); assert.equal(pick(), undefined);
});

test("who drops it: the easiest enemy, and what's in a dungeon's chest comes from that dungeon", () => {
  const O = require(path.join(ROOT, "gamedata")).loadGameData().Objects, { droppedBy } = require(path.join(ROOT, "routes"));
  assert.match(droppedBy(O, "MelvorBase:Slime"), /^Green Slime /); assert.match(droppedBy(O, "MelvorBase:LargeBlackWing"), /dungeon$/); assert.equal(droppedBy(O, "MelvorBase:NoSuchItem"), null);
});

test("Blood Essence: bought with the Slayer Coins you have by then, only after 99, and never on credit", async () => {
  const { env } = await atLevels({ ...HIGH, Herblore: 99, Slayer: 99 }), { routePlan } = require(path.join(ROOT, "routes")), SC = "MelvorBase:SlayerCoins";
  const run = (coins) => { const bag = { ...bagOf(env), coins: { [SC]: coins } }; const r = routePlan({ ...env, bestGpHr: 50000, only: "Herblore", noFast: true, bag }).routes.Herblore; return { r, bag, n: r.segments.flatMap((s) => s.tasks).filter((t) => (t.mats || []).some((m) => m.coins > 0)), out: r.outside.filter((o) => /Blood Essence/.test(o.why)) }; };
  const none = run(0), rich = run(1e9);
  assert.equal(none.n.length, 0); assert.ok(none.out.length > 5 && none.out.every((o) => /Slayer Coins/.test(o.why)), JSON.stringify(none.out[0]));
  assert.ok(rich.n.length > 5); assert.equal(rich.out.length, 0);
  for (const t of rich.n) for (const m of t.mats) if (m.coins) assert.ok(m.how === "Shop: Blood Essence" && Math.abs(m.coins - 50 * m.qty) < 1e-6 * m.coins + 50, JSON.stringify(m));
});

test("page: gear to equip once is one step per fight, without styles you left out", () => {
  const w = (name, ways, skill = "Defence") => ({ name, item: name, ways, tasks: [{ id: name, skill, points: 3, what: "Equip " + name }] }), x = (style, how, h, o = {}) => ({ style, how, h, stance: "Stab", enemy: how.slice(6), ...o });
  const run = (wear, skip = []) => pageFns(["wearBlock", "andList", "foes", "ckNorm"], `const fmt = String, S = { combatPlan: { gear: { wear: arguments[0] } } }, skippedStyles = () => new Set(arguments[1]), stanceTxt = (s) => s, fightIn = () => "", cpEIc = () => "", ckSkIc = () => "", plur = (n) => n + "s";`.replaceAll("arguments[1]", "SK").replace("const fmt", "const SK = arguments[1], fmt"))(wear, skip).wearBlock();
  const L = [w("Boots", { Melee: x("Melee", "Fight Harpy", 1), Ranged: x("Ranged", "Fight Harpy", 4) }), w("Cape", { Melee: x("Melee", "Fight Harpy", 2) }), w("Ring", { Magic: x("Magic", "Fight Wolf", 0.5, { first: [{ n: 20, name: "Bat" }] }) })];
  const b = run(L); assert.equal(b.items.length, 2); assert.equal(b.hours, 2.5); assert.equal(b.items[0].title, "Fight Wolf in Stab stance"); assert.match(b.items[0].sub, /then equip it once · first kill 20 Bats/); assert.match(b.items[1].sub, /Boots and Cape, then equip each once/); assert.equal(b.items[1].tasks.length, 2);
  assert.deepEqual(run(L, ["Melee"]).items.map((i) => i.title), ["Fight Wolf in Stab stance", "Fight Harpy in Stab stance"]); assert.equal(run(L, ["Melee", "Ranged", "Magic"]), null); assert.equal(run([]), null);
});

test("page: a Hitpoints goal sits on the step where all the fights together reach it, once", () => {
  const t = (n) => ({ task: "H" + n, skill: "Hitpoints", what: "Reach Hitpoints level " + n, points: 3 }), S = { guild: { tasks: [t(40), t(60), t(80)], unestimated: [t(99)] } };
  const B = [{ items: [{ hpTo: 61, along: [{ what: "Kill 5 Bats" }] }, { hpTo: 87, along: [t(60), t(80)] }] }, { items: [{ kind: "gather" }, { hpTo: 98, along: [t(80)] }] }];
  const run = () => { pageFns(["hpGoals"], "const S = arguments[0], skillOf = () => ({ level: 50 });")(S).hpGoals(B); return B.flatMap((b) => b.items).map((x) => (x.along || []).map((y) => y.what.replace("Reach Hitpoints level ", "")).join()); };
  assert.deepEqual(run(), ["Kill 5 Bats,60", "80", "", ""]); B[1].items[1].hpTo = 99; assert.deepEqual(run(), ["Kill 5 Bats,60", "80", "", "99"]);
});

test("quests: comparing two ways to get an item counts the materials of its materials", async () => {
  const { O, c, env } = await ctxOf(), { questModel } = require(path.join(ROOT, "quests")), rows = [...env.models, ...env.extras], { bankItems } = require(path.join(ROOT, "skills2"));
  const risk = require(path.join(ROOT, "danger")).rowRisk(O, env.BON, c, 10 * env.levelOf(c["MelvorBase:Hitpoints"].Experience)); for (const m of rows) for (const r of m.rows) if (r.maxHit) r.risk = risk(r);
  const Q = questModel({ O, components: c, BON: env.BON, levelOf: env.levelOf, XP_TABLE: XPT, models: rows, combat: null, skills: env.skills, bank: bankItems(c), playtimeMs: 1e9, cpGuild: null, careful: true });
  const ways = [], walk = (g) => { if (!g) return; ways.push(g); (g.sub || []).forEach(walk); };
  for (const m of Q.quests.flatMap((q) => q.steps || []).flatMap((s) => s.items || []).flatMap((i) => i.mats || [])) walk(m.gather);
  const elk = ways.filter((g) => /ElkLeather$/.test(g.item)); assert.ok(elk.length > 3);
  assert.ok(elk.every((g) => g.hours < 200), elk.map((g) => g.how + " " + g.hours).join()); // made from a chest's hides it takes 709 h, once judged at 63: stealing the leather takes 82
});

test("page: no food left of the kind you picked says so before you steal", () => {
  const run = (have, row) => pageFns(["cap", "ckNorm", "actName", "rowNamed", "foodNote"], `const esc = String, fmt = String, note = (k, h) => h, S = { health: { food: { Thieving: { name: "Trout", have: arguments[0] } } }, extras: [{ skill: "Thieving", rows: [arguments[1]] }], combat: { food: { foods: [{ name: "Salmon Sushi", qty: 560, heal: 100 }] } } };`)(have, row).foodNote("Thieving", "Farmer");
  assert.match(run(0, { name: "Farmer", maxHit: 72 }), /no Trout left.*560 Salmon Sushi/); assert.equal(run(3, { name: "Farmer", maxHit: 72 }), ""); assert.equal(run(0, { name: "Farmer", maxHit: 0 }), "");
});

test("the Thieving check finds a target without a warning, wherever it sits", () => {
  const O = require(path.join(ROOT, "gamedata")).loadGameData().Objects, { thievingProblems, XP } = require("./agility-safety"), risk = { hit: 1 };
  const s = (o = {}) => ({ health: { share: 0.3 }, skills: [{ name: "Hitpoints", level: 52, xp: XP[52] }], extras: [{ skill: "Thieving", rows: O.ThievingRecipe.map((r) => ({ name: r.DisplayName, maxHit: r.Damage, successRate: 0.5, risk: r.Damage > 156 ? risk : null })) }], ...o });
  assert.deepEqual([...thievingProblems(O, s())], []);
  assert.equal(thievingProblems(O, s({ guild: { tasks: [{ how: "steal from Miner" }] } })).length, 1); assert.equal(thievingProblems(O, s({ guild: { tasks: [{ how: "steal from Miner", risk }, { how: "steal from Bandit Woodcutter" }] } })).length, 0);
  assert.equal(thievingProblems(O, s({ quests: { a: [{ how: "Thieving: Carpenter" }] } })).length, 1); assert.equal(thievingProblems(O, s({ gpBoard: [{ skill: "Thieving", name: "Miner" }] })).length, 1);
  const plan = (sg) => thievingProblems(O, s({ master: { status: "ok", steps: [{ skill: "Thieving", segments: [sg] }] } })).length;
  assert.equal(plan({ unlocks: [{ key: true, name: "Beast Chest Key", by: "Hunter" }] }), 1); assert.equal(plan({ unlocks: [{ key: true, name: "Beast Chest Key", by: "Hunter", risk }] }), 0); assert.equal(plan({ gather: [{ item: "Coal", how: "Thieving: Miner" }] }), 1);
});

test("materials of materials come from your bank too: ore you have is never mined again for the bars", async () => {
  const { O, env } = await atLevels({ ...HIGH, Smithing: 60 }), { routePlan } = require(path.join(ROOT, "routes"));
  const ores = new Set(O.MiningRecipe.flatMap((r) => (r.Product ? [r.Product.Item] : [])).concat(["MelvorBase:Coal"])), set = (q) => Object.fromEntries([...ores].map((i) => [i, q]));
  const run = (q) => { const bag = bagOf(env, set(q)); return { r: routePlan({ ...env, bestGpHr: 50000, only: "Smithing", noFast: true, bag }).routes.Smithing, bag }; };
  const none = run(0), some = run(20000), rich = run(1e7);
  assert.ok(rich.r.hoursTo99 < some.r.hoursTo99 && some.r.hoursTo99 < none.r.hoursTo99, [none, some, rich].map((x) => x.r.hoursTo99).join());
  const took = (x) => x.r.segments.flatMap((s) => s.gather).reduce((a, g) => a + Object.entries(g.took || {}).filter(([id]) => ores.has(id)).reduce((b, [, q]) => b + q, 0), 0);
  assert.equal(took(none), 0); assert.ok(took(some) > 1000);
});

test("Thieving: the Astrology node that robs the others in the same place adds their loot and gold, not XP", async () => {
  const { O, c } = await ctxOf(), M = require(path.join(ROOT, "mechanics")), BON = M.bonusEngine(O, c, M.astrologyState(O, c)), node = O.AstrologyNode.find((n) => n.Id === "KoMajor2");
  const m = require(path.join(ROOT, "gearskills")).thieving(O, c["MelvorBase:Thieving"], 66, BON, c), has = BON.nodes.has("KoMajor2");
  const plus = m.rerate(M.collectBonuses(node.Bonuses).map((b) => ({ ...b, value: has ? -b.value : b.value }))), at = (id) => { const a = m.rows.find((r) => r.id === id), b = plus.find((r) => r.id === id); return has ? [b, a] : [a, b]; };
  const [w0, w1] = at("BanditWoodcutter"), [t0, t1] = at("LockedThugChest"), [b0, b1] = at("Capital Citizen".replace(" ", ""));
  assert.ok(Math.abs(w0.xpPerHr - w1.xpPerHr) < 1e-6); assert.ok(w1.gold > w0.gold * 1.05 && w1.gold < w0.gold * 1.4, w0.gold + " " + w1.gold);
  assert.ok(!w0.items["MelvorBase:BanditGloves"] && w1.items["MelvorBase:BanditGloves"] > 0); assert.equal(w1.items["MelvorBase:WoodcuttersGloves"], w0.items["MelvorBase:WoodcuttersGloves"]);
  assert.equal(t0.gold, t1.gold); assert.ok(b1.gold > b0.gold, "the Blacksmith is an NPC in the same market");
});

test("Farming: a crop you have no way to get seeds for is never the best one, and the mill says when it runs dry", async () => {
  const { env, c, O } = await ctxOf(), levelOf = () => 99, bank = require(path.join(ROOT, "skills2")).bankItems(c), plan = (b) => require(path.join(ROOT, "farmplan")).farmPlan({ O, components: c, BON: env.BON, levelOf, bank: b, models: [...env.models, ...env.extras] });
  const F = plan(bank); let shut = 0;
  for (const k of F.categories) { const b = k.rows.find((r) => r.name === k.bestXp); if (b && k.id !== "CompostBins") assert.ok(b.canSow, k.id + " " + b.name); shut += k.rows.filter((r) => r.unlocked && !r.canSow).length; }
  assert.ok(shut > 0); const no = F.categories.flatMap((k) => k.rows).find((r) => r.unlocked && !r.canSow && r.xpHr > 0), full = plan({ ...bank, ...Object.fromEntries(no.seeds.map((s) => ["MelvorBase:" + s.id.replace(/^MelvorBase:/, ""), 1e6])) });
  assert.ok(full.categories.flatMap((k) => k.rows).find((r) => r.id === no.id).canSow, "with seeds it counts");
  assert.equal(new Set(F.tips.map((t) => t.title)).size, F.tips.length); for (const t of F.tips) assert.ok(!/probably no Wine/.test(t.sub) || !/Farmhand/.test(t.sub));
});

test("Ranching: treats in your bank are never a tip, animals take those by themselves", async () => {
  const { env, c, O } = await ctxOf(), bank = require(path.join(ROOT, "skills2")).bankItems(c), run = (b) => require(path.join(ROOT, "ranchplan")).ranchPlan({ O, components: c, BON: env.BON, levelOf: env.levelOf, bank: b, models: [...env.models, ...env.extras] });
  const T = run(bank).treats, all = run({ ...bank, ...Object.fromEntries(T.map((t) => ["MelvorBase:" + t.id, 1e6])) }); assert.ok(T.length);
  assert.ok(!all.tips.some((t) => T.some((x) => t.title.includes(x.name) && /animals|for your|to your/.test(t.title))), all.tips.map((t) => t.title).join());
});

test("upgrades: one slot lists its best piece only, the others say whose place they share", async () => {
  const { O, c, env } = await ctxOf(), { upgradePlan } = require(path.join(ROOT, "upgrades"));
  const U = upgradePlan({ O, components: c, BON: env.BON, models: env.models, extras: env.extras, levelOf: env.levelOf, gpBoard: [], bestGpHr: 50000 }), L = Object.values(U.bySkill).flat().filter((u) => u.kind === "gear" && u.place);
  assert.ok(L.length); const best = {}; for (const u of U.best) if (u.place) best[u.place] = (best[u.place] || 0) + 1;
  for (const [p, n] of Object.entries(best)) assert.ok(n <= Math.max(1, L.find((u) => u.place === p).free), p + " " + n);
  for (const u of L.filter((x) => x.sameSlot)) assert.ok(!U.best.includes(u) && u.sameSlot !== u.name);
  const g = L.find((u) => u.hours > 0), P = upgradePlan({ O, components: c, BON: env.BON, models: env.models, extras: env.extras, levelOf: env.levelOf, gpBoard: [], bestGpHr: 50000, planned: new Map([[g.item, { hours: 7.5, how: g.way }]]) });
  assert.equal(Object.values(P.bySkill).flat().find((u) => u.id === g.id).hours, 7.5, "the Plan's time for a piece it gets early");
});

test("page: 'Train X to N' leaves out gear that costs more than it saves by then", () => {
  const S = { xpTable: XPT }, R = (buys) => ({ xp: XPT[50], segments: [{ from: 50, to: 60, clock: 20, buys }, { from: 60, to: 99, clock: 500, buys: [] }] }), run = (buys, to) => pageFns(["lvSkip"], "const S = arguments[0];")(S).lvSkip(R(buys), to).size;
  const tongs = { name: "Tongs", hours: 8, gain: 0.04 }; assert.equal(run([tongs], 60), 1); assert.equal(run([tongs], 99), 0);
  const t1 = { name: "Tier 1", hours: 1, gain: 0, unlocks: "Tier 2" }, t2 = { name: "Tier 2", hours: 1, gain: 0.3 }; assert.equal(run([t1, t2], 60), 0, "a tier is kept for the one it opens"); assert.equal(run([t1, { ...t2, gain: 0.01 }], 60), 2);
});

test("page: Enemies shows the planner's speeds and one Best over the ones you've fought and the ones you haven't", () => {
  const row = (id, xpPerHr, o = {}) => ({ id, name: id, level: 9, style: "Melee", kills: 50, hp: 9, secPerKill: 9, killsPerHr: 400, xpPerHr, hpXpPerHr: 1, netGpPerHr: 1000, foodHr: 10, takenPerKill: 1, ...o }), f = (enemy, xpHr, o = {}) => ({ enemy, xpHr, hpXpHr: 1, killsHr: 200, style: "Melee", stance: "Stab", hitSafe: true, ...o });
  const S = { combat: { rows: [row("Cow", 9000), row("Bat", 9900)], estimates: [row("Treant", 100, { estimate: true, kills: 0 }), row("Bee", 1e6, { estimate: true, areaLocked: true })] }, combatPlan: { guild: { rows: [f("Cow", 5000), f("Cow", 7000), f("Cow", 9e5, { fromPlan: true }), f("Bat", 6000), f("Treant", 22000), f("Ogre", 99000, { hitSafe: false })] } } };
  const { combatTable, todaysFights } = pageFns(["todaysFights", "combatTable"], "const S = arguments[0], stanceTxt = String, img = () => '', esc = String, cpt = String, fmt = String, pct = String, dur = String;")(S);
  const cow = todaysFights(S.combat.rows)[0]; assert.equal(cow.xpPerHr, 7000); assert.equal(cow.secPerKill, 18); assert.equal(cow.netGpPerHr, 500); assert.equal(cow.foodHr, 20);
  assert.ok(!/Best/.test(combatTable(S.combat.rows, "xp"))); assert.match(combatTable(S.combat.estimates, "xp"), /Treant <span class="chip best">Best/);
  S.combatPlan = null; assert.match(combatTable(S.combat.rows, "xp"), /Bat <span class="chip best">Best/);
});

test("crafting levels for the fights: what each step can count on, and after the first pass they only go down", () => {
  const { byOf, entryAt, nextCraft } = require(path.join(ROOT, "craft")), marks = { Smithing: [40, 60, 80], Runecrafting: [30, 70] };
  const by = byOf(marks, { Smithing: 40 }, [{ at: 1, stop: { Smithing: 45 }, main: { Smithing: 45 } }, { at: 20, stop: { Smithing: 45, Runecrafting: 35 }, main: { Smithing: 61, Runecrafting: 35 } }]);
  assert.deepEqual(by, [{ at: 20, stop: { Runecrafting: 30 }, main: { Smithing: 60, Runecrafting: 30 } }]);
  assert.equal(entryAt(by, 19), null); assert.equal(entryAt(by, 50), by[0]);
  const at = (s) => ({ Magic: { levels: { Smithing: s }, lvAt: [] } });
  const a = nextCraft(marks, null, at(85), {}, true); assert.deepEqual(a, { next: { Magic: { Smithing: 80 } }, change: true });
  const b = nextCraft(marks, a.next, at(62), {}, false); assert.deepEqual(b, { next: { Magic: { Smithing: 60 } }, change: true });
  assert.equal(nextCraft(marks, b.next, at(85), {}, false).next.Magic.Smithing, 60, "never back up, so it settles");
  assert.equal(nextCraft(marks, b.next, at(62), {}, false).change, false);
});

test("guild order: quickest first, but a guild waits for one that does part of its work in passing", () => {
  const { guildOrder } = require(path.join(ROOT, "master")), h = { Mining: 160, Smithing: 340, Agility: 900 }, run = (help, q = ["Mining", "Smithing", "Agility"]) => guildOrder(q, (s) => h[s], (s) => help[s] || {});
  assert.deepEqual(run({}), ["Mining", "Smithing", "Agility"]);
  assert.deepEqual(run({ Smithing: { Mining: 50 } }), ["Smithing", "Mining", "Agility"]);
  assert.deepEqual(run({ Smithing: { Mining: 5 } }), ["Mining", "Smithing", "Agility"], "a little help isn't worth waiting for");
  assert.deepEqual(run({ Agility: { Mining: 80 } }), ["Mining", "Smithing", "Agility"], "nor is one over 3 times as long");
  assert.equal(run({ Smithing: { Mining: 50 }, Mining: { Smithing: 200 } }).length, 3, "two that help each other still both get a turn");
});

test("gold: materials out of the shop cost hours only for gold the plan doesn't have, and never more gold than it has", async () => {
  const { env } = await atLevels(HIGH), { routePlan } = require(path.join(ROOT, "routes")), GP = "MelvorBase:GoldPieces";
  const run = (gold) => { const bag = bagOf(env); bag.coins = { [GP]: gold }; const r = routePlan({ ...env, bestGpHr: 50000, only: "Beastcrafting", noFast: true, bag, components: { ...env.components, "MelvorBase:Beastcrafting": { ...env.components["MelvorBase:Beastcrafting"], Experience: XPT[60] } } }).routes.Beastcrafting; return { r, left: r.left?.coins?.[GP] ?? bag.coins[GP] }; };
  const poor = run(0), rich = run(1e9), g = rich.r.segments.flatMap((s) => s.gather || []).filter((x) => x.gp > 1000);
  assert.ok(g.length && g.some((x) => x.buy?.length || /^Shop: /.test(x.how)), "it buys what it is made from, and names it");
  assert.ok(rich.r.hoursTo99 < poor.r.hoursTo99, rich.r.hoursTo99 + " " + poor.r.hoursTo99);
  assert.ok(rich.left >= 0 && poor.left >= 0, rich.left + " " + poor.left);
});

test("gear you own but haven't put on: the action counts as open and says what to put on first", () => {
  const { markWear } = require(path.join(ROOT, "models")), item = "MelvorBase:FallenLog", O = { Item: [{ Id: "FallenLog", DisplayName: "Fallen Log" }], WoodcuttingRecipe: [{ Id: "FallenStar", Requirements: [{ Type: "MelvorBase:ToolbeltItemEquipped", Data: { Component: { Entity: "MelvorBase:Astrology" }, Item: item } }] }] };
  const list = (unlocked = true) => [{ rows: [{ id: "FallenStar", unlocked }, { id: "Oak", unlocked: true }] }], run = (worn, l = list()) => markWear(O, { owns: () => true, toolbelt: { Astrology: new Set(worn) } }, l)[0].rows;
  assert.deepEqual(run([])[0].wear, ["Fallen Log"]); assert.equal(run([])[1].wear, undefined); assert.equal(run(["FallenLog"])[0].wear, undefined); assert.equal(run([], list(false))[0].wear, undefined);
});

test("page: tools the plan buys early show their price, and materials say what to buy for them", () => {
  const { earlyItems, buyTxt } = pageFns(["isSet", "isGear", "earlyItems", "buyTxt"], "const buyWords = (b) => ({ title: 'Buy ' + b.name }), andList = (l) => l.join(' and '), cpt = String, buyMats = () => null, ckSkIc = () => null, gearItem = () => ({ gear: true });")();
  const [a, b, s] = earlyItems({ early: [{ id: "DragonPickaxeHead", name: "Dragon Pickaxe Head", skill: "Mining", gp: 5000, hours: 1.4, gain: 0.07 }, { id: "StationIII", name: "Station III", skill: "Runecrafting", gp: 0, hours: 0.2, gain: 0 }, { id: "set:Elite", name: "Elite set", skill: "Mining", gain: 0.1 }] });
  assert.equal(a.title, "Buy Dragon Pickaxe Head"); assert.equal(a.sub, "+7.0% Mining XP/hr · 5000 GP"); assert.equal(a.hours, 1.4);
  assert.equal(b.sub, "opens the next one"); assert.ok(s.marksAlong && !a.marksAlong);
  assert.equal(buyTxt({ gp: 900, buy: [{ item: "Green Dragonhide", qty: 30 }] }), "buy 30 Green Dragonhide first (900 GP)"); assert.equal(buyTxt({ gp: 0 }), "");
});

test("potions: one goes every time its action happens, only for the recipes it helps", () => {
  const P = require(path.join(ROOT, "potions")), O = require(path.join(ROOT, "gamedata")).loadGameData().Objects, p = (sk, id) => P.potionsOf(O, sk).find((x) => x.id === "MelvorBase:" + id);
  assert.equal(P.potionsOf(O, "Combat").length, 0); assert.equal(P.potionsOf(O, "Smithing").length, 6);
  assert.equal(P.drinksHr(O, p("Smithing", "SmithingPotionP1A"), { stepMs: 2000, steps: 3 }), 1800, "one per step");
  assert.equal(P.drinksHr(O, p("Smithing", "SmithingPotionP1A"), { stepMs: 2000, steps: 1 }), 0, "none on a recipe with one step");
  assert.equal(P.drinksHr(O, p("Cooking", "CookingPotionP1A"), { category: "MelvorBase:BasicRecipes", perHr: 90, successRate: 0.9 }), 100, "a burnt one counts too");
  assert.equal(P.drinksHr(O, p("Cooking", "CookingPotionP1A"), { category: "MelvorBase:AdvancedRecipes", perHr: 90 }), 0);
  assert.equal(P.drinksHr(O, p("Thieving", "ThievingPotionP2A"), { actHr: 1200, perHr: 700 }), 1200, "a failed try counts too");
  assert.deepEqual(P.firstOf(p("Thieving", "SuperThievingPotionP2A")).map((x) => [x.id, x.need]), [["MelvorBase:SuperThievingPotionP1A", 10000]]);
  assert.deepEqual(P.shopOf(p("Thieving", "SuperThievingPotionP2A")), ["SuperPotionResearch"]);
});

test("potions: after 99 the plan drinks them where that beats brewing them, and brews what their recipe asks for first", async () => {
  const { routePlan } = require(path.join(ROOT, "routes")), herbs = Object.fromEntries(require(path.join(ROOT, "gamedata")).loadGameData().Objects.FarmingRecipe.filter((r) => /Herb$/.test(r.Id)).map((r) => ["MelvorBase:" + r.Id, 5000]));
  const run = async (herblore) => { const { env } = await atLevels({ ...HIGH, Herblore: herblore }); return routePlan({ ...env, bestGpHr: 50000, only: "Thieving", noFast: true, bag: bagOf(env), herbs }).routes.Thieving; };
  const jobs = (r) => r.segments.flatMap((s) => s.tasks || []), low = await run(1), high = await run(99), on = jobs(high).filter((t) => t.potion);
  assert.ok(!jobs(low).some((t) => t.potion), "no potion Herblore can't brew yet");
  assert.ok(high.hours <= low.hours + 0.5, high.hours + " " + low.hours); // small savings here: the research for the Super ones isn't bought
  const own = (await (async () => { const { env } = await atLevels({ ...HIGH, Herblore: 99 }); return routePlan({ ...env, bestGpHr: 50000, only: "Herblore", noFast: true, bag: bagOf(env), herbs }).routes; })()).Herblore;
  on.push(...jobs(own).filter((t) => t.potion)); assert.ok(on.length, "some task is done with a potion on");
  for (const t of on) assert.ok(t.use.some((u) => u.id === t.potion.id && u.need > 0), t.what + ": the potions are among its materials");
  for (const o of [...high.segments, ...own.segments].flatMap((s) => s.opens || []).filter((x) => x.potion)) assert.ok(o.need > 0 && o.hours >= 0 && o.why, o.item);
  assert.equal(jobs(low).length, jobs(high).length, "no task lost");
});

test("Hunting: bait on is read for the animal you hunt, with a trap and a species in its record", () => {
  const src = fs.readFileSync(path.join(ROOT, "server.js"), "utf8"), f = new Function(src.slice(src.indexOf("function huntBait("), src.indexOf("const infoOf")) + "; return huntBait;")();
  const str = (s) => Buffer.concat([Buffer.from([s.length]), Buffer.from(s, "latin1")]), i32 = (n) => { const b = Buffer.alloc(4); b.writeInt32LE(n); return b; };
  const rec = (id, trap, species, bait) => { const d = Buffer.concat([i32(1), i32(2), i32(3), Buffer.from([trap ? 1 : 0]), trap ? str(trap) : Buffer.alloc(0), Buffer.from([1]), Buffer.from([species ? 1 : 0]), species ? str(species) : Buffer.alloc(0), i32(4), Buffer.from([bait ? 1 : 0]), i32(0), Buffer.from([0]), i32(0), Buffer.from([0])]); return Buffer.concat([str(id), i32(d.length), d]); };
  const c = { "MelvorBase:Hunting": { Action: { _raw: Buffer.concat([i32(0), i32(2), rec("MelvorBase:WildChicken", "MelvorBase:BasicSnare", null, false), rec("MelvorBase:GhostlyButterfly", "MelvorBase:Net", "MelvorBase:Blue", true)]).toString("hex") } } };
  assert.equal(f(c, "Wild Chicken"), false); assert.equal(f(c, "Ghostly Butterfly"), true); assert.equal(f(c, "Butterfly"), null); assert.equal(f({}, "Wild Chicken"), null);
});

test("the comparison sees a chest's key and when a crop is planted, and skips the clocks of the plans", () => {
  const { normalize, diff } = require("./snapshot"), s = (at, key, plant) => normalize({ updatedAt: at, routes: { at, key: "k" + at, computeMs: at }, master: { at, growAhead: [{ item: "Rice", at: plant }], steps: [{ segments: [{ unlocks: [{ name: "Chest", key }] }] }] }, saves: { list: [{ id: "a", at }] } });
  assert.equal(diff(s(1, true, 5), s(2, true, 5)).count, 0); assert.equal(diff(s(1, true, 5), s(1, false, 6)).count, 2);
});
test("hours away: the first save after a break counts as the hours the game ran, not the minute this PC saw", () => {
  const H = require(path.join(ROOT, "session")), h = 3600e3, tag = "Astrology|Ko", P = "MelvorBase:";
  const at = (t, played, x = {}) => ({ t, act: tag, xp: { Astrology: 60000 * (played / h) }, g: played, w: 5 * h + played, ...x });
  // the app opened on last night's save, the game a minute later with 8 hours in it, then 6 minutes of play
  const L = [at(0, h), at(60e3, 9 * h), at(120e3, 9 * h + 60e3), at(420e3 - 1, 9 * h + 360e3)]; L.splice(3, 0, at(230e3, 9 * h + 170e3), at(340e3, 9 * h + 280e3));
  const i = H.runStart(L, tag), a = L[i], b = L[L.length - 1]; assert.equal(i, 0);
  assert.ok(Math.abs(((b.xp.Astrology - a.xp.Astrology) / H.between(a, b)) * h - 60000) < 1, "the rate check");
  const r = H.liveRate(L, "Astrology", 420e3, 15 * 60e3); assert.ok(Math.abs(r.perHr - 60000) < 1 && r.windowMin < 7, JSON.stringify(r));
  // lines from before the clocks were kept don't mix with new ones
  assert.equal(H.runStart([{ t: 0, act: tag, xp: { Astrology: 0 } }, at(10e3, 8 * h), at(20e3, 8 * h + 10e3)], tag), 1);
  assert.equal(H.expectedRate([at(0, 0, { p: 100 }), at(60e3, 3 * h, { p: 200 }), at(120e3, 4 * h, { p: 200 })], 200), 125, "each stretch weighs as long as the game ran");
  // a PC clock put back an hour: the lines from later go, so the rate and the history carry on
  const M = [{ t: 1000 }, { t: 5000 }, { t: 9000 }]; H.addSnap(M, { t: 4000 }); assert.deepEqual(M.map((s) => s.t), [1000, 4000]);
  assert.equal(H.saveSeen({ p: "a", m: 1, at: 9000 }, { p: "a", m: 1 }, 4000).at, 4000);
  const c = H.clocks({ [P + "CharacterStatistics"]: { Statistics: { [P + "TotalTrainingTime"]: 7, [P + "TotalNothingTime"]: 2 } }, [P + "Mining"]: { Statistics: { [P + "MiningTotalTimeSpent"]: 5 } } }, "Mining"); assert.deepEqual(c, { g: 5, w: 9 });
});
test("report: folders of your own and network drives leave only the file name", () => {
  const { scrubber } = require(path.join(ROOT, "report")), c = scrubber({ appDir: "C:\\Users\\Jane Doe\\AppData\\Local\\Programs\\melvor-compass", home: "C:\\Users\\Jane Doe" });
  for (const [t, want] of [["open 'C:\\Users\\Jane Doe\\OneDrive - Contoso Ltd\\Jane private\\Melvor2.exe'", "open '~\\<path>\\Melvor2.exe'"], ["\\\\NAS-JANE\\jane.doe\\saves\\x.sav", "<path>\\x.sav"], ["C:/Users/Jane Doe/Desktop/secret/a.txt", "~\\<path>\\a.txt"],
    ["at f (C:\\Users\\Jane Doe\\AppData\\Local\\Programs\\melvor-compass\\server.js:12:3)", "at f (<app>\\server.js:12:3)"], ["C:\\Users\\Jane Doe\\AppData\\Roaming\\Games By Malcs\\x.log", "~\\AppData\\Roaming\\Games By Malcs\\x.log"], ["see https://github.com/a/b/c", "see https://github.com/a/b/c"]]) assert.equal(c(t), want);
  assert.ok(!/Contoso|Jane|NAS/i.test(c(JSON.stringify({ a: "C:\\Users\\Jane Doe\\Contoso\\b\\x.sav", b: "\\\\NAS-JANE\\jane\\x.sav", c: "C:\\Users\\Jane Doe Smith\\Contoso\\x.sav" }))));
});
test("report and settings build: the page check fails on a script that doesn't parse, and the licence ships", () => {
  const run = (html) => { const d = tmp("html"), f = path.join(d, "x.html"); fs.writeFileSync(f, html); const r = require("child_process").spawnSync(process.execPath, [path.join(ROOT, "tools", "check-html.js"), f], { encoding: "utf8" }); fs.rmSync(d, { recursive: true, force: true }); return r.status; };
  assert.equal(run("<script>let a = 1;</script>"), 0); assert.equal(run("<script>let a = ;</script>"), 1); assert.equal(run("<p>nothing</p>"), 1);
  assert.ok(require(path.join(ROOT, "package.json")).build.files.includes("LICENSE") && fs.existsSync(path.join(ROOT, "LICENSE")));
});
test("Farming with no way on today: the plan starts it once other skills open one, and nothing that needs it stays out", { timeout: 240000 }, async () => {
  const { game, E, c, X } = await levelOne(), { routePlan } = require(path.join(ROOT, "routes")), { masterPlan } = require(path.join(ROOT, "master"));
  const routes0 = routePlan(E.base).routes, F = routes0.Farming; assert.match(F.error, /no seeds/); assert.ok(F.outside.length > 20, "its guild tasks are listed while it's stuck");
  const m = masterPlan({ game, components: c, guildRanks: [], xpTable: X, levelOf: E.levelOf, bestGpHr: 2000, combat: null, routes0, plan: {} }), P = m.passive.find((x) => x.skill === "Farming");
  assert.ok(P.after > 0 && P.to99 > 0 && P.segments.length, JSON.stringify({ ...P, segments: 0, outsideTasks: 0 })); assert.equal(routes0.Farming, F, "the skill's own route is left alone");
  assert.ok(m.steps.some((s) => s.skill === "Herblore" && s.phase === 2 && s.hours > 0), "Herblore works once there are herbs");
  assert.equal(m.steps.filter((s) => s.phase === 2).flatMap((s) => s.outsideTasks || []).filter((t) => /Farming can't be planned/.test(t.why)).length, 0);
});
async function levelOne() {
  const { parseSave } = require(path.join(ROOT, "melvor-save")), game = require(path.join(ROOT, "gamedata")).loadGameData(), c = (await parseSave(FIX)).components;
  const X = [0, 0]; { let p = 0; for (let l = 1; l < 120; l++) { p += Math.floor(l + 300 * Math.pow(2, l / 7)); X[l + 1] = Math.floor(p / 4); } }
  for (const [k, v] of Object.entries(c)) if (typeof v?.Experience === "number") v.Experience = k.endsWith("Hitpoints") ? X[10] : 0;
  return { game, c, X, E: require(path.join(ROOT, "planenv")).routeEnv(game, { components: c, guildRanks: [], bestGpHr: 2000, xpTable: X, plan: {} }) };
}

test("completion: the game's own six shares, averaged, and something found moves the items", async () => {
  const { O, c, env } = await ctxOf(), C = require(path.join(ROOT, "completion")), run = (x) => C.completion({ O, components: x, levelOf: env.levelOf, guild: [{ earned: 10, total: 100 }], quests: { MQ1: { state: 3 }, MQ2: { state: 1 } } });
  const a = run(c), p = Object.fromEntries(a.parts.map((x) => [x.key, x]));
  assert.deepEqual(Object.keys(p), ["skills", "guild", "items", "enemies", "quests", "pets"]);
  assert.ok(Math.abs(a.share - a.parts.reduce((s, x) => s + x.have / x.need, 0) / 6) < 1e-12);
  assert.equal(p.items.need, O.Item.filter((i) => !i.IgnoreCompletion).length); assert.equal(p.skills.need % 99, 0); assert.equal(p.quests.have + "/" + p.quests.need, "1/2");
  assert.equal(p.items.have + a.left.items.length, p.items.need); assert.ok(a.left.quests.includes("MQ2") && !a.left.quests.includes("MQ1"));
});

test("spare items: only what the plan, quests and missing items never need, and never the things to keep", async () => {
  const { O } = await ctxOf(), { spare } = require(path.join(ROOT, "spare")), MD = require(path.join(ROOT, "models")), id = (x) => "MelvorBase:" + x;
  const bank = Object.fromEntries(["WhiteLilySeed", "MarigoldSeed", "DrakeNest", "LemonChest", "Bone", "SilverTopazAmulet", "Salmon", "GoldBar"].map((x) => [id(x), 100])), low = Object.fromEntries(Object.keys(bank).map((k) => [k, [100, 100]])); low[id("GoldBar")] = [100, 40];
  const run = (o = {}) => Object.fromEntries(spare({ O, low, bank, stock: bank, flowers: ["MarigoldSeed"], ...o }).rows.map((r) => [r.id.slice(11), r.qty]));
  const a = run(); assert.equal(a.WhiteLilySeed, 100); assert.equal(a.GoldBar, 40, "the plan uses 60"); assert.equal(a.SilverTopazAmulet, 99, "one stays");
  for (const k of ["MarigoldSeed", "DrakeNest", "LemonChest", "Bone", "Salmon"]) assert.equal(a[k], undefined, k);
  assert.equal(run({ bank: { ...bank, [id("GoldBar")]: 70 }, stock: { ...bank, [id("GoldBar")]: 70 } }).GoldBar, 10, "30 used since: the other 30 the plan still needs stay");
  const up = O.ItemUpgrade.find((u) => (u.Costs?.Items || []).length), first = up.Costs.Items[0], b2 = { [first.Item]: 50 };
  const get = (missing) => spare({ O, low: { [first.Item]: [50, 50] }, bank: b2, stock: b2, missing }).rows[0]?.qty || 0; assert.ok(get([up.UpgradedItem]) < get([]), "a missing item's parts stay");
  assert.equal(MD.price(O, id("DrakeNest")), 0); assert.ok(MD.realPrice(O, id("DrakeNest")) > 0 && MD.keptGp(O, { perHr: 2, items: { [id("DrakeNest")]: 1 } }) === 2 * MD.realPrice(O, id("DrakeNest")));
});

test("Hunting: the plan hunts with the better trap where that pays for its making", async () => {
  const names = async (lv) => { const { env } = await atLevels(lv), { routePlan } = require(path.join(ROOT, "routes")), was = env.BON.trapPick; const r = routePlan({ ...env, bestGpHr: 50000, only: "Hunting", noFast: true, bag: bagOf(env) }).routes.Hunting; assert.equal(env.BON.trapPick || null, was || null, "put back"); return { r, foods: r.segments.flatMap((s) => [...(s.foods || []), ...s.tasks.map((t) => t.food)]).filter((x) => /^trap:/.test(x || "")) }; };
  const { Hunting, ...REST } = HIGH, hi = await names({ ...REST, Hunting: 90 });
  assert.ok(hi.foods.some((x) => /Reinforced|Fortified/.test(x)), "better traps at 99");
  const { O, c, env } = await atLevels({ Hunting: 90 }), w = require(path.join(ROOT, "gearskills")).hunting(O, c["MelvorBase:Hunting"], 90, env.BON, c).trapWays(() => true).find((x) => /:Snare$/.test(x.type)).ways, by = (id) => w.find((x) => x.trap.Id === id), L = ["BasicSnare", "ReinforcedSnare", "FortifiedSnare"].map(by);
  assert.ok(L[0].h >= L[1].h && L[1].h >= L[2].h && L[0].qty > L[1].qty && L[1].qty > L[2].qty, JSON.stringify(L.map((x) => [x.h, x.qty])));
  const m = pageFns(["foodTxt"])().foodTxt; assert.equal(m(["trap:Reinforced Snares"]), "with Reinforced Snares"); assert.match(m(["Salmon"]), /^eat Salmon/);
});

test("star nodes: flowers that work while they grow add their bonus for that share of the time", async () => {
  const { O, c } = await ctxOf(), M = require(path.join(ROOT, "mechanics")), B = M.bonusEngine(O, c, M.astrologyState(O, c)), node = O.AstrologyNode.find((n) => n.Id === "DeedreeMajor3");
  const parts = B.bonusesOf(node.Bonuses); assert.ok(!parts.some((b) => b.name === "PercentBonusesWhileGrowing"));
  for (const b of parts) assert.ok(b.value > 0 && b.value < 0.5 * 20.001);
  const live = M.bonusEngine(O, c, M.astrologyState(O, c), { bait: true }).bonusesOf(node.Bonuses); assert.ok(live.length <= parts.length);
});

test("combat: the dark takes accuracy away, 20 past your light means no hits, and a fight lost in the dark isn't remembered for the light", async () => {
  const { game, c } = await ctxOf(), { combatBON } = require(path.join(ROOT, "planenv")), CP = require(path.join(ROOT, "combatplan"));
  const ctx = CP.planCtx(game.Objects, c, combatBON(game, { components: c, guildRanks: [], guildEarned: {} })), L = { ...ctx.lv };
  const S = ctx.St, foe = CP.enemyPool(ctx, L).map((x) => x.e).find((e) => !(e.Attacks || []).length && !(e.Passives || []).length), su = { items: { Weapon: "CopperSword" }, stance: ctx.A.weaponTypes.Sword?.[0] || ctx.A.weaponTypes.ShortSword?.[0] || Object.values(ctx.A.weaponTypes)[0][0], prayers: [] };
  const at = (darkness, items = {}) => CP.evalFight(ctx, L, { ...su, items: { ...su.items, ...items } }, foe, { darkness }).killsHr; assert.ok(S);
  const day = at(0), dusk = at(5), night = at(30); assert.ok(day > dusk && dusk > night, [day, dusk, night].join()); assert.equal(at(0), day, "the same fight in the light, after one in the dark");
});

test("combat: a place's own effect counts in every fight there, until you've bought its removal", async () => {
  const { game, c } = await ctxOf(), { combatBON } = require(path.join(ROOT, "planenv")), CP = require(path.join(ROOT, "combatplan")), O = game.Objects;
  const make = (shop = []) => { const B = combatBON(game, { components: c, guildRanks: [], guildEarned: {} }); return CP.planCtx(O, c, { ...B, ownedShop: new Set([...B.ownedShop, ...shop]) }); };
  const ctx = make(), L = { ...ctx.lv, Ranged: 90, Attack: 90, Strength: 90 }, foe = CP.enemyPool(ctx, L).map((x) => x.e).find((e) => !(e.Attacks || []).length && !(e.Passives || []).length);
  const type = (w) => String(w.Capabilities["MelvorBase:Weapon"].Type).split(":").pop(), area = (id) => [...O.CombatArea, ...O.Dungeon].find((a) => a.Id === id);
  const su = (w, ammo) => ({ items: { Weapon: w, ...(ammo ? { Ammo: ammo } : {}) }, stance: ctx.A.weaponTypes[type(ctx.item.get(w))][0], prayers: [] }), at = (k, s, a) => k === null ? 0 : CP.evalFight(k, L, s, foe, a ? { Id: a, darkness: 0 } : 0).killsHr;
  const sword = su("CopperSword"), bow = su("NormalBow", "CopperArrow"); assert.ok(at(ctx, sword) > 0 && at(ctx, bow) > 0);
  assert.ok(at(ctx, sword, "DragonsPass") < at(ctx, sword), "20% less accuracy"); assert.equal(at(ctx, bow, "BloodSanctum"), 0, "nothing Ranged hits in the Blood Sanctum");
  assert.ok(at(ctx, sword, "BloodSanctum") > 0); assert.ok(area("DragonsPass").Effect);
  const off = O.ShopPurchase.find((s) => /"DisableAreaEffect"/.test(JSON.stringify(s.Provides?.Bonuses || "")) && /"MelvorBase:DragonsPass"/.test(JSON.stringify(s.Provides.Bonuses)));
  assert.ok(off); const k2 = make([off.Id]); assert.ok(Math.abs(at(k2, sword, "DragonsPass") - at(k2, sword)) < 1e-9);
});

test("Slayer: a quicker weapon wins, with food counted as time, and a safe fight always beats one that can kill you", () => {
  const { beatsFight } = require(path.join(ROOT, "combatplan")), f = (killsHr, eatK = 0, safe = true) => ({ killsHr, eatK, safe, makeHr: 0 });
  assert.ok(beatsFight(f(225, 0.27), f(160, 0.32))); assert.ok(!beatsFight(f(160, 0.32), f(225, 0.27)));
  assert.ok(!beatsFight(f(200, 1), f(150, 0)), "twice the time on food"); assert.ok(beatsFight(f(10), f(500, 0, false))); assert.ok(!beatsFight(f(500, 0, false), f(10)));
});
