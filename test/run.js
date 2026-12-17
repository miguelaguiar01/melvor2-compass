// npm test: the fast edge-case tests and the Agility safety tests, then the end-to-end snapshot + page check. Exit code 0 only if all pass.
const { spawnSync } = require("child_process"), path = require("path");
const pass = process.argv.slice(2); // e.g. --no-ui
const step = (title, args) => {
  console.log("\n== " + title);
  const r = spawnSync(process.execPath, args, { stdio: "inherit", cwd: path.join(__dirname, "..") });
  return r.status === 0;
};
const unit = step("edge cases (test/unit.test.js)", ["--test", "--test-reporter=spec", path.join(__dirname, "unit.test.js")]);
const agi = step("Agility never kills you (test/agility.test.js)", ["--test", "--test-reporter=spec", path.join(__dirname, "agility.test.js")]);
const e2e = step("whole app on the fixture save (test/e2e.js)", [path.join(__dirname, "e2e.js"), ...pass]);
console.log("\n" + (unit && agi && e2e ? "ALL PASSED" : "FAILED: " + [!unit && "edge cases", !agi && "Agility safety", !e2e && "whole app"].filter(Boolean).join(", ")));
process.exit(unit && agi && e2e ? 0 : 1);
