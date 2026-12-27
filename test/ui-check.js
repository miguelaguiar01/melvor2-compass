// Page check, run with Electron by test/e2e.js:  electron test/ui-check.js <port> <out.json>
// (the port, not a URL: Electron takes an http:// argument as a link to open and quits)
// Opens every page in a hidden window at 290 px and 1280 px wide (dark theme), opens every fold, and reports:
// horizontal overflow, titles whose tag is cut off behind "…", and script errors. Sends no notifications and
// keeps its browser files in a temp folder.
const { app, BrowserWindow, nativeTheme, session } = require("electron");
const fs = require("fs"), path = require("path"), os = require("os");
// --agility: only the Agility safety part (test/e2e.js runs it on a second save)
const [port, out] = process.argv.slice(-2), only = process.argv.includes("--agility"), base = "http://127.0.0.1:" + port;
app.setPath("userData", fs.mkdtempSync(path.join(os.tmpdir(), "melvor-planner-ui-")));
app.disableHardwareAcceleration();

const PAGES = ["#/plan", "#/", "#/skills", "#/skill/Woodcutting", "#/skill/Fishing", "#/skill/Hunting", "#/guild", "#/quests", "#/complete",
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

// runs in the page: new numbers keep coming while a field has the focus, but never while you type in it or have a list open
const fields = `(async () => {
  const bad = [], wait = (ms) => new Promise((r) => setTimeout(r, ms)), touch = (el, t) => el.dispatchEvent(new Event(t, { bubbles: true }));
  const show = async (h) => { location.hash = h; await wait(150); render(); };
  // does the page get drawn again when there is something new? (a mark on it is gone then)
  const drawn = async () => { const m = document.querySelector("#view").firstElementChild; m.dataset.mark = "1"; lastUpdate = 0; await tick(); return !document.querySelector("#view [data-mark]"); };
  await show("#/routes/Agility"); let el = document.querySelector('#view input[type="checkbox"]');
  if (!el) bad.push("no tick box on the Agility page"); else { el.focus(); touch(el, "pointerdown"); if (!(await drawn())) bad.push("a tick box holds the page back"); if (document.activeElement?.type !== "checkbox") bad.push("the tick box lost the focus"); }
  await show("#/guild"); el = document.querySelector("#view select");
  if (!el) bad.push("no list on the Guild page"); else { el.focus(); touch(el, "pointerdown"); if (await drawn()) bad.push("a redraw closes an open list"); touch(el, "change"); el = document.querySelector("#view select"); el.focus(); if (!(await drawn())) bad.push("a list holds the page back after you picked"); if (document.activeElement?.tagName !== "SELECT") bad.push("the list lost the focus"); }
  await show("#/away"); el = document.querySelector('#view input[type="number"]');
  if (!el) bad.push("no hours field on Overnight"); else { el.focus(); const v = el.value; el.value = "13"; touch(el, "input"); if (await drawn()) bad.push("a redraw wipes what you type"); fieldAt = Date.now() - 10e3; if (await drawn()) bad.push("a redraw wipes a half typed number"); el.value = v; if (!(await drawn())) bad.push("a field that only has the focus holds the page back"); }
  document.activeElement?.blur(); fieldAt = 0; return bad;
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
  // "Train Fletching to 20" opens a window with the steps to that level only, taking the hours the row says
  await show("#/upgrades"); pvMore("up-best", 5); // the whole list: the ones to train for can sit under Show more
  const trains = (S.upgrades.nodes || []).flatMap((n) => n.train); if (trains.length && !document.querySelector(".lvb")) bad.push("no button opens the steps to a level");
  for (const t of trains) {
    lvOpen(t.skill, t.to); const d = document.getElementById("lvd"), right = d.getBoundingClientRect().right, h = lvSteps(t.skill, t.to).reduce((a, x) => a + (x.hours || 0), 0);
    if (!d.open || !d.querySelector(".ck")) bad.push("the window for " + (t.skill) + " " + (t.to) + " has no steps");
    if ([...d.querySelectorAll("*")].some((e) => e.getBoundingClientRect().right > right + 1)) bad.push("the window for " + (t.skill) + " " + (t.to) + " is cut off");
    if (Math.abs(h - t.hours) > 0.05 + 0.05 * t.hours) bad.push("the window for " + (t.skill) + " " + (t.to) + " says " + (h.toFixed(2)) + " h, its row " + (t.hours.toFixed(2)) + " h");
    d.close();
  }
  // the Plan unlocks star nodes at a level you have by then, never below where the step starts
  for (const it of buildChecklist()?.blocks.flatMap((b) => b.items) || []) for (const x of it.stars || []) { const l = +x.at.split(" ").pop(), from = it.startLv || it.fromLv; if (from >= l || l >= it.to) bad.push((it.title) + " (" + (from) + " to " + (it.to) + ") unlocks a node at " + (x.at)); }
  // a new version can be had from Settings too, also after Later on the card (it once said "restart to update" with no button)
  const up0 = S.app.update, seen0 = store.get("updSeen", null);
  try {
    store.set("updSeen", "ready9.9.9"); S.app.update = { state: "ready", version: "9.9.9" }; await show("#/settings"); S.app.update = { state: "ready", version: "9.9.9" }; render(); // the page's own refresh may have put the real one back meanwhile
    const b = document.querySelector('#view .srow button[onclick*="installUpdate"]');
    if (!b || !b.offsetWidth) bad.push("an update is ready, but Settings has no Restart now button");
    S.app.update = { state: "available", version: "9.9.9", url: "https://github.com/x" }; render();
    if (!document.querySelector('#view .srow a[href="https://github.com/x"]')) bad.push("an update is out, but Settings has no Download link");
  } finally { S.app.update = up0; store.set("updSeen", seen0); await show("#/settings"); }
  // what was changed is back to how it started
  const S2 = await fetch("/api/settings").then((r) => r.json());
  const L = S2.settings.look, A = S2.settings.alerts;
  if (L.shortNumbers !== true || L.shortLists !== true || L.textSize !== "normal" || A.on || A.quiet || !A.level || S2.settings.time.awayHours !== 8) bad.push("the settings weren't put back: " + JSON.stringify(S2.settings));
  return bad;
})()`;

// runs in the page: every row that names a course that can kill you today says so, the Plan and the Agility page tell you
// to run the same course, and the live warning is about the path you run. Expects S.agility's `risk` to be right:
// agility-safety.js checks that against the game's data
const agilityPages = `(async () => {
  const bad = [], show = async (h) => { location.hash = h; await new Promise((r) => setTimeout(r, 120)); render(); };
  const cover = S.health.eatAt, dead = S.agility.courses.filter((c) => c.risk).map((c) => c.name).sort((a, b) => b.length - a.length);
  const WARN = /[Cc]an kill you|Safe from Hitpoints|safe from Hitpoints|Wait for Hitpoints|Not yet: it hits up to/; let seen = 0;
  const openAll = async () => {
    for (let i = 0; i < 80; i++) { const b = [...document.querySelectorAll("#view .pv-more")].find((x) => /^Show/.test(x.textContent.trim()) && !/how$|less|fewer/i.test(x.textContent.trim())); if (!b) break; b.click(); await new Promise((r) => setTimeout(r, 10)); }
    document.querySelectorAll("#view details").forEach((d) => (d.open = true));
  };
  for (const h of ["#/", "#/plan", "#/plan/full", "#/guild", "#/quests", "#/complete", "#/skill/Agility", "#/routes/Agility", "#/away"]) {
    await show(h); await openAll();
    const never = document.querySelector("#view").innerText.match(/.{0,40}Hitpoints 1[0-9][0-9](?![0-9,.]).{0,20}/); if (never) bad.push(h + ": asks for Hitpoints above 99: " + never[0]); // innerText: textContent glues a number to the one in the next column
    const w = document.createTreeWalker(document.querySelector("#view"), NodeFilter.SHOW_TEXT);
    for (let n; (n = w.nextNode());) {
      const d = dead.find((x) => n.textContent.includes(x)); if (!d) continue;
      let e = n.parentElement, ok = false; seen++;
      // its own row only: a warning on the row next to it doesn't count
      while (e && e.id !== "view" && !e.matches(".ckitems, .card, .sec, tbody, table")) { if (WARN.test(e.textContent)) { ok = true; break; } if (e.matches(".ck, tr, .li, .qi, .qc, .lrow, .gtr, .unx, .now1, .chain button, .ps, .offnow")) break; e = e.parentElement; }
      if (ok || n.parentElement.closest(".sec")?.querySelector("h2")?.textContent === "Marks after 99") continue;
      // a later step of the route: safe once the steps before it have trained your techniques
      const row = n.parentElement.closest(".ck, .ps, .now1, .chain button"), same = row ? agiScen().steps.filter((x) => x.name === d) : [];
      // the same course can come back safe: take the step this row is about (it names the level it ends on, or the techniques), else all of them
      const own = same.filter((x) => (x.endLevel > x.startLevel ? new RegExp("(until Agility|Agility [0-9]+ →) " + x.endLevel + "(?![0-9])").test(row.innerText) : row.innerText.includes(x.until))), st = own.length ? own : same;
      if (st.length && st.every((x) => x.maxHit <= cover)) continue;
      bad.push(h + ": no warning at '" + n.textContent.trim().slice(0, 90) + "'");
    }
  }
  if (dead.length && !seen) bad.push("no page names a deadly course: nothing was tested");
  // the Plan and the Agility page: the same courses in the same order
  const runs = () => [...document.querySelectorAll("#view .ck.train b")].map((b) => b.textContent.trim()).filter((t) => /^Run /.test(t)).map((t) => t.replace(/ until .*/, ""));
  await show("#/routes/Agility"); await openAll(); const page = runs(), text = document.querySelector("#view").textContent;
  const CK = buildChecklist(), plan = CK.blocks.filter((b) => b.skill === "Agility" && b.phase === 1).flatMap((b) => b.items).filter((x) => x.kind === "train" && /^Run /.test(x.title)).map((x) => x.title.replace(/ until .*/, ""));
  if (!page.length || page.join() !== plan.join()) bad.push("the Agility page says " + page.join(", ") + " but the Plan says " + plan.join(", "));
  const st = S.master.steps.find((x) => x.skill === "Agility" && x.phase === 1 && x.part !== "safe");
  if (st?.waitHp && !text.includes("Wait for Hitpoints " + st.waitHp)) bad.push("the Agility page doesn't say to wait for Hitpoints " + st.waitHp);
  // what you run right now: the path you are on decides
  const real = S.activity, C = S.agility.courses;
  try {
    for (const c of C) {
      S.activity = { ...real, skill: "Agility", action: c.course, path: c.kind };
      if (!!riskNow() !== !!c.risk) bad.push("running " + c.name + ": " + (c.risk ? "no warning" : "warns, but it is safe"));
      S.activity = { ...real, skill: "Agility", action: c.course, path: undefined };
      const all = C.filter((x) => x.course === c.course).every((x) => x.risk);
      if (!!riskNow() !== all) bad.push("running " + c.course + " on an unknown path: " + (all ? "no warning" : "warns, but one path is safe"));
    }
  } finally { S.activity = real; }
  return bad;
})()`;

// runs in the page: the Plan follows what you do. For one step of each kind it draws the Plan as if you were on it: that step is
// the big one, its title and its bar say the same amount, and everything it needs first is there. A step you click in the list
// opens beside it (under it on a narrow window) and stays open when the page redraws. The strip holds every part
const planPage = `(async () => {
  const bad = [], real = S.activity, live = S.combatLive, q = (s) => document.querySelector("#view " + s), W = document.documentElement.clientWidth;
  location.hash = "#/plan"; await new Promise((r) => setTimeout(r, 150));
  const CK = buildChecklist(), left = CK.blocks.flatMap((b) => b.left); render();
  const n = document.querySelectorAll("#view .road .s, #view .road .g").length, want = CK.blocks.filter((b) => b.hours > 0.01).length; if (n !== want) bad.push("the road has " + n + " parts, the plan " + want);
  // every guild task the plan counts is on exactly one step, the ones that come along too
  const put = new Map(); for (const b of CK.blocks) for (const it of b.items) for (const t of [...(it.tasks || []), ...(it.along || [])]) { const k = t.task || t.id; put.set(k, (put.get(k) || 0) + 1); }
  const all = S.master.steps.filter((x) => !x.combat).flatMap((x) => (x.segments || []).flatMap((g) => (g.tasks || []).map((t) => ({ ...t, skill: x.skill })))), gone = all.filter((t) => !put.has(t.task) && !S.guildLive?.[t.task]?.[1]), twice = all.filter((t) => put.get(t.task) > 1);
  const top = Math.max(0, ...CK.blocks.flatMap((b) => b.items).map((x) => x.hpTo || 0));
  for (const t of [...S.guild.tasks, ...S.guild.unestimated]) { const m = /^Reach Hitpoints level ([0-9]+)$/.exec(t.what), n = put.get(t.task) || 0; if (m && +m[1] <= top && n !== 1) bad.push(t.what + " is on " + n + " steps, the fights get to " + top); }
  if (gone.length) bad.push(gone.length + " guild tasks are on no step: " + gone.slice(0, 4).map((t) => t.skill + " " + t.what + " (" + t.mode + ")").join(", "));
  if (twice.length) bad.push(twice.length + " guild tasks are listed twice: " + twice.slice(0, 4).map((t) => t.skill + " " + t.what).join(", "));
  // the same action never comes twice in a row, no star node is unlocked twice, and steps that train a skill count down
  const its = CK.blocks.flatMap((b) => b.items), nodes = new Map();
  for (const b of CK.blocks) b.items.forEach((x, i) => { const p = b.items[i - 1]; if (p && p.kind === "guild" && x.kind === "guild" && p.title === x.title && p.sub === x.sub) bad.push("twice in a row: " + x.title); });
  for (const t of its.flatMap((x) => [x.title, ...(x.stars || []).map((y) => nodeTitle(y.u))])) { const m = /nlock (an?|[0-9]+) (.+?) star nodes?/.exec(t); if (m) nodes.set(m[2], (nodes.get(m[2]) || 0) + (+m[1] || 1)); }
  for (const c of S.upgrades.stars || []) if ((nodes.get(c.name) || 0) > c.minors.length) bad.push("the plan unlocks " + nodes.get(c.name) + " " + c.name + " star nodes, only " + c.minors.length + " are left");
  if ((S.upgrades.stars || []).length && !nodes.size) bad.push("no step unlocks a star node: nothing was tested");
  for (const x of its) if (x.kind === "train" && x.to && !(x.xpHr > 0) && ["Slayer", "Agility"].includes(x.block.skill)) bad.push(x.title + " doesn't count down");
  // clothes a place asks for go on before the first step there
  const on1 = new Set(); for (const x of its) { (x.wears || []).forEach((n) => on1.add(ckNorm(n).replace(/s$/, ""))); const miss = x.match && !x.wears ? wearAt(x.match).filter((n) => !on1.has(ckNorm(n).replace(/s$/, ""))) : []; if (miss.length) bad.push(x.title + " comes before the step to put on " + miss.join(" and ")); }
  // hunting with bait on is the step that asks for bait
  const bt = left.find((x) => x.kind === "guild" && BAIT_RE.test(x.match?.action || ""));
  if (bt) { S.activity = { ...real, skill: "Hunting", action: bt.match.action.replace(BAIT_RE, ""), bait: true }; const d = ckDoing(buildChecklist()); if (!d || !BAIT_RE.test(d.match?.action || "")) bad.push("hunting with bait on shows " + (d?.title || "no step") + ", not " + bt.title); S.activity = real; }
  // click through the list: every row opens its own step, and the first row closes it again
  const rows = () => [...document.querySelectorAll("#view .ps")].filter((r) => !/Not on the plan/.test(r.textContent)), nar = planNarrow.matches, n0 = rows().length;
  if (n0 < 12) bad.push("the list has only " + n0 + " steps");
  for (let i = nar ? 0 : 1; i < n0; i++) {
    const name = rows()[i].querySelector("b").firstChild.textContent.trim(); rows()[i].click(); render();
    const on = rows().filter((r) => r.classList.contains("on")), big = [...document.querySelectorAll("#view .now1 h2")].map((h) => h.textContent);
    if (on.length !== 1 || on[0] !== rows()[i] || !big.includes(name)) bad.push("clicked " + name + ", but the page shows " + big.join(" and "));
    if (nar && !on[0]?.nextElementSibling?.matches(".ps-in")) bad.push(name + ": its details don't open under it");
    const over = [...document.querySelectorAll("#view .planpg *")].filter((e) => e.getBoundingClientRect().right > W + 1).length; if (over) bad.push(name + " opened: " + over + " things run off the side at " + W + "px");
  }
  ui.pick = null; render();
  // wide: the tips sit under the details, and the list is as long as they are (12 rows at least, and down to the row you picked)
  if (!nar) for (const it of [null, ...left.slice(0, 12)]) {
    ui.pick = it && { id: pickId(it), n: it.n }; render();
    const R = q(".pl-r")?.getBoundingClientRect(), last = q(".pl-l").lastElementChild.getBoundingClientRect(), shown = [...document.querySelectorAll("#view .ps.nx")].filter((r) => !r.hidden), gap = R ? R.bottom - last.bottom : NaN, on = shown.findIndex((r) => r.classList.contains("on")) + 1;
    if (!q(".pl-r .side") || !(gap < 75 || shown.length >= 32) || (gap < -1 && shown.length > Math.max(12, on))) bad.push((it?.title || "the current step") + ": the columns end " + Math.round(gap) + "px apart with " + shown.length + " steps listed");
  }
  ui.pick = null; render();
  // search opens a step's details on the Plan, a link to the full plan lands on its card: also far down a long block
  const far = left.filter((x) => x.block.items.length > 60).pop() || left[left.length - 1], wait = (ms) => new Promise((r) => setTimeout(r, ms)), bigs = () => [...document.querySelectorAll("#view .now1 h2")].map((h) => h.textContent.toLowerCase());
  openStep(far); await wait(150); if (!bigs().includes(far.title.toLowerCase())) bad.push("search for " + far.title + " opened " + bigs().join(" and "));
  goStep(far.n); await wait(250);
  const card = [...document.querySelectorAll("#view .ck .rnum")].find((r) => r.textContent.trim() === String(far.n))?.closest(".ck"), y = card?.getBoundingClientRect();
  if (!y || y.bottom < 0 || y.top > innerHeight) bad.push("the full plan doesn't land on step " + far.n + (y ? ": it is at " + Math.round(y.top) : ""));
  ui.pick = null; location.hash = "#/plan"; await wait(150); render();
  const picks = new Map(); for (const x of left) { const k = x.kind + (x.goal ? " for a goal" : "") + (x.have > 0 ? " started" : ""); if (x.match && !picks.has(k)) picks.set(k, x); }
  const most = left.filter((x) => x.goal && x.match).sort((a, b) => left.filter((y) => y.goal === b.goal).length - left.filter((y) => y.goal === a.goal).length)[0]; if (most) picks.set("most to get first", most);
  if (picks.size < 4) bad.push("only " + picks.size + " kinds of step to test");
  try {
    for (const [k, x] of picks) {
      if (x.match.combat) { S.activity = { ...real, skill: "Combat", action: x.match.combat }; S.combatLive = { ...live, enemy: x.match.combat, stance: x.match.stance, prayers: x.match.prayers || live?.prayers || [], task: null }; }
      else { S.activity = { ...real, skill: x.match.skill, action: x.match.action, path: x.match.path }; S.combatLive = live; }
      render(); const CK2 = buildChecklist(), it = ckDoing(CK2), title = q(".now1 h2")?.textContent;
      if (!it) { if (!q(".offnow")) bad.push(k + ": off the plan, but the page doesn't say so"); continue; }
      if (title?.toLowerCase() !== it.title.toLowerCase()) bad.push(k + ": on " + it.title + ", but the big step says " + title);
      if (it.verb && it.needN >= 0.5) { const bar = q(".now1-l span b")?.textContent.split(" / ")[1]; if (!title.includes(" " + bar + " ")) bad.push(title + ": its bar counts to " + bar); }
      const G = it.goal || it, pre = it.block.items.filter((y) => y.goal === G), cells = document.querySelectorAll("#view .chain button").length;
      if (pre.some((y) => !y.done) && cells !== pre.length + 1) bad.push(k + ": " + pre.length + " things to get first, " + cells + " shown");
      const over = [...document.querySelectorAll("#view .planpg *")].filter((e) => e.getBoundingClientRect().right > W + 1).length; if (over) bad.push(k + " (" + it.title + "): " + over + " things run off the side at " + W + "px");
    }
    // two steps need the same thing: what you got for the later one stays with it, whatever the earlier one could use
    const sid2 = (x) => String((x.gath || x.row)?.id || "").replace(/^MelvorBase:/, ""), same = (a, b) => a.skill === b.skill && a.action === b.action, bank = S.bank, gains = S.gains, kept = mine.get("heldFor", null);
    const G = left.filter((x) => (x.gath || x.row) && x.match && !x.match.combat && !x.match.late && x.needN > 2), pair = G.flatMap((a) => G.filter((b) => b.n > a.n && b.block !== a.block && sid2(a) === sid2(b) && same(a.match, b.match)).slice(0, 1).map((b) => [a, b])).slice(0, 6);
    if (!pair.length) bad.push("no two steps that need the same thing to test");
    let tried = 0;
    try {
      for (const [a, b] of pair) {
        S.combatLive = live; S.activity = { ...real, skill: b.match.skill, action: b.match.action }; S.gains = { tag: "test", since: b.n }; mine.set("heldFor", { on: "test|" + b.n, ids: [heldId(b.block, b)] });
        const got = Math.max(1, Math.floor(b.needN / 2)); S.bank = { ...bank, ["MelvorBase:" + sid2(b)]: got };
        const c = buildChecklist(), d = ckDoing(c);
        // with first pick of the bank the later step can have all it needs already (cooked fish cover raw ones): nothing to show then
        if (c.blocks.flatMap((y) => y.items).filter((y) => (y.gath || y.row) && heldId(y.block, y) === heldId(b.block, b)).every((y) => y.done)) continue;
        tried++; if (!d || heldId(d.block, d) !== heldId(b.block, b) || d.have < Math.min(got, d.needN) - 1) bad.push("got " + got + " for " + b.title + " (step " + b.n + "), but the page shows " + (d ? d.title + " with " + Math.floor(d.have) : "nothing"));
        if (Math.abs(c.total - CK.total) > 0.02 * CK.total) bad.push(b.title + ": the plan went from " + Math.round(CK.total) + " to " + Math.round(c.total) + " h");
      }
      if (pair.length && !tried) bad.push("every pair of steps that need the same thing was already covered: nothing tested");
    } finally { S.bank = bank; S.gains = gains; mine.set("heldFor", kept); }
    // a rare event: waiting where you train it asks you to start it, running it shows what's left, elsewhere it waits its turn
    const keep = S.rareEvents, ev = (skill, on) => ({ skill, id: skill + "Aurora", name: skill + " Aurora", icon: null, on, left: on ? 160 : 180, total: 180, gain: 0.0571 }); S.combatLive = live;
    try {
      for (const [skill, action, list, want] of [["Woodcutting", "Oak Tree", [ev("Woodcutting", false)], "Start your Woodcutting Aurora"], ["Woodcutting", "Oak Tree", [ev("Woodcutting", true)], "Woodcutting Aurora is on"], ["Combat", "Golbin", [ev("Combat", false)], "Start your Combat Aurora"], ["Woodcutting", "Oak Tree", [ev("Mining", false)], ""]]) {
        S.activity = { ...real, skill, action }; S.rareEvents = list; ui.pick = null; render();
        const r = [...document.querySelectorAll("#view .rev .t")].map((x) => x.textContent); if (want ? !r.includes(want) : r.some((x) => /Start your/.test(x))) bad.push(skill + " with " + list[0].name + (list[0].on ? " on" : " waiting") + ": the Plan says '" + r.join(", ") + "'");
        const over = [...document.querySelectorAll("#view .rev, #view .rev *")].filter((e) => e.getBoundingClientRect().right > W + 1).length; if (over) bad.push("rare event: " + over + " things run off the side at " + W + "px");
      }
    } finally { S.rareEvents = keep; }
  } finally { S.activity = real; S.combatLive = live; render(); }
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
  for (width of only ? [] : [290, 1280]) {
    win.setContentSize(width, 900);
    for (let i = 0; i < 50 && (await win.webContents.executeJavaScript("document.documentElement.clientWidth")) !== width; i++) await new Promise((r) => setTimeout(r, 100));
    const got = await win.webContents.executeJavaScript("document.documentElement.clientWidth");
    if (Math.abs(got - width) > 20) res.errors.push(`asked for a ${width}px window, got ${got}px`);
    for (const p of PAGES) {
      try { res.pages[width + "px " + p] = await win.webContents.executeJavaScript(probe(p)); }
      catch (e) { res.errors.push(`${width}px ${p}: ${e.message}`); }
    }
    try { for (const e of await win.webContents.executeJavaScript(planPage)) res.errors.push(`plan, ${width}px: ` + e); } catch (e) { res.errors.push(`plan page, ${width}px: ` + e.message); }
  }
  try { for (const e of await win.webContents.executeJavaScript(agilityPages)) res.errors.push("agility: " + e); } catch (e) { res.errors.push("agility pages: " + e.message); }
  if (!only) try { for (const e of await win.webContents.executeJavaScript(fields)) res.errors.push("fields: " + e); } catch (e) { res.errors.push("fields: " + e.message); }
  // the switches on the Settings page (in the wide window)
  if (!only) try { for (const e of await win.webContents.executeJavaScript(toggles)) res.errors.push("settings: " + e); } catch (e) { res.errors.push("settings toggles: " + e.message); }
  win.destroy();
  fs.writeFileSync(out, JSON.stringify(res, null, 1));
  app.quit();
}).catch(fatal);
