// A helper thread for planpool.js: builds the same context the planner thread builds, then takes pieces off
// the shared counter until none are left, sending each result back as soon as it's done.
const { parentPort } = require("worker_threads");
const { loadGameData } = require("./gamedata");
const { routeEnv, masterEnv, combatBON, levelOfFor } = require("./planenv");
let game = null, fights = null; // fights: the last combat context, for a run's later parts
parentPort.on("message", ({ kind, payload, n, counter, port }) => {
  const C = new Int32Array(counter);
  let make = null;
  try {
    game = game || loadGameData();
    if (kind === "route") {
      const { routePlan } = require("./routes");
      const env = routeEnv(game, payload), skills = payload.skills;
      make = (i) => routePlan({ ...env.base, only: skills[i] }).routes[skills[i]] || null;
    } else if (kind === "masterRoute") { // one skill's route inside the whole-game plan
      const { routePlan } = require("./routes");
      const env = masterEnv(game, payload.opts.components, levelOfFor(payload.opts.XP_TABLE), payload.ranks, payload.shop);
      make = (i) => routePlan({ ...payload.opts, ...env, only: payload.skills[i] }).routes[payload.skills[i]] || null;
    } else if (kind === "styleRoute") {
      const CP = require("./combatplan");
      const ctx = CP.planCtx(game.Objects, payload.components, combatBON(game, payload), { guildEarned: payload.guildEarned, making: payload.making, craft: payload.craft });
      fights = { run: payload.run, ctx };
      make = (i) => CP.styleRoutePair(ctx, payload.styles[i]);
    } else if (kind === "combatPart") {
      const CP = require("./combatplan");
      const ctx = fights && fights.run === payload.run ? fights.ctx : CP.planCtx(game.Objects, payload.components, combatBON(game, payload), { guildEarned: payload.guildEarned, making: payload.making, craft: payload.craft });
      ctx.simF = payload.simF;
      make = (i) => CP.planPart(ctx, payload.styles, payload.parts[i]);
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
