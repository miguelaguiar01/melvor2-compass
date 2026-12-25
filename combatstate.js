// Combat state from the save, combat gear sources and combat areas from the game data.
// Read-only. Blob layouts come from the game's WriteTo methods (IL); see the notes on each decoder.
//
//   combatState(O, components) -> what you have equipped/selected right now
//   gearSources(O)            -> every equippable item and every way to get it
//   combatAreas(O)            -> areas, dungeons, enemies, slayer masters, prayers, spells, XP rules
const { skillLevel } = require("./mechanics");

const PFX = "MelvorBase:";
const short = (id) => String(id || "").replace(/^MelvorBase:/, "");
const full = (id) => (id == null ? null : String(id).startsWith(PFX) ? id : PFX + id);
const nameOf = (o) => (o ? (typeof o.DisplayName === "string" ? o.DisplayName : o.DisplayName?.Singular) || o.Id : null);
const COMBAT_SKILLS = ["Attack", "Strength", "Defence", "Ranged", "Magic", "Hitpoints", "Prayer", "Slayer"];

// ---- byte helpers ----
// The save reader gives blobs as {_raw: hex} or, when they look like an id list, as [{id, hex}]. Rebuild the exact
// bytes either way: int32 count, then (len byte, id, rest).
function rawOf(v) {
  if (v == null) return null;
  if (typeof v === "object" && typeof v._raw === "string") return Buffer.from(v._raw, "hex");
  if (Array.isArray(v) && v.every((e) => e && typeof e.id === "string" && typeof e.hex === "string")) {
    const parts = [Buffer.alloc(4)]; parts[0].writeInt32LE(v.length);
    for (const e of v) parts.push(Buffer.from([e.id.length]), Buffer.from(e.id, "latin1"), Buffer.from(e.hex, "hex"));
    return Buffer.concat(parts);
  }
  return null;
}
class R {
  constructor(b) { this.b = b; this.p = 0; }
  get left() { return this.b.length - this.p; }
  i32() { const v = this.b.readInt32LE(this.p); this.p += 4; return v; }
  bool() { return this.b[this.p++] !== 0; }
  str() { let r = 0, s = 0, x; do { x = this.b[this.p++]; r |= (x & 127) << s; s += 7; } while (x & 128); const v = this.b.toString("utf8", this.p, this.p + r); this.p += r; return v; }
  opt() { return this.bool() ? this.str() : null; } // C#: Write(x != null); if (x != null) Write(x.Id)
  region() { const n = this.i32(); const sub = new R(this.b.subarray(this.p, this.p + n)); this.p += n; return sub; }
}
const tryDecode = (fn, errors, what) => { try { return fn(); } catch (e) { errors.push(what + ": " + e.message); return null; } };

// ---- requirements ----
function req(r) {
  const t = short(r.Type), D = r.Data || {};
  const o = { type: t, or: !!D.IsOr };
  if (t === "Level") { o.skill = short(D.Component?.Entity); o.level = D.Level; o.text = o.skill + " " + D.Level; return o; }
  for (const [k, v] of Object.entries(D)) if (k !== "IsOr") o[k[0].toLowerCase() + k.slice(1)] = typeof v === "string" ? short(v) : v?.Entity ? short(v.Entity) + "." + v.Component : v;
  const bits = Object.entries(o).filter(([k]) => !["type", "or"].includes(k)).map(([k, v]) => k + "=" + (typeof v === "object" ? JSON.stringify(v) : v));
  o.text = t + "(" + bits.join(", ") + ")";
  return o;
}
const reqs = (list) => (list || []).map(req);
// every Slayer master keeps its own task: the one you're fighting now, else the last master you used, else the first
const currentTask = (slayer, enemy) => { const T = slayer?.tasks || []; return T.find((t) => t.enemy === short(enemy || "")) || T.find((t) => t.master === slayer.recentMaster) || T[0] || null; };
const levelReqs = (list) => Object.fromEntries(reqs(list).filter((r) => r.type === "Level").map((r) => [r.skill, r.level]));

// enemy combat level (verified against guild kill bands, see combat.js) and HP (=10 x Hitpoints level: an
// Evil Plant, Hitpoints 4, is saved at 40 HP at the start of a fight)
const lvl = (e, k) => (e.Levels || []).find((l) => l.Key === PFX + k)?.Value || 1;
function enemyInfo(O, e) {
  const st = (e.Stances || [])[0]?.Stance, stance = O.AttackStance.find((s) => full(s.Id) === st);
  const melee = lvl(e, "Attack") + lvl(e, "Strength");
  return {
    id: e.Id, name: nameOf(e),
    combatLevel: Math.max(1, Math.floor((lvl(e, "Defence") + lvl(e, "Hitpoints") + Math.max(melee, 1.5 * lvl(e, "Ranged"), 1.5 * lvl(e, "Magic"))) / 4)),
    hitpoints: 10 * lvl(e, "Hitpoints"),
    levels: Object.fromEntries((e.Levels || []).map((l) => [short(l.Key), l.Value])),
    style: stance ? short(stance.CombatStyle) : null, stances: (e.Stances || []).map((s) => short(s.Stance)),
    attackInterval: (e.Stats?.Stats || []).find((s) => s.Stat === PFX + "AttackInterval")?.Value || null,
    element: short(e.Element), requirements: reqs(e.Requirements),
  };
}

// ---- 1. combatState: what the save says right now ----
function combatState(O, components) {
  const C = components[PFX + "Combat"] || {};
  const errors = [], checks = [];
  const item = (id) => O.Item.find((i) => i.Id === short(id));
  const ok = (what, pass, detail) => { checks.push({ what, ok: !!pass, detail }); return pass; };

  // levels: <Skill>.Experience (float64) through the game's XP curve
  const levels = {}, xp = {};
  for (const s of COMBAT_SKILLS) { xp[s] = components[PFX + s]?.Experience || 0; levels[s] = skillLevel(xp[s]); }
  // per-style combat level (CombatStyle.ComputeCombatLevel: max(1, floor(sum ratio x level)), ratios from data)
  const styleLevels = {};
  for (const cs of O.CombatStyle || []) styleLevels[cs.Id] = Math.max(1, Math.floor((cs.CombatLevelRatios || []).reduce((a, r) => a + r.Ratio * (levels[short(r.Level)] || 1), 0)));

  // wallet (int64s; upgrades.wallet reinterprets the bits)
  const W = require("./upgrades").wallet(components);
  let bank = {};
  try { bank = require("./skills2").bankItems(components); } catch (e) { errors.push("bank: " + e.message); }

  // ---- loadouts: LoadoutComponent.WriteTo = current id, int32 n x (id, region{name, bool unlocked}), int32 m x id (display order)
  const loadouts = tryDecode(() => {
    const r = new R(rawOf(C.Loadouts)); const current = r.str(); const n = r.i32(); const list = [];
    for (let i = 0; i < n; i++) { const id = r.str(); const g = r.region(); list.push({ id: short(id), name: g.str(), unlocked: g.bool(), active: id === current }); }
    const m = r.i32(); const order = []; for (let i = 0; i < m; i++) order.push(short(r.str()));
    for (const l of list) ok("loadout " + l.id + " exists in LoadoutSlot", O.LoadoutSlot.some((s) => s.Id === l.id));
    return { current: short(current), slots: list, order };
  }, errors, "Loadouts");

  // ---- equipment: record slotId -> EquipmentSlotLoadout{int32 qty, bool occupied, bool hasItem, id}; the record's
  // 4-byte trailer is the int32 count of stored (inactive) loadouts.
  const slotDef = Object.fromEntries(O.EquipmentSlot.map((s) => [s.Id, s]));
  const readSlot = (raw) => { const r = new R(raw); const qty = r.i32(); const occupied = r.bool(); const id = r.opt(); return { qty, occupied, id }; };
  const equipment = {};
  let storedEquipLoadouts = null;
  const E = C.Equipment || {};
  // gear in the loadouts you switched away from: not worn and not in the bank, but still yours
  const storedGear = {};
  for (const set of Object.values(E._stored || {})) {
    const two = set && typeof set === "object" ? tryDecode(() => readSlot(rawOf(set[PFX + "Weapon"])).id, [], "") : null;
    for (const [slot, v] of Object.entries(set || {})) {
      if (slot === "_trailer") continue;
      const s = tryDecode(() => readSlot(rawOf(v)), errors, "Stored " + slot);
      if (s?.id && !(short(slot) !== "Weapon" && s.id === two)) storedGear[short(s.id)] = (storedGear[short(s.id)] || 0) + Math.max(1, s.qty);
    }
  }
  if (E._raw) errors.push("Equipment came back as a raw blob (stored loadouts present?), not decoded");
  for (const [slot, v] of Object.entries(E)) {
    if (slot === "_stored") { storedEquipLoadouts = Object.keys(v || {}).length; continue; }
    if (slot === "_trailer") { storedEquipLoadouts = Buffer.from(v, "hex").length >= 4 ? Buffer.from(v, "hex").readInt32LE(0) : null; continue; }
    const s = tryDecode(() => readSlot(rawOf(v)), errors, "Equipment " + slot); if (!s) continue;
    const it = s.id ? item(s.id) : null, cap = it?.Capabilities?.[PFX + "Equipment"], def = slotDef[short(slot)];
    const e = { slot: short(slot), item: s.id ? short(s.id) : null, name: nameOf(it), qty: s.id ? s.qty : 0, stackable: !!cap?.CanEquipQuantity };
    if (s.id) {
      ok(e.slot + ": " + e.item + " is an equippable item", !!cap);
      ok(e.slot + ": item type fits slot", cap && (cap.Type === def?.FitsType), cap?.Type + " vs " + def?.FitsType);
      ok(e.slot + ": quantity sane", cap?.CanEquipQuantity ? s.qty >= 1 : s.qty === 1, s.qty);
      const miss = reqs(cap?.Requirements).filter((q) => q.type === "Level" && (levels[q.skill] ?? skillLevel(components[PFX + q.skill]?.Experience || 0)) < q.level);
      ok(e.slot + ": level requirements met", miss.length === 0, miss.map((m) => m.text).join(", "));
      e.requirements = reqs(cap?.Requirements);
      if (it?.Capabilities?.[PFX + "Weapon"]) { const w = it.Capabilities[PFX + "Weapon"]; e.weaponType = short(w.Type); e.requiredAmmo = short(w.RequiredAmmoType) || null; }
      if (cap?.AmmoType) e.ammoType = short(cap.AmmoType);
      e.inBank = bank[full(s.id)] || 0;
    }
    equipment[e.slot] = e;
  }
  for (const s of O.EquipmentSlot) if (!equipment[s.Id]) equipment[s.Id] = { slot: s.Id, item: null, qty: 0, locked: (s.UnlockRequirements || []).length > 0 || undefined };

  // ---- combat toolbelt (potion / utility): int32 qty (-1 = empty), bool hasItem, id
  const toolbelt = {};
  for (const [slot, v] of Object.entries(C.Toolbelt || {})) {
    if (slot === "_trailer" || slot === "_stored") continue;
    const s = tryDecode(() => { const r = new R(rawOf(v)); const qty = r.i32(); return { qty, id: r.opt() }; }, errors, "Toolbelt " + slot);
    if (s) toolbelt[short(slot)] = s.id ? { item: short(s.id), name: nameOf(item(s.id)), qty: s.qty } : null;
  }

  // ---- player: GlobalHealth region{int32 hp}, CharacterComponent (ward, turn timer, turn, damage, stances that
  // damaged it, armour broken), then int32 n x (WeaponType id, AttackStance id) = selected stance per weapon type,
  // int32 m x loadout stances. The stance map is found by scanning for a list of valid (weapon type, stance) pairs.
  const wtIds = new Set(O.WeaponType.map((w) => full(w.Id))), stIds = new Set(O.AttackStance.map((s) => full(s.Id)));
  const player = tryDecode(() => {
    const b = rawOf(C.Player), r = new R(b); const hp = r.region().i32();
    let stances = null;
    for (let p = b.length - 8; p >= 4 && !stances; p--) {
      const q = new R(b); q.p = p; const n = q.i32(); if (n < 1 || n > wtIds.size) continue;
      try {
        const m = {}; let good = true;
        for (let i = 0; i < n && good; i++) { const w = q.str(), s = q.str(); good = wtIds.has(w) && stIds.has(s); m[short(w)] = short(s); }
        if (good && q.left >= 4) stances = { map: m, loadoutStances: q.i32() };
      } catch { /* not here */ }
    }
    return { hp, stanceByWeaponType: stances?.map || {}, storedLoadoutStances: stances?.loadoutStances ?? null };
  }, errors, "Player") || {};
  const weapon = equipment.Weapon?.item ? item(equipment.Weapon.item) : O.Item.find((i) => i.Id === "DefaultWeapon");
  const wType = short(weapon?.Capabilities?.[PFX + "Weapon"]?.Type) || "Melee";
  const wDef = O.WeaponType.find((w) => w.Id === wType);
  const stanceId = player.stanceByWeaponType?.[wType] || short(wDef?.Stances?.[0]);
  const stanceDef = O.AttackStance.find((s) => s.Id === stanceId);
  ok("stance belongs to current weapon type", wDef?.Stances?.includes(full(stanceId)), wType + " -> " + stanceId);
  ok("player HP <= 10 x Hitpoints level", player.hp > 0 && player.hp <= 10 * levels.Hitpoints, player.hp + " / " + 10 * levels.Hitpoints);
  const stance = stanceDef ? {
    weaponType: wType, stance: stanceId, style: short(stanceDef.CombatStyle),
    xpPerDamage: Object.fromEntries(stanceDef.ExperienceGain.map((g) => [short(g.Component.Entity), g.ExperiencePerDamage])),
    savedForOtherWeaponTypes: player.stanceByWeaponType,
  } : null;

  // ---- magic: opt spell, opt imbuement, opt spellbook, opt activated imbuement, bool buffering,
  // int32 n x (element, spell) default spells, int32 loadouts
  const magic = tryDecode(() => {
    const r = new R(rawOf(C.MagicSpells));
    const spell = r.opt(), imbuement = r.opt(), book = r.opt(), activeImbuement = r.opt(), buffering = r.bool();
    const n = r.i32(), defaults = {}; for (let i = 0; i < n; i++) defaults[short(r.str())] = short(r.str());
    const out = { spell: short(spell) || null, imbuement: short(imbuement) || null, spellBook: short(book) || null, activeImbuement: short(activeImbuement) || null, buffering, defaultSpellPerElement: defaults, storedLoadouts: r.i32() };
    if (out.spellBook) ok("spellbook exists", O.SpellBook.some((s) => s.Id === out.spellBook));
    if (out.spell) ok("spell exists and is in the selected book", O.MagicSpell.some((s) => s.Id === out.spell && short(s.Book) === out.spellBook));
    if (out.spell) out.spellInfo = spellInfo(O.MagicSpell.find((s) => s.Id === out.spell));
    return out;
  }, errors, "MagicSpells");

  // ---- prayers: int32 n x (slot id, region{opt selected prayer, bool activated, [int32 state, prayer id]}),
  // opt selected slot type, favourites, hidden, 2 bools, int32 loadouts
  const prayers = tryDecode(() => {
    const r = new R(rawOf(C.Prayer)); const n = r.i32(); const slots = [];
    for (let i = 0; i < n; i++) {
      const slot = r.str(), g = r.region(); const selected = g.opt(); const activated = g.bool();
      let state = null, active = null; if (activated) { state = g.i32(); active = g.str(); }
      slots.push({ slot: short(slot), selected: short(selected) || null, active: short(active) || null, state });
    }
    const slotType = r.opt(); const fav = []; for (let k = r.i32(); k > 0; k--) fav.push(short(r.str()));
    const hidden = []; for (let k = r.i32(); k > 0; k--) hidden.push(short(r.str()));
    const showHidden = r.bool(), hideLocked = r.bool(), storedLoadouts = r.i32();
    for (const s of slots) {
      ok("prayer slot " + s.slot + " exists", O.PrayerSlot.some((p) => p.Id === s.slot));
      if (s.selected) ok("prayer " + s.selected + " exists", O.Prayer.some((p) => p.Id === s.selected));
    }
    const lv = levels.Prayer;
    const seen = (() => { const st = components["MelvorBase:Astrology"]?.Statistics; const o = st ? (st._seq ? Object.assign({}, ...st._seq) : st) : {}; return o["MelvorBase:AstrologyTimesEventObserved"] || {}; })();
    const reqMet = (q) => q.type === "Level" ? (levels[q.skill] ?? 1) >= q.level : q.type === "AstrologyEventStatistic" ? (seen["MelvorBase:" + q.event] || 0) >= q.value : true;
    const unlocked = O.Prayer.filter((p) => reqs(p.UnlockRequirements).every(reqMet)).map((p) => p.Id);
    const slotsOpen = O.PrayerSlot.filter((s) => reqs(s.UnlockRequirements).every((q) => q.type !== "Level" || (levels[q.skill] ?? 1) >= q.level)).map((s) => s.Id);
    // state 0: switched on but out of points, so the game takes its bonuses away (ActivePrayerSlot.CostTrackerMaxAffordableChangedHandler);
    // 1: on; 2: on, and paid for until the next cost is due
    const active = slots.filter((s) => s.active && s.state !== 0).map((s) => s.active), idle = slots.filter((s) => s.active && s.state === 0).map((s) => s.active);
    const activeCost = active.reduce((a, id) => a + (O.Prayer.find((p) => p.Id === id)?.Cost?.Quantity || 0), 0);
    for (const id of [...active, ...idle]) ok("active prayer " + id + " is unlocked at Prayer " + lv, unlocked.includes(id));
    return { slots, active, idle, activeCostPerEnemyAttack: activeCost, selectedSlotType: short(slotType) || null, favourites: fav, hidden, showHidden, hideLocked, storedLoadouts, unlocked, unlockedSlots: slotsOpen };
  }, errors, "Prayer");

  // ---- food: opt selected food, favourites, hidden, 2 bools, int32 sort order, int32 loadouts. Quantity lives in the bank.
  const food = tryDecode(() => {
    const r = new R(rawOf(C.Food)); const sel = r.opt();
    const fav = []; for (let k = r.i32(); k > 0; k--) fav.push(short(r.str()));
    const hidden = []; for (let k = r.i32(); k > 0; k--) hidden.push(short(r.str()));
    r.bool(); r.bool(); r.i32(); const storedLoadouts = r.i32();
    const it = sel ? item(sel) : null;
    if (sel) ok("selected food has the Food capability", !!it?.Capabilities?.[PFX + "Food"]);
    return { item: short(sel) || null, name: nameOf(it), baseHealing: it?.Capabilities?.[PFX + "Food"]?.BaseHealing ?? null, inBank: sel ? bank[full(sel)] || 0 : 0, favourites: fav, hidden, storedLoadouts };
  }, errors, "Food");
  // auto-eat is not stored: it comes from bonuses (shop upgrades). List the auto-eat purchases you own.
  if (food) {
    const shopRaw = rawOf(components[PFX + "Shop"]?.Shop) || Buffer.alloc(0), owned = new Set();
    for (let q = 0; q < shopRaw.length - 12; q++) if (shopRaw.toString("latin1", q + 1, q + 12) === PFX) { const l = shopRaw[q]; owned.add(short(shopRaw.toString("latin1", q + 1, q + 1 + l))); q += l; }
    food.autoEat = O.ShopPurchase.filter((sp) => /AutoEat/.test(JSON.stringify(sp.Provides?.Bonuses || {}))).map((sp) => ({
      id: sp.Id, name: nameOf(sp), owned: owned.has(sp.Id),
      bonuses: (sp.Provides.Bonuses.Component || []).concat(sp.Provides.Bonuses.Global || []).map((b) => ({ stat: b.Stat?.Name || b.StatGroup, value: b.Value })),
      requirements: reqs(sp.Requirements),
    }));
  }

  // ---- area: int32 progress, int32 max progress, opt area, opt enemy, opt dungeon
  const area = tryDecode(() => {
    const r = new R(rawOf(C.Areas)); const progress = r.i32(), maxProgress = r.i32();
    const a = r.opt(), e = r.opt(), d = r.opt();
    const A = a ? O.CombatArea.find((x) => x.Id === short(a)) : null;
    if (a) ok("area exists", !!A);
    if (e && A) ok("enemy is in that area", A.Enemies.includes(e));
    const en = e ? O.Enemy.find((x) => x.Id === short(e)) : null;
    let enemyHp = null;
    try { enemyHp = new R(rawOf(C.Enemy)).region().i32(); } catch { /* none */ }
    return { area: short(a) || null, areaName: nameOf(A), enemy: short(e) || null, enemyName: nameOf(en), enemyInfo: en ? enemyInfo(O, en) : null, enemyCurrentHp: enemyHp, dungeon: short(d) || null, dungeonProgress: progress, dungeonMax: maxProgress };
  }, errors, "Areas");
  if (area?.enemyInfo && area.enemyCurrentHp != null) ok("enemy HP <= 10 x its Hitpoints level", area.enemyCurrentHp <= area.enemyInfo.hitpoints, area.enemyCurrentHp + " / " + area.enemyInfo.hitpoints);

  // ---- slayer: Slayer.Tasks = int32 n x (master id, region{opt enemy, int32 length, int32 progress, bool extended,
  // bool auto-slayer, int32 k x (block slot id, region{bool unlocked, opt blocked enemy})}), then opt recent master
  const slayer = tryDecode(() => {
    const r = new R(rawOf(components[PFX + "Slayer"]?.Tasks)); const n = r.i32(); const masters = [];
    for (let i = 0; i < n; i++) {
      const id = short(r.str()), g = r.region();
      const enemy = g.opt(), length = g.i32(), progress = g.i32(), extended = g.bool(), autoSlayer = g.bool();
      const blocks = []; for (let k = g.i32(); k > 0; k--) { const bid = g.str(), h = g.region(); blocks.push({ id: bid, unlocked: h.bool(), blocked: short(h.opt()) || null }); }
      masters.push({ master: id, enemy: short(enemy) || null, length, progress, killsLeft: enemy ? length - progress : 0, extended, autoSlayer, blocks });
    }
    const recent = r.left > 0 ? short(r.opt()) : null;
    for (const m of masters.filter((x) => x.enemy)) {
      const M = O.SlayerMaster.find((x) => x.Id === m.master);
      const enemies = new Set((M?.Areas || []).flatMap((a) => O.CombatArea.find((x) => full(x.Id) === a)?.Enemies || []));
      ok("slayer task " + m.master + ": enemy is in the master's areas", enemies.has(full(m.enemy)));
      ok("slayer task " + m.master + ": 0 <= progress <= length <= (base + 3 x Slayer level) x (1 + bonus)", m.progress >= 0 && m.progress <= m.length && m.length >= 1, m.progress + "/" + m.length + ", base " + M?.BaseTaskLength + ", max w/o bonus " + (M?.BaseTaskLength + 3 * levels.Slayer));
      m.enemyName = nameOf(O.Enemy.find((x) => x.Id === m.enemy));
    }
    return { tasks: masters.filter((m) => m.enemy), masters, recentMaster: recent };
  }, errors, "Slayer.Tasks");

  // ---- combat action: CombatActionComponent = base action state, spawn timer, int32 state, bool paused (only partly understood)
  const action = tryDecode(() => {
    const b = rawOf(C.Action); return { raw: b.toString("hex"), state: b.length >= 5 ? b.readInt32LE(b.length - 5) : null, paused: b.length ? b[b.length - 1] !== 0 : null };
  }, errors, "Action");

  // equippable gear you own (bank), by slot type: for "what can I wear now"
  const bankGear = {};
  for (const [id, q] of Object.entries(bank)) {
    const it = item(id), cap = it?.Capabilities?.[PFX + "Equipment"]; if (!cap || q <= 0) continue;
    (bankGear[short(cap.Type)] ||= []).push({ item: it.Id, name: nameOf(it), qty: q, levelReqs: levelReqs(cap.Requirements) });
  }

  return {
    levels, xp, styleCombatLevels: styleLevels,
    hp: player.hp ?? null, maxHpBase: 10 * levels.Hitpoints,
    loadouts, storedEquipmentLoadouts: storedEquipLoadouts, storedGear,
    equipment, toolbelt, stance, magic, prayers,
    prayerPoints: W[PFX + "PrayerPoints"] || 0, slayerCoins: W[PFX + "SlayerCoins"] || 0, gold: W[PFX + "GoldPieces"] || 0,
    slayer, food, area, action, bankGear,
    checks, errors,
  };
}

// ---- 2. gearSources: every equippable item and every way to get it ----
function tableChances(table, chance = 1) {
  const tot = (table || []).reduce((a, t) => a + (t.Weight || 0), 0) || 1;
  return (table || []).map((t) => ({ item: t.Item, chance: chance * (t.Weight || 0) / tot, min: t.MinQuantity ?? t.Quantity ?? 1, max: t.MaxQuantity ?? t.Quantity ?? 1 }));
}
function costsOf(c) {
  return { currencies: (c?.Currencies || []).map((x) => ({ currency: short(x.Currency), qty: x.Quantity })), items: (c?.Items || []).map((x) => ({ item: short(x.Item), qty: x.Quantity })) };
}
function recipeSkill(O, r) {
  const lv = (r.Requirements || []).find((q) => q.Type === PFX + "Level"); if (lv) return short(lv.Data?.Component?.Entity);
  const cat = (O.RecipeCategory || []).find((c) => full(c.Id) === r.Category);
  const s = JSON.stringify(cat || {}).match(/"Entity":"MelvorBase:([A-Za-z]+)"/); return s ? s[1] : null;
}

function gearSources(O) {
  const equippable = O.Item.filter((i) => i.Capabilities?.[PFX + "Equipment"]);
  const G = {};
  for (const it of equippable) {
    const cap = it.Capabilities[PFX + "Equipment"], w = it.Capabilities[PFX + "Weapon"];
    G[full(it.Id)] = {
      id: it.Id, name: nameOf(it), type: short(cap.Type),
      slots: O.EquipmentSlot.filter((s) => s.FitsType === cap.Type).map((s) => s.Id),
      alsoOccupies: (cap.OccupiesSlots || []).map(short),
      weaponType: w ? short(w.Type) : null, requiredAmmo: w?.RequiredAmmoType ? short(w.RequiredAmmoType) : null, ammoType: cap.AmmoType ? short(cap.AmmoType) : null,
      stackable: !!cap.CanEquipQuantity, alsoToolbelt: !!it.Capabilities[PFX + "Toolbelt"],
      requirements: reqs(cap.Requirements), levelReqs: levelReqs(cap.Requirements),
      stats: Object.fromEntries((cap.Stats?.Stats || []).map((s) => [short(s.Stat), s.Value])),
      sellsFor: it.SellsFor ? { currency: short(it.SellsFor.Currency), qty: it.SellsFor.Quantity } : null,
      hasBonuses: !!cap.Bonuses,
      sources: { shop: [], craft: [], upgrade: [], enemy: [], dungeon: [], thieving: [], openable: [], gather: [], anvil: [], quest: [], other: [] },
      setBonuses: [],
    };
  }
  const at = (id) => G[full(id)];

  for (const sp of O.ShopPurchase || []) for (const p of sp.Provides?.Items || []) {
    const g = at(p.Item); if (!g) continue;
    const costs = costsOf(sp.Costs);
    g.sources.shop.push({ id: sp.Id, name: nameOf(sp), qty: p.Quantity, costs, slayerShop: costs.currencies.some((c) => c.currency === "SlayerCoins"), subcategory: short(sp.Subcategory), buyLimit: sp.DefaultBuyLimit || null, requirements: reqs(sp.Requirements) });
  }
  // every recipe list with Products (ArtisanRecipe = Smithing/Crafting/Fletching/Runecrafting/Beastcrafting, plus any other)
  for (const [k, list] of Object.entries(O)) if (Array.isArray(list)) for (const r of list) for (const p of r?.Products || []) {
    const g = at(p.Item); if (!g) continue;
    g.sources.craft.push({ list: k, id: r.Id, skill: recipeSkill(O, r), level: (r.Requirements || []).find((q) => q.Type === PFX + "Level")?.Data?.Level ?? null, qty: p.Quantity, chance: p.Chance ?? 1, inputs: costsOf(r.Ingredients), requirements: reqs(r.Requirements), category: short(r.Category) });
  }
  for (const u of O.ItemUpgrade || []) { const g = at(u.UpgradedItem); if (g) g.sources.upgrade.push({ id: u.Id, qty: u.QuantityPerUpgrade, costs: costsOf(u.Costs), requirements: reqs(u.Requirements) }); }
  for (const e of O.Enemy || []) {
    const d = e.Drops || {}, info = enemyInfo(O, e);
    const drops = [...(d.FixedItems || []).map((f) => ({ item: f.Item, chance: 1, min: f.MinQuantity, max: f.MaxQuantity, fixed: true })), ...(d.ItemTables || []).flatMap((t) => tableChances(t.Table, t.Chance))];
    for (const x of drops) { const g = at(x.item); if (g) g.sources.enemy.push({ enemy: e.Id, name: info.name, combatLevel: info.combatLevel, chancePerKill: x.chance, min: x.min, max: x.max }); }
  }
  for (const dg of O.Dungeon || []) {
    const d = dg.Rewards || {};
    const drops = [...(d.FixedItems || []).map((f) => ({ item: f.Item, chance: 1, min: f.MinQuantity, max: f.MaxQuantity })), ...(d.ItemTables || []).flatMap((t) => tableChances(t.Table, t.Chance))];
    for (const x of drops) { const g = at(x.item); if (g) g.sources.dungeon.push({ dungeon: dg.Id, name: nameOf(dg), chancePerClear: x.chance, min: x.min, max: x.max, requirements: reqs(dg.UnlockRequirements) }); }
  }
  for (const t of O.ThievingRecipe || []) {
    const rows = [...tableChances(t.CommonDropTable, t.BaseCommonLootChance).map((x) => ({ ...x, table: "common" })), ...tableChances(t.RareDropTable, t.BaseRareLootChance).map((x) => ({ ...x, table: "rare" })), ...tableChances(t.CompletionDropTable, 1).map((x) => ({ ...x, table: "completion" }))];
    for (const x of rows) { const g = at(x.item); if (g) g.sources.thieving.push({ target: t.Id, name: nameOf(t), table: x.table, chancePerAction: x.chance, level: (t.Requirements || []).find((q) => q.Type === PFX + "Level")?.Data?.Level ?? null, requirements: reqs([...(t.Requirements || []), ...(t.AccessRequirements || [])]) }); }
  }
  // chests and other openables; the chest itself is usually a dungeon/enemy drop (see that item's sources)
  const openers = {};
  for (const ch of O.Item.filter((i) => i.Capabilities?.[PFX + "Openable"])) {
    const op = ch.Capabilities[PFX + "Openable"];
    const rows = [...(op.AlwaysDrops || []).map((a) => ({ item: a.Item, chance: 1, min: a.Quantity, max: a.Quantity })), ...tableChances(op.DropTable)];
    for (const x of rows) { const g = at(x.item); if (g) g.sources.openable.push({ container: ch.Id, name: nameOf(ch), chancePerOpen: x.chance, min: x.min, max: x.max }); }
    openers[full(ch.Id)] = ch.Id;
  }
  // gathering side products (e.g. Fishing SpecialProducts: Glowstone Ring 0.02% per catch at Shimmering Depths)
  for (const [k, list] of Object.entries(O)) if (Array.isArray(list)) for (const r of list) {
    for (const p of r?.SpecialProducts || []) { const g = at(p.Item); if (g) g.sources.gather.push({ list: k, id: r.Id, chancePerAction: p.Chance, qty: p.Quantity, requirements: reqs(r.Requirements) }); }
    for (const x of tableChances(r?.RandomProducts)) { const g = at(x.item); if (g) g.sources.gather.push({ list: k, id: r.Id, chancePerAction: x.chance, qty: x.max, requirements: reqs(r.Requirements) }); }
  }
  // Sacrificial Anvil (Smithing reward mode behind an Astrology major node): collectables drawn from its own table;
  // chanceInTable is within the collectable table; the roll that picks that table has weight CollectableWeight
  // against the mode's other weights (exact per-action odds not derived)
  for (const m of O.SacrificialAnvilRewardMode || []) for (const x of tableChances(m.Collectables)) { const g = at(x.item); if (g) g.sources.anvil.push({ mode: m.Id, chanceInTable: x.chance, collectableWeight: m.CollectableWeight, otherWeights: { bonusXp: m.BonusXpWeight, bonusSale: m.BonusSaleValueWeight }, requirements: reqs(m.UnlockRequirements) }); }
  for (const q of O.Quest || []) for (const x of q.Rewards?.Items || []) { const g = at(x.Item); if (g) g.sources.quest.push({ quest: q.Id, name: nameOf(q), qty: x.Quantity }); }
  for (const sb of O.EquipmentSetBonus || []) for (const id of sb.Items || []) { const g = at(id); if (g) g.setBonuses.push({ set: sb.Id, name: nameOf(sb), pieces: sb.Items.map(short), tiers: (sb.Bonuses || []).map((b) => b.ItemCount) }); }

  // anything else that names the item (hunting, agility, astrology, mastery guild ...), outside requirements
  // (HerbloreRecipe only names items as bonus contexts, so it is skipped)
  const covered = new Set(["Item", "ShopPurchase", "ArtisanRecipe", "ItemUpgrade", "Enemy", "Dungeon", "ThievingRecipe", "Quest", "EquipmentSetBonus", "MasteryGuildTask", "HerbloreRecipe", "SacrificialAnvilRewardMode"]);
  for (const [k, list] of Object.entries(O)) {
    if (!Array.isArray(list) || covered.has(k)) continue;
    for (const o of list) {
      const s = JSON.stringify(o, (key, v) => (/Requirements$/.test(key) || /Products$/.test(key) ? undefined : v));
      for (const m of new Set(s.match(/"MelvorBase:[A-Za-z0-9_]+"/g) || [])) { const g = at(m.slice(1, -1)); if (g) g.sources.other.push({ type: k, id: o.Id }); }
    }
  }

  const items = Object.values(G);
  const has = (k) => items.filter((g) => g.sources[k].length).length;
  return {
    items: G,
    counts: {
      equippable: items.length,
      shop: has("shop"), slayerShop: items.filter((g) => g.sources.shop.some((s) => s.slayerShop)).length, craft: has("craft"), upgrade: has("upgrade"),
      enemyDrop: has("enemy"), dungeon: has("dungeon"), thieving: has("thieving"), openable: has("openable"), gather: has("gather"), anvil: has("anvil"), quest: has("quest"), other: has("other"),
      inASet: items.filter((g) => g.setBonuses.length).length,
      noSourceFound: items.filter((g) => !Object.values(g.sources).some((l) => l.length)).map((g) => g.id),
    },
  };
}

// ---- 3. combatAreas: areas, dungeons, slayer masters, prayers, spells and the XP rules ----
function spellInfo(s) {
  if (!s) return null;
  return {
    id: s.Id, name: nameOf(s), book: short(s.Book), element: short(s.Element),
    maxHit: (s.Stats?.Stats || []).find((x) => x.Stat === PFX + "SpellMaxHit")?.Value ?? null,
    runes: (s.RuneCosts || []).map((r) => ({ item: short(r.Item), qty: r.Quantity })),
    level: levelReqs(s.UnlockRequirements).Magic ?? null, requirements: reqs(s.UnlockRequirements),
  };
}
const bonusList = (B) => [...(B?.Global || []), ...(B?.Component || [])].map((b) => ({
  stat: b.Stat?.Name || b.StatGroup, statsType: short(b.Stat?.StatsType) || "Global", value: b.Value,
  context: b.LocalContext ? Object.fromEntries(Object.entries(b.LocalContext).filter(([, v]) => v != null).map(([k, v]) => [k, typeof v === "string" ? short(v) : v.Entity ? short(v.Entity) + "." + v.Component : v])) : null,
})).concat((B?.CombatEffect || []).map((c) => ({ combatEffect: short(c.Modifier?.Effect?.Type) + ":" + short(c.Modifier?.Effect?.Data?.Effect), trigger: short(c.Modifier?.Trigger?.Type) })));

function combatAreas(O) {
  const enemies = Object.fromEntries((O.Enemy || []).map((e) => [e.Id, enemyInfo(O, e)]));
  const cat = (id) => O.CombatAreaCategory.find((c) => full(c.Id) === id);
  const masterOf = {};
  for (const m of O.SlayerMaster || []) for (const a of m.Areas || []) (masterOf[short(a)] ||= []).push(m.Id);
  const areas = (O.CombatArea || []).map((a) => ({
    id: a.Id, name: nameOf(a), category: short(a.Category), categoryName: nameOf(cat(a.Category)), difficulty: short(a.Difficulty),
    unlock: reqs(a.UnlockRequirements), enemies: (a.Enemies || []).map(short), slayerMasters: masterOf[a.Id] || [],
    hasEffect: !!a.Effect, passives: (a.Passives || []).map(short),
  }));
  const dungeons = (O.Dungeon || []).map((d) => ({
    id: d.Id, name: nameOf(d), category: short(d.Category), difficulty: short(d.Difficulty), unlock: reqs(d.UnlockRequirements),
    waves: (d.Enemies || []).map((w) => ({ count: w.Count, enemies: w.Enemies.map((x) => short(x.Enemy)) })),
    rewards: { items: (d.Rewards?.FixedItems || []).map((f) => ({ item: short(f.Item), min: f.MinQuantity, max: f.MaxQuantity })), currencies: (d.Rewards?.FixedCurrencies || []).map((c) => ({ currency: short(c.Currency), min: c.MinQuantity, max: c.MaxQuantity })) },
  }));
  const slayerMasters = (O.SlayerMaster || []).map((m) => {
    const ens = [...new Set((m.Areas || []).flatMap((a) => O.CombatArea.find((x) => full(x.Id) === a)?.Enemies || []))].map(short);
    return {
      id: m.Id, name: nameOf(m), unlock: reqs(m.UnlockRequirements), areas: (m.Areas || []).map(short), enemies: ens,
      baseTaskLength: m.BaseTaskLength,
      taskLength: "uniform int in [floor(" + m.BaseTaskLength + " x (1+p)), floor((" + m.BaseTaskLength + " + 3 x SlayerLevel) x (1+p))], p = PercentTaskLength bonus",
      rerollCost: { currency: short(m.RerollCost?.Currency), qty: m.RerollCost?.Quantity }, extendCost: "max(1, floor(reroll/2 x (1+PercentExtensionCost)))",
      blockCost: { currency: short(m.BlockCost?.Currency), qty: m.BlockCost?.Quantity },
      blockSlots: (m.BlockSlots || []).map((b) => ({ id: b.Id, unlock: reqs(b.UnlockRequirements) })),
      rewardCurrency: short(m.RewardCurrency),
      perKill: ens.map((id) => ({ enemy: id, hp: enemies[id]?.hitpoints, slayerXp: slayerXpPerKill(enemies[id]?.hitpoints || 0), coins: slayerCoinsPerKill(enemies[id]?.hitpoints || 0) })),
    };
  });
  const prayers = (O.Prayer || []).map((p) => ({
    id: p.Id, name: nameOf(p), slotType: short(p.FitsInSlot), level: levelReqs(p.UnlockRequirements).Prayer ?? null, requirements: reqs(p.UnlockRequirements),
    cost: { currency: short(p.Cost?.Currency), qty: p.Cost?.Quantity }, consumedOn: short(p.ConsumesOn?.Type) + (p.ConsumesOn?.Data?.Character ? " of " + p.ConsumesOn.Data.Character.Component : ""),
    bonuses: bonusList(p.Bonuses),
  }));
  const prayerSlots = (O.PrayerSlot || []).map((s) => ({ id: s.Id, type: short(s.FitsType), unlock: reqs(s.UnlockRequirements) }));
  const spellBooks = (O.SpellBook || []).map((b) => ({ id: b.Id, name: nameOf(b), unlock: reqs(b.Requirements) }));
  const spells = (O.MagicSpell || []).map(spellInfo);
  const imbuements = (O.Imbuement || []).map((i) => ({ id: i.Id, name: nameOf(i), element: short(i.Element), runes: (i.RuneCosts || []).map((r) => ({ item: short(r.Item), qty: r.Quantity })), level: levelReqs(i.UnlockRequirements).Magic ?? null }));
  const stances = (O.AttackStance || []).map((s) => ({ id: s.Id, style: short(s.CombatStyle), xpPerDamage: Object.fromEntries(s.ExperienceGain.map((g) => [short(g.Component.Entity), g.ExperiencePerDamage])) }));
  const weaponTypes = Object.fromEntries((O.WeaponType || []).map((w) => [w.Id, w.Stances.map(short)]));
  const loadoutSlots = (O.LoadoutSlot || []).map((l) => ({ id: l.Id, unlock: reqs(l.UnlockRequirements) }));
  return {
    areas, dungeons, enemies, slayerMasters, prayers, prayerSlots, spellBooks, spells, imbuements, stances, weaponTypes, loadoutSlots,
    categories: (O.CombatAreaCategory || []).map((c) => ({ id: c.Id, name: nameOf(c) })), difficulties: (O.CombatAreaDifficulty || []).map((d) => d.Id),
    xpRules: XP_RULES,
  };
}

// ---- XP rules from the game code (SlayerTasksStats / ActiveSlayerMaster.ProgressTask / PrayerExperienceStats)
const slayerXpPerKill = (hp) => hp / 8 + 4; // base, before PercentXP bonuses; task kills only
const slayerCoinsPerKill = (hp, pct = 0, flat = 0) => Math.max(1, Math.trunc(0.1 * Math.pow(hp, 1.15) * (1 + pct) + flat));
const prayerXpPerHit = (damage, activeCost) => Math.sqrt(3 + 0.2 * damage * activeCost) || 0;
const XP_RULES = {
  slayer: "Only kills of your current task enemy: Slayer XP = enemyMaxHP/8 + 4 and SlayerCoins = max(1, 0.1 x HP^1.15 x (1+PercentRewardCurrency) + FlatRewardCurrency); a TaskDoublingChance roll counts the kill twice and doubles both. Enemy max HP = 10 x Hitpoints level.",
  prayer: "Each player hit that deals damage while any prayer is active: Prayer XP = sqrt(3 + 0.2 x damage x (sum of active prayers' point cost)). Prayer points are spent each attack turn of the character named in Prayer.ConsumesOn (player or enemy, varies by prayer) and come from burying bones (Item Bury capability gives PrayerPoints, e.g. Bone 1, Big Bone 6, Dragon Bone 100).",
  stance: "Combat XP per damage dealt from AttackStance.ExperienceGain (e.g. Stab: 0.4 Attack + 0.133 Hitpoints).",
  slayerXpPerKill, slayerCoinsPerKill, prayerXpPerHit,
};

// the stack you're wearing (arrows, or a thrown weapon, which is its own ammo): it isn't in the bank, but it's yours to use.
// st = combatState(...) -> {full item id: how many}
function quiver(st) {
  const E = st?.equipment || {}, w = E.Weapon, a = E.Ammo, out = {};
  const x = w?.item && w.requiredAmmo && w.ammoType === w.requiredAmmo ? w : a;
  if (x?.item && x.ammoType && x.qty > 0) out[full(x.item)] = x.qty;
  return out;
}
module.exports = { reqs, currentTask, quiver, combatState, gearSources, combatAreas, enemyInfo, slayerXpPerKill, slayerCoinsPerKill, prayerXpPerHit, rawOf };
