// A helper thread for planpool.js: builds the same context the planner thread builds, then takes pieces off
// the shared counter until none are left, sending each result back as soon as it's done.
const { parentPort } = require("worker_threads");
const { loadGameData } = require("./gamedata");
const { routeEnv, combatBON } = require("./planenv");
let game = null;
parentPort.on("message", ({ kind, payload, n, counter, port }) => {
  const C = new Int32Array(counter);
  let make = null;
  try {
    game = game || loadGameData();
    if (kind === "route") {
      const { routePlan } = require("./routes");
      const env = routeEnv(game, payload), skills = payload.skills;
      make = (i) => routePlan({ ...env.base, only: skills[i] }).routes[skills[i]] || null;
    } else if (kind === "styleRoute") {
      const CP = require("./combatplan");
      const ctx = CP.planCtx(game.Objects, payload.components, combatBON(game, payload), { guildEarned: payload.guildEarned, making: payload.making, craft: payload.craft });
      make = (i) => CP.styleRoutePair(ctx, payload.styles[i]);
    } else throw new Error("unknown piece kind " + kind);
  } catch (e) { make = null; }
  for (;;) {
    const i = Atomics.add(C, 0, 1); if (i >= n) break;
    const t = Date.now();
    if (!make) { port.postMessage({ i, ok: false, error: "helper could not start", ms: 0 }); continue; }
    try { port.postMessage({ i, ok: true, value: make(i), ms: Date.now() - t }); }
    catch (e) { port.postMessage({ i, ok: false, error: String((e && e.stack) || e), ms: Date.now() - t }); }
  }
  port.close();
});
