// Which crafted gear a combat style can count on: the crafting levels the whole-game plan has when that style's turn comes, and
// the ones its own runes and arrows train on the way (making a million runes takes Runecrafting from 21 to 88).
// craft: { style: { Smithing: 93, ..., _by: [{ at, stop: {...}, main: {...} }] } }. at = the style's level where a step starts,
// stop / main = the levels once its first stop's, and its own, supplies are made. Levels are rounded down to a mark: one where some gear opens.
const markOf = (list, l) => (list || []).filter((m) => m <= (l || 1)).pop() || 0;
function craftOf(marks, levels) {
  const out = {};
  for (const [style, lv] of Object.entries(levels || {})) for (const [sk, list] of Object.entries(marks || {})) { const m = markOf(list, lv[sk]); if (m) (out[style] = out[style] || {})[sk] = m; }
  return out;
}
// the entry that holds at a level of the style
const entryAt = (by, at) => { let e = null; for (const x of by || []) if (x.at <= at) e = x; return e; };
// a whole-game plan's own levels per step -> marks above what the style starts with
function byOf(marks, start, lvAt) {
  const out = [];
  for (const s of lvAt || []) {
    const pick = (lv) => { const o = {}; for (const [sk, list] of Object.entries(marks || {})) { const m = markOf(list, lv?.[sk]); if (m > (start?.[sk] || 0)) o[sk] = m; } return o; };
    const e = { at: s.at, stop: pick(s.stop), main: pick(s.main) }, last = out[out.length - 1];
    if (last ? JSON.stringify([last.main, last.main]) !== JSON.stringify([e.stop, e.main]) : Object.keys(e.main).length) out.push(e);
  }
  return out;
}
// what to plan the fights with next. The first time the plan's levels count as they are; after that they only go down, so it settles.
// change: the last fights counted on gear the plan can't make by then (or, the first time, missed some it can)
function nextCraft(marks, had, at, today, first) {
  const next = {}; let change = false;
  const want = craftOf(marks, Object.fromEntries(Object.entries(at).map(([st, x]) => [st, x.levels])));
  for (const [style, w] of Object.entries(want)) {
    const was = had?.[style] || {}, n = (next[style] = {}), t = (sk) => today[sk] || 0, h = (sk) => Math.max(t(sk), was[sk] || 0);
    const cap = (sk, l, old) => Math.max(t(sk), first ? l : Math.min(old, l));
    for (const [sk, l] of Object.entries(w)) { const v = cap(sk, l, h(sk)); if (v > t(sk)) n[sk] = v; if (v !== h(sk)) change = true; }
    const by = [];
    for (const e of byOf(marks, {}, at[style].lvAt)) {
      const o = entryAt(was._by, e.at), x = { at: e.at, stop: {}, main: {} };
      for (const k of ["stop", "main"]) for (const sk of new Set([...Object.keys(e[k]), ...Object.keys(o?.[k] || {})])) {
        const base = Math.max(t(sk), n[sk] || 0), old = Math.max(h(sk), o?.[k][sk] || 0), v = Math.max(base, cap(sk, e[k][sk] || 0, old));
        if (v > base) x[k][sk] = v; if (v !== old) change = true;
      }
      const last = by[by.length - 1];
      if (last ? JSON.stringify([last.main, last.main]) !== JSON.stringify([x.stop, x.main]) : Object.keys(x.main).length) by.push(x);
    }
    if (by.length) n._by = by;
    if (!Object.keys(n).length) delete next[style];
  }
  return { next, change };
}
module.exports = { craftOf, byOf, entryAt, nextCraft };
