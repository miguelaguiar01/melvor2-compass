// What a planner run starts from, built the same way on every thread (routes-worker / combat-worker and their
// helper threads in plan-helper.js), so a plan doesn't depend on which thread computed it.
const M = require("./mechanics");
const { allModels } = require("./models");
const { extraModels } = require("./skills2");
const { combatModel } = require("./combat");

const levelOfFor = (xpTable) => (x) => { let l = 1; while (l < 120 && xpTable[l + 1] <= x) l++; return l; };

// routes.js input: { components, guildRanks, bestGpHr, xpTable, plan } (plan = the Plan settings: shop, keepGold, careful)
function routeEnv(game, p) {
  const c = p.components, levelOf = levelOfFor(p.xpTable);
  const BON = M.bonusEngine(game.Objects, c, M.astrologyState(game.Objects, c), { guildRanks: new Set(p.guildRanks || []) });
  const models = allModels(game, c, levelOf, BON);
  const extras = extraModels(game, c, levelOf, BON);
  let combat = null;
  try { combat = combatModel(game.Objects, c); } catch (e) { combat = null; }
  const skills = Object.entries(c).filter(([, v]) => v && typeof v.Experience === "number").map(([k, v]) => ({ name: k.replace(/^MelvorBase:/, ""), xp: v.Experience }));
  return { levelOf, combat, base: { O: game.Objects, components: c, BON, models, extras, levelOf, XP_TABLE: p.xpTable, bestGpHr: p.bestGpHr, plan: p.plan || null, combat: combat?.rows ? combat : null, skills } };
}
// combatplan.js input: { components, guildRanks, guildEarned }
function combatBON(game, p) {
  return M.bonusEngine(game.Objects, p.components, M.astrologyState(game.Objects, p.components), { guildRanks: new Set(p.guildRanks || []) });
}
module.exports = { routeEnv, combatBON, levelOfFor };
