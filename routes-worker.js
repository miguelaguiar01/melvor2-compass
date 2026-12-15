// Builds every skill's route to 99 (and the rest of its Mastery Guild) off the main thread: a few seconds of work.
// The skills are independent, so they're spread over helper threads (planpool.js) when this PC has cores to spare.
const { parentPort } = require("worker_threads");
const { loadGameData } = require("./gamedata");
const { routePlan } = require("./routes");
const { masterPlan } = require("./master");
const { routeEnv } = require("./planenv");
const { runPieces } = require("./planpool");
let game = null;
let last = null; // what the newest whole-game plan was made from, to make it again when only the combat plan changed
const planAll = (key, combatUse) => {
  try {
    if (!last) throw new Error("no routes yet");
    const t1 = Date.now(), m = masterPlan({ ...last, combatUse });
    m.computeMs = Date.now() - t1;
    parentPort.postMessage({ ok: true, kind: "master", key: key || last.key, m });
  } catch (e) { parentPort.postMessage({ ok: false, kind: "master", key: key || last?.key || null, error: String((e && e.stack) || e) }); }
};
const lastMs = {}; // each skill's time last run: the slowest go first, so threads finish together
parentPort.on("message", ({ components: c, key, guildRanks, bestGpHr, xpTable, agilityHours, agilityHits, agilitySplit, agilityTechs, combatUse, masterOnly, plan }) => {
  if (masterOnly) { planAll(null, combatUse); return; }
  try {
    game = game || loadGameData();
    const t0 = Date.now();
    const env = routeEnv(game, { components: c, guildRanks, bestGpHr, xpTable, plan });
    const { levelOf, combat, base } = env;
    // what a full run returns apart from the routes (gold, best GP/hr, note), then the routes piece by piece
    const order = routePlan({ ...base, listSkills: true });
    const r = routePlan({ ...base, only: "\u0000none" });
    const skills = order.slice().sort((a, b) => (lastMs[b] || 0) - (lastMs[a] || 0));
    const P = runPieces("route", { components: c, guildRanks, bestGpHr, xpTable, plan, skills }, skills.length, (i) => routePlan({ ...base, only: skills[i] }).routes[skills[i]] || null);
    const got = {};
    skills.forEach((sk, i) => { lastMs[sk] = P.ms[i]; got[sk] = P.results[i] || (P.errors[i] ? { skill: sk, error: P.errors[i].slice(0, 400) } : null); });
    r.routes = {};
    for (const sk of order) if (got[sk]) r.routes[sk] = got[sk]; // same order as a single-thread run
    r.computeMs = Date.now() - t0; r.threads = P.threads;
    parentPort.postMessage({ ok: true, key, r });
    // then the plan across every skill (a few more seconds; each step builds on the last, so one thread)
    last = { game, key, components: c, guildRanks, xpTable, levelOf, bestGpHr: r.bestGpHr, combat: combat?.rows ? combat : null, routes0: r.routes, agilityHours, agilityHits, agilitySplit, agilityTechs, plan };
    planAll(key, combatUse);
  } catch (e) {
    parentPort.postMessage({ ok: false, key, error: String((e && e.stack) || e) });
  }
});
