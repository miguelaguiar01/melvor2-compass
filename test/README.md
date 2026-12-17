# Tests

```
npm test                 everything (about 5 minutes)
npm test -- --no-ui      without the page check
npm run test:agility     only Agility's danger (about 2 minutes)
npm run agility-check    the same rules on the app that's running now
npm run test:update      accept the current results as the new baseline
```

## What runs

1. **Edge cases** (`unit.test.js`, ~15 s). These cover what a normal save never hits:
   - a save cut short while the game writes it;
   - the game missing, with and without a saved copy of its data;
   - a helper thread dying mid-piece;
   - a port already taken at start-up;
   - rules the fixture can't show by itself: combat corrections, node and tool bonuses, coins, unlocks after 99, long waits, rune and arrow savings, the chance of dying, thrown weapons, what Slayer and Prayer use up, what you got since you started, bank tabs with labels, tags and icons;
   - the comparison itself.
2. **Whole app** (`e2e.js`, ~1.5 min). It starts the real `server.js` on a frozen save (`fixtures/saves/`) in a temp folder:
   - its own port and data folder, so your app and files are never touched;
   - a copy of `cache/MelvorBase.json`, so nothing is extracted.

   It waits for every plan, then compares the whole `/api/state` with `golden/state.json`. Any difference is listed with its path and old â†’ new value (`master.steps[3].hours: 412.5 â†’ 398.1`). It also checks:
   - no errors and no failed plans;
   - the security headers;
   - that a request from another site gets 403;
   - that the XP history skips a damaged line and another character's lines.
3. **Pages** (`ui-check.js`, run by `e2e.js` with Electron). Every page opens at 290 px and 1280 px with every fold open. It fails on:
   - anything wider than the window;
   - a tag cut off behind "â€¦";
   - any script error.

4. **Agility never kills you** (`agility.test.js`, `agility-safety.js`, `e2e.js --agility`). This broke six times, each in a new place, so one checker reads the whole state instead of one spot:
   - `agility-safety.js` works out every course's hit from the game data (never from the planner's own `maxHit` or `risk`). It fails when a training step hits above what auto-eat covers at the Hitpoints you have by then, when the fights don't reach the Hitpoints the Plan waits for and when anything that names a deadly course has no warning: guild tasks, quick points, quests, the Plan and the gold list;
   - `agility.test.js` runs it on players from Hitpoints 10 to 99, with and without fights to come, and plays hits one by one to check the auto-eat rule;
   - `e2e.js` runs it on two saves (the second one, with low Hitpoints, in `fixtures/agility/`) and with combat off, Magic left out, only Magic and Careful off;
   - `ui-check.js` (`agilityPages`) checks that every row naming such a course says so, that the Plan and the Agility page list the same courses and that the live warning is about the path you run.

   The one time a deadly course is allowed with Careful on: at level 99, for a technique no safe course can train at your Hitpoints. It still has to warn.

   Something new that names an Agility course? Add it to part 3 of `agility-safety.js`, and its page to `agilityPages`.

## The baseline

- `golden/state.json` is what the app produced on the fixture save when the baseline was last accepted.
- A difference is either a bug or an intended change. After an intended change, read the listed differences, then run `npm run test:update`.
- Results are identical with 0, 2 or auto helper threads (`MELVOR_PLANNER_THREADS=0 node test/e2e.js` must also pass). Fields that change by nature (timings, clock times, cache keys, the fight simulation counter) are left out in `snapshot.js`.
- The baseline notes the game-data stamp and the fixture. After a game update the test says so: check the differences, then re-baseline.
- To freeze a newer save, copy it to `fixtures/saves/fixture/saves/save_fixture.sav` (a copy: never move or touch the original), then re-baseline.

Neither the fixtures nor the baseline ships with the app or goes into git (`.gitignore`, `build.files`): they hold your save's data.
