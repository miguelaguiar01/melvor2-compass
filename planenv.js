// What a planner run starts from, built the same way on every thread (routes-worker / combat-worker and their
// helper threads in plan-helper.js), so a plan doesn't depend on which thread computed it.
const M = require("./mechanics");
const { allModels } = require("./models");
const { extraModels } = require("./skills2");
const { combatModel } = require("./combat");

// (the game stops at 99: ExperienceComponent's cap. XP runs on, Hitpoints and levels don't)
const levelOfFor = (xpTable) => (x) => { let l = 1; while (l < 99 && xpTable[l + 1] <= x) l++; return l; };

// routes.js input: { components, guildRanks, bestGpHr, xpTable, plan } (plan = the Plan settings: shop, keepGold, careful)
function routeEnv(game, p) {
  const c = p.components, levelOf = levelOfFor(p.xpTable);
  const BON = M.bonusEngine(game.Objects, c, M.astrologyState(game.Objects, c), { guildRanks: new Set(p.guildRanks || []) });
  const models = allModels(game, c, levelOf, BON);
  const extras = extraModels(game, c, levelOf, BON);
  let combat = null;
  try { combat = combatModel(game.Objects, c, BON); } catch (e) { combat = null; }
  const skills = Object.entries(c).filter(([, v]) => v && typeof v.Experience === "number").map(([k, v]) => ({ name: k.replace(/^MelvorBase:/, ""), xp: v.Experience }));
  return { levelOf, combat, base: { O: game.Objects, components: c, BON, models, extras, levelOf, XP_TABLE: p.xpTable, bestGpHr: p.bestGpHr, plan: p.plan || null, combat: combat?.rows ? combat : null, skills } };
}
// master.js: your skills as the whole-game plan has them by then, with the guild ranks and purchases it got on the way
// prev: the last one made for the same comps. Only levels move in between, so its bonuses still stand unless one grows with a level
function masterEnv(game, comps, levelOf, ranks, shop, prev) {
  const O = game.Objects, had = [...ranks].join() + "|" + [...shop].join();
  const BON = prev && prev.had === had && prev.grown === prev.BON.growing() ? prev.BON : M.bonusEngine(O, comps, M.astrologyState(O, comps), { guildRanks: new Set(ranks), extraShop: new Set(shop) });
  return { had, grown: BON.growing(), O, components: comps, levelOf, BON, models: allModels(game, comps, levelOf, BON), extras: extraModels(game, comps, levelOf, BON) };
}
// combatplan.js input: { components, guildRanks, guildEarned }
function combatBON(game, p) {
  return M.bonusEngine(game.Objects, p.components, M.astrologyState(game.Objects, p.components), { guildRanks: new Set(p.guildRanks || []) });
}
module.exports = { routeEnv, masterEnv, combatBON, levelOfFor };
