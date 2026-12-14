// Prints the combat route (first steps, guild stops) for a COPY of a save. Run from the project folder:
//   node tools/combat-route.js <copy-of-save.sav> [Melee,Ranged,Magic]
const dir = process.cwd();
const { loadGameData } = require(dir + "/gamedata");
const { parseSave } = require(dir + "/melvor-save");
const M = require(dir + "/mechanics");
const { combatPlan } = require(dir + "/combatplan");
(async () => {
  const O = loadGameData().Objects;
  const s = await parseSave(process.argv[2]); const c = s.components;
  const BON = M.bonusEngine(O, c, M.astrologyState(O, c), { guildRanks: new Set() });
  const t = Date.now(); const P = combatPlan(O, c, BON); console.log("ms", Date.now() - t, "current", P.current?.enemyName, P.current?.stance);
  for (const st of (process.argv[3] || "Melee").split(",")) {
    const R = P.styles[st].route; if (R.error) { console.log(R.error.slice(0, 600)); continue; }
    console.log("==", st, "h", R.totalHours.toFixed(0), "base", R.baseHours.toFixed(0), "done", R.guild.tasks, R.guild.pts);
    R.steps.slice(0, 5).forEach((q, i) => {
      for (const d of q.detours) console.log(`  stop ${d.enemyName}/${d.stance} w:${d.weapon.name} ${Math.round(d.hours * 60)}m +${d.pts}: ` + d.tasks.map((t) => t.what + " " + Math.floor(t.from) + "->" + t.need).join("; "));
      console.log(`${i + 1}. ${q.skill} ${q.startFrom}(${q.from})->${q.to} ${q.enemyName}/${q.stance} w:${q.setup.items.Weapon?.name} ${q.hours.toFixed(2)}h +${q.guildPts}`);
    });
  }
})();
