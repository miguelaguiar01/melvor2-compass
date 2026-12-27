// The one rule Agility must never break: nothing in the app sends you to a course that can kill you without saying so,
// and with Careful on no training course is deadly at the Hitpoints you have when you run it.
// agilityProblems(O, state) reads a whole /api/state and lists every place that breaks it. It works out each course's
// hit from the game's own data (obstacle damage, technique needed), never from the planner's `maxHit` or `risk`, so a
// planner that forgets a hit is caught too. Used by agility.test.js, by e2e.js on every state it makes, and by hand:
//   npm run agility-check        check the app that's running now (port 8765)
const short = (id) => String(id || "").replace(/^MelvorBase:/, "");

// every course path by the name the app shows ("Balance 4 Advanced"): its obstacles
function coursePaths(O) {
  const ob = new Map(O.AgilityObstacle.map((o) => [o.Id, o])), path = new Map(O.AgilityCoursePath.map((p) => [p.Id, p])), out = new Map();
  for (const c of O.AgilityCourse) for (const pid of c.Paths || []) {
    const p = path.get(short(pid)), kind = /Advanced/.test(p.Id) ? "Advanced" : "Simple";
    out.set(c.DisplayName + " " + kind, { course: c.DisplayName, kind, obs: p.Obstacles.map((o) => ob.get(short(o))).map((o) => ({ tech: short(o.Technique) || null, diff: o.Difficulty, dmg: o.Damage, trap: !!o.IsTrap })) });
  }
  return out;
}
// the biggest hit a fail can deal there: an obstacle stops failing once your technique is above its difficulty
// (a trap, or one with no technique, can always fail). easier = difficulty taken off (Mullet Stew), cut = share of damage taken off
function worstHit(P, tl, { easier = 0, cut = 0 } = {}) {
  let hit = 0;
  for (const o of P.obs) if (o.trap || !o.tech || (tl[o.tech] || 1) <= o.diff - easier) hit = Math.max(hit, Math.max(1, Math.floor(o.dmg * (1 - cut) + 1e-9)));
  return hit;
}
const covers = (share, hp) => Math.round(share * 10 * hp);
const XP = [0, 0]; { let p = 0; for (let l = 1; l < 120; l++) { p += Math.floor(l + 300 * Math.pow(2, l / 7)); XP[l + 1] = Math.floor(p / 4); } }
const levelOf = (xp) => { let l = 1; while (l < 120 && XP[l + 1] <= xp) l++; return l; };

// the damage sets can take off, and the difficulty Mullet Stew takes off, from the game data
// plus the star nodes you have (the state lists the ones you don't)
function helps(O, s) {
  const take = (list) => (list || []).filter((b) => b.Stat?.Name === "PercentDamageTaken" && (!b.LocalContext?.Component || /Agility/.test(b.LocalContext.Component.Entity || ""))).reduce((a, b) => a - Math.min(0, b.Value), 0);
  const cut = Math.max(0, ...O.EquipmentSetBonus.filter((s) => /Swift|Grace/.test(s.Id)).map((s) => (s.Bonuses || []).reduce((a, b) => a + take(b.Modifiers?.Component), 0)));
  const stew = O.Item.find((i) => i.Id === "MulletStew")?.Capabilities?.["MelvorBase:Food"]?.Bonuses?.Modifiers?.Component || [];
  const miss = new Map((s?.upgrades?.stars || []).map((c) => [c.id, new Set((c.minors || []).map((n) => n.name))])), short1 = (id) => String(id).replace(/^MelvorBase:/, "");
  let stars = 0;
  if (Array.isArray(s?.upgrades?.stars)) for (const c of O.AstrologyConstellation) for (const id of c.MinorNodes || []) { const n = O.AstrologyNode.find((x) => x.Id === short1(id)); if (n && !miss.get(short1(c.Id))?.has(n.DisplayName)) stars += take(n.Bonuses?.Component); }
  return { cut: cut + stars, easier: stew.filter((b) => b.Stat?.Name === "FlatObstacleDifficulty").reduce((a, b) => a - b.Value, 0) };
}

// marked: false = a route straight from agility.js, before server.js adds the warnings
function agilityProblems(O, s, { marked = true } = {}) {
  const bad = [], say = (x) => bad.push(x), seen = { steps: 0, named: 0, warned: 0, forced: 0 };
  const P = coursePaths(O), H = helps(O, s), A = s.agility, share = s.health?.share;
  if (!(share > 0)) return Object.assign(["no Hitpoints data in the state (health)"], { seen });
  if (A?.status !== "ok") return Object.assign(["no Agility plan: " + (A?.error || A?.status)], { seen });
  const careful = s.settings?.plan?.careful !== false;
  const hpNow = (s.skills || []).find((k) => k.name === "Hitpoints")?.level, today = covers(share, hpNow);
  if (s.health.eatAt !== today) say(`auto-eat covers ${today} at Hitpoints ${hpNow}, but the app says ${s.health.eatAt}`);
  const tlNow = Object.fromEntries(A.now.techs.map((t) => [t.id, t.level])), tl40 = Object.fromEntries(A.now.techs.map((t) => [t.id, 40]));
  const deadlyNow = new Set([...P].filter(([, p]) => worstHit(p, tlNow, { cut: H.cut }) > today).map(([n]) => n)); // even with the best set on

  // the whole-game plan: Agility's turn, and the Hitpoints the fights before it really give
  const steps = s.master?.status === "ok" ? s.master.steps : [], at = steps.findIndex((x) => x.skill === "Agility" && x.phase === 1 && x.part !== "safe"), turn = steps[at];
  const firstPart = steps.findIndex((x) => x.skill === "Agility" && x.part === "safe");
  let hpThen = hpNow;
  if (turn) {
    let xp = (s.skills.find((k) => k.name === "Hitpoints")?.xp) || 0;
    for (const x of steps.slice(0, at)) if (x.combat) for (const r of s.combatPlan?.styles?.[x.skill]?.route?.steps || []) xp += (r.hpXpHr || 0) * (r.hours || 0) + (r.stopXp?.Hitpoints || 0);
    hpThen = Math.min(99, levelOf(xp * (1 + 1e-6)));
    if (turn.hp > hpThen) say(`the Plan says Hitpoints ${turn.hp} when Agility's turn comes, but the fights before it give ${hpThen}`);
    if (turn.waitHp > hpThen) say(`the Plan waits for Hitpoints ${turn.waitHp}, but the fights before it only give ${hpThen}`);
    if (firstPart > at) say("the safe part of Agility comes after the part that waits");
  }
  // the Hitpoints the route was planned with are ones the plan's fights really reach
  if (careful && A.counted && s.master?.status === "ok" && s.combatPlan?.status === "ok") {
    let xp = (s.skills.find((k) => k.name === "Hitpoints")?.xp) || 0;
    for (const x of steps) if (x.combat) for (const r of s.combatPlan.styles?.[x.skill]?.route?.steps || []) xp += (r.hpXpHr || 0) * (r.hours || 0) + (r.stopXp?.Hitpoints || 0);
    const top = covers(share, Math.min(99, levelOf(xp * (1 + 1e-6))));
    if (A.counted.now > today || A.counted.later[0] > Math.max(today, top)) say(`the route counts on auto-eat covering ${A.counted.later[0]} after the fights (${A.counted.now} today), but they give ${top} (${today} today)`);
  }
  const then = covers(share, Math.max(hpNow, hpThen)), plan = A.scenarios.find((x) => x.key === "light-fast");
  if (!plan) say("the Plan's own Agility route (light-fast) is missing");
  if (plan?.safeTo && turn && firstPart < 0 && careful) say(`the route has a safe part to level ${plan.safeTo}, but the Plan doesn't start with it`);

  // 1. every training step of every route
  for (const sc of A.scenarios) {
    let tl = tlNow, early = true;
    for (const st of sc.steps) {
      if (st.buy) continue;
      const p = P.get(st.name); seen.steps++;
      if (!p) { say(`${sc.key}: no such course: ${st.name}`); continue; }
      const real = worstHit(p, tl, { easier: sc.stew ? H.easier : 0 }), least = worstHit(p, tl, { easier: sc.stew ? H.easier : 0, cut: H.cut });
      if (!(st.maxHit >= least && st.maxHit <= real)) say(`${sc.key}: ${st.name} from level ${st.startLevel} hits up to ${real}, but the step says ${st.maxHit}`);
      if (st.safeNow && !early) say(`${sc.key}: ${st.name} is marked safe today, but comes after a step that waits`);
      if (!st.safeNow) early = false;
      const now = !!st.safeNow, cover = now ? today : then, what = `${sc.key}: ${st.name} (level ${st.startLevel} to ${st.endLevel}) hits up to ${st.maxHit}, auto-eat covers ${cover} ${now ? "today" : `at Hitpoints ${Math.max(hpNow, hpThen)}`}`;
      // the one way out: at 99, with a technique no safe course can train at these Hitpoints (it still has to warn)
      const forced = st.startLevel >= 99 && Object.keys(tl).some((t) => tl[t] < 40 && p.obs.some((o) => o.tech === t)) && ![...P.values()].some((q) => !/^Arena/.test(q.course) && q.obs.some((o) => tl[o.tech] < 40) && worstHit(q, tl, { easier: sc.stew ? H.easier : 0 }) <= cover);
      if (st.maxHit > cover) { if (careful && !forced) say("DEADLY " + what); if (forced) seen.forced++; if (marked && !(st.riskPlan || (st.risk && st.riskPlan === undefined))) say("NO WARNING " + what); }
      if (marked && st.maxHit > today && !st.risk) say(`NO WARNING ${sc.key}: ${st.name} can kill you today and carries no risk`);
      if (st.endTl) tl = st.endTl;
    }
  }
  // the Hitpoints the Plan waits for must cover everything after the safe part
  const later = Math.max(0, ...(plan?.steps || []).filter((x) => !x.buy && !x.safeNow).map((x) => x.maxHit));
  if (careful && turn && later > today && !(covers(share, turn.waitHp || 0) >= later) && then >= later) say(`the Plan doesn't say to wait for Hitpoints: ${later} is the biggest hit, it waits for ${turn.waitHp || "nothing"}`);

  // 2. every list of courses: the hit and the danger today
  const rows = (s.extras || []).find((m) => m.skill === "Agility")?.rows || [];
  if (!rows.length) say("no Agility actions in the state");
  for (const [where, list] of [["Agility actions", rows], ["course table", A.courses]]) for (const r of list) {
    const p = P.get(r.name); if (!p) { say(`${where}: no such course: ${r.name}`); continue; }
    const real = worstHit(p, tlNow, { easier: H.easier }), top = worstHit(p, tlNow); // the food on now may be Mullet Stew
    const hit = r.maxHit || 0;
    if (hit > top || hit < Math.floor(real * (1 - H.cut))) say(`${where}: ${r.name} hits up to ${top}, but it says ${hit}`);
    if (!!r.risk !== hit > today) say(`${where}: ${r.name} hits up to ${hit} (auto-eat covers ${today}) and ${r.risk ? "warns for nothing" : "has no warning"}`);
  }

  // 3. anything else that names a course: guild tasks, quick points, quests, the Plan's guild steps, the gold list
  const names = [...P.keys()].sort((a, b) => b.length - a.length), named = (t) => names.filter((n) => new RegExp("(^|[^A-Za-z0-9])" + n + "($|[^A-Za-z0-9])").test(String(t || "")));
  const ask = (where, text, risk, deadly = (n) => deadlyNow.has(n)) => {
    const L = named(text); if (L.length) seen.named++;
    const n = L.find(deadly); if (!n) return false;
    if (risk) seen.warned++; else say(`NO WARNING ${where}: "${text}" can kill you`);
    return true;
  };
  for (const t of s.guild?.tasks || []) ask("Guild page, " + t.what, t.how, t.risk);
  for (const a of s.guild?.activities || []) if (ask("quick guild points", a.how, a.risk) && careful) say(`DEADLY quick guild points: ${a.how}`);
  const chain = (g) => (g ? [g, ...(g.sub || []).flatMap(chain)] : []);
  for (const q of s.quests?.quests || []) {
    for (const l of q.levels || []) if (!l.done && !l.earlier) ask(`quest ${q.name}, ${l.what}`, l.how, l.risk);
    for (const st of q.steps || []) for (const x of st.items || []) if (!x.done) { ask(`quest ${q.name}, ${x.what}`, x.how || x.what, x.risk); for (const g of [...chain(x.gather), ...(x.mats || []).flatMap((m) => chain(m.gather))]) ask(`quest ${q.name}, ${g.name}`, g.how, g.risk); }
  }
  const trained = Object.fromEntries(Object.entries(plan?.steps?.filter((x) => x.endTl).pop()?.endTl || tl40));
  for (const x of steps) if (x.skill === "Agility" && x.part !== "safe") for (const sg of x.segments || []) for (const t of sg.tasks || []) {
    if (!["detour", "after", "finish"].includes(t.mode) || (x.phase === 1 && t.type === "AgilityTechniqueLevel")) continue; // technique tasks come along with the route there
    ask(`Plan, ${t.what}`, t.how, t.risk, (n) => worstHit(P.get(n), x.phase === 2 ? trained : tlNow, { cut: H.cut }) > (x.phase === 2 ? covers(share, 99) : then));
    if (careful && x.phase === 1 && t.risk) say(`DEADLY Plan before 99: ${t.how} for ${t.what}`);
  }
  // after the plan (Completion page), at Hitpoints 99
  for (const x of s.master?.rest?.steps || []) for (const g of [...(x.gets || []), ...(x.kind === "drop" && x.skill === "Agility" ? [{ how: x.action, risk: x.risk }] : [])]) ask("Completion, " + (g.name || x.action), g.how, g.risk, (n) => worstHit(P.get(n), trained, { cut: H.cut }) > covers(share, 99));
  for (const g of Array.isArray(s.gpBoard) ? s.gpBoard : []) if (g.skill === "Agility" && named(g.name).some((n) => deadlyNow.has(n))) say(`DEADLY gold list: ${g.name}`);
  return Object.assign(bad, { seen });
}
// The same rule for Thieving: a target's hit comes from the game data (its Damage), and every place that sends you to one
// that can kill you says so: actions, guild tasks, quests, materials, chest keys, the Plan's steps and the gold list
function thievingProblems(O, s) {
  const bad = [], say = (x) => bad.push(x), seen = { named: 0, warned: 0, steps: 0 }, share = s.health?.share;
  if (!(share > 0)) return Object.assign(["no Hitpoints data in the state (health)"], { seen });
  const hp = (s.skills || []).find((k) => k.name === "Hitpoints"), today = covers(share, hp.level), dmg = new Map(O.ThievingRecipe.map((r) => [r.DisplayName, r.Damage || 1]));
  const names = [...dmg.keys()].sort((a, b) => b.length - a.length), at = (t) => names.find((n) => t.startsWith(n) && !/[A-Za-z]/.test(t[n.length] || " "));
  const rows = (s.extras || []).find((m) => m.skill === "Thieving")?.rows || [], never = new Set(rows.filter((r) => r.successRate >= 1).map((r) => r.name));
  if (!rows.length) say("no Thieving actions in the state");
  for (const r of rows) {
    if (r.maxHit !== dmg.get(r.name)) say(`Thieving actions: ${r.name} hits up to ${dmg.get(r.name)}, but it says ${r.maxHit}`);
    if (!!r.risk !== (r.maxHit > today && !never.has(r.name))) say(`Thieving actions: ${r.name} hits up to ${r.maxHit} (auto-eat covers ${today}) and ${r.risk ? "warns for nothing" : "has no warning"}`);
  }
  // anything that names a target, wherever it sits. `way` and the Plan's gear (buys, early) only name it: the page looks
  // its danger up in the actions above
  const walk = (o, where, risk, d) => {
    if (d > 16 || !o || typeof o !== "object") return;
    if (Array.isArray(o)) { for (const x of o) walk(x, where, risk, d + 1); return; }
    const k0 = o.risk || risk;
    for (const [k, v] of Object.entries(o)) {
      if (/^(way|buys|early)$/.test(k)) continue;
      const m = k === "how" && typeof v === "string" && /(?:^|[^A-Za-z])(?:Thieving: |[Ss]teal from (?:the |a )?)([A-Z].*)$/.exec(v), n = m && at(m[1]);
      if (n) { seen.named++; if (dmg.get(n) > today && !never.has(n)) { if (k0) seen.warned++; else say(`NO WARNING ${where}: "${v}" can kill you`); } }
      else if (v && typeof v === "object") walk(v, where + "." + k, k0, d + 1);
    }
  };
  for (const k of ["guild", "quests", "upgrades", "farm", "ranch"]) walk(s[k], k, null, 0);
  for (const g of Array.isArray(s.gpBoard) ? s.gpBoard : []) if (g.skill === "Thieving" && dmg.get(g.name) > today && !never.has(g.name)) say(`DEADLY gold list: ${g.name}`);
  // the Plan: at the Hitpoints its fights have given by then
  let xp = hp.xp || 0;
  for (const x of s.master?.status === "ok" ? s.master.steps : []) {
    if (x.combat) for (const r of s.combatPlan?.styles?.[x.skill]?.route?.steps || []) xp += (r.hpXpHr || 0) * (r.hours || 0) + (r.stopXp?.Hitpoints || 0);
    const cover = covers(share, Math.min(99, levelOf(xp))), check = (what, name, risk) => { const n = at(String(name || "")); if (!n) return; seen.steps++; if (dmg.get(n) > cover && !risk) say(`NO WARNING Plan, ${what}: ${n} hits up to ${dmg.get(n)}, auto-eat covers ${cover} by then`); };
    for (const sg of x.segments || []) {
      if (x.skill === "Thieving") { if (sg.hours > 0) check("training", sg.action, sg.risk); for (const u of sg.unlocks || []) if (u.key) check(u.name, u.by, u.risk); for (const t of sg.tasks || []) if (["detour", "after", "finish"].includes(t.mode)) check(t.what, t.how, t.risk); }
      for (const g of [...(sg.gather || []), ...(sg.tasks || []).flatMap((t) => t.mats || [])]) if (/^Thieving: /.test(g.how || "")) check(g.item + " for " + x.skill, g.how.slice(10), g.risk);
    }
  }
  for (const x of s.master?.rest?.steps || []) { const cover = covers(share, 99), check = (what, name, risk) => { const n = at(String(name || "")); if (!n) return; seen.steps++; if (dmg.get(n) > cover && !never.has(n) && !risk) say(`NO WARNING Completion, ${what}: ${n} hits up to ${dmg.get(n)}`); };
    if (x.kind === "drop" && x.skill === "Thieving") check("drops", x.action, x.risk); for (const g of x.gets || []) if (/^Thieving: /.test(g.how || "")) check(g.name, g.how.slice(10), g.risk); }
  return Object.assign(bad, { seen });
}
module.exports = { thievingProblems, agilityProblems, coursePaths, worstHit, covers, helps, levelOf, XP };

if (require.main === module) {
  const arg = process.argv[2] || "8765", fs = require("fs"), path = require("path");
  const load = async () => (fs.existsSync(arg) ? ((x) => x.state || x)(JSON.parse(fs.readFileSync(arg, "utf8"))) : (await fetch(`http://127.0.0.1:${arg}/api/state`)).json());
  load().then((s) => {
    const O = require(path.join(__dirname, "..", "gamedata")).loadGameData().Objects, bad = agilityProblems(O, s), n = bad.seen, th = thievingProblems(O, s);
    const carry = (w) => (w ? `${w} dangerous ones all carry a warning` : "none of them dangerous");
    console.log(bad.length ? `${bad.length} problems:\n  ` + bad.slice(0, 40).join("\n  ") : `Agility is safe: ${n.steps} training steps and ${n.named} places that name a course checked, ${carry(n.warned)}.`);
    console.log(th.length ? `${th.length} Thieving problems:\n  ` + th.slice(0, 40).join("\n  ") : `Thieving is safe: ${th.seen.steps} Plan steps and ${th.seen.named} places that name a target checked, ${carry(th.seen.warned)}.`);
    process.exit(bad.length || th.length ? 1 : 0);
  }, (e) => { console.error("Couldn't read the app's plan (is it running?): " + e.message); process.exit(2); });
}
