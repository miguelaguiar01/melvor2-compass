// Runs the Agility route search off the main thread (it takes a minute or two).
const { parentPort } = require("worker_threads");
const { loadGameData } = require("./gamedata");
const { agilityPlan } = require("./agility");
let game = null;
parentPort.on("message", ({ components, key, budgetMs, safeHit }) => {
  try {
    game = game || loadGameData();
    const t0 = Date.now();
    const r = agilityPlan(game.Objects, components, { budgetMs, safeHit });
    r.computeMs = Date.now() - t0;
    parentPort.postMessage({ ok: true, key, r });
  } catch (e) {
    parentPort.postMessage({ ok: false, key, error: String((e && e.stack) || e) });
  }
});
