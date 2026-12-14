// Page check, run with Electron by test/e2e.js:  electron test/ui-check.js <port> <out.json>
// (the port, not a URL: Electron takes an http:// argument as a link to open and quits)
// Opens every page in a hidden window at 290 px and 1280 px wide (dark theme), opens every fold, and reports:
// horizontal overflow, titles whose tag is cut off behind "…", and script errors. Sends no notifications and
// keeps its browser files in a temp folder.
const { app, BrowserWindow, nativeTheme, session } = require("electron");
const fs = require("fs"), path = require("path"), os = require("os");
const [port, out] = process.argv.slice(-2), base = "http://127.0.0.1:" + port;
app.setPath("userData", fs.mkdtempSync(path.join(os.tmpdir(), "melvor-planner-ui-")));
app.disableHardwareAcceleration();

const PAGES = ["#/plan", "#/", "#/skills", "#/skill/Woodcutting", "#/skill/Fishing", "#/skill/Hunting", "#/guild", "#/quests",
  ...["Melee", "Ranged", "Magic", "Slayer", "Prayer", "Guild"].map((t) => "#/combat|" + t),
  "#/farming", "#/ranching", "#/upgrades", "#/routes", "#/routes/Woodcutting", "#/routes/Agility", "#/away", "#/settings", "#/about", "#/report"];

// runs in the page: draw one page, open every fold, measure
const probe = (page) => `(async () => {
  const [h, tab] = ${JSON.stringify(page)}.split("|");
  if (tab) ui.cpTab = tab;
  location.hash = h; await new Promise((r) => setTimeout(r, 120)); render();
  document.querySelectorAll("#view details").forEach((d) => (d.open = true));
  await new Promise((r) => setTimeout(r, 120));
  const W = document.documentElement.clientWidth;
  const where = (e) => (e.className && typeof e.className === "string" ? e.tagName.toLowerCase() + "." + e.className.split(" ")[0] : e.tagName.toLowerCase()) + ' "' + (e.textContent || "").trim().slice(0, 50) + '"';
  const over = [...document.querySelectorAll("#view *")].filter((e) => !e.closest(".scroll") && e.getBoundingClientRect().right > W + 1);
  const clipped = [...document.querySelectorAll(".li .t, .li .d, .blist .bt .nm")].filter((e) => e.querySelector(".chip") && e.scrollWidth > e.clientWidth + 1);
  return { overflow: over.length, overflowAt: over.slice(0, 3).map(where), clipped: clipped.length, clippedAt: clipped.slice(0, 3).map(where), empty: !document.querySelector("#view")?.textContent.trim() };
})()`;

// runs in the page: each Look and Alerts switch on the Settings page does what it says (then it's put back)
const toggles = `(async () => {
  const bad = [], click = async (sel) => { const b = document.querySelector(sel); if (!b) { bad.push("no control " + sel); return; } b.click(); for (let i = 0; i < 40; i++) { await new Promise((r) => setTimeout(r, 50)); if (!b.isConnected) break; } await new Promise((r) => setTimeout(r, 300)); };
  const show = async (h) => { location.hash = h; await new Promise((r) => setTimeout(r, 150)); render(); };
  await show("#/settings");
  if (!document.querySelector('.opt[aria-checked="true"]')) bad.push("no character is marked as picked");
  if (document.querySelectorAll('[data-set="plan.skipStyles"] .chip-t').length !== 5) bad.push("not 5 combat styles to pick");
  // short numbers
  const n0 = cpt(14618);
  await click('.tg[data-set="look.shortNumbers"]');
  if (CFG.look.shortNumbers !== false || cpt(14618) !== "14,618") bad.push("Short numbers off: still " + cpt(14618));
  await click('.tg[data-set="look.shortNumbers"]');
  if (cpt(14618) !== n0) bad.push("Short numbers back on: " + cpt(14618));
  // short lists: the Guild page's "Show all" buttons go away
  await show("#/guild"); const pv0 = document.querySelectorAll(".pv-more:not(.mk-b)").length; // "Show how" under materials is a detail, not a cut list
  await show("#/settings"); await click('.tg[data-set="look.shortLists"]');
  await show("#/guild"); const pv1 = document.querySelectorAll(".pv-more:not(.mk-b)").length;
  if (!pv0) bad.push("the Guild page has no Show all button to test with");
  if (pv1) bad.push("Short lists off: the Guild page still has " + pv1 + " Show all buttons");
  await show("#/settings"); await click('.tg[data-set="look.shortLists"]');
  // theme and text size
  await click('[data-set="look.theme"] button:nth-child(2)');
  if (document.documentElement.dataset.theme !== "light") bad.push("Theme Light: data-theme is " + document.documentElement.dataset.theme);
  await click('[data-set="look.theme"] button:nth-child(1)');
  if (document.documentElement.hasAttribute("data-theme")) bad.push("Theme System: still " + document.documentElement.dataset.theme);
  await click('[data-set="look.textSize"] button:nth-child(2)');
  if (document.documentElement.style.zoom !== "1.15") bad.push("Text size Large: zoom " + document.documentElement.style.zoom);
  await click('[data-set="look.textSize"] button:nth-child(1)');
  if (document.documentElement.style.zoom) bad.push("Text size Normal: zoom " + document.documentElement.style.zoom);
  // hours away: the stepper, and the Overnight page uses it
  await click('[data-set="time.awayHours"] button:last-child');
  if (CFG.time.awayHours !== 9 || awayOpts().hours !== 9) bad.push("Hours away +: " + CFG.time.awayHours);
  await click('[data-set="time.awayHours"] button:first-child');
  // alerts: each kind has its own switch, and quiet hours hold them
  const said = []; const real = toast; toast = (t) => said.push(t);
  try {
    await click('.tg[data-set="alerts.on"]');
    if (!CFG.alerts.on) bad.push("Pop-ups didn't turn on");
    said.length = 0; say("level", "x"); if (said.length !== 1) bad.push("a level-up alert didn't show with alerts on");
    await click('.tg[data-set="alerts.level"]');
    said.length = 0; say("level", "x"); say("rank", "y"); if (said.join() !== "y") bad.push("Level-ups off: got " + JSON.stringify(said));
    await click('.tg[data-set="alerts.level"]');
    await click('.tg[data-set="alerts.quiet"]');
    if (!quietNow(new Date(2026, 0, 1, 2, 0)) || quietNow(new Date(2026, 0, 1, 12, 0))) bad.push("quiet hours 23:00 to 08:00 don't hold 02:00, or hold noon");
    await click('.tg[data-set="alerts.quiet"]');
    await click('.tg[data-set="alerts.on"]');
    said.length = 0; say("rank", "y"); if (said.length) bad.push("alerts off, but one showed");
  } finally { toast = real; }
  // what was changed is back to how it started
  const S2 = await fetch("/api/settings").then((r) => r.json());
  const L = S2.settings.look, A = S2.settings.alerts;
  if (L.shortNumbers !== true || L.shortLists !== true || L.textSize !== "normal" || A.on || A.quiet || !A.level || S2.settings.time.awayHours !== 8) bad.push("the settings weren't put back: " + JSON.stringify(S2.settings));
  return bad;
})()`;

const fatal = (e) => { try { fs.writeFileSync(out, JSON.stringify({ pages: {}, errors: ["page check crashed: " + (e && e.stack || e)] })); } catch {} app.exit(1); };
process.on("uncaughtException", fatal); process.on("unhandledRejection", fatal);
app.whenReady().then(async () => {
  nativeTheme.themeSource = "dark";
  // the alerts switch is tested: the page must not be able to send a real Windows notification
  session.defaultSession.setPermissionRequestHandler((wc, perm, cb) => cb(false));
  session.defaultSession.setPermissionCheckHandler(() => false);
  const res = { pages: {}, errors: [] };
  // one window, one page load (a second load in the same run fails here), resized for each width
  let width = 290;
  const win = new BrowserWindow({ show: false, width: 1280, height: 900, useContentSize: true, webPreferences: { sandbox: true, contextIsolation: true, backgroundThrottling: false } });
  win.webContents.on("console-message", (e, level, message, line, src) => {
    // missing game icons are 404s the page handles itself; anything else at error level is a bug
    if (level >= 3 && !/Failed to load resource/.test(message)) res.errors.push(`${width}px: ${message} (${String(src).split("/").pop()}:${line})`);
  });
  await win.loadURL(base + "/");
  for (let i = 0; i < 100; i++) { if (await win.webContents.executeJavaScript("typeof S !== 'undefined' && !!S && S.status === 'ok'")) break; await new Promise((r) => setTimeout(r, 200)); }
  for (width of [290, 1280]) {
    win.setContentSize(width, 900);
    for (let i = 0; i < 50 && (await win.webContents.executeJavaScript("document.documentElement.clientWidth")) !== width; i++) await new Promise((r) => setTimeout(r, 100));
    const got = await win.webContents.executeJavaScript("document.documentElement.clientWidth");
    if (Math.abs(got - width) > 20) res.errors.push(`asked for a ${width}px window, got ${got}px`);
    for (const p of PAGES) {
      try { res.pages[width + "px " + p] = await win.webContents.executeJavaScript(probe(p)); }
      catch (e) { res.errors.push(`${width}px ${p}: ${e.message}`); }
    }
  }
  // the switches on the Settings page (in the wide window)
  try { for (const e of await win.webContents.executeJavaScript(toggles)) res.errors.push("settings: " + e); } catch (e) { res.errors.push("settings toggles: " + e.message); }
  win.destroy();
  fs.writeFileSync(out, JSON.stringify(res, null, 1));
  app.quit();
}).catch(fatal);
