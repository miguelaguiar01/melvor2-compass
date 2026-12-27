// Turns /api/state into something comparable run to run, and lists the differences between two of them.

// Fields that change every run by nature (clock times, timings, thread counts, cache keys), by their exact place. Never by
// name alone: "key" and "at" are also a chest's key and the hour a crop is planted, and those must be compared
const DROP = [
  /^(updatedAt|saveWrittenAt|saveSeenAt|gameDataAt|perf)$/,
  /^(routes|master|combatPlan|agility)\.(at|key|computeMs|threads|perf|cached|computing|lastMs|simStats)$/, // simStats: how many fights were simulated depends on how the work was split
  /^saves\.list\[\d+\]\.at$/,
];
// top-level parts that depend on the moment, not on the save: XP history, rate checks, app/game version, errors
// (errors are checked on their own by the test; gains has its own unit test)
const DROP_TOP = new Set(["history", "checks", "check", "app", "game", "lastError", "problem", "combatLive", "gains"]);
// parts that depend on today's clock (crop and animal timers count down from the save's timestamps). Listed by
// path pattern; anything here is ignored by the comparison. Keep this list short and explain each entry.
const VOLATILE = [
  /^saves\.where$/, // the full path of the save folder, which differs from PC to PC
];

const SIG = 7; // significant digits: float noise across threads/orderings never reaches this
function round(v) {
  if (!Number.isFinite(v) || Number.isInteger(v)) return v;
  return Number(v.toPrecision(SIG));
}
function normalize(x, top = true, p = "") {
  if (Array.isArray(x)) return x.map((v, i) => normalize(v, false, p + "[" + i + "]"));
  if (x && typeof x === "object") {
    const o = {};
    for (const k of Object.keys(x).sort()) {
      if (top && DROP_TOP.has(k)) continue;
      const q = p ? p + "." + k : k;
      if (DROP.some((re) => re.test(q)) || VOLATILE.some((re) => re.test(q))) continue;
      o[k] = normalize(x[k], false, q);
    }
    return o;
  }
  return typeof x === "number" ? round(x) : x;
}

const show = (v) => { const s = JSON.stringify(v); return s === undefined ? "(missing)" : s.length > 90 ? s.slice(0, 87) + "…" : s; };
function diff(a, b, max = 40) {
  const list = []; let count = 0;
  const add = (p, x, y) => { count++; if (list.length < max) list.push(`${p || "(top)"}: ${show(x)} → ${show(y)}`); };
  const walk = (x, y, p) => {
    if (x === y) return;
    if (typeof x !== typeof y || x === null || y === null || Array.isArray(x) !== Array.isArray(y)) return add(p, x, y);
    if (Array.isArray(x)) {
      if (x.length !== y.length) add(p + ".length", x.length, y.length);
      for (let i = 0; i < Math.min(x.length, y.length); i++) walk(x[i], y[i], p + "[" + i + "]");
      return;
    }
    if (typeof x === "object") {
      for (const k of new Set([...Object.keys(x), ...Object.keys(y)])) walk(x[k], y[k], p ? p + "." + k : k);
      return;
    }
    if (typeof x === "number" && typeof y === "number" && Math.abs(x - y) <= 1e-9 * Math.max(1, Math.abs(x))) return;
    add(p, x, y);
  };
  walk(a, b, "");
  return { count, list };
}

module.exports = { normalize, diff, VOLATILE };
