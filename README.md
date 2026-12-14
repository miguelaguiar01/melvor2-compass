# Melvor Compass

An unofficial companion app for **Melvor Idle 2** on Windows. It reads your save while you play and tells you what to do next, in order, to reach 100%: every skill to 99, every combat style to 99 and every Mastery Guild task.

## What it does

- **One plan for the whole game.** A numbered list of in-game actions ("Cut Teak Tree", "Fight Golbin Scout") with live progress, the step you're on and what's next.
- **Follows what you do.** It reads your save every few seconds, marks your current activity and updates the plan when you level up or finish a task.
- **Every part of the game.** Skills, Mastery Guild, Quests, Combat (gear, fights, Slayer, Prayer), Farming, Ranching, shop Upgrades and what to run overnight.
- **Your numbers, not averages.** Rates come from your gear, upgrades, Astrology nodes, pets and guild ranks, using the game's own formulas.

## Your save is safe

Melvor Compass only reads your save. It never writes to it and never touches the game's folder. Nothing is sent anywhere: the app only talks to itself on your PC.

## Running it

There is no release yet. To run it from the source:

1. Install [Node.js 22](https://nodejs.org/) and Melvor Idle 2 from Steam.
2. In this folder run `npm ci`, then `npm start`.

The first start reads the game's data from your install, which takes a minute. It does the same after each game update.

## Reporting a problem

[Open an issue](https://github.com/miguelaguiar01/melvor2-compass/issues/new) with the app version (on the About page), what you expected and what the game shows.

## Development

- `npm test` runs the unit tests and a check of every page. The full run also needs a save copy in `test/fixtures/saves/`, which is not included (see [test/README.md](test/README.md)).
- After editing a server-side `.js` file, restart the app. The page only needs a reload (F5).

## Licence

[GPL-3.0](LICENSE). The Barlow fonts in `fonts/` are under the SIL Open Font License ([fonts/OFL.txt](fonts/OFL.txt)).

Melvor Idle 2: A RuneScape Adventure, and its names, icons, artwork and game data, are © Games by Malcs PTY LTD. MELVOR IDLE is a trademark of Games by Malcs PTY LTD. RuneScape and Jagex are trademarks of Jagex Limited. This project is not affiliated with or endorsed by them. Game images and data are read from your own copy of the game while the app runs and are not included here.
