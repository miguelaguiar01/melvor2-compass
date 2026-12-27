// End-to-end regression test: runs the real server (server.js) on a frozen copy of a save, waits for every plan,
// and compares the whole /api/state with the baseline in test/golden/state.json.
//
//   node test/e2e.js            compare with the baseline (exit 1 on any difference)
//   node test/e2e.js --update   write a new baseline (only after checking the differences are intended)
//   node test/e2e.js --keep     also save this run's state to test/out/state.json (for a closer look)
//
//   node test/e2e.js --agility  only the Agility safety checks (about a minute)
//
// It never touches your own app or files: the server gets its own port, a temp data folder (with a copy of the
// game-data cache, so nothing is extracted) and MELVOR_SAVES pointing at test/fixtures/saves.
// Optional: MELVOR_PLANNER_THREADS=0 runs it single-threaded (results must be identical).
const fs = require("fs"), path = require("path"), os = require("os"), http = require("http"), net = require("net");
const { spawn } = require("child_process");
const { normalize, diff } = require("./snapshot");
const { agilityProblems, thievingProblems } = require("./agility-safety");

const ROOT = path.join(__dirname, "..");
const FIX = path.join(__dirname, "fixtures", "saves");
const AGI = path.join(__dirname, "fixtures", "agility"); // a real save whose Agility route once held courses that kill
const GOLD = path.join(__dirname, "golden", "state.json");
const args = new Set(process.argv.slice(2));

const freePort = () => new Promise((res) => { const s = net.createServer(); s.listen(0, "127.0.0.1", () => { const p = s.address().port; s.close(() => res(p > 10080 ? p : freePort())); }); }); // Chrome refuses some ports up to 10080 (6667, 6000…)
const get = (port, p) => new Promise((res, rej) => {
  http.get({ host: "127.0.0.1", port, path: p, headers: { host: `127.0.0.1:${port}` } }, (r) => { let b = ""; r.setEncoding("utf8"); r.on("data", (d) => (b += d)); r.on("end", () => res({ status: r.statusCode, headers: r.headers, body: b })); }).on("error", rej);
});

// a change sent the way the Settings page sends it (our header, JSON); `h` overrides headers to try the guards
const post = (port, p, body, h = {}) => new Promise((res, rej) => {
  const data = typeof body === "string" ? body : JSON.stringify(body);
  const req = http.request({ host: "127.0.0.1", port, path: p, method: "POST", headers: { host: `127.0.0.1:${port}`, "content-type": "application/json", "x-planner": "1", "content-length": Buffer.byteLength(data), ...h } }, (r) => { let b = ""; r.setEncoding("utf8"); r.on("data", (d) => (b += d)); r.on("end", () => { let j = null; try { j = JSON.parse(b); } catch {} res({ status: r.statusCode, json: j }); }); });
  req.on("error", rej); req.end(data);
});
const wait = (ms) => new Promise((r) => setTimeout(r, ms));

// Agility never sends you somewhere that can kill you without saying so (agility-safety.js)
const OBJ = () => require(path.join(ROOT, "gamedata")).loadGameData().Objects;
const deadly = (s, when) => { const bad = agilityProblems(OBJ(), s); for (const x of thievingProblems(OBJ(), s)) bad.push(x); console.log(`agility safety, ${when}: ${bad.length} problem${bad.length === 1 ? "" : "s"} (${bad.seen.steps} steps, ${bad.seen.named} places that name a course, ${bad.seen.warned} warned${bad.seen.forced ? `, ${bad.seen.forced} with no safe way, after 99` : ""})`); return [...bad.slice(0, 12).map((x) => `agility, ${when}: ${x}`), ...(bad.length > 12 ? [`agility, ${when}: … and ${bad.length - 12} more`] : [])]; };

async function startServer(saves = FIX) {
  if (!fs.existsSync(FIX)) throw new Error("no fixture save in test/fixtures/saves (see test/README.md)");
  const data = fs.mkdtempSync(path.join(os.tmpdir(), "melvor-planner-test-"));
  fs.mkdirSync(path.join(data, "cache"));
  for (const f of ["MelvorBase.json", "MelvorBase.stamp", "MelvorBase.summary.json"]) {
    const src = path.join(ROOT, "cache", f);
    if (fs.existsSync(src)) fs.copyFileSync(src, path.join(data, "cache", f));
  }
  // a history with a damaged line and another character's lines: only this save's lines may come through
  const now = Date.now(), line = (o) => JSON.stringify(o);
  fs.writeFileSync(path.join(data, "history.jsonl"), [
    line({ t: now - 40 * 60e3, c: "save_fixture", xp: { Woodcutting: 1 }, act: null, v: null }),
    "\u0000\u0000{\"t\":12", // a crash mid-write
    line({ t: now - 30 * 60e3, c: "save_other", xp: { Woodcutting: 999999999 }, act: null, v: null }),
  ].join("\n") + "\n");
  const port = await freePort();
  const env = { ...process.env, PORT: String(port), MELVOR_PLANNER_DATA: data, MELVOR_SAVES: saves };
  const proc = spawn(process.execPath, [path.join(ROOT, "server.js")], { env, cwd: ROOT, stdio: ["ignore", "pipe", "pipe"] });
  let log = ""; proc.stdout.on("data", (d) => (log += d)); proc.stderr.on("data", (d) => (log += d));
  const stop = () => { try { proc.kill(); } catch {} try { fs.rmSync(data, { recursive: true, force: true }); } catch {} };
  return { port, proc, stop, log: () => log, data };
}

// every planner finished on this save (not a saved copy, not mid-run)
const ready = (s) => s.status === "ok" && ["routes", "master", "combatPlan", "agility"].every((k) => s[k]?.status === "ok" && !s[k].cached && !s[k].computing && !s[k].settling) && s.quests && s.guild;

async function waitState(srv, ms = 240000) {
  const t0 = Date.now(); let s = null, last = "";
  while (Date.now() - t0 < ms) {
    if (srv.proc.exitCode != null) throw new Error("server exited:\n" + srv.log().slice(-2000));
    try { const r = await get(srv.port, "/api/state"); s = JSON.parse(r.body); } catch { s = null; }
    if (s && (s.status === "error" || ["routes", "master", "combatPlan", "agility"].some((k) => s[k]?.status === "error"))) break;
    if (s && ready(s)) {
      // the routes re-run once Agility's own hours arrive: wait until nothing changes for a few seconds
      const sig = ["routes", "master", "combatPlan", "agility"].map((k) => s[k].at).join();
      if (sig === last) return { s, ms: Date.now() - t0 };
      last = sig; await new Promise((r) => setTimeout(r, 4000)); continue;
    }
    await new Promise((r) => setTimeout(r, 1000));
  }
  return { s, ms: Date.now() - t0, timeout: true };
}

async function run() {
  const srv = await startServer();
  try {
    const { s, ms, timeout } = await waitState(srv);
    if (!s) throw new Error("no state from the server");
    const problems = [];
    if (timeout) problems.push("timed out waiting for the plans");
    if (s.lastError) problems.push("lastError: " + s.lastError);
    for (const k of ["routes", "master", "combatPlan", "agility"]) if (s[k]?.status === "error" || s[k]?.failed) problems.push(`${k} failed: ${s[k].error || s[k].failed?.error}`);
    // the checks that must hold whatever the baseline says
    const sec = await get(srv.port, "/");
    if (!/frame-ancestors 'none'/.test(sec.headers["content-security-policy"] || "")) problems.push("the page has no Content-Security-Policy");
    const evil = await new Promise((res) => http.get({ host: "127.0.0.1", port: srv.port, path: "/api/state", headers: { host: "evil.example:" + srv.port } }, (r) => { r.resume(); res(r.statusCode); }).on("error", () => res(0)));
    if (evil !== 403) problems.push("a request from another site got " + evil + " instead of 403");
    const H = s.history || [];
    if (!H.some((h) => h.xp?.Woodcutting === 1)) problems.push("history: this character's older line was lost (a damaged line stopped the loading?)");
    if (H.some((h) => h.xp?.Woodcutting === 999999999)) problems.push("history: another character's line shows up");
    // Report a problem: the details carry the versions, and nothing personal (reports are public)
    const rp = await get(srv.port, "/api/report"); let rj = null; try { rj = JSON.parse(rp.body); } catch {}
    if (rp.status !== 200 || !rj?.details || !/^https:\/\/github\.com\//.test(rj.repo || "")) problems.push("report: /api/report gave " + rp.status);
    else {
      if (!rj.details.includes("Melvor Compass " + s.app.version)) problems.push("report: the app version is missing");
      const leaks = [os.homedir(), ROOT, srv.data, s.char, ...(s.saves?.list || []).map((x) => x.name).filter((n) => n && n.length >= 3)].filter((x) => x && rj.details.toLowerCase().includes(String(x).toLowerCase()));
      if (leaks.length) problems.push("report: personal details leak into it: " + leaks.join(", "));
    }
    // the pages: every page at 290 px and 1280 px (skip with --no-ui)
    if (!args.has("--no-ui")) for (const p of await uiCheck(srv.port)) problems.push(p);
    for (const p of deadly(s, "fixture save")) problems.push(p);
    const snap = normalize(s);
    if (args.has("--keep")) { fs.mkdirSync(path.join(__dirname, "out"), { recursive: true }); fs.writeFileSync(path.join(__dirname, "out", "state.json"), JSON.stringify(snap, null, 1)); }
    const meta = { gameStamp: fs.existsSync(path.join(ROOT, "cache", "MelvorBase.stamp")) ? fs.readFileSync(path.join(ROOT, "cache", "MelvorBase.stamp"), "utf8") : null, fixture: fixtureStamp(), threads: process.env.MELVOR_PLANNER_THREADS ?? "auto" };
    if (args.has("--update")) {
      if (problems.length) throw new Error("not writing a baseline from a broken run:\n  " + problems.join("\n  "));
      fs.mkdirSync(path.dirname(GOLD), { recursive: true });
      fs.writeFileSync(GOLD, JSON.stringify({ meta, state: snap }, null, 1));
      console.log(`baseline written (${(fs.statSync(GOLD).size / 1e6).toFixed(1)} MB) after ${(ms / 1000).toFixed(0)} s`);
      return 0;
    }
    if (!fs.existsSync(GOLD)) throw new Error("no baseline yet: run node test/e2e.js --update");
    const gold = JSON.parse(fs.readFileSync(GOLD, "utf8"));
    if (gold.meta.gameStamp !== meta.gameStamp) problems.push("the game was updated since the baseline was made: differences may be the game's, check them and re-baseline");
    if (gold.meta.fixture !== meta.fixture) problems.push("the fixture save changed since the baseline was made: re-baseline");
    const d = diff(gold.state, snap);
    console.log(`plans ready in ${(ms / 1000).toFixed(0)} s · ${d.count} difference${d.count === 1 ? "" : "s"} from the baseline`);
    for (const x of d.list) console.log("  " + x);
    if (d.count > d.list.length) console.log(`  … and ${d.count - d.list.length} more`);
    // Settings: only the app's own page may change them, and the planner switches really change the plan
    if (!args.has("--no-settings")) for (const p of await settingsCheck(srv, s)) problems.push(p);
    for (const p of await gapCheck()) problems.push(p);
    for (const p of await agilitySave()) problems.push(p);
    for (const p of problems) console.log("PROBLEM: " + p);
    return d.count || problems.length ? 1 : 0;
  } finally { srv.stop(); }
}
// the whole app again on a real save with low Hitpoints, read for Agility only
async function agilitySave() {
  if (!fs.existsSync(AGI)) { console.log("agility safety, low Hitpoints save: skipped (no save in test/fixtures/agility)"); return []; }
  const srv = await startServer(AGI);
  try {
    const { s, timeout } = await waitState(srv); if (!s || timeout) return ["agility: the low Hitpoints save never got its plans"];
    return [...deadly(s, "low Hitpoints save"), ...(args.has("--no-ui") ? [] : await uiCheck(srv.port, true))];
  } finally { srv.stop(); }
}
// --agility: only Agility's danger, on both saves, with the pages, and after turning combat off with the save unchanged
// (the game closed: nothing but the switch can ask for a new route)
async function agilityRun() {
  const bad = [], save = await agilitySave(); bad.push(...save);
  const srv = await startServer();
  try {
    const { s, timeout } = await waitState(srv); if (!s || timeout) { console.log("PROBLEM: agility: no plans (" + (s?.agility?.error || "timed out") + ")"); return ["agility: no plans"]; }
    bad.push(...deadly(s, "fixture save"), ...(await uiCheck(srv.port, true)));
    for (const [when, plan] of [["combat off", { combat: false }], ["only Magic", { combat: true, skipStyles: ["Melee", "Ranged", "Slayer", "Prayer"] }]]) {
    const t = Date.now(); await post(srv.port, "/api/settings", { plan });
    let s2 = null; for (; Date.now() - t < 60000; await wait(1000)) { const x = JSON.parse((await get(srv.port, "/api/state")).body); if (ready(x) && x.master.at > t && x.agility.at > t) { s2 = x; await wait(4000); s2 = JSON.parse((await get(srv.port, "/api/state")).body); break; } }
    if (!s2) bad.push(`agility: ${when} didn't make a new route`);
    else bad.push(...deadly(s2, when), ...(await uiCheck(srv.port, true)).map((x) => when + ", " + x));
    }
  } finally { srv.stop(); }
  for (const p of bad) console.log("PROBLEM: " + p);
  return bad;
}
// Two characters. The game moves the old save away before it puts the new one there, so for a moment there is none: that must
// not switch characters. A save that stays away does, and switching back keeps what was seen before
async function gapCheck() {
  const bad = [], t0 = Date.now(), dir = fs.mkdtempSync(path.join(os.tmpdir(), "melvor-planner-two-")), at = path.join(dir, "1", "saves"), A = path.join(at, "save_aaaaaaaa.sav"), B = path.join(at, "save_bbbbbbbb.sav"), src = path.join(FIX, "fixture", "saves", "save_fixture.sav");
  fs.mkdirSync(at, { recursive: true }); fs.copyFileSync(src, A); fs.copyFileSync(src, B);
  const now = Date.now() / 1000; fs.utimesSync(B, now - 600, now - 600); fs.utimesSync(A, now - 5, now - 5);
  const srv = await startServer(dir), state = async () => { try { return JSON.parse((await get(srv.port, "/api/state")).body); } catch { return {}; } };
  const until = async (ok, ms) => { let s; for (const e = Date.now() + ms; Date.now() < e; await wait(300)) { s = await state(); if (ok(s)) return s; } return null; };
  try {
    const s0 = await until((s) => s.status === "ok" && s.char, 60000); if (s0?.char !== "save_aaaaaaaa") return ["two characters: the newest save isn't the one planned: " + s0?.char];
    fs.renameSync(A, A + ".bak"); for (let i = 0; i < 9; i++) { await wait(500); const s = await state(); if (s.char !== "save_aaaaaaaa" || s.saves.list.length !== 2) { bad.push("two characters: a save that was away for " + (i + 1) / 2 + " s switched to " + s.char); break; } }
    fs.renameSync(A + ".bak", A); fs.utimesSync(A, now + 1, now + 1); await wait(3000); if ((await state()).char !== "save_aaaaaaaa") bad.push("two characters: lost after its save came back");
    fs.renameSync(A, A + ".bak"); if (!(await until((s) => s.char === "save_bbbbbbbb", 20000))) bad.push("two characters: a deleted save never made way for the other one");
    fs.renameSync(A + ".bak", A); const s2 = await until((s) => s.char === "save_aaaaaaaa", 20000); if (!s2) bad.push("two characters: didn't switch back");
  } finally { srv.stop(); fs.rmSync(dir, { recursive: true, force: true }); }
  console.log(`two characters: ${bad.length} problem${bad.length === 1 ? "" : "s"} (${((Date.now() - t0) / 1000).toFixed(0)} s)`);
  return bad;
}
async function settingsCheck(srv, s0) {
  const bad = [], port = srv.port, t0 = Date.now();
  if (!s0.settings?.plan || s0.settings.plan.shop !== true) bad.push("settings: the state has no settings, or not the defaults");
  if (!s0.saves?.list?.some((x) => x.current && x.id === s0.char)) bad.push("settings: the character list doesn't show the save being planned");
  // the guards: no header, a form's content type, another site's Origin, broken JSON, an unknown button
  const tries = [["no header", {}, { "x-planner": "" }, 403], ["a form post", {}, { "content-type": "application/x-www-form-urlencoded" }, 403], ["another site", {}, { origin: "http://evil.example" }, 403],
    ["broken JSON", "{nope", {}, 400]];
  for (const [what, body, h, want] of tries) { const r = await post(port, "/api/settings", body, h); if (r.status !== want) bad.push(`settings: ${what} got ${r.status} instead of ${want}`); }
  if ((await post(port, "/api/do", { what: "nothing-like-this" })).status !== 400) bad.push("settings: an unknown action wasn't refused");
  if ((await post(port, "/api/settings", { look: { theme: "dark" } }, { origin: `http://127.0.0.1:${port}` })).status !== 200) bad.push("settings: the app's own page was refused");
  const rs = await post(port, "/api/do", { what: "rescan" }); if (rs.status !== 200 || rs.json?.saves !== 1) bad.push("settings: Look for saves again didn't find the fixture save: " + JSON.stringify(rs.json));
  // a re-plan with the switches: wait for routes and master to be redone with them (and the master to use this combat plan)
  const settle = async (need) => { // Agility too: its Hitpoints come from the fights
    let last = "", s = null;
    for (const until = Date.now() + 120000; Date.now() < until; await wait(1000)) {
      try { s = JSON.parse((await get(port, "/api/state")).body); } catch { continue; }
      const ok = ["routes", "master", "combatPlan", "agility"].every((k) => s[k]?.status === "ok" && !s[k].computing && !s[k].cached && !s[k].settling) && s.master.useSig === s.combatPlan.useSig && need(s);
      if (!ok) { last = ""; continue; }
      const sig = s.routes.at + "|" + s.master.at; if (sig === last) return s; last = sig; await wait(3000);
    }
    return null;
  };
  const r1 = await post(port, "/api/settings", { plan: { shop: false, keepGold: 1e12, combat: false } });
  if (r1.json?.settings?.plan?.shop !== false || r1.json.settings.plan.keepGold !== 1e12) bad.push("settings: the change wasn't kept: " + JSON.stringify(r1.json?.settings?.plan));
  let kept = null; try { kept = JSON.parse(fs.readFileSync(path.join(srv.data, "settings.json"), "utf8")); } catch {}
  if (kept?.plan?.shop !== false) bad.push("settings: settings.json wasn't written");
  const s1 = await settle((s) => s.routes.at > t0 && s.master.at > t0);
  if (!s1) bad.push("settings: the plan wasn't redone after changing the Plan settings");
  else {
    const shop = (JSON.stringify(s1.routes) + JSON.stringify(s1.master)).match(/"Shop: /g)?.length || 0;
    if (shop) bad.push(`settings: shopping off, but ${shop} materials still come from the shop`);
    if (s1.routes.gold !== 0) bad.push(`settings: keep 1e12 GP, but the routes may spend ${s1.routes.gold} GP`);
    const c = s1.master.steps.filter((x) => x.combat).length; if (c) bad.push(`settings: combat off, but the whole-game plan has ${c} combat steps`);
    if (s1.settings?.plan?.combat !== false) bad.push("settings: the state doesn't show the new settings");
    bad.push(...deadly(s1, "combat off"));
    if (!args.has("--no-ui")) bad.push(...(await uiCheck(port, true)).map((x) => "combat off, " + x));
  }
  const t1 = Date.now();
  await post(port, "/api/settings", { plan: { combat: true, skipStyles: ["Magic"] } });
  const s2 = await settle((s) => s.master.at > t1);
  if (!s2) bad.push("settings: the plan wasn't redone after leaving out Magic");
  else {
    const st = s2.master.steps.filter((x) => x.combat).map((x) => x.skill);
    if (!st.length) bad.push("settings: combat back on, but no combat steps");
    if (st.includes("Magic")) bad.push("settings: Magic left out, but it is still in the whole-game plan");
    bad.push(...deadly(s2, "Magic left out"));
  }
  // one style left (the fewest Hitpoints a plan with fights can reach), then Careful off: the quick route, with its warnings
  for (const [when, plan] of [["only Magic", { skipStyles: ["Melee", "Ranged", "Slayer", "Prayer"] }], ["careful off", { skipStyles: [], careful: false }]]) {
    const t = Date.now(); await post(port, "/api/settings", { plan });
    const s3 = await settle((s) => s.master.at > t && s.agility.at > (when === "careful off" ? t : 0));
    if (!s3) bad.push("settings: the plan wasn't redone with " + when); else bad.push(...deadly(s3, when));
  }
  console.log(`settings check: ${bad.length} problem${bad.length === 1 ? "" : "s"} (${((Date.now() - t0) / 1000).toFixed(0)} s)`);
  return bad;
}
async function uiCheck(port, agilityOnly) {
  const exe = path.join(ROOT, "node_modules", "electron", "dist", "electron.exe");
  if (!fs.existsSync(exe)) return ["page check skipped: Electron isn't installed (npm ci)"];
  const out = path.join(os.tmpdir(), "melvor-planner-ui-" + port + ".json");
  await new Promise((res) => { const p = spawn(exe, [path.join(__dirname, "ui-check.js"), ...(agilityOnly ? ["--agility"] : []), String(port), out], { stdio: "pipe" }); p.stdout.resume(); p.stderr.resume(); p.on("exit", res); setTimeout(() => { try { p.kill(); } catch {} }, 180000); });
  if (!fs.existsSync(out)) return ["page check didn't finish"];
  const r = JSON.parse(fs.readFileSync(out, "utf8")); fs.rmSync(out, { force: true });
  const bad = [];
  for (const [k, v] of Object.entries(r.pages)) {
    if (v.overflow) bad.push(`page ${k}: ${v.overflow} element(s) wider than the window, e.g. ${v.overflowAt.join(" | ")}`);
    if (v.clipped) bad.push(`page ${k}: ${v.clipped} tag(s) cut off, e.g. ${v.clippedAt.join(" | ")}`);
    if (v.empty) bad.push(`page ${k}: drew nothing`);
  }
  for (const e of r.errors) bad.push("page error: " + e);
  console.log(`page check${agilityOnly ? ", Agility only" : ""}: ${agilityOnly ? "" : Object.keys(r.pages).length + " page views, "}${bad.length} problem${bad.length === 1 ? "" : "s"}`);
  return bad;
}
function fixtureStamp() {
  const out = [];
  const walk = (d) => { for (const f of fs.readdirSync(d)) { const p = path.join(d, f); if (fs.statSync(p).isDirectory()) walk(p); else out.push(f + ":" + fs.statSync(p).size); } };
  walk(FIX); return out.sort().join(",");
}

if (require.main === module) (args.has("--agility") ? agilityRun().then((b) => (b.length ? 1 : 0)) : run()).then((c) => process.exit(c), (e) => { console.error("FAILED: " + e.message); process.exit(1); });
module.exports = { gapCheck, startServer, waitState, ready, get };
