// Your settings (the Settings page): kept in settings.json in the app's data folder, so they survive a new port
// or a reinstall. Every value is checked against DEFAULTS: anything unknown is dropped, anything out of range is
// clamped, so a damaged file or a bad request can never break the planner.
const fs = require("fs");
const path = require("path");

const STYLES = ["Melee", "Ranged", "Magic", "Slayer", "Prayer"];
const DEFAULTS = {
  char: null, // null = follow the game (the save you played last); else a save's id ("save_<guid>")
  look: { theme: "system", textSize: "normal", openOn: "plan", shortLists: true, shortNumbers: true },
  time: { playHours: 4, awayHours: 8 },
  plan: { shop: true, keepGold: 0, combat: true, skipStyles: [], careful: true },
  alerts: { on: false, level: true, rank: true, step: true, mats: true, event: true, idle: true, quiet: false, quietFrom: "23:00", quietTo: "08:00" },
  app: { startWithWindows: false, keepRunning: false, lessCpu: false, autoUpdate: true },
};
const ONE_OF = { "look.theme": ["system", "light", "dark"], "look.textSize": ["normal", "large"], "look.openOn": ["plan", "quests", "last"] };
const RANGE = { "time.playHours": [0.5, 24], "time.awayHours": [1, 24], "plan.keepGold": [0, 1e12] };
const TIME = /^([01][0-9]|2[0-3]):[0-5][0-9]$/;
const SAVE_ID = /^save_[0-9a-f-]{8,64}$/i;

const copy = (x) => JSON.parse(JSON.stringify(x));
// one value, checked against its default: the default when it doesn't fit
function fit(key, v, d) {
  if (key === "char") return v === null || (typeof v === "string" && SAVE_ID.test(v)) ? v : d;
  if (key === "plan.skipStyles") return Array.isArray(v) ? STYLES.filter((s) => v.includes(s)) : d;
  if (key === "alerts.quietFrom" || key === "alerts.quietTo") return typeof v === "string" && TIME.test(v) ? v : d;
  if (ONE_OF[key]) return ONE_OF[key].includes(v) ? v : d;
  if (typeof d === "boolean") return typeof v === "boolean" ? v : d;
  if (typeof d === "number") {
    const n = typeof v === "string" && v.trim() !== "" ? Number(v) : v;
    if (typeof n !== "number" || !Number.isFinite(n)) return d;
    const [lo, hi] = RANGE[key] || [-Infinity, Infinity];
    const c = Math.min(hi, Math.max(lo, n));
    return key === "plan.keepGold" ? Math.round(c) : Math.round(c * 2) / 2; // hours in half-hour steps
  }
  return d;
}
// settings = defaults with `patch` laid over them, key by key (patch may be partial, or a whole settings object)
function merge(cur, patch) {
  const out = copy(DEFAULTS), base = cur || {};
  for (const [k, d] of Object.entries(DEFAULTS)) {
    if (d && typeof d === "object" && !Array.isArray(d)) {
      for (const [k2, d2] of Object.entries(d)) {
        const p = patch?.[k] && typeof patch[k] === "object" && k2 in patch[k] ? patch[k][k2] : undefined;
        const b = base[k] && typeof base[k] === "object" ? base[k][k2] : undefined;
        out[k][k2] = fit(k + "." + k2, p !== undefined ? p : b !== undefined ? b : d2, fit(k + "." + k2, b, d2));
      }
    } else {
      const p = patch && k in patch ? patch[k] : undefined;
      out[k] = fit(k, p !== undefined ? p : base[k] !== undefined ? base[k] : d, fit(k, base[k], d));
    }
  }
  return out;
}
const clean = (s) => merge(null, s);
function load(file) { try { return clean(JSON.parse(fs.readFileSync(file, "utf8"))); } catch { return copy(DEFAULTS); } }
function save(file, s) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = file + ".tmp";
  fs.writeFileSync(tmp, JSON.stringify(s, null, 1));
  fs.renameSync(tmp, file);
}

// what the planners take from the settings
const planOpts = (s) => ({ shop: s.plan.shop, keepGold: s.plan.keepGold, careful: s.plan.careful });
// combat styles left out of the whole-game plan (all of them when combat is off)
const skipped = (s) => new Set(s.plan.combat ? s.plan.skipStyles : STYLES);
// a short text that changes whenever a setting that changes the plan changes (part of the planners' keys)
const planSig = (s) => [s.plan.shop ? 1 : 0, s.plan.keepGold, s.plan.careful ? 1 : 0].join(",");
// is this time ("HH:MM", or a Date) inside the quiet hours? The span may wrap past midnight (23:00 → 08:00)
function quietNow(s, when = new Date()) {
  if (!s.alerts.quiet) return false;
  const m = (t) => { const [h, mi] = t.split(":").map(Number); return h * 60 + mi; };
  const now = typeof when === "string" ? m(when) : when.getHours() * 60 + when.getMinutes();
  const a = m(s.alerts.quietFrom), b = m(s.alerts.quietTo);
  return a === b ? false : a < b ? now >= a && now < b : now >= a || now < b;
}

module.exports = { DEFAULTS, STYLES, merge, clean, load, save, planOpts, skipped, planSig, quietNow };
