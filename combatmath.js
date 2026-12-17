// Melvor Idle 2 combat rules, read from the game's own code (GamesByMalcs.Melvor2.dll, v0.11.x IL).
// Every formula cites the IL method it was taken from. Pure functions first, then helpers that build a
// player / enemy from game data + the save, and a fight estimator (exact kill-time DP, no fitting).
"use strict";
const SHORT = new Map();
const short = (id) => { if (id == null || id === "") return ""; let v = SHORT.get(id); if (v === undefined) { v = String(id).replace(/^MelvorBase:/, ""); if (SHORT.size < 50000) SHORT.set(id, v); } return v; };
const full = (id) => (id == null ? id : String(id).startsWith("MelvorBase:") ? String(id) : "MelvorBase:" + id);
const clamp = (x, lo, hi) => Math.min(hi, Math.max(lo, x));
const trunc = Math.trunc; // C# (int) cast of a double
// .NET Math.Round(double) = round half to even
const roundHalfEven = (x) => { const f = Math.floor(x), d = x - f; if (d > 0.5) return f + 1; if (d < 0.5) return f; return f % 2 === 0 ? f : f + 1; };

const CONST = {
  BASE_SPAWN_INTERVAL_MS: 3000, // CombatActionComponent.OnDataLoaded: new CombatActionStats(..., 3000)
  MIN_SPAWN_INTERVAL_MS: 250, // CombatActionStats.ModifySpawnInterval
  MIN_ATTACK_INTERVAL_MS: 250, // CharacterStats.ModifyAttackInterval
  BASE_CRIT_MULTIPLIER: 1.5, // CharacterStats.ComputeCriticalHitMultiplier
  MAX_RESISTANCE: 0.7, // TargetCharacterStats/ResistanceStats.ComputeResistance (before the triangle factor)
  DARKNESS_STEP: 0.05, DARKNESS_CAP: 20, // CharacterStats.ModifyAccuracyRating / EvasionRatingStats.ModifyEvasionRating
  AUTO_EAT_THRESHOLD: 0.25, AUTO_EAT_LIMIT: 1, AUTO_EAT_EFFICIENCY: 1, // FoodComponent..ctor
  HP_PER_LEVEL: 10, // CharacterStats.ComputeBaseMaxHitpoints
};

// ---- pure formulas ----
// CombatLevelRatio.ComputeLevel: sum(level[k] * ratio[k]) (not floored; e.g. Magic evasion = 0.3 Def + 0.7 Mag)
function levelFromRatios(ratios, levels) {
  let s = 0;
  for (const r of ratios || []) s += (levels[short(r.Level)] || 0) * r.Ratio;
  return s;
}
// CharacterStats/CombatStatStats.ComputeModifiedTotal: (base + flat) * (1 + pct); Math.Round unless the stat
// IsPercent; clamped at 0 unless AllowNegative. statDef = CombatStat game object (IsPercent, AllowNegative).
function modifiedCombatStat(base, flat = 0, pct = 0, statDef = {}) {
  let v = (base + flat) * (1 + pct);
  if (!statDef.IsPercent) v = roundHalfEven(v);
  if (!statDef.AllowNegative) v = Math.max(0, v);
  return v;
}
// CharacterStats/CombatLevelStats.ComputeModifiedLevel: (int)(level + FlatCombatLevel)
const modifiedCombatLevel = (base, flat = 0) => trunc(base + flat);
// CharacterStats.ComputeDarknessPenalty: (int)(areaDarkness * (1 + PercentDarkness) + FlatDarkness - FlatLight)
const darknessPenalty = (area = 0, pct = 0, flat = 0, light = 0) => trunc(area * (1 + pct) + flat - light);
const darknessFactor = (d) => 1 - CONST.DARKNESS_STEP * clamp(trunc(d || 0), 0, CONST.DARKNESS_CAP);

// CharacterStats.ComputeBaseAccuracyRating: floor((L + 9) * (stanceAccuracyBonus + 64)),
// L = levelFromRatios(stance.CombatStyle.AccuracyRatingLevels), bonus = modified stat stance.AccuracyStat
const baseAccuracyRating = (level, accuracyBonus) => Math.floor((level + 9) * (accuracyBonus + 64));
// CharacterStats.ModifyAccuracyRating: max(1, (int)(floor(base * (1 + PercentAccuracyRating)) * (1 - 0.05*clamp(dark,0,20))))
const accuracyRating = (base, pct = 0, darkness = 0) => Math.max(1, trunc(Math.floor(base * (1 + pct)) * darknessFactor(darkness)));
// CharacterStats/EvasionRatingStats.ComputeEvasionRating: floor((L + 9) * (defenceBonus + 64)) where, for each
// ATTACKER stance S: L = levelFromRatios(S.CombatStyle.EvasionLevels, defender levels), bonus = defender's S.EvasionStat
const baseEvasionRating = (level, defenceBonus) => Math.floor((level + 9) * (defenceBonus + 64));
// EvasionRatingStats.ModifyEvasionRating: max(1, (int)(floor(base*(1+PercentEvasionRating) + FlatEvasionRating) * darkness))
const evasionRating = (base, flat = 0, pct = 0, darkness = 0) => Math.max(1, trunc(Math.floor(base * (1 + pct) + flat) * darknessFactor(darkness)));
// TargetCharacterStats.ComputeHitChance: A<E ? A/2/E : 1 - E/2/A, + Target.FlatHitChance, clamp [0,1]
function hitChance(accuracy, evasion, flatHitChance = 0) {
  const p = accuracy < evasion ? accuracy / 2 / evasion : 1 - evasion / 2 / accuracy;
  return clamp(p + flatHitChance, 0, 1);
}
// StrengthBonusMaxHitFormula.ComputeMaxHit: floor(22 + L + (L + 17) * strengthBonus / 64)
// (Melee: MeleeStrengthBonus + Strength level; Ranged: RangedStrengthBonus + Ranged level)
const strengthBonusMaxHit = (level, strengthBonus) => Math.floor(22 + level + ((level + 17) * strengthBonus) / 64);
// DamageBonusMaxHitFormula.ComputeMaxHit: floor(SpellMaxHit * (1 + MagicDamageBonus) * (1 + (L + 1) / 200))
const damageBonusMaxHit = (level, spellMaxHit, damageBonus) => Math.floor(spellMaxHit * (1 + damageBonus) * (1 + (level + 1) / 200));
// CharacterStats.ModifyMaxHit: max(1, floor((base * (1 + PercentMaxHit) + FlatMaxHit) * (1 + MaxHitCombatTriangle)))
const maxHit = (base, flat = 0, pct = 0, triangle = 0) => Math.max(1, Math.floor((base * (1 + pct) + flat) * (1 + triangle)));
// CharacterStats.ComputeMinHit: clamp(floor(1 + FlatMinHit + maxHit * MinHitBasedOnMaxHit), 1, maxHit)
const minHit = (max, flat = 0, fromMax = 0) => clamp(Math.floor(1 + flat + max * fromMax), 1, max);
// CharacterStats.ComputeBaseAttackInterval = modified AttackInterval combat stat (weapon / enemy data);
// CharacterStats.ModifyAttackInterval: max(250, floor(base * (1 + PercentAttackInterval) + FlatAttackInterval))
const attackInterval = (base, flat = 0, pct = 0) => Math.max(CONST.MIN_ATTACK_INTERVAL_MS, Math.floor(base * (1 + pct) + flat));
// CharacterStats.ComputeBaseMaxHitpoints = 10 * Hitpoints level; ModifyMaxHitpoints: max(1, floor(base*(1+pct)+flat))
const maxHitpoints = (hpLevel, flat = 0, pct = 0) => Math.max(1, Math.floor(CONST.HP_PER_LEVEL * hpLevel * (1 + pct) + flat));
// CharacterStats/PowerRatingStats.ModifyPowerRating: max(1, (int)((base + flat) * (1 + pct)))
const powerRating = (base, flat = 0, pct = 0) => Math.max(1, trunc((base + flat) * (1 + pct)));
// CharacterStats/ProtectionRatingStats.ModifyPowerRating: max(0, (int)((base + flat) * (1 + pct)))
const protectionRating = (base, flat = 0, pct = 0) => Math.max(0, trunc((base + flat) * (1 + pct)));
// TargetCharacterStats/ResistanceStats.ComputeResistance (per damage type, defender side):
// clamp(clamp((prot / (power + prot) + FlatResistance) * (1 + PercentResistance), 0, 0.7) * (1 + ResistanceCombatTriangle), 0, 1)
function resistance(power, protection, flat = 0, pct = 0, triangle = 0) {
  const r = clamp((protection / (power + protection) + flat) * (1 + pct), 0, CONST.MAX_RESISTANCE);
  return clamp(r * (1 + triangle), 0, 1);
}
// CharacterStats.ComputeCriticalHitChance / ComputeCriticalHitMultiplier
const critChance = (flat = 0) => clamp(flat, 0, 1);
const critMultiplier = (flat = 0) => Math.max(1, CONST.BASE_CRIT_MULTIPLIER + flat);
// CharacterComponent.ModifyAttackDamage(int damage, DamageType) - applied to a rolled hit (after crit, after
// negation, only if > 0):
//   d = raw * (1 + attacker.PercentDamageDealt) * (1 + target.PercentDamageTaken + Target.PercentDamageTakenFrom
//       + Target.PercentDamageTakenFromAttacks); d *= (1 - resistance[type]);
//   if target max ward > 0: d *= (1 - ward.Current / ward.Max);  if !target.ArmourBroken: d -= target.Armour;
//   final = (int)max(d, 1)
function modifyAttackDamage(raw, o = {}) {
  let d = raw * (1 + (o.percentDamageDealt || 0)) * (1 + (o.percentDamageTaken || 0));
  d *= 1 - (o.resistance || 0);
  if (o.wardFraction) d *= 1 - o.wardFraction;
  if (!o.armourBroken) d -= o.armour || 0;
  return trunc(Math.max(d, 1));
}
// CombatActionStats.ModifySpawnInterval: max(250, (int)(3000 * (1 + PercentSpawnInterval) + FlatSpawnInterval))
const spawnInterval = (flat = 0, pct = 0, base = CONST.BASE_SPAWN_INTERVAL_MS) => Math.max(CONST.MIN_SPAWN_INTERVAL_MS, trunc(base * (1 + pct) + flat));

// ---- experience
// ExperienceStats.ModifyBaseXP: (base + FlatXPGained) * (1 + PercentXPGained)
const modifyXp = (base, flat = 0, pct = 0) => (base + flat) * (1 + pct);
// CombatExperienceComponent.PlayerAttackedHandler: on a hit with HealthDamage > 0, for every
// stance.ExperienceGain entry: XP = modifyXp(ExperiencePerDamage) * HealthDamage  (HealthDamage = HP actually
// removed, i.e. capped at the enemy's remaining HP). Returns { skill: xpPerDamage }.
function stanceXpPerDamage(stance, xpMods = {}) {
  const out = {};
  for (const g of stance.ExperienceGain || []) { const sk = short(g.Component.Entity); out[sk] = (out[sk] || 0) + modifyXp(g.ExperiencePerDamage, xpMods[sk]?.flat, xpMods[sk]?.pct); }
  return out;
}
// CombatExperienceStats/KilledExperienceStats.GetBaseExperience: per kill, per stance XP entry:
// ExperiencePerDamage * (4 * enemy BaseArmour + 50 * enemy BaseMaxWard) (compensates damage armour/ward ate)
const killXpBase = (xpPerDamage, enemyBaseArmour = 0, enemyBaseWard = 0) => xpPerDamage * (4 * enemyBaseArmour + 50 * enemyBaseWard);
// CombatPrayerComponent.PlayerAttackedHandler + PrayerExperienceStats.ComputeBaseExperience: on each player
// attack with HealthDamage > 0 while any prayer is active: sqrt(3 + 0.2 * HealthDamage * sum(active prayer Cost))
const prayerXpPerHit = (healthDamage, activePrayerCost) => (healthDamage > 0 && activePrayerCost > 0 ? Math.sqrt(3 + 0.2 * healthDamage * activePrayerCost) : 0);
// ActiveSlayerMaster.ProgressTask + SlayerTasksStats.ComputeBaseExperience: per task kill
// (EnemyBaseMaxHitpoints / 8 + 4), awarded twice when TaskDoublingChance procs (the kill then counts 2)
const slayerXpPerKill = (enemyBaseMaxHp) => enemyBaseMaxHp / 8 + 4;

// ---- bonuses (CharacterModifierContext matching) ----
// A bonus {type, name, value, ctx} applies when every non-null field of its LocalContext equals the query.
// Query keys: Component ("Player"/"Enemy"), CombatStyle, AttackStance, CombatLevel, CombatStat, DamageType, Element.
function bonusApplies(b, type, name, q) {
  if (b.name !== name || short(b.type) !== type) return false; // name first: it rules out almost every bonus
  const L = b.ctx || {};
  if (L.Component) { if (short(L.Component.Entity) !== "Combat" || L.Component.Component !== q.Component) return false; }
  for (const k of ["CombatStyle", "AttackStance", "CombatLevel", "CombatStat", "DamageType", "Element", "Effect"]) if (L[k] && short(L[k]) !== short(q[k])) return false;
  return true;
}
// Each list of bonuses is sorted by name once (a list is never changed after it's first asked; a longer one is sorted again),
// and what a bonus asks for is read once. Matches are added in the list's own order, so the sum is the same to the last bit.
const CTX_NEED = ["CombatStyle", "AttackStance", "CombatLevel", "CombatStat", "DamageType", "Element", "Effect"];
const ASKS = new WeakMap(), BY_NAME = new WeakMap();
function asksOf(b) {
  let a = ASKS.get(b);
  if (!a) {
    const L = b.ctx || {}, need = [];
    for (const k of CTX_NEED) if (L[k]) need.push(k, short(L[k]));
    ASKS.set(b, (a = { type: short(b.type), never: !!L.Component && short(L.Component.Entity) !== "Combat", comp: L.Component ? L.Component.Component : undefined, anyComp: !L.Component, need }));
  }
  return a;
}
function byName(bonuses) {
  let x = BY_NAME.get(bonuses);
  if (!x || x.n !== bonuses.length) {
    const m = new Map();
    for (const b of bonuses) { const l = m.get(b.name); if (l) l.push(b); else m.set(b.name, [b]); }
    BY_NAME.set(bonuses, (x = { n: bonuses.length, m }));
  }
  return x.m;
}
function sumBonus(bonuses, type, name, q) {
  if (!bonuses || !bonuses.length) return 0;
  const l = byName(bonuses).get(name); if (!l) return 0;
  let s = 0;
  next: for (let i = 0; i < l.length; i++) {
    const b = l[i], a = asksOf(b);
    if (a.type !== type || a.never || (!a.anyComp && a.comp !== q.Component)) continue;
    for (let j = 0; j < a.need.length; j += 2) { const v = q[a.need[j]]; if (v !== a.need[j + 1] && short(v) !== a.need[j + 1]) continue next; }
    s += b.value;
  }
  return s;
}
function flattenBonuses(obj, source) {
  const out = [];
  const walk = (o) => {
    if (!o || typeof o !== "object") return;
    if (o.Stat && o.Stat.Name && typeof o.Value === "number") { out.push({ type: short(o.Stat.StatsType), name: o.Stat.Name, value: o.Value, ctx: o.LocalContext || null, condition: o.Condition || null, scaling: o.Scaling || null, source }); return; }
    for (const v of Object.values(o)) walk(v);
  };
  walk(obj);
  return out;
}
// Every combat-relevant bonus active right now: equipped gear (+set bonuses), shop, astrology nodes, pets,
// guild ranks (all via mechanics.bonusEngine's live sets), plus active prayers, the stance, and the
// combat-triangle / elemental bonus for this matchup. Bonuses with a Condition (slayer task, area, prayer
// active...) are kept only if opts.conditions(cond) returns true (default: dropped, listed in .skipped).
function collectCombatBonuses(O, BON, opts = {}) {
  const all = [];
  const byId = (arr, id) => (arr || []).find((x) => x.Id === short(id));
  for (const id of BON?.equipped || []) { const it = byId(O.Item, id); if (it) all.push(...flattenBonuses(it.Capabilities?.["MelvorBase:Equipment"]?.Bonuses, "item " + id)); }
  for (const id of opts.belt || []) { const it = byId(O.Item, id); if (it) all.push(...flattenBonuses(it.Capabilities?.["MelvorBase:Toolbelt"]?.Bonuses, "belt " + id)); }
  for (const set of O.EquipmentSetBonus || []) {
    const have = (set.Items || []).filter((i) => BON?.equipped?.has(short(i))).length;
    for (const t of set.Bonuses || []) if (have >= t.ItemCount) all.push(...flattenBonuses(t.Modifiers, "set " + set.Id));
  }
  for (const sp of O.ShopPurchase || []) if (BON?.ownedShop?.has(sp.Id)) all.push(...flattenBonuses(sp.Provides?.Bonuses, "shop " + sp.Id));
  for (const n of O.AstrologyNode || []) if (BON?.nodes?.has(n.Id)) all.push(...flattenBonuses(n.Bonuses, "node " + n.Id));
  for (const p of O.Pet || []) if (BON?.pets?.has(p.Id)) all.push(...flattenBonuses(p.Bonuses, "pet " + p.Id));
  for (const g of O.MasteryGuildBonus || []) {
    const rq = (g.Requirements || []).find((r) => short(r.Type) === "MasteryGuildRank");
    if (rq && BON?.ranks?.has(short(rq.Data?.Rank))) all.push(...flattenBonuses(g.Rewards?.Bonuses, "guild " + g.Id));
  }
  for (const id of opts.prayers || []) { const p = byId(O.Prayer, id); if (p) all.push(...flattenBonuses(p.Bonuses, "prayer " + p.Id)); }
  if (opts.stance) { const s = byId(O.AttackStance, opts.stance); if (s) all.push(...flattenBonuses(s.Bonuses, "stance " + s.Id)); }
  if (opts.playerStyle && opts.enemyStyle) { // CombatActionComponent.UpdateCombatTriangle
    const t = (O.CombatTriangleBonus || []).find((x) => short(x.PlayerStyle) === short(opts.playerStyle) && short(x.EnemyStyle) === short(opts.enemyStyle));
    if (t) all.push(...flattenBonuses(t.Bonuses, "triangle " + t.Id));
  }
  if (opts.playerElement && opts.enemyElement) { // CombatActionComponent.UpdateElementalBonuses
    const e = (O.ElementalBonus || []).find((x) => short(x.PlayerElement) === short(opts.playerElement) && short(x.EnemyElement) === short(opts.enemyElement));
    if (e) all.push(...flattenBonuses(e.Bonuses, "element " + e.Id));
  }
  for (const b of opts.extra || []) all.push(b);
  return sortBonuses(all, BON, opts);
}
function sortBonuses(all, BON, opts = {}) {
  const keep = [], skipped = [];
  for (const b of all) {
    if (!(opts.types || ["Character", "Target", "CombatAction", "CombatFood", "Experience", "CombatEffect", "CombatLoot"]).includes(b.type)) continue;
    if (b.scaling) { const ent = b.scaling.Data?.Experience?.Entity; if (short(b.scaling.Type) === "Level" && ent && BON?.skillLevel) b.value *= BON.skillLevel(BON.components?.[ent]?.Experience || 0); }
    if (b.condition && !(opts.conditions && opts.conditions(b.condition))) { skipped.push(b); continue; }
    keep.push(b);
  }
  keep.skipped = skipped;
  return keep;
}

// ---- characters ----
// spec: { component: "Player"|"Enemy", style (CombatStyle id), stance (AttackStance id), element, damageType,
//   levels {Attack, Strength, Defence, Ranged, Magic, Hitpoints}, stats {CombatStatId: summed base value}
//   (equipment Stats / Enemy.Stats.Stats; SpellMaxHit from the selected spell for magic), powerRatings
//   {DamageType: v}, protectionRatings {DamageType: v}, areaDarkness, bonuses (list from collectCombatBonuses) }
// Implements CharacterStats..ctor's node graph.
const STAT_DEF = new WeakMap();
function buildCharacter(O, spec) {
  const B = spec.bonuses || [];
  const style = (O.CombatStyle || []).find((s) => s.Id === short(spec.style));
  const stance = (O.AttackStance || []).find((s) => s.Id === short(spec.stance));
  const q = { Component: spec.component, CombatStyle: style?.Id, AttackStance: stance?.Id, Element: spec.element };
  const sb = (type, name, extra = {}) => sumBonus(B, type, name, { ...q, ...extra });
  let statDef = STAT_DEF.get(O); if (!statDef) STAT_DEF.set(O, (statDef = Object.fromEntries((O.CombatStat || []).map((s) => [s.Id, s]))));
  // ModifiedCombatStatTotals (every combat stat, incl. ones only bonuses touch)
  const stats = {};
  for (const id of new Set([...Object.keys(statDef), ...Object.keys(spec.stats || {}).map(short)])) {
    stats[id] = modifiedCombatStat((spec.stats || {})[id] ?? (spec.stats || {})[full(id)] ?? 0, sb("Character", "FlatCombatStatValue", { CombatStat: id }), sb("Character", "PercentCombatStatValue", { CombatStat: id }), statDef[id] || {});
  }
  const levels = {};
  for (const L of ["Attack", "Strength", "Defence", "Ranged", "Magic", "Hitpoints"]) levels[L] = modifiedCombatLevel((spec.levels || {})[L] || 1, sb("Character", "FlatCombatLevel", { CombatLevel: L }));
  const dark = darknessPenalty(spec.areaDarkness || 0, sb("Character", "PercentDarkness"), sb("Character", "FlatDarkness"), sb("Character", "FlatLight"));
  // max hit (CombatStyle.MaxHitFormula)
  const f = style.MaxHitFormula, fd = f.Data, fl = levelFromRatios(fd.Levels, levels);
  const base = short(f.Type) === "DamageBonus" ? damageBonusMaxHit(fl, stats[short(fd.MaxHitStat)] || 0, stats[short(fd.DamageBonusStat)] || 0) : strengthBonusMaxHit(fl, stats[short(fd.StrengthBonusStat)] || 0);
  const mh = maxHit(base, sb("Character", "FlatMaxHit"), sb("Character", "PercentMaxHit"), sb("Character", "MaxHitCombatTriangle"));
  const accLevel = levelFromRatios(style.AccuracyRatingLevels, levels);
  const acc = accuracyRating(baseAccuracyRating(accLevel, stats[short(stance.AccuracyStat)] || 0), sb("Character", "PercentAccuracyRating"), dark);
  // evasion vs every attacker stance (EvasionRatingStats: context = attacker stance + its style)
  const evasion = {};
  for (const s of O.AttackStance || []) {
    const sty = (O.CombatStyle || []).find((c) => c.Id === short(s.CombatStyle));
    const eq = { CombatStyle: sty.Id, AttackStance: s.Id };
    evasion[s.Id] = evasionRating(baseEvasionRating(levelFromRatios(sty.EvasionLevels, levels), stats[short(s.EvasionStat)] || 0), sb("Character", "FlatEvasionRating", eq), sb("Character", "PercentEvasionRating", eq), dark);
  }
  const power = {}, protection = {};
  for (const dt of O.DamageType || []) {
    power[dt.Id] = powerRating((spec.powerRatings || {})[dt.Id] || 0, sb("Character", "FlatPowerRating", { DamageType: dt.Id }), sb("Character", "PercentPowerRating", { DamageType: dt.Id }));
    protection[dt.Id] = protectionRating((spec.protectionRatings || {})[dt.Id] || 0, sb("Character", "FlatProtectionRating", { DamageType: dt.Id }), sb("Character", "PercentProtectionRating", { DamageType: dt.Id }));
  }
  return {
    component: spec.component, style: style.Id, stance: stance.Id, element: spec.element, damageType: short(spec.damageType || "Normal"),
    levels, stats, darkness: dark, baseMaxHit: base, maxHit: mh,
    minHit: minHit(mh, sb("Character", "FlatMinHit"), sb("Character", "MinHitBasedOnMaxHit")),
    accuracy: acc, evasion,
    interval: attackInterval(stats[short(style.AttackIntervalStat)] || 0, sb("Character", "FlatAttackInterval"), sb("Character", "PercentAttackInterval")),
    maxHp: maxHitpoints(levels[short(style.MaxHitpointsLevel)] || 1, sb("Character", "FlatMaxHitpoints"), sb("Character", "PercentMaxHitpoints")),
    maxWard: Math.max(0, trunc(stats[short(style.MaxWardStat)] || 0)), // CharacterStats.ComputeMaxWard
    armour: Math.max(0, trunc(stats[short(style.ArmourStat)] || 0)), // CharacterStats.ComputeArmour
    baseArmour: Math.max(0, trunc((spec.stats || {})[short(style.ArmourStat)] || 0)), // ComputeBaseArmour (unmodified totals)
    lifesteal: sb("Character", "DisableLifesteal") > 0 ? 0 : stats[short(style.LifestealStat)] || 0, // ComputeLifesteal
    power, protection,
    critChance: critChance(sb("Character", "FlatCriticalHitChance")), critMultiplier: critMultiplier(sb("Character", "FlatCriticalHitMultiplier")),
    percentDamageDealt: sb("Character", "PercentDamageDealt"), percentDamageTaken: sb("Character", "PercentDamageTaken"),
    negationChance: sb("Character", "AttackDamageNegationChance"), attackReflect: sb("Character", "PercentAttackReflect"),
    bonuses: B, q,
  };
}

// TargetCharacterStats for attacker -> defender. Target.* bonuses: FlatHitChance uses the ATTACKER's context,
// resistance / PercentDamageTakenFrom use the DEFENDER's (component = defender, its own style/stance/element).
function targetStats(att, def) {
  const aq = att.q, dq = def.q;
  const flatHit = sumBonus(att.bonuses, "Target", "FlatHitChance", aq);
  const dt = att.damageType;
  const rq = { ...dq, DamageType: dt };
  const res = resistance(att.power[dt] ?? 1, def.protection[dt] ?? 0, sumBonus(def.bonuses, "Target", "FlatResistance", rq), sumBonus(def.bonuses, "Target", "PercentResistance", rq), sumBonus(def.bonuses, "Target", "ResistanceCombatTriangle", rq));
  const tq = { ...dq, CombatStyle: aq.CombatStyle, AttackStance: aq.AttackStance, Element: aq.Element }; // TargetCharacterStats.ComputeLocalContext(defender, attacker style...)
  return {
    hitChance: hitChance(att.accuracy, def.evasion[att.stance], flatHit),
    resistance: res,
    percentDamageTaken: def.percentDamageTaken + sumBonus(def.bonuses, "Target", "PercentDamageTakenFrom", tq) + sumBonus(def.bonuses, "Target", "PercentDamageTakenFromAttacks", tq),
    immune: sumBonus(def.bonuses, "Target", "ImmunityFrom", tq) > 0, // CharacterComponent.PerformAttack: immunity = auto-miss
  };
}

// Distribution of final damage per successful roll-to-hit (CharacterComponent.PerformAttack):
// raw = uniform int [minHit, maxHit] (IRandom.NextInclusiveInt32 via DamageFormula.RollDamage / NormalDamageFormula);
// crit (CriticalHitChance) -> (int)(raw * CriticalHitMultiplier); defender AttackDamageNegationChance -> 0;
// else ModifyAttackDamage. Returns Map(final -> prob).
function hitDamageDistribution(att, def, ts, { armourBroken = false, wardFraction = 0 } = {}) {
  const out = new Map(), n = att.maxHit - att.minHit + 1;
  const add = (k, p) => out.set(k, (out.get(k) || 0) + p);
  for (let r = att.minHit; r <= att.maxHit; r++) {
    for (const [raw, pc] of [[r, 1 - att.critChance], [trunc(r * att.critMultiplier), att.critChance]]) {
      if (pc <= 0) continue;
      const p = pc / n;
      if (def.negationChance > 0) add(0, p * def.negationChance);
      const keep = p * (1 - Math.min(1, def.negationChance));
      if (keep > 0) add(raw > 0 ? modifyAttackDamage(raw, { percentDamageDealt: att.percentDamageDealt, percentDamageTaken: ts.percentDamageTaken, resistance: ts.resistance, wardFraction, armour: def.armour, armourBroken }) : 0, keep);
    }
  }
  return out;
}
const meanOf = (dist) => { let m = 0; for (const [k, p] of dist) m += k * p; return m; };

// Exact expected attacks to kill (Markov chain over remaining HP x armour-broken flag). Armour breaks for
// the rest of the enemy's life once a hit's final damage >= Armour (PerformAttack: set_ArmourBroken), reset
// on EnemyComponent.Spawn. Ward is NOT simulated (enemies with MaximumWard: result flagged).
// perHit(hd): optional per-hit reward of the HP actually removed (e.g. prayer XP); its expected sum per kill
// is returned as perHitSumPerKill.
// Answers without a perHit reward are memoised, keyed by every input the maths reads.
const KM = new Map();
function killModel(att, def, perHit = null) {
  const ts = targetStats(att, def);
  const key = perHit && !perHit.key ? null : [perHit ? perHit.key : "", ts.immune ? 1 : 0, ts.hitChance, ts.resistance, ts.percentDamageTaken, def.maxHp, def.armour, def.negationChance, att.minHit, att.maxHit, att.critChance, att.critMultiplier, att.percentDamageDealt].join("|");
  const hit = key && KM.get(key);
  if (hit) return { ...hit, msPerKill: hit.attacksPerKill * att.interval, wardIgnored: def.maxWard > 0 };
  const p = ts.immune ? 0 : ts.hitChance, H = def.maxHp;
  const dIntact = def.armour > 0 ? hitDamageDistribution(att, def, ts, { armourBroken: false }) : null;
  const dBroken = hitDamageDistribution(att, def, ts, { armourBroken: true });
  const armourOn = def.armour > 0;
  // E[h] = (1 + sum_{k>0} q_k * E'[h-k]) / (1 - q_0);  G[h] = sum_{k>0} q_k * (g(min(k,h)) + G'[h-k]) / (1 - q_0)
  // q_k = p * P(final = k), q_0 = miss + negated; E' / G' = broken-armour tables once a hit breaks the armour
  // F = E[N^2]: N_h = 1 + N', so F[h](1 - q0) = 1 + 2(sum q_k E'[h-k] + q0 E[h]) + sum q_k F'[h-k]
  const solve = (dist, next) => {
    const E = new Float64Array(H + 1), G = new Float64Array(H + 1), F = new Float64Array(H + 1);
    let q0 = 1 - p; for (const [k, pr] of dist) if (k <= 0) q0 += p * pr;
    // flat arrays, not Maps: this is the hot loop
    let nk = 0; for (const k of dist.keys()) if (k > 0) nk++;
    const ks = new Int32Array(nk), qs = new Float64Array(nk), tabs = new Array(nk).fill(null), useG = !!perHit;
    { let i = 0; for (const [k, pr] of dist) if (k > 0) { ks[i] = k; qs[i] = p * pr; tabs[i++] = (next ? next(k) : null) || null; } }
    if (!useG) { // no reward per hit: the same sums without it
      const d = 1 - q0, dead = q0 >= 1;
      // which table each hit goes on with: this one, or the broken-armour one
      const brk = new Uint8Array(nk); let B = null; for (let i = 0; i < nk; i++) if (tabs[i]) { brk[i] = 1; B = tabs[i]; }
      const BE = B ? B.E : E, BF = B ? B.F : F;
      let top = 0; for (let i = 0; i < nk; i++) if (ks[i] > top) top = ks[i];
      for (let h = 1; h <= H; h++) {
        let s = 1, se = 0, sf = 0;
        if (h > top && !B) for (let i = 0; i < nk; i++) { const j = h - ks[i], q = qs[i], x = q * E[j]; s += x; se += x; sf += q * F[j]; }
        else for (let i = 0; i < nk; i++) {
          const j = h - ks[i]; if (j <= 0) continue;
          const q = qs[i];
          if (brk[i]) { const x = q * BE[j]; s += x; se += x; sf += q * BF[j]; }
          else { const x = q * E[j]; s += x; se += x; sf += q * F[j]; }
        }
        if (dead) { E[h] = F[h] = G[h] = Infinity; continue; }
        const e = s / d; E[h] = e; F[h] = (1 + 2 * (se + q0 * e) + sf) / d;
      }
      return { E, G, F };
    }
    const gt = new Float64Array(H + 1); for (let h = 1; h <= H; h++) gt[h] = perHit(h); // the reward for each amount of HP
    for (let h = 1; h <= H; h++) {
      let s = 1, t = 0, se = 0, sf = 0;
      for (let i = 0; i < nk; i++) {
        const k = ks[i], q = qs[i];
        t += q * gt[k < h ? k : h];
        if (h > k) { const n = tabs[i], j = h - k, x = q * (n ? n.E : E)[j]; s += x; se += x; sf += q * (n ? n.F : F)[j]; t += q * (n ? n.G : G)[j]; }
      }
      E[h] = q0 >= 1 ? Infinity : s / (1 - q0); G[h] = q0 >= 1 ? Infinity : t / (1 - q0);
      F[h] = q0 >= 1 ? Infinity : (1 + 2 * (se + q0 * E[h]) + sf) / (1 - q0);
    }
    return { E, G, F };
  };
  const broken = solve(dBroken, null);
  const T = armourOn ? solve(dIntact, (k) => (k >= def.armour ? broken : null)) : broken;
  const attacks = T.E[H];
  const out = {
    hitChance: p, resistance: ts.resistance, minHit: att.minHit, maxHit: att.maxHit,
    meanDamagePerHit: meanOf(armourOn ? dIntact : dBroken), // before overkill cap
    attacksPerKill: attacks, attacksVar: Math.max(0, T.F[H] - attacks * attacks), hitsPerKill: attacks * p, perHitSumPerKill: T.G[H],
    // what the save's CombatDamageDealtToEnemy / CombatEnemyHit ratio should show: HP removed is capped at
    // the HP left (CharacterHealth.Damage), so per kill exactly maxHp is recorded
    recordedDamagePerHit: attacks * p > 0 ? H / (attacks * p) : 0,
    msPerKill: attacks * att.interval,
    wardIgnored: def.maxWard > 0,
  };
  if (key) { if (KM.size >= 50000) KM.clear(); KM.set(key, out); return { ...out }; }
  return out;
}

// The enemy's swings per kill: its timer restarts with every spawn, so it gets floor(fight time / its
// interval) swings (it still swings in the tick it dies), not fight time / interval. N = your attacks to kill
// (mean m, variance v from killModel), treated as a discretised normal; intervals rounded to 60/s ticks.
function swingsPerKill(m, v, playerMs, enemyMs) {
  if (!isFinite(m) || m <= 0) return Infinity;
  const tk = (x) => Math.max(1, Math.round(x / (1000 / 60))), pi = tk(playerMs), ei = tk(enemyMs);
  const sd = Math.sqrt(Math.max(v || 0, 0));
  if (!(sd > 0.05)) return Math.floor((Math.round(m) * pi) / ei);
  const lo = Math.max(1, Math.floor(m - 5 * sd)), hi = Math.ceil(m + 5 * sd);
  if (hi - lo > 4000) return Math.max(0, (m * pi) / ei - 0.5);
  let tot = 0, wsum = 0;
  for (let n = lo; n <= hi; n++) { const z = (n - m) / sd, w = Math.exp(-0.5 * z * z); tot += w * Math.floor((n * pi) / ei); wsum += w; }
  return tot / wsum;
}
// Damage the defender takes per attacker attack (no overkill cap; for enemy -> player).
function incomingDamage(att, def) {
  const ts = targetStats(att, def);
  const p = ts.immune ? 0 : ts.hitChance;
  const dist = hitDamageDistribution(att, def, ts, { armourBroken: false });
  const perHit = meanOf(dist);
  return { hitChance: p, resistance: ts.resistance, minHit: att.minHit, maxHit: att.maxHit, damagePerHit: perHit, damagePerAttack: p * perHit, damagePerSecond: (p * perHit * 1000) / att.interval, maxFinalHit: Math.max(...dist.keys()) };
}

// ---- reading the save / game data ----
const idsIn = (hex) => [...Buffer.from(hex || "", "hex").toString("latin1").matchAll(/MelvorBase:[A-Za-z0-9_]+/g)].map((m) => short(m[0]));
// Combat.Equipment: slot -> item; a two-hander shows in Weapon and Offhand (counted once)
function equippedCombatItems(components) {
  const eq = components["MelvorBase:Combat"]?.Equipment || {};
  const out = {}, seen = new Set();
  for (const [slot, v] of Object.entries(eq)) { if (!v?._raw) continue; const id = idsIn(v._raw)[0]; if (id && !seen.has(id)) { out[short(slot)] = id; seen.add(id); } }
  return out;
}
// Combat.Player blob holds the stance chosen per weapon type ([type id][stance id] pairs); Combat.Prayer
// lists the prayer in each combat slot.
function playerStanceFromSave(O, components, weaponType) {
  const ids = idsIn(components["MelvorBase:Combat"]?.Player?._raw);
  const i = ids.lastIndexOf(short(weaponType));
  const st = i >= 0 ? ids[i + 1] : null;
  return (O.AttackStance || []).some((s) => s.Id === st) ? st : null;
}
function activePrayersFromSave(O, components) {
  const raw = components["MelvorBase:Combat"]?.Prayer;
  const ids = Array.isArray(raw) ? raw.flatMap((r) => [r.id, ...idsIn(r.hex)]) : idsIn(raw?._raw);
  const P = new Set((O.Prayer || []).map((p) => p.Id));
  return [...new Set(ids.map(short).filter((x) => P.has(x)))];
}
function sumItemStats(O, itemIds) {
  const stats = {}, power = {}, protection = {};
  for (const id of itemIds) {
    const it = (O.Item || []).find((x) => x.Id === short(id));
    const s = it?.Capabilities?.["MelvorBase:Equipment"]?.Stats; if (!s) continue;
    for (const x of s.Stats || []) stats[short(x.Stat)] = (stats[short(x.Stat)] || 0) + x.Value;
    for (const x of s.PowerRatings || []) power[short(x.DamageType)] = (power[short(x.DamageType)] || 0) + x.Value;
    for (const x of s.ProtectionRatings || []) protection[short(x.DamageType)] = (protection[short(x.DamageType)] || 0) + x.Value;
  }
  return { stats, power, protection };
}
// Player spec from the save. opts: { skillLevel (mechanics.skillLevel), BON (mechanics.bonusEngine, pass
// guildRanks), enemy (for triangle/element), items (override equipment ids), stance, prayers, spell (MagicSpell id),
// areaDarkness (CombatArea.Darkness), conditions (fn deciding conditional bonuses) }
function playerSpec(O, components, opts = {}) {
  const items = opts.items || Object.values(equippedCombatItems(components));
  const weapon = (O.Item || []).find((x) => items.includes(x.Id) && x.Capabilities?.["MelvorBase:Weapon"]) || (O.Item || []).find((x) => x.Id === "DefaultWeapon");
  const allItems = items.includes(weapon.Id) ? items : [...items, weapon.Id];
  const w = weapon.Capabilities["MelvorBase:Weapon"];
  const stance = opts.stance || playerStanceFromSave(O, components, w.Type) || (O.AttackStance || [])[0].Id;
  const style = short((O.AttackStance || []).find((s) => s.Id === short(stance)).CombatStyle);
  const lv = (k) => opts.skillLevel(components["MelvorBase:" + k]?.Experience || 0);
  const { stats, power, protection } = sumItemStats(O, allItems);
  // a selected spell (magic) adds its MagicSpell.Stats (SpellMaxHit...) and sets the element
  const spell = opts.spell ? (O.MagicSpell || []).find((x) => x.Id === short(opts.spell)) : null;
  if (spell) for (const x of spell.Stats?.Stats || []) stats[short(x.Stat)] = (stats[short(x.Stat)] || 0) + x.Value;
  if (opts.spellMaxHit) stats.SpellMaxHit = (stats.SpellMaxHit || 0) + opts.spellMaxHit;
  const element = short(spell?.Element || (w.Elements || [])[0] || "Neutral");
  const enemyStyle = opts.enemy ? enemyStyleOf(O, opts.enemy, opts.enemyStance) : null;
  const prayers = opts.prayers || activePrayersFromSave(O, components);
  const bonuses = collectCombatBonuses(O, opts.BON, { prayers, stance, playerStyle: style, enemyStyle, playerElement: element, enemyElement: opts.enemy?.Element, conditions: opts.conditions });
  return {
    component: "Player", style, stance, element, damageType: short(w.DamageType || "Normal"),
    levels: { Attack: lv("Attack"), Strength: lv("Strength"), Defence: lv("Defence"), Ranged: lv("Ranged"), Magic: lv("Magic"), Hitpoints: lv("Hitpoints") },
    stats, powerRatings: power, protectionRatings: protection, areaDarkness: opts.areaDarkness || 0, bonuses,
    prayers, prayerCost: prayers.reduce((a, id) => a + ((O.Prayer || []).find((p) => p.Id === id)?.Cost?.Quantity || 0), 0), weapon: weapon.Id, items: allItems,
  };
}
// Enemy stance is rolled from Enemy.Stances by weight at each spawn (EnemyComponent.Spawn)
const STYLE_OF = new WeakMap();
function enemyStyleOf(O, enemy, stanceId) {
  const st = stanceId || short((enemy.Stances || [])[0]?.Stance);
  let m = STYLE_OF.get(O); if (!m) STYLE_OF.set(O, (m = new Map()));
  let v = m.get(st); if (v === undefined) m.set(st, (v = short((O.AttackStance || []).find((s) => s.Id === st)?.CombatStyle)));
  return v;
}
// Enemy spec: Enemy.Levels / Enemy.Stats; playerBonuses whose context Component is "Enemy" (e.g. Penance
// -20 enemy Armour) apply to it too.
function enemySpec(O, enemy, stanceId, playerBonuses = []) {
  const levels = {}; for (const l of enemy.Levels || []) levels[short(l.Key)] = l.Value;
  const stats = {}, power = {}, protection = {};
  for (const x of enemy.Stats?.Stats || []) stats[short(x.Stat)] = (stats[short(x.Stat)] || 0) + x.Value;
  for (const x of enemy.Stats?.PowerRatings || []) power[short(x.DamageType)] = x.Value;
  for (const x of enemy.Stats?.ProtectionRatings || []) protection[short(x.DamageType)] = x.Value;
  const stance = stanceId || short((enemy.Stances || [])[0]?.Stance);
  return { component: "Enemy", style: enemyStyleOf(O, enemy, stance), stance, element: short(enemy.Element || "Neutral"), damageType: short(enemy.DamageType || "Normal"), levels, stats, powerRatings: power, protectionRatings: protection, bonuses: playerBonuses };
}

// Experience.PercentXPGained / FlatXPGained bonuses per skill (context Component.Entity = the skill)
function xpModsFromBonuses(bonuses) {
  const out = {};
  for (const b of bonuses || []) {
    if (b.type !== "Experience" || !b.ctx?.Component?.Entity) continue;
    const sk = short(b.ctx.Component.Entity); out[sk] = out[sk] || { flat: 0, pct: 0 };
    if (b.name === "PercentXPGained") out[sk].pct += b.value; else if (b.name === "FlatXPGained") out[sk].flat += b.value;
  }
  return out;
}

// Whole-fight estimate for one enemy (averaged over its weighted stances, rolled per spawn). Time per kill =
// attacks x player interval, + spawn interval between kills (the attack timer restarts each spawn:
// CharacterComponent.StartFighting -> StartAttackTurn -> StartTurnTimer). XP per kill = stance XP/damage x
// enemy max HP (HealthDamage is capped, so a kill always yields exactly max HP) + kill XP (armour/ward);
// prayer XP from the exact per-hit DP. opts: { BON, skillLevel, items, stance, prayers, onSlayerTask, conditions }
function fightEstimate(O, components, enemy, opts = {}) {
  const stances = (enemy.Stances || []).length ? enemy.Stances : [{ Stance: "Stab", Weight: 1 }];
  const wsum = stances.reduce((a, s) => a + (s.Weight || 1), 0);
  const avg = { msPerKill: 0, hitChance: 0, recordedDamagePerHit: 0, attacksPerKill: 0, hitsPerKill: 0, enemyHitChance: 0, enemyDamagePerHit: 0, damageTakenPerKill: 0, enemyAttacksPerKill: 0 };
  const xpPerKill = {};
  let player, enemyC, ps, kill, inc, worstHit = 0;
  for (const s of stances) {
    const w = (s.Weight || 1) / wsum, st = short(s.Stance);
    ps = playerSpec(O, components, { ...opts, enemy, enemyStance: st });
    player = buildCharacter(O, ps);
    enemyC = buildCharacter(O, enemySpec(O, enemy, st, ps.bonuses));
    const xm = xpModsFromBonuses(ps.bonuses);
    const pm = xm.Prayer || {};
    kill = killModel(player, enemyC, ps.prayerCost > 0 ? (hd) => modifyXp(prayerXpPerHit(hd, ps.prayerCost), pm.flat, pm.pct) : null);
    inc = incomingDamage(enemyC, player);
    worstHit = Math.max(worstHit, inc.maxFinalHit || 0); // biggest single hit over every stance it can roll
    const enemyAttacks = kill.msPerKill / enemyC.interval; // enemy swings while you fight (its timer also restarts per spawn)
    for (const [k, v] of Object.entries({ msPerKill: kill.msPerKill, hitChance: kill.hitChance, recordedDamagePerHit: kill.recordedDamagePerHit, attacksPerKill: kill.attacksPerKill, hitsPerKill: kill.hitsPerKill, enemyHitChance: inc.hitChance, enemyDamagePerHit: inc.damagePerHit, damageTakenPerKill: enemyAttacks * inc.damagePerAttack, enemyAttacksPerKill: enemyAttacks })) avg[k] += w * v;
    const stance = (O.AttackStance || []).find((x) => x.Id === player.stance);
    for (const [sk, v] of Object.entries(stanceXpPerDamage(stance, xm))) xpPerKill[sk] = (xpPerKill[sk] || 0) + w * (v * enemyC.maxHp + killXpBase(v, enemyC.baseArmour, enemyC.maxWard));
    if (ps.prayerCost > 0) xpPerKill.Prayer = (xpPerKill.Prayer || 0) + w * kill.perHitSumPerKill;
    if (opts.onSlayerTask) { const m = xm.Slayer || {}; xpPerKill.Slayer = (xpPerKill.Slayer || 0) + w * modifyXp(slayerXpPerKill(enemyC.maxHp), m.flat, m.pct); }
  }
  const spawn = spawnInterval(sumBonus(player.bonuses, "CombatAction", "FlatSpawnInterval", { Component: "Action" }), sumBonus(player.bonuses, "CombatAction", "PercentSpawnInterval", { Component: "Action" }));
  const killsPerHour = 3600000 / (avg.msPerKill + spawn);
  const xpPerHour = Object.fromEntries(Object.entries(xpPerKill).map(([k, v]) => [k, v * killsPerHour]));
  return {
    player, enemy: enemyC, playerSpec: ps, kill, incoming: inc, ...avg, spawnMs: spawn, killsPerHour, xpPerKill, xpPerHour,
    damageTakenPerHour: avg.damageTakenPerKill * killsPerHour, worstHit, // before lifesteal / regen; auto-eat refills at 25% HP
    skippedConditional: (player.bonuses.skipped || []).map((b) => b.source + ":" + b.name),
    // not modelled (CharacterComponent.RollNextAttack picks weighted Attacks; CombatPassive / effects add stats):
    notModelled: [
      ...((enemy.Attacks || []).length ? ["enemy special attacks: " + enemy.Attacks.map((a) => short(a.Attack || a.Id || "?")).join(",")] : []),
      ...((enemy.Passives || []).length ? ["enemy passives: " + enemy.Passives.map(short).join(",")] : []),
      ...(enemyC.maxWard > 0 ? ["enemy ward"] : []),
      ...(ps.items || []).filter((id) => (O.Item || []).find((x) => x.Id === id)?.Capabilities?.["MelvorBase:Equipment"]?.Attacks?.length).map((id) => "weapon special attacks: " + id),
    ],
  };
}

module.exports = {
  CONST, roundHalfEven, levelFromRatios, modifiedCombatStat, modifiedCombatLevel, darknessPenalty,
  baseAccuracyRating, accuracyRating, baseEvasionRating, evasionRating, hitChance,
  strengthBonusMaxHit, damageBonusMaxHit, maxHit, minHit, attackInterval, maxHitpoints,
  powerRating, protectionRating, resistance, critChance, critMultiplier, modifyAttackDamage, spawnInterval,
  modifyXp, stanceXpPerDamage, killXpBase, prayerXpPerHit, slayerXpPerKill,
  bonusApplies, sumBonus, flattenBonuses, collectCombatBonuses, sortBonuses,
  buildCharacter, targetStats, hitDamageDistribution, killModel, incomingDamage, swingsPerKill,
  equippedCombatItems, playerStanceFromSave, activePrayersFromSave, sumItemStats, playerSpec, enemySpec, enemyStyleOf, xpModsFromBonuses, fightEstimate,
};
