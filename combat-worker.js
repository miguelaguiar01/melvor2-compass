// Builds the combat plan (gear, where to fight, when to switch; Slayer and Prayer) off the main thread.
// The Melee / Ranged / Magic routes are independent, so they're spread over helper threads (planpool.js) when
// this PC has cores to spare.
const { parentPort } = require("worker_threads");
const { loadGameData } = require("./gamedata");
const { combatPlan, styleRoutePair } = require("./combatplan");
const { combatBON } = require("./planenv");
const { runPieces } = require("./planpool");
let game = null;
const SLOW_FIRST = ["Melee", "Magic", "Ranged"]; // usual route lengths, longest first
parentPort.on("message", ({ components: c, key, guildRanks, guildEarned, making, craft }) => {
  try {
    game = game || loadGameData();
    const BON = combatBON(game, { components: c, guildRanks });
    let threads = 1;
    const r = combatPlan(game.Objects, c, BON, {
      guildEarned, making, craft,
      styleRoutes: (list, ctx) => {
        const styles = list.slice().sort((a, b) => SLOW_FIRST.indexOf(a) - SLOW_FIRST.indexOf(b));
        const P = runPieces("styleRoute", { components: c, guildRanks, guildEarned, making, craft, styles }, styles.length, (i) => styleRoutePair(ctx, styles[i]));
        threads = P.threads;
        return Object.fromEntries(styles.map((s, i) => [s, P.results[i]]).filter(([, v]) => v)); // missing ones are planned again by combatPlan
      },
    });
    r.threads = threads; r.craft = craft || null;
    parentPort.postMessage({ ok: true, key, r });
  } catch (e) {
    parentPort.postMessage({ ok: false, key, error: String((e && e.stack) || e) });
  }
});
