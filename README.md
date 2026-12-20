# Melvor Compass

An unofficial companion app for **Melvor Idle 2** on Windows. It reads your save while you play and tells you what to do next, in order, to reach 100%: every skill to 99, every combat style to 99 and every Mastery Guild task.

## What it does

- **One plan for the whole game.** A numbered list of in-game actions ("Cut Teak Tree", "Fight Golbin Scout") with live progress. Pick a step to see what it needs and what it's for.
- **Follows what you do.** It reads your save every few seconds, marks your current activity and updates the plan when you level up or finish a task.
- **Every part of the game.** Skills, Mastery Guild, Quests, Combat (gear, fights, Slayer, Prayer), Farming, Ranching, upgrades, star nodes and what to run overnight.
- **Your numbers, not averages.** Rates come from your gear, upgrades, Astrology nodes, pets and guild ranks, using the game's own formulas.
- **Alerts, if you want them.** Level-ups, guild ranks, materials running out and rare events.

## Your save is safe

Melvor Compass only reads your save. It never writes to it and never touches the game's folder. Nothing about you or your save is sent anywhere. The app only goes online to look for a new version on GitHub and download it (you can turn that off in Settings).

## Download

Get the latest version from [Releases](https://github.com/miguelaguiar01/melvor2-compass/releases/latest). You need Windows 10 or 11 and Melvor Idle 2 from Steam.

- **Melvor-Compass-Setup-<version>.exe**: installs for your account (no admin needed) and updates itself.
- **Melvor-Compass-<version>-portable.exe**: runs without installing. It tells you when a new version is out.

Windows may show "Windows protected your PC" the first time, because the app isn't signed with a paid certificate. Click **More info**, then **Run anyway**.

The first start reads the game's data from your install, which takes a minute. It does the same after each game update.

### From the source

Install [Node.js 22](https://nodejs.org/), then in this folder run `npm ci`, then `npm start`.

## Reporting a problem

In the app, go to Settings › Report a problem. It opens a GitHub issue with the app details already filled in. You can also [open one here](https://github.com/miguelaguiar01/melvor2-compass/issues/new/choose).

## Development

- `npm test` runs the unit tests and a check of every page. The full run also needs a save copy in `test/fixtures/saves/`, which is not included (see [test/README.md](test/README.md)).
- `npx electron-builder --win --publish never` builds the installer and portable exe into `dist/`. Pushing a tag like `v0.3.0` builds them on GitHub and makes a draft release.
- After editing a server-side `.js` file, restart the app. The page only needs a reload (F5).

## Licence

[GPL-3.0](LICENSE). The Barlow fonts in `fonts/` are under the SIL Open Font License ([fonts/OFL.txt](fonts/OFL.txt)).

Melvor Idle 2: A RuneScape Adventure, and its names, icons, artwork and game data, are © Games by Malcs PTY LTD. MELVOR IDLE is a trademark of Games by Malcs PTY LTD. RuneScape and Jagex are trademarks of Jagex Limited. This project is not affiliated with or endorsed by them. Game images and data are read from your own copy of the game while the app runs and are not included here.
