"use strict";
// What the current activity has given you since you started it: items, gold and pets.
// Items come from the game's own totals (<Skill>ItemGained), so selling, using or moving them changes nothing.
// Gold comes from <Skill>CurrencyGained where the game keeps one (Combat); Thieving has none, so there the wallet is
// followed from save to save, without what selling, quests and tracked spending did to it.
const { stats } = require("./models");
const { wallet } = require("./upgrades");
const { petFound } = require("./mechanics");
const PFX = "MelvorBase:", GOLD = PFX + "GoldPieces";
const WALLET_SKILLS = new Set(["Thieving"]); // pays gold with no total of its own (ThievingRecipe.CurrencyReward)
const GAP_MS = 120e3; // the app was watching if it read a save this recently
const OTHER_MS = 60e3; // training on anything else for longer than this means you stopped in between

const counts = (o) => { const out = {}; for (const [k, v] of Object.entries(o || {})) if (typeof v === "number") out[k] = v; return out; };
// gold that can only have come from playing: the wallet with sales and quest rewards taken out and tracked spending put back
function goldFlow(comps) {
  let g = wallet(comps)[GOLD] || 0;
  for (const c of Object.values(comps)) for (const [name, v] of Object.entries(stats(c) || {})) {
    const q = v && typeof v === "object" ? v[GOLD] : null; if (typeof q !== "number") continue;
    if (/Currency(FromSale|FromBurying|Rewarded|Gained)$/.test(name)) g -= q;
    // what farm hands used up is the sell value of the Wine, not money (FarmingCurrencySpentAutomatingStatistic)
    else if (/Currency(Spent\w*|Given)$/.test(name) && !/SpentAutomating$/.test(name)) g += q;
  }
  return g;
}
const petsIn = (comps) => Object.values(comps).flatMap((c) => Object.entries(c?.Pets || {}).filter(([, v]) => petFound(v)).map(([id]) => id));
// Since save format 34 a pet's record says how long its skill had been trained when you found it (PetObtainedInfo:
// bool + f64 XP, bool + f64 time). null = not in the record
function petTime(v) {
  const b = Buffer.from(v?._raw || "", "hex");
  return b.length >= 20 && !b[1] && b[2] && b[11] ? b.readDoubleLE(12) : null;
}
// the pets you had at the start, for a session saved before it kept them: all but this skill's own found since then
const petsBefore = (comps, ses) => petsIn(comps).filter((id) => {
  const t = petTime(comps[PFX + ses.skill]?.Pets?.[id]); return t == null || ses.base.time == null || t < ses.base.time;
});
function read(comps, skill) {
  const st = stats(comps[PFX + skill]) || {}, all = stats(comps[PFX + "CharacterStatistics"]) || {}, cur = st[`${PFX}${skill}CurrencyGained`];
  return { known: !!st[`${PFX}${skill}ItemGained`], items: counts(st[`${PFX}${skill}ItemGained`]), gold: cur ? cur[GOLD] || 0 : null, flow: WALLET_SKILLS.has(skill) ? goldFlow(comps) : null,
    time: st[`${PFX}${skill}TotalTimeSpent`] ?? null, train: all[PFX + "TotalTrainingTime"] ?? null };
}
// prev: what this returned last time (kept on disk, so a restart doesn't lose the start). act: the save's current action.
function track(prev, { char, act, comps, now }) {
  // sessions saved before v 2 measured gold another way: they start over
  const mine = prev && prev.char === char && !(prev.flow != null && prev.v !== 2) ? (prev.since > now ? { ...prev, since: now } : prev) : null; // (since > now: the PC clock was put back)
  if (!act?.skill) return mine ? { ...mine, at: now } : null; // stopped: the same activity picks up where it was
  const tag = act.skill + "|" + act.action, r = read(comps, act.skill);
  if (mine && mine.tag === tag) {
    const dt = r.time != null && mine.time != null ? r.time - mine.time : null, all = r.train != null && mine.train != null ? r.train - mine.train : null;
    const back = (dt != null && dt < 0) || Object.entries(mine.base.items).some(([k, q]) => (r.items[k] || 0) < q); // an older save was loaded
    if (!back && !(dt != null && all != null && all - dt > OTHER_MS)) {
      // buying something the game keeps no total for (a plot, land) only hides that one save's gold
      const gold = r.flow != null && mine.flow != null ? (mine.gold || 0) + Math.max(0, r.flow - mine.flow) : mine.gold || 0;
      const base = mine.base.pets ? mine.base : { ...mine.base, pets: petsBefore(comps, mine) };
      return { ...mine, base, time: r.time, train: r.train, flow: r.flow, gold, at: now };
    }
  }
  // `exact`: the app saw you switch to it; otherwise it was already running when the app first looked
  return { v: 2, char, tag, skill: act.skill, since: now, exact: !!(mine && now - mine.at < GAP_MS), base: { items: r.items, gold: r.gold, time: r.time, pets: petsIn(comps) }, time: r.time, train: r.train, flow: r.flow, gold: 0, at: now };
}
// for the page: what was gained, most valuable first
function gained(ses, comps, price) {
  if (!ses) return null;
  const r = read(comps, ses.skill);
  const items = Object.entries(r.items).map(([id, q]) => ({ id, qty: q - (ses.base.items[id] || 0) })).filter((x) => x.qty > 0)
    .map((x) => ({ ...x, gp: x.qty * (price(x.id) || 0) })).sort((a, b) => b.gp - a.gp || b.qty - a.qty);
  const gold = r.gold != null ? Math.max(0, r.gold - (ses.base.gold || 0)) : ses.gold || 0;
  return { tag: ses.tag, since: ses.since, exact: ses.exact, ms: r.time != null && ses.base.time != null ? r.time - ses.base.time : null, items, gold, pets: petsIn(comps).filter((id) => !(ses.base.pets || petsBefore(comps, ses)).includes(id)), worth: items.reduce((a, x) => a + x.gp, 0) };
}
// ---- is the gold maths right? what the action really gave (the same totals) against what it should have given ----
// The expected side is added up from save to save at the rates of that moment. rate: { perHr, items: per action,
// gold: per action }. Kept in memory only: a gap (app closed, another activity, an older save) starts it over.
// The page looks every few seconds, so twice the usual luck trips in 1 honest session of 4. Four times it: 0-1%,
// and 25% off still shows in ~15 min.
const SURE = 4;
const LUCK = 10; // a drop expected fewer times than this so far says nothing about the maths yet: left out of both sides
// How uneven drop tables are: { items: {id: {p: drops per action, m: how many per action, v: how much that varies}}, gold }.
// tables: [{ chance, rows: [{ Item, Weight, MinQuantity, MaxQuantity }] }], one roll each; coins: [{ chance, min, max }]
function dropSpread(tables, coins = []) {
  const items = {}, gold = { p: 0, m: 0, v: 0 };
  const add = (o, p, lo, hi) => { const mid = (lo + hi) / 2, sq = mid * mid + ((hi - lo + 1) ** 2 - 1) / 12; o.p += p; o.m += p * mid; o.v += p * sq - (p * mid) ** 2; };
  for (const t of tables) {
    const w = (t.rows || []).reduce((a, x) => a + (x.Weight || 1), 0) || 1;
    for (const x of t.rows || []) add(items[x.Item] = items[x.Item] || { p: 0, m: 0, v: 0 }, Math.min(1, t.chance ?? 1) * (t.rows.length > 1 ? (x.Weight || 1) / w : 1), x.MinQuantity ?? 1, x.MaxQuantity ?? x.MinQuantity ?? 1);
  }
  for (const c of coins) add(gold, Math.min(1, c.chance ?? 1), c.min, c.max);
  return { items, gold: gold.p > 0 ? gold : null };
}
function watch(prev, { ses, comps, now, rate }) {
  if (!ses || !(rate?.perHr > 0)) return null;
  const r = read(comps, ses.skill), gold = r.gold ?? (ses.gold || 0); if (r.time == null) return null;
  const go = prev && prev.char === ses.char && prev.tag === ses.tag && prev.since === ses.since && now - prev.at < GAP_MS && r.time >= prev.time;
  if (!go) return { char: ses.char, tag: ses.tag, since: ses.since, base: { items: r.items, gold, time: r.time }, time: r.time, at: now, acts: 0, items: {}, gold: 0, drops: {}, vary: {}, goldVary: 0 };
  const n = rate.perHr * (r.time - prev.time) / 3600e3, items = { ...prev.items }, drops = { ...prev.drops }, vary = { ...prev.vary };
  // how often a drop comes and how much its size varies, from its drop table when the rate has it (your bonuses make the
  // drops that much bigger); otherwise one at a time
  for (const [id, q] of Object.entries(rate.items || {})) if (q > 0) {
    const s = rate.spread?.items?.[id], c = Math.min(1, q);
    items[id] = (items[id] || 0) + n * q; drops[id] = (drops[id] || 0) + n * (s ? Math.min(s.p, q) : q);
    vary[id] = (vary[id] || 0) + n * (s?.m > 0 ? s.v * (q / s.m) ** 2 : c * (1 - c) * (q / c) ** 2);
  }
  // coins without a table: one action's worth of swing each (they come as a range and not every time)
  const gs = rate.spread?.gold, coin = rate.gold || 0;
  return { ...prev, time: r.time, at: now, acts: prev.acts + n, items, drops, vary, gold: prev.gold + n * coin, goldVary: prev.goldVary + n * (gs?.m > 0 ? gs.v * (coin / gs.m) ** 2 : coin ** 2) };
}
// { ms, expected, made (GP per hour, at sell price), swing (how far apart luck alone can put them), luck: item ids left out }
function goldCheck(w, { ses, comps, price }) {
  if (!w || !ses) return null;
  const r = read(comps, ses.skill), ms = w.time - w.base.time, luck = []; if (!(ms > 0)) return null;
  if (!r.known && Object.entries(w.items).some(([id, n]) => n >= LUCK && price(id) > 0)) return null; // the game keeps no total here
  let exp = 0, made = 0, sq = 0;
  for (const id of new Set([...Object.keys(w.items), ...Object.keys(r.items)])) {
    const n = w.items[id] || 0, got = (r.items[id] || 0) - (w.base.items[id] || 0), p = price(id) || 0; if (!(p > 0) || (!(n > 0) && !(got > 0))) continue;
    if ((w.drops[id] || 0) < LUCK) { luck.push({ id, gp: Math.max(n, got) * p }); continue; }
    exp += n * p; made += got * p; sq += w.vary[id] * p * p;
  }
  // gold: only where the maths has some
  if (w.gold > 0) { exp += w.gold; made += (r.gold ?? (ses.gold || 0)) - w.base.gold; sq += w.goldVary; }
  const perHr = 3600e3 / ms;
  return { ms, expected: exp * perHr, made: made * perHr, swing: exp > 0 ? (SURE * Math.sqrt(sq)) / exp : 0, luck: luck.sort((a, b) => b.gp - a.gp).map((x) => x.id) };
}
// what the maths expected per hour over a run of saves: each stretch at the rate of its own moment (a level-up, new gear or
// a prayer running out changes it on the way). A save from before rates were kept counts as the next one that has one.
function expectedRate(run, now) {
  let sum = 0, ms = 0, p = now;
  for (let i = run.length - 1; i > 0; i--) { p = run[i - 1].p ?? p; const dt = between(run[i - 1], run[i]); sum += p * dt; ms += dt; }
  return ms > 0 ? sum / ms : now;
}
// ---- snapshots: one line per save { t: this PC's clock, g: the game's own time on the skill you train, w: its whole clock, xp, act } ----
// The first save after a break holds all the hours you were away, so XP is divided by the game's time, never by this PC's
const between = (a, b) => (a.g != null && b.g != null ? b.g - a.g : b.t - a.t);
function clocks(comps, skill) {
  const all = stats(comps[PFX + "CharacterStatistics"]) || {}, on = all[PFX + "TotalTrainingTime"], off = all[PFX + "TotalNothingTime"];
  return { g: (skill && (stats(comps[PFX + skill]) || {})[`${PFX}${skill}TotalTimeSpent`]) ?? undefined, w: on != null ? on + (off || 0) : undefined };
}
// adds one; a PC clock that was put back leaves lines from "later" behind: those go
function addSnap(list, s) { while (list.length && list[list.length - 1].t > s.t) list.pop(); list.push(s); return list; }
// where the unbroken run on this action starts, newest backwards
function runStart(list, tag) {
  let i = list.length - 1; const b = list[i];
  while (i > 0) {
    const x = list[i], a = list[i - 1];
    if (a.act !== tag || a.setup !== b.setup || x.t - a.t >= GAP_MS || (a.g == null) !== (x.g == null) || between(a, x) < 0) break;
    i--;
  }
  return i;
}
// a skill's XP per hour over the last while (span: at most, by this PC's clock), from after the last break
function liveRate(list, skill, now, span) {
  const L = list.filter((s) => now - s.t <= span && s.xp[skill] != null), away = (a, b) => (a.w != null && b.w != null ? b.w - a.w - (b.t - a.t) > 60e3 : a.w !== b.w);
  let i = L.length - 1; while (i > 0 && !away(L[i - 1], L[i])) i--;
  const a = L[i], b = L[L.length - 1]; if (!a || a === b) return null;
  const dt = a.w != null ? b.w - a.w : b.t - a.t; if (dt < 60e3) return null;
  return { perHr: ((b.xp[skill] - a.xp[skill]) / dt) * 3600e3, windowMin: dt / 60e3 };
}

// when the app first saw this copy of the save, by this PC's clock. The game stamps a save with its own time, so a PC clock
// that drifted made a save written 1 s ago look 30 s old. A save seen first at start-up (or another character's) keeps its
// stamp: the game may have been closed for hours.
function saveSeen(prev, save, now) {
  if (prev && prev.p === save.p && prev.m === save.m) return prev.at > now ? { ...prev, at: now } : prev; // (a PC clock put back)
  return { p: save.p, m: save.m, at: prev && prev.p === save.p ? now : Math.min(now, save.m) };
}

module.exports = { saveSeen, expectedRate, between, clocks, addSnap, runStart, liveRate, track, gained, goldFlow, watch, goldCheck, dropSpread };
