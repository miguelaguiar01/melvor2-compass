// Extra game mechanics the guild planner needs: astrology node unlocks, agility technique and hunting
// journal XP tables (read from the game's own code), and the chance bonuses you currently have active.
const { stats } = require("./models");
const belt = require("./belt");
const SHORT = new Map(); // remembered: called millions of times by the planners
const short = (id) => { if (typeof id !== "string") return String(id || "").replace(/^MelvorBase:/, ""); let v = SHORT.get(id); if (v === undefined) { v = id.replace(/^MelvorBase:/, ""); if (SHORT.size < 50000) SHORT.set(id, v); } return v; };

// ---- XP tables (from the game's IL: AgilityTechniqueExperienceTable / HuntingAnimalExperienceTable) ----
const techniqueXp = (L) => (L < 1 ? 0 : Math.floor((1 / 6) * (L * L - L + (600 * (Math.pow(2, L / 3.25) - Math.pow(2, 1 / 3.25))) / (Math.pow(2, 1 / 3.25) - 1))));
const journalXp = (L) => (L <= 1 ? 0 : Math.floor((1 / 12) * (L * L - L + (100 * (Math.pow(2, L / 3.5) - Math.pow(2, 1 / 7))) / (Math.pow(2, 1 / 7) - 1))));
const levelFrom = (table, xp, cap = 120) => { let l = 1; while (l < cap && table(l + 1) <= xp) l++; return l; };

// ---- requirement check (levels and kill counts; anything else counts as unknown) ----
// A requirement on a lifetime total or a quest (clear a dungeon 10 times, finish a Slayer task, trap a species):
// { ok, have, need, text } with the text worded as what to do. null = another kind of requirement.
const STAT_REQ = {
  DungeonStatistic: ["Dungeon", "Dungeon", (n, v) => `clear ${n} ${v === 1 ? "once" : v === 2 ? "twice" : v + " times"}`],
  SlayerMasterStatistic: ["Master", "SlayerMaster", (n, v) => `finish ${v} Slayer task${v > 1 ? "s" : ""} from ${n}`],
  EnemyStatistic: ["Enemy", "Enemy", (n, v, stat) => (/TasksCompleted$/.test(stat) ? `finish ${v === 1 ? "a" : v} ${n} Slayer task${v > 1 ? "s" : ""}` : `kill ${N.foes(v, n)}`)],
  HuntingAnimalSpecies: ["Species", "HuntingAnimalSpecies", (n, v) => `trap ${v === 1 ? "a" : v} ${n}`],
};
// a pet's save record starts with its IsUnlocked byte (ActivePet.WriteTo)
const petFound = (v) => typeof v?._raw === "string" && v._raw.length >= 2 && v._raw.slice(0, 2) !== "00";
const N = require("./names");
function statReq(O, q, statOf, components) {
  const t = short(q.Type), D = q.Data || {}, nameOf = (list, id) => { const x = (O[list] || []).find((y) => y.Id === short(id)); return x?.DisplayName?.Singular || x?.DisplayName || short(id).replace(/([a-z])([A-Z])/g, "$1 $2"); };
  if (t === "QuestComplete") {
    let st = 0; try { st = require("./quests").decodeQuests(components["MelvorBase:Quests"]?.Quests?._raw)?.[short(D.Quest)]?.state || 0; } catch {}
    return { ok: st >= 2, have: st >= 2 ? 1 : 0, need: 1, text: `finish the quest ${nameOf("Quest", D.Quest)}` }; // 2 = reward ready, 3 = claimed
  }
  const k = STAT_REQ[t]; if (!k) return null;
  const have = statOf(D.Statistic, D[k[0]]), need = D.Value || 1;
  return { ok: have >= need, have, need, text: k[2](nameOf(k[1], D[k[0]]), need, D.Statistic) + (have > 0 ? ` (you have ${Math.floor(have)})` : "") };
}

function reqStatus(reqs, components, levelOf, S, O) {
  const missing = [];
  for (const r of reqs || []) {
    const t = short(r.Type), D = r.Data || {};
    if (t === "Level") {
      const sk = short(D.Component?.Entity), lv = levelOf(components[D.Component?.Entity]?.Experience || 0);
      if (lv < D.Level) missing.push({ text: sk + " " + D.Level, or: D.IsOr });
    } else if (t === "AnyOf") {
      const miss = D.Any.map((a) => reqStatus([{ ...a, Data: { ...a.Data, IsOr: false } }], components, levelOf, S, O));
      if (miss.every((m) => m.length)) missing.push({ text: miss.map((m) => m[0].text).join(" or ") });
    } else if (O && (STAT_REQ[t] || t === "QuestComplete")) {
      const q = statReq(O, r, (stat, id) => (S[stat] || {})[id] || 0, components);
      if (!q.ok) missing.push({ text: "you to " + q.text });
    } else if (t === "EnemyStatistic") {
      const have = (S[D.Statistic] || {})[D.Enemy] || 0;
      if (have < D.Value) missing.push({ text: D.Value + " " + N.nameOf("Enemy", D.Enemy) + (D.Value === 1 ? " kill" : " kills") });
    } else if (t === "ShopPurchase") missing.push({ text: N.nameOf("ShopPurchase", D.ShopPurchase) + " from the shop", shop: D.ShopPurchase });
    else if (t === "AgilityTechniqueLevel") {
      const xp = components["MelvorBase:Agility"]?.Techniques?.[D.Technique];
      if (levelFrom(techniqueXp, typeof xp === "number" ? xp : 0, 40) < D.Level) missing.push({ text: N.needText(r) });
    }
    else { const w = N.needText(r); missing.push({ text: / /.test(w) ? w : w.replace(/([a-z])([A-Z])/g, "$1 $2").toLowerCase(), unknown: true }); }
  }
  // "IsOr" requirements: one satisfied OR-group member is enough
  const ors = (reqs || []).filter((r) => r.Data?.IsOr);
  if (ors.length && missing.filter((m) => m.or).length < ors.length) return missing.filter((m) => !m.or);
  return missing;
}

// ---- astrology: knowledge and unlocked nodes per constellation (Astrology.Action blob) ----
function astrologyState(O, components) {
  const comp = components["MelvorBase:Astrology"];
  const out = {};
  if (!comp?.Action?._raw) return out;
  const b = Buffer.from(comp.Action._raw, "hex");
  const studied = stats(comp)["MelvorBase:AstrologyTimesConstellationStudied"] || {};
  const readList = (q) => {
    if (q + 4 > b.length) return null;
    const n = b.readInt32LE(q); if (n < 0 || n > 64) return null;
    let p = q + 4; const ids = [];
    for (let i = 0; i < n; i++) { const l = b[p]; const s = b.toString("utf8", p + 1, p + 1 + l); if (!s.startsWith("MelvorBase:")) return null; ids.push(s); p += 1 + l; }
    return { ids, end: p };
  };
  for (const k of O.AstrologyConstellation) {
    const tag = Buffer.from("MelvorBase:" + k.Id);
    let q = -1, st = null;
    while (!st && (q = b.indexOf(tag, q + 1)) >= 0) {
      if (b[q - 1] !== tag.length) continue;
      const end = q + tag.length;
      for (let off = 0; off <= 8 && !st; off++) {
        const L = readList(end + off + 8);
        if (L && (L.ids.length === 0 || L.ids[0].startsWith("MelvorBase:" + k.Id))) {
          const M = readList(L.end);
          const kn = b.readDoubleLE(end + off);
          st = { knowledge: kn > 1e-6 && kn < 1e12 ? kn : 0, minors: L.ids, majors: M ? M.ids : [] };
        }
      }
    }
    out[k.Id] = { ...(st || { knowledge: 0, minors: [], majors: [] }), studied: studied["MelvorBase:" + k.Id] || 0 };
  }
  return out;
}

// ---- hunting journal: XP per animal (Hunting.Journal records, f64 at offset 1) ----
// The save reader hands the journal over in one of two shapes: a map of { _raw } records (flag byte, then the f64),
// or a list of { id, hex } where hex still has the record's 4-byte size in front. Read both.
function journal(components) {
  const J = components["MelvorBase:Hunting"]?.Journal;
  const out = {};
  const put = (id, hex, sized) => {
    if (!id || !hex) return;
    const b = Buffer.from(hex, "hex");
    const off = sized && b.length >= 13 && b.readInt32LE(0) === b.length - 4 ? 5 : 1;
    if (b.length >= off + 8) { const v = b.readDoubleLE(off); out[short(id)] = Number.isFinite(v) && v >= 1e-6 && v < 1e12 ? v : 0; }
  };
  if (Array.isArray(J)) { for (const e of J) put(e?.id, e?.hex, true); return out; }
  const all = J?._seq ? Object.assign({}, ...J._seq) : J || {};
  for (const [id, v] of Object.entries(all)) put(id, v?._raw || v?.hex, !v?._raw);
  return out;
}

// ---- bonuses: everything that grants a stat, and which of those you have active right now ----
const COLLECTED = new WeakMap(); // the game data never changes, so each object is read once (shared: never change the list)
function collectBonuses(obj) {
  if (!obj || typeof obj !== "object") return [];
  if (COLLECTED.has(obj)) return COLLECTED.get(obj);
  const out = []; COLLECTED.set(obj, out);
  const walk = (o) => {
    if (!o || typeof o !== "object") return;
    if (o.Stat && o.Stat.Name && typeof o.Value === "number") { out.push({ type: short(o.Stat.StatsType), name: o.Stat.Name, value: o.Value, ctx: o.LocalContext || null, scaling: o.Scaling || null }); return; }
    for (const v of Object.values(o)) walk(v);
  };
  walk(obj);
  return out;
}
// what a bonus asks of an action (its skill, and the recipe, item, place... it names), worked out once per bonus:
// the planners ask millions of times
const CTX_KEYS = ["Recipe", "Item", "Category", "Subcategory", "Location", "Animal", "Tool", "TrapType", "RecipeType", "Constellation", "Event", "SlotType", "SlotCategory"], NEEDS = new WeakMap();
const needsOf = (b) => {
  let n = NEEDS.get(b);
  if (!n) { const L = b.ctx || {}, keys = CTX_KEYS.filter((k) => L[k]); NEEDS.set(b, (n = { ent: L.Component?.Entity ? short(L.Component.Entity) : null, keys, vals: keys.map((k) => short(L[k])) })); }
  return n;
};
const idsIn = (hex) => { const s = Buffer.from(hex || "", "hex").toString("latin1"); return [...s.matchAll(/MelvorBase:[A-Za-z0-9_]+/g)].map((m) => m[0]); };
// skill XP curve (from the game code): XP(L) = floor(0.25 * sum_{l<L} floor(l + 300 * 2^(l/7)))
const SKILL_XP = [0, 0];
{ let p = 0; for (let l = 1; l < 120; l++) { p += Math.floor(l + 300 * Math.pow(2, l / 7)); SKILL_XP[l + 1] = Math.floor(p / 4); } }
const skillLevel = (xp) => { let l = 1; while (l < 99 && SKILL_XP[l + 1] <= xp) l++; return l; };

// Rare events (RareEventsComponent.WriteTo): each skill's record is its one-minute timer (bool, int32 state, int32 ticks, int32
// ticks left), bool has an event, its id, then in a region (int32 size) bool IsActivated and int32 charges left, one per
// minute trained. Only one at a time: while you have one, started or not, no new one comes (RareBonusesEvent.CanOccur).
function rareEvents(O, components) {
  const out = [];
  for (const [cid, c] of Object.entries(components)) {
    const b = Buffer.from(c?.RareEvents?._raw || "", "hex"); if (b.length < 15 || b[13] !== 1) continue;
    const n = b[14], at = 15 + n + 4; if (n > 127 || b.length < at + 5) continue;
    const id = short(b.toString("latin1", 15, 15 + n)), ev = (O.RareBonusesEvent || []).find((x) => x.Id === id), left = b.readInt32LE(at + 1);
    if (ev && left > 0) out.push({ skill: short(cid), id, on: b[at] === 1, left, total: ev.Charges, ev });
  }
  return out;
}

// Every bonus you have right now, read from the save each time: shop purchases, equipped gear (combat + every
// skill's toolbelt, potions included), equipment set bonuses, unlocked astrology nodes, pets you've found and
// Mastery Guild rank rewards. opts.guildRanks = Set of rank ids you've reached (from the guild model).
// opts.events = rare events to count (rareEvents): only for the rate you see now, a plan never counts on one.
function bonusEngine(O, components, astro, opts = {}) {
  const shopRaw = Buffer.from(components["MelvorBase:Shop"]?.Shop?._raw || "", "hex");
  const ownedShop = new Set();
  for (let q = 0; q < shopRaw.length - 12; q++) {
    if (shopRaw.toString("latin1", q + 1, q + 12) === "MelvorBase:") { const l = shopRaw[q]; ownedShop.add(short(shopRaw.toString("latin1", q + 1, q + 1 + l))); q += l; }
  }
  const equipped = new Set();
  const pets = new Set();
  const toolbelt = {}; // skill -> Set of items on that skill's toolbelt right now
  for (const [cid, c] of Object.entries(components)) { const tb = c?.Toolbelt; if (!tb || typeof tb !== "object") continue; const set = (toolbelt[short(cid)] = new Set()); for (const v of Object.values(tb)) if (v?._raw) for (const id of idsIn(v._raw)) set.add(short(id)); }
  const astStats = (() => { const st = components["MelvorBase:Astrology"]?.Statistics; return st ? (st._seq ? Object.assign({}, ...st._seq) : st) : {}; })();
  const events = astStats["MelvorBase:AstrologyTimesEventObserved"] || {}; // "MelvorBase:<Event>" -> times seen
  for (const c of Object.values(components)) {
    for (const key of ["Equipment", "Toolbelt"]) {
      const slots = c?.[key]; if (!slots || typeof slots !== "object") continue;
      for (const v of Object.values(slots)) if (v?._raw) for (const id of idsIn(v._raw)) equipped.add(short(id));
    }
    // each skill lists its pet: the record starts with its IsUnlocked byte (ActivePet.WriteTo). What follows is not the pet's
    // state: a goal on its way and, since 0.11.9, your XP, training time and age when you found it
    for (const [id, v] of Object.entries(c?.Pets || {})) if (petFound(v)) pets.add(short(id));
  }
  // the fishing bait you have picked works while at least one is left (FishingBaitComponent.AddBaitModifiers). Only for today's
  // rates (opts.bait): a plan of many hours would run out of it
  let bait = null;
  if (opts.bait) try {
    const id = idsIn(components["MelvorBase:Fishing"]?.BaitComponent?._raw)[0], left = id ? require("./skills2").bankItems(components)[id] || 0 : 0;
    if (left >= 1) { bait = { item: id, left }; equipped.add(short(id)); }
  } catch {}
  const nodes = new Set();
  for (const a of Object.values(astro || {})) for (const id of [...a.minors, ...a.majors]) nodes.add(short(id));
  for (const id of opts.extraShop || []) ownedShop.add(id); // purchases a plan has made (not in the save yet)
  // ... and the clothes and gear it got, on the toolbelt
  const gear = [...(opts.extraShop || [])].filter(belt.isWorn);
  if (gear.length) {
    const was = new Set(equipped); belt.putOn(O, equipped, gear);
    for (const [sk, set] of Object.entries(toolbelt)) { for (const id of was) if (!equipped.has(id)) set.delete(id); for (const id of equipped) if (!was.has(id) && belt.typeOf(O, id).startsWith(sk)) set.add(id); }
  }
  // the food a skill has selected gives its bonuses while one is left (FoodComponent.LoadBonuses), only to that skill. Today's rates
  // only, like bait: a plan picks its own food (gearskills.js thievingFoods)
  if (opts.bait) try {
    const bank = require("./skills2").bankItems(components);
    for (const [cid, c] of Object.entries(components)) {
      const raw = c?.Food?._raw, b = raw ? Buffer.from(raw, "hex") : null; if (!b || b[0] !== 1) continue;
      const id = b.toString("latin1", 2, 2 + b[1]), it = (O.Item || []).find((x) => "MelvorBase:" + x.Id === id), fb = it?.Capabilities?.["MelvorBase:Food"]?.Bonuses;
      if (fb && fb.Component?.Entity === cid && bank[id] >= 1) equipped.add(it.Id);
    }
  } catch {}
  const ranks = opts.guildRanks || new Set();

  const SOURCES = [];
  const add = (kind, obj, name, bonuses, active) => { for (const b of collectBonuses(bonuses)) SOURCES.push({ kind, id: obj.Id, name, b, active, obj }); };
  for (const sp of O.ShopPurchase || []) add("shop", sp, sp.DisplayName, sp.Provides?.Bonuses, ownedShop.has(sp.Id));
  for (const it of O.Item || []) add("item", it, it.DisplayName?.Singular || it.DisplayName, it.Capabilities, equipped.has(it.Id));
  for (const n of O.AstrologyNode || []) add("node", n, n.Id.replace(/([a-z])([A-Z0-9])/, "$1 $2"), n.Bonuses, nodes.has(n.Id));
  const growing = []; // your flowers: the share of the time they're only growing
  // flowers: each plot adds its flower's farm-wide bonus for as long as it blooms. Today's rates (opts.bait) count the ones in
  // bloom now (and, with the star node that lets flowers work while they grow, the growing ones at its share); a plan of many hours counts a planted flower for the share of its cycle it blooms, or its hours would jump every two days
  try {
    const plots = require("./farmplan").parsePlots(components["MelvorBase:Farming"]?.Passive?._raw).plots.filter((x) => x.owned && x.planted);
    const early = (O.AstrologyNode || []).filter((n) => nodes.has(n.Id)).flatMap((n) => collectBonuses(n.Bonuses)).reduce((a, b) => a + (b.name === "PercentBonusesWhileGrowing" ? b.value : 0), 0);
    for (const x of plots) {
      const f = (O.FarmingRecipe || []).find((r) => r.Id === x.planted); if (!f?.BonusesWhenGrown) continue;
      const all = (f.BaseInterval || 0) + (f.GrownInterval || 0) || 1, grow = (f.BaseInterval || 0) / all, share = opts.bait ? (x.state === 5 ? 1 : x.state === 2 ? early : 0) : 1 - grow + grow * early;
      growing.push({ grow: opts.bait ? (x.state === 2 ? 1 : 0) : grow, bonuses: collectBonuses(f.BonusesWhenGrown) });
      for (const b of collectBonuses(f.BonusesWhenGrown)) SOURCES.push({ kind: "flower", id: f.Id, name: f.DisplayName + " in bloom", b: share === 1 ? b : { ...b, value: b.value * share }, active: share > 0, obj: f });
    }
  } catch {}
  for (const e of opts.events || []) add("event", e.ev, e.ev.DisplayName?.Singular || e.id, e.ev.Bonuses, true);
  for (const p of O.Pet || []) add("pet", p, "pet " + p.DisplayName, p.Bonuses, pets.has(p.Id));
  for (const g of O.MasteryGuildBonus || []) {
    const rq = (g.Requirements || []).find((r) => short(r.Type) === "MasteryGuildRank");
    add("guild", g, g.DisplayName, g.Rewards?.Bonuses, !!rq && ranks.has(short(rq.Data?.Rank)));
  }
  for (const set of O.EquipmentSetBonus || []) {
    const have = (set.Items || []).filter((i) => equipped.has(short(i))).length;
    for (const tier of set.Bonuses || []) add("set", set, set.DisplayName + " (" + tier.ItemCount + " pieces)", tier.Modifiers, have >= tier.ItemCount);
  }

  // a bonus applies if its stat matches and its context is no narrower than what we ask about
  const fits = (n, ctx) => {
    if (n.ent && ctx.skill && n.ent !== ctx.skill) return false;
    for (let i = 0; i < n.keys.length; i++) { const v = ctx[n.keys[i]]; if (!v || short(v) !== n.vals[i]) return false; }
    return true;
  };
  const applies = (b, type, name, ctx) => b.type === type && b.name === name && fits(needsOf(b), ctx);
  // the one scaling rule in the data: value x your level in a skill (e.g. Terra Major 2: +0.4% per Strength level)
  const valueOf = (b) => {
    if (!b.scaling) return b.value;
    const ent = b.scaling.Data?.Experience?.Entity;
    if (short(b.scaling.Type) === "Level" && ent) return b.value * skillLevel(components[ent]?.Experience || 0);
    return b.value;
  };
  // active sources indexed by stat, so a lookup only looks at bonuses for that stat
  // a lifetime total from the save: statOf("MelvorBase:HerbloreItemGained", "MelvorBase:WoodcuttingPotionP1A")
  let TOTALS = null;
  const statOf = (stat, key) => {
    if (!TOTALS) { TOTALS = new Map(); for (const c of Object.values(components)) if (c && typeof c === "object" && c.Statistics) for (const [k, v] of Object.entries(stats(c))) if (!TOTALS.has(k)) TOTALS.set(k, v); }
    const v = TOTALS.get(stat); return (key == null ? v : v && typeof v === "object" ? v[key] : 0) || 0;
  };
  const INDEX = new Map();
  for (const s of SOURCES) if (s.active) { const k = s.b.type + "|" + s.b.name; if (!INDEX.has(k)) INDEX.set(k, []); INDEX.get(k).push(s); s.n = needsOf(s.b); }
  const NONE = [], TOT = new Map();
  const active = (type, name, ctx) => (INDEX.get(type + "|" + name) || NONE).filter((s) => applies(s.b, type, name, ctx));
  let BANK = null; const inBank = (id) => ((BANK ??= require("./skills2").bankItems(components))["MelvorBase:" + short(id)] || 0) >= 1;
  return {
    // gear a place asks for: worn, or in your bank, so all it takes is putting it on
    owns: (skill, id) => !!toolbelt[short(skill)]?.has(short(id)) || inBank(id),
    toolbelt, events, live: !!opts.bait, astro: astro || {}, levelOf: (skill) => skillLevel(components["MelvorBase:" + short(skill)]?.Experience || 0),
    chance(type, name, ctx = {}) { let v = 0; for (const s of INDEX.get(type + "|" + name) || NONE) if (fits(s.n, ctx)) v += s.b.scaling ? valueOf(s.b) : s.b.value; return v; },
    // the totals worked out so far for one action (models.js statsFor): the same actions are looked at again at every level
    // (a bonus that grows with a level is worked out each time: the level can move)
    totalsFor(ctx) { let k = ""; for (const n in ctx) k += n + ":" + ctx[n] + "|"; return TOT.get(k) || TOT.set(k, {}).get(k); },
    growing() { return [...new Set(SOURCES.filter((s) => s.active && s.b.scaling).map((s) => s.b.scaling.Data?.Experience?.Entity))].map((e) => skillLevel(components[e]?.Experience || 0)).join(); }, // the levels they follow
    grows: (type, name) => (INDEX.get(type + "|" + name) || NONE).some((s) => s.b.scaling),
    // where the total comes from, for showing the working
    // every active bonus that targets a skill (plus that skill's XP bonus), summed by stat name; extra = hypothetical bonuses
    bag(skill, extra = []) {
      const out = {};
      for (const s of SOURCES) {
        const ent = s.b.ctx?.Component?.Entity;
        if (!s.active || !ent || short(ent) !== skill) continue;
        if (s.b.type === "Experience" && s.b.name !== "PercentXPGained") continue;
        out[s.b.name] = (out[s.b.name] || 0) + valueOf(s.b);
      }
      for (const b of extra) { const ent = b.ctx?.Component?.Entity; if (ent && short(ent) === skill) out[b.name] = (out[b.name] || 0) + b.value; }
      return out;
    },
    // every active bonus that targets a skill, one by one: { kind, id, b, value }
    activeFor(skill) { return SOURCES.filter((s) => s.active && s.b.ctx?.Component?.Entity && short(s.b.ctx.Component.Entity) === skill).map((s) => ({ kind: s.kind, id: s.id, b: s.b, value: valueOf(s.b) })); },
    sources(type, name, ctx = {}) { return active(type, name, ctx).map((s) => ({ kind: s.kind, id: s.id, name: s.name, value: valueOf(s.b) })); },
    // ways to get the bonus you don't have yet: shop upgrades first (cheapest gold), then astrology nodes, then gear
    options(type, name, ctx = {}) {
      const opts = SOURCES.filter((s) => !s.active && s.b.value > 0 && ["shop", "node", "item"].includes(s.kind) && applies(s.b, type, name, ctx));
      const gp = (s) => (s.obj.Costs?.Currencies || []).find((c) => c.Currency === "MelvorBase:GoldPieces")?.Quantity || 0;
      const rank = { shop: 0, node: 1, item: 2 };
      return opts.sort((a, b) => rank[a.kind] - rank[b.kind] || gp(a) - gp(b) || b.b.value - a.b.value).map((s) => ({ kind: s.kind, id: s.id, name: s.name, value: valueOf(s.b), gp: gp(s), obj: s.obj }));
    },
    // every bonus a given source would give (for valuing upgrades you don't own yet)
    // (a star node that lets flowers work while they grow gives that share of the flowers you have planted)
    bonusesOf(obj) { return collectBonuses(obj).flatMap((b) => (b.name === "PercentBonusesWhileGrowing" ? growing.flatMap((g) => g.bonuses.map((x) => ({ ...x, value: x.value * b.value * g.grow }))).filter((x) => x.value) : [{ ...b, value: valueOf(b) }])); },
    applies, valueOf, skillLevel, components, statOf,
    ownedShop, equipped, nodes, pets, ranks, bait,
  };
}

module.exports = { rareEvents, petFound, statReq, techniqueXp, journalXp, levelFrom, astrologyState, journal, bonusEngine, reqStatus, collectBonuses, skillLevel };
