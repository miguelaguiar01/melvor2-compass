// Runs the Agility route search off the main thread (a few seconds). The Plan's own route is sent first (`part`), then all of them.
const { parentPort } = require("worker_threads");
const { loadGameData } = require("./gamedata");
const { agilityPlan } = require("./agility");
let game = null;
parentPort.on("message", ({ components, key, budgetMs, safeHit, laterHits }) => {
  try {
    game = game || loadGameData();
    const t0 = Date.now();
    const r = agilityPlan(game.Objects, components, { budgetMs, safeHit, laterHits, onFirst: (first) => parentPort.postMessage({ ok: true, part: true, key, r: first }) });
    r.computeMs = Date.now() - t0;
    parentPort.postMessage({ ok: true, key, r });
  } catch (e) {
    parentPort.postMessage({ ok: false, key, error: String((e && e.stack) || e) });
  }
});
