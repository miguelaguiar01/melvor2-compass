// Combat planner: what to wear, where to fight and when to switch, for Melee / Ranged / Magic, plus Slayer and
// Prayer. Every number comes from combatmath.js (the game's own formulas) run on your live levels, gear and
// bonuses; nothing is fitted. Read-only: it only looks at the parsed save.
"use strict";
const CM = require("./combatmath");
const CS = require("./combatstate");
const SIM = require("./combatsim");
const M = require("./mechanics");
const { enemyLevel, enemyStyle } = require("./combat");
const { stats: statsOf, price } = require("./models");
const { bankItems } = require("./skills2");
const { autoEatShare, autoEatEff } = require("./danger");
const { usedUp } = require("./clothes");
const { piecesOf } = require("./belt");
const { foundItems, killedFoes, counted } = require("./completion");
const { entryAt } = require("./craft");

const short = (id) => String(id || "").replace(/^MelvorBase:/, "");
const full = (id) => (String(id).startsWith("MelvorBase:") ? String(id) : "MelvorBase:" + id);
const XP = [0, 0];
{ let p = 0; for (let l = 1; l < 120; l++) { p += Math.floor(l + 300 * Math.pow(2, l / 7)); XP[l + 1] = Math.floor(p / 4); } }
const levelOfXp = (x) => { let l = 1; while (l < 99 && XP[l + 1] <= x) l++; return l; };

const STYLE_SKILLS = { Melee: ["Attack", "Strength", "Defence"], Ranged: ["Ranged"], Magic: ["Magic"] };
const COMBAT = ["Attack", "Strength", "Defence", "Ranged", "Magic", "Hitpoints"];
// auto-eat keeps you above 25% HP (ctx.eatShare: more with Auto Eat 2 and 3): a hit bigger than that can kill
const FOOD_HR = 0.18; // hours to catch and cook the food for an hour at that limit (12 bars, about 45 Salmon)
const FOOD_BARS = 12; // "food-light": you lose at most 12 full health bars an hour
const SLOTS = ["Weapon", "Offhand", "Ammo", "Helmet", "Torso", "Legs", "Gloves", "Boots", "Cape", "Amulet", "RingSlot1"];
const STAT_KEYS = {
  Melee: ["StabAttackBonus", "SlashAttackBonus", "CrushAttackBonus", "BlockAttackBonus", "MeleeStrengthBonus"],
  Ranged: ["AccurateAttackBonus", "PowerfulAttackBonus", "LongRangeAttackBonus", "RangedStrengthBonus"],
  Magic: ["OffensiveAttackBonus", "DefensiveAttackBonus", "MagicDamageBonus"],
};
const DEF_KEYS = ["StabDefenceBonus", "SlashDefenceBonus", "CrushDefenceBonus", "BlockDefenceBonus", "AccurateDefenceBonus", "PowerfulDefenceBonus", "LongRangeDefenceBonus", "OffensiveDefenceBonus", "DefensiveDefenceBonus", "Armour", "Lifesteal"];

// ---- context ----
function makeCtx(O, c, BON) {
  const G = CS.gearSources(O), A = CS.combatAreas(O), St = CS.combatState(O, c);
  const lv = {}; for (const k of Object.keys(c)) if (typeof c[k]?.Experience === "number") lv[short(k)] = levelOfXp(c[k].Experience);
  const xp = {}; for (const k of Object.keys(c)) if (typeof c[k]?.Experience === "number") xp[short(k)] = c[k].Experience;
  const bank = bankItems(c), owned = {};
  for (const [id, q] of Object.entries(bank)) owned[short(id)] = q;
  const equipped = {};
  // a two-hander is listed in both Weapon and Off-hand: it is one item, in the Weapon slot
  const w2 = St.equipment?.Weapon?.item;
  for (const [slot, e] of Object.entries(St.equipment || {})) if (e?.item) { if (slot !== "Weapon" && e.item === w2) continue; equipped[slot] = e.item; owned[e.item] = (owned[e.item] || 0) + (e.qty || 1); }
  for (const [id, q] of Object.entries(St.storedGear || {})) owned[id] = (owned[id] || 0) + q; // in a loadout you switched away from
  const item = new Map(O.Item.map((i) => [i.Id, i]));
  const gear = new Map(Object.values(G.items).map((g) => [g.id, g]));
  const combatEquip = new Set(Object.values(equipped));
  const baseBON = { ...BON, equipped: new Set([...(BON.equipped || [])].filter((x) => !combatEquip.has(short(x)))) };
  // the combat toolbelt: things that last (quivers, helmets) always count; potions, charms and lures get used up, so they
  // only count in the fight you're in now (beltNow)
  const belt = Object.values(St.toolbelt || {}).map((t) => t?.item).filter(Boolean), usesUp = (id) => (item.get(id)?.Capabilities?.["MelvorBase:Toolbelt"]?.ConsumesOn || []).length > 0;
  const beltB = belt.filter((id) => !usesUp(id)), beltNow = belt.filter(usesUp);
  // a sandwich, cake or pie selected as your food counts the same way, while one is left (FoodComponent.LoadBonuses)
  if (St.food?.item && St.food.inBank >= 1 && (O.Item.find((x) => x.Id === St.food.item)?.Capabilities?.["MelvorBase:Food"]?.Bonuses?.Component?.Entity) === "MelvorBase:Combat") beltNow.push(St.food.item);
  // a rare event you found while fighting: only counts in the fight you're in, like a potion
  const event = M.rareEvents(O, c).find((x) => x.skill === "Combat") || null;
  if (event) item.set("event:" + event.id, { Id: "event:" + event.id, Capabilities: { "MelvorBase:Toolbelt": { Bonuses: event.ev.Bonuses } } });
  const baseB = CM.collectCombatBonuses(O, baseBON, { belt: beltB });
  const S = statsOf(c["MelvorBase:Combat"]);
  const ctx = {
    O, c, BON, G, A, St, lv, xp, bank, owned, equipped, item, gear, baseB, S,
    statsAst: statsOf(c["MelvorBase:Astrology"]),
    killed: S["MelvorBase:CombatEnemyKilled"] || {},
    enemy: new Map(O.Enemy.map((e) => [e.Id, e])),
    areaObj: new Map(O.CombatArea.map((a) => [a.Id, a])),
    stance: new Map(O.AttackStance.map((s) => [s.Id, s])),
    prayer: new Map(O.Prayer.map((p) => [p.Id, p])),
    spell: new Map(O.MagicSpell.map((s) => [s.Id, s])),
    memo: new Map(), gearB: new Map(), extraB: new Map(), enemyC: new Map(), statsCache: new Map(),
    wallet: { gp: St.gold || 0, slayerCoins: St.slayerCoins || 0 },
  };
  ctx.belt = beltB; ctx.beltNow = event?.on ? [...beltNow, "event:" + event.id] : beltNow; ctx.event = event; ctx.eatShare = autoEatShare(O, BON); ctx.eatEff = autoEatEff(O, BON);
  try { ctx.quests = require("./quests").decodeQuests(c["MelvorBase:Quests"]?.Quests?._raw); } catch (e) { ctx.quests = {}; }
  ctx.statE = new Map(); // item -> its stats, power and protection as lists
  ctx.baseBON = baseBON; ctx.baseRanks = new Set(BON.ranks || []); ctx.rankSig = [...ctx.baseRanks].sort().join(",");
  ctx.techLevels = {};
  for (const [k, v] of Object.entries(c["MelvorBase:Agility"]?.Techniques || {})) ctx.techLevels[short(k)] = typeof v === "number" ? M.levelFrom(M.techniqueXp, v, 40) : 1;
  return ctx;
}

// requirement check for normalized requirements (combatstate format). L = simulated levels (falls back to now).
function reqOk(ctx, r, L) {
  const lvl = (sk) => (L && L[sk] != null ? L[sk] : ctx.lv[sk] || 1);
  switch (r.type) {
    case "Level": return lvl(r.skill) >= r.level;
    case "ShopPurchase": return !!ctx.BON.ownedShop?.has(r.shopPurchase);
    case "EnemyStatistic": return ((ctx.S["MelvorBase:" + r.statistic] || {})[full(r.enemy)] || 0) >= r.value;
    case "DungeonStatistic": return ((ctx.S["MelvorBase:" + r.statistic] || {})[full(r.dungeon)] || 0) >= r.value;
    case "AstrologyEventStatistic": return ((ctx.statsAst["MelvorBase:" + r.statistic] || {})[full(r.event)] || 0) >= r.value;
    case "AgilityTechniqueLevel": return (ctx.techLevels[r.technique] || 1) >= r.level;
    case "QuestComplete": return (ctx.quests?.[r.quest]?.state ?? 0) >= 2; // 2 = reward ready, 3 = claimed
    default: return null; // quests, slayer-master stats, equipped items: can't tell from the save
  }
}
function reqsOk(ctx, reqs, L) {
  let unknown = false;
  const ors = (reqs || []).filter((r) => r.or), ands = (reqs || []).filter((r) => !r.or);
  for (const r of ands) { const ok = reqOk(ctx, r, L); if (ok === false) return false; if (ok == null) unknown = true; }
  if (ors.length) { const v = ors.map((r) => reqOk(ctx, r, L)); if (v.every((x) => x === false)) return false; if (!v.some((x) => x === true)) unknown = true; }
  return unknown ? null : true;
}
const { nameOf: nameOfId, eventName } = require("./names");
// after "needs": what you do gets "you to" in front
const asNeed = (L) => require("./names").needList(L.map((t) => (/^(see|finish|clear|buy) /.test(t) ? "you to " + t : t)));
const reqText = (r) => r.type === "Level" ? `${r.skill} ${r.level}` : r.type === "ShopPurchase" ? `buy ${nameOfId("ShopPurchase", r.shopPurchase)}` : r.type === "DungeonStatistic" ? `clear ${nameOfId("Dungeon", r.dungeon)} ×${r.value}` : r.type === "EnemyStatistic" ? `${r.value} ${nameOfId("Enemy", r.enemy)} kill${r.value === 1 ? "" : "s"}` : r.type === "AgilityTechniqueLevel" ? `${nameOfId("AgilityTechnique", r.technique)} technique ${r.level}` : r.type === "AstrologyEventStatistic" ? `see ${eventName(r.event)}` : r.type.startsWith("Quest") ? `the quest ${nameOfId("Quest", r.quest)}` : r.type === "SlayerMasterStatistic" ? `finish ${r.value} Slayer tasks from ${nameOfId("SlayerMaster", r.master)}` : r.type === "ToolbeltItemEquipped" ? `${nameOfId("Item", r.item)} on your toolbelt` : r.type === "EquipmentItemEquipped" ? `${nameOfId("Item", r.item)} equipped` : nice(r.type);
const nice = (s) => short(s).replace(/([a-z])([A-Z0-9])/g, "$1 $2");

// ---- areas and enemies ----
function areaList(ctx) {
  if (ctx._areas) return ctx._areas;
  const out = [], homes = new Map();
  for (const a of ctx.A.areas) for (const e of new Set(a.enemies)) homes.set(e, (homes.get(e) || 0) + 1);
  for (const a of ctx.A.areas) {
    if (!["CombatAreas", "SlayerZones", "DarkAreas"].includes(a.category) || !a.enemies.length) continue;
    // you've been in here if you killed something that lives nowhere else (a quest can send you to its own copy of an area)
    const fought = a.enemies.some((e) => (ctx.killed[full(e)] || 0) > 0 && homes.get(e) === 1);
    out.push({ ...a, darkness: ctx.areaObj.get(a.id)?.Darkness || 0, fought });
  }
  return (ctx._areas = out);
}
// enemies you can train on at levels L: unlocked area (or one you've already fought in), no ward. What an area does to a
// fight is in evalFight (areaKit); one that lives in two places is met in the calm one
function enemyPool(ctx, L) {
  const key = ["Slayer", "Woodcutting", "Agility", "Fishing", "Astrology"].map((k) => L[k] ?? ctx.lv[k]).join(",");
  ctx._pool = ctx._pool || new Map();
  if (ctx._pool.has(key)) return ctx._pool.get(key);
  const best = new Map();
  for (const a of areaList(ctx)) {
    const ok = a.fought || reqsOk(ctx, a.unlock, L) === true;
    if (!ok) continue;
    for (const id of a.enemies) {
      const e = ctx.enemy.get(id); if (!e) continue;
      const quest = (ctx.A.enemies[id]?.requirements || []).filter((r) => /^Quest/.test(r.type)); // only met during or after a quest
      if (quest.length && reqsOk(ctx, quest, L) !== true) continue;
      if (!best.has(id) || (best.get(id).area.hasEffect && !a.hasEffect)) best.set(id, { e, area: a });
    }
  }
  const list = [...best.values()].filter(({ e }) => !(e.Stats?.Stats || []).some((s) => short(s.Stat) === "MaximumWard" && s.Value > 0));
  ctx._pool.set(key, list);
  return list;
}

// ---- gear ----
function itemStats(ctx, id) {
  if (ctx.statsCache.has(id)) return ctx.statsCache.get(id);
  const s = ctx.item.get(id)?.Capabilities?.["MelvorBase:Equipment"]?.Stats, out = { stats: {}, power: {}, protection: {} };
  for (const x of s?.Stats || []) out.stats[short(x.Stat)] = (out.stats[short(x.Stat)] || 0) + x.Value;
  for (const x of s?.PowerRatings || []) out.power[short(x.DamageType)] = (out.power[short(x.DamageType)] || 0) + x.Value;
  for (const x of s?.ProtectionRatings || []) out.protection[short(x.DamageType)] = (out.protection[short(x.DamageType)] || 0) + x.Value;
  ctx.statsCache.set(id, out);
  return out;
}
const weaponOf = (ctx, setup) => ctx.item.get(setup.items.Weapon || "DefaultWeapon") || ctx.item.get("DefaultWeapon");
function styleOfWeapon(ctx, w) {
  const t = short(w?.Capabilities?.["MelvorBase:Weapon"]?.Type || "Melee");
  const st = ctx.A.weaponTypes[t] || ["Stab"];
  return ctx.A.stances.find((s) => s.id === st[0])?.style || "Melee";
}
// how you can get an item: owned / craft / shop / upgrade / drop (cheapest-first), with what it needs
function howToGet(ctx, id, L) {
  const g = ctx.gear.get(id); if (!g) return [];
  const out = [];
  if ((ctx.owned[id] || 0) > 0) out.push({ kind: "owned", text: "in your bank", ok: true });
  for (const r of g.sources.craft || []) {
    const ok = reqsOk(ctx, r.requirements, ctx.craft || null) === true; // on a route: at the levels the plan has by then
    out.push({ kind: "craft", ok, skill: r.skill, level: r.level, text: `${r.skill} ${r.level}: ${(r.inputs?.items || []).map((x) => `${x.qty}× ${nameOfId("Item", x.item)}`).join(" + ")}`, inputs: r.inputs?.items || [] });
  }
  for (const r of g.sources.shop || []) {
    const cur = (r.costs?.currencies || [])[0];
    const ok = reqsOk(ctx, r.requirements || [], null) !== false;
    out.push({ kind: "shop", ok, slayer: r.slayerShop, cost: cur?.qty || 0, currency: short(cur?.currency || "GoldPieces"), text: `shop: ${cur ? Math.round(cur.qty).toLocaleString("en-US") + (short(cur.currency) === "SlayerCoins" ? " Slayer coins" : " GP") : "free"}` });
  }
  for (const r of g.sources.upgrade || []) {
    const need = r.costs?.items || r.inputs?.items || [];
    const ok = reqsOk(ctx, r.requirements || [], null) !== false && need.every((x) => (ctx.owned[short(x.item)] || 0) >= x.qty);
    const gp = (r.costs?.currencies || []).find((c) => c.currency === "GoldPieces")?.qty || 0; // the game charges gold on top (ItemUpgrade Costs.Currencies)
    out.push({ kind: "upgrade", ok, gp, text: `upgrade: ${need.map((x) => `${x.qty}× ${nameOfId("Item", x.item)}`).join(" + ")}${gp ? ` + ${Math.round(gp).toLocaleString("en-US")} GP` : ""}`, inputs: need });
  }
  for (const r of (g.sources.enemy || []).slice().sort((a, b) => b.chancePerKill - a.chancePerKill).slice(0, 2)) {
    out.push({ kind: "drop", ok: true, enemy: r.enemy, chance: r.chancePerKill, text: `drop: ${r.name} (1 in ${Math.max(1, Math.round(1 / r.chancePerKill))})` });
  }
  return out;
}
// can you wear it at levels L (combat levels simulated, other skills as now)?
function wearable(ctx, g, L) {
  for (const [sk, need] of Object.entries(g.levelReqs || {})) if ((L[sk] ?? ctx.lv[sk] ?? 1) < need) return false;
  for (const r of g.requirements || []) if (r.type !== "Level" && reqOk(ctx, r, L) === false) return false;
  return true;
}
// pool: "owned" = in bank/equipped; "plan" = owned + craftable with today's skill levels + buyable with GP
function obtainable(ctx, id, pool) {
  if ((ctx.owned[id] || 0) > 0) return "owned";
  if (pool === "owned") return null;
  const how = howToGet(ctx, id);
  if (how.some((h) => h.kind === "craft" && h.ok)) return "craft";
  if (how.some((h) => h.kind === "shop" && h.ok && !h.slayer && h.cost <= Math.max(1e5, ctx.wallet.gp))) return "shop";
  if (how.some((h) => h.kind === "upgrade" && h.ok)) return "upgrade";
  return null;
}
// candidate items per slot for a style, Pareto-pruned on the stats that matter for it
function slotCandidates(ctx, style, L, pool) {
  // every level a piece of gear can ask for is part of the key (wearable reads them: Slayer, Astrology, Prayer…)
  ctx._reqSkills = ctx._reqSkills || [...new Set(Object.values(ctx.G.items).flatMap((g) => Object.keys(g.levelReqs || {})))].sort();
  const key = style + "|" + pool + "|" + (ctx.craftKey || "") + "|" + ctx._reqSkills.map((k) => L[k] ?? ctx.lv[k] ?? 1).join(",") + "|" + COMBAT.map((k) => L[k]).join(",");
  ctx._cand = ctx._cand || new Map();
  if (ctx._cand.has(key)) return ctx._cand.get(key);
  const keys = [...STAT_KEYS[style], ...DEF_KEYS];
  const bySlot = {};
  for (const g of ctx.gear.values()) {
    if (g.id === "DefaultWeapon" || !g.slots?.length) continue;
    if (!wearable(ctx, g, L) || !obtainable(ctx, g.id, pool)) continue;
    const slot = g.slots.includes("Weapon") ? "Weapon" : g.slots.find((s) => s === "RingSlot1") || g.slots[0];
    if (!SLOTS.includes(slot)) continue;
    if (slot === "Weapon" && styleOfWeapon(ctx, ctx.item.get(g.id)) !== style) continue;
    if (slot === "Ammo" && style !== "Ranged") continue;
    const s = itemStats(ctx, g.id);
    const vec = keys.map((k) => s.stats[k] || 0).concat([s.protection.Normal || 0]);
    if (slot !== "Weapon" && slot !== "Ammo" && !g.hasBonuses && vec.every((v) => v <= 0)) continue;
    (bySlot[slot] = bySlot[slot] || []).push({ id: g.id, g, vec, bonus: g.hasBonuses });
  }
  for (const slot of Object.keys(bySlot)) {
    if (slot === "Ammo") continue; // ammo: types differ; keep all
    if (slot === "Weapon") {
      const W = bySlot.Weapon.map((x) => { const st = itemStats(ctx, x.id); const acc = Math.max(...STAT_KEYS[style].filter((k) => /Attack/.test(k)).map((k) => st.stats[k] || 0)); const str = st.stats.MeleeStrengthBonus || st.stats.RangedStrengthBonus || (st.stats.MagicDamageBonus || 0) * 100; return { ...x, t: x.g.weaponType + (twoHanded(ctx, x.id) ? "2" : ""), v: [acc, str, st.power.Normal || 0, -(st.stats.AttackInterval || 4000), selfAmmo(ctx, x.id) ? -(ctx.making?.["MelvorBase:" + x.id] || 0) : 0] }; });
      bySlot.Weapon = W.filter((a) => a.bonus || !W.some((b) => b !== a && !b.bonus && b.t === a.t && b.v.every((v, i) => v >= a.v[i]) && b.v.some((v, i) => v > a.v[i])));
      continue;
    }
    const L2 = bySlot[slot];
    bySlot[slot] = L2.filter((a) => a.bonus || !L2.some((b) => b !== a && !b.bonus && b.vec.every((v, i) => v >= a.vec[i]) && b.vec.some((v, i) => v > a.vec[i])));
  }
  ctx._cand.set(key, bySlot);
  return bySlot;
}

// how protective a piece is for a style (its defences + protection, minus what it costs your attack)
function protOf(ctx, id, style) { const st = itemStats(ctx, id); return (st.protection.Normal || 0) + DEF_KEYS.reduce((a, k) => a + (st.stats[k] || 0), 0) + 3 * STAT_KEYS[style].reduce((a, k) => a + (st.stats[k] || 0), 0); }
// ---- fight evaluation ----
// Conditions the planner can judge for each fight (game code): FightingSlayerTask is met when the enemy is the one
// your Slayer task asks for, and, if the bonus names a style, you fight with that style
// (FightingSlayerTaskCondition.CheckIfMet); UsingSpell when that spell is the one you cast. The rest, from each
// condition's CheckIfMet: InAreaCondition (you are in an area; its Area, if set, is this one; its Category, if set,
// is this area's), UsingCombatStyleCondition (that character's style), UsingAttackStanceCondition, PrayerActiveCondition
// (that prayer, or any prayer when it names none) and SlotEquippedCondition (something worn in that slot, not a
// two-handed weapon reaching into it). Rank 4 of the Attack, Strength and Defence guilds weaken enemies this way.
const FIGHT_COND = new Set(["FightingSlayerTask", "UsingSpell", "CombatInArea", "CharacterUsingCombatStyle", "CharacterUsingStance", "PrayerActive", "EquipmentSlotEquipped"]);
function condOk(cond, f) {
  const d = cond?.Data || {}, who = d.Component?.Component;
  switch (short(cond?.Type || "")) {
    case "FightingSlayerTask": return !!f.onTask && (!d.PlayerStyle || short(d.PlayerStyle) === f.style);
    case "UsingSpell": return !!f.spell && short(d.Spell || "") === short(f.spell);
    case "CombatInArea": return !!(f.area || f.areaCat) && (!d.Area || short(d.Area) === f.area) && (!d.Category || short(d.Category) === f.areaCat);
    case "CharacterUsingCombatStyle": return who === "Enemy" ? !!f.enemyStyle && short(d.Style || "") === short(f.enemyStyle) : !!f.style && short(d.Style || "") === f.style;
    case "CharacterUsingStance": return who !== "Enemy" && !!f.stance && short(d.Stance || "") === short(f.stance);
    case "PrayerActive": return d.Prayer ? (f.prayers || []).some((p) => short(p) === short(d.Prayer)) : (f.prayers || []).length > 0;
    case "EquipmentSlotEquipped": { const sl = short(d.Slot || ""); return !!f.items?.[sl] && !(sl === "Offhand" && f.twoH); }
    default: return false;
  }
}
// Food auto-eat uses (FoodComponent.AutoEat, CombatFoodStats.ComputeHealing / ComputeAutoEatHealing / ComputeAutoEatEfficiency):
// a food heals max(1, (int)(base x (1 + PercentHealing) + FlatHealing)), auto-eat gets max(1, (int)(that x efficiency)) of it,
// efficiency = max(0.01, 1 + FlatAutoEatEfficiency) (Auto Eat 2 and 3 add 5% each), and FoodPreservationChance keeps the food.
function foodPer(ctx, bonuses) {
  const base = ctx.St.food?.baseHealing; if (!(base > 0)) return null;
  let pct = 0, flat = 0, eff = ctx.eatEff || 0, keep = 0;
  for (const b of bonuses || []) {
    if (b.type !== "CombatFood" || b.ctx?.Item) continue;
    if (b.name === "PercentHealing") pct += b.value; else if (b.name === "FlatHealing") flat += b.value;
    else if (b.name === "FlatAutoEatEfficiency") eff += b.value; else if (b.name === "FoodPreservationChance") keep += b.value;
  }
  const heal = Math.max(1, Math.trunc(base * (1 + pct) + flat));
  return { heal: Math.max(1, Math.trunc(heal * Math.max(0.01, 1 + eff))), keep: Math.max(0, Math.min(1, keep)) };
}
// the area a fight is in: callers pass the area (its darkness, id and category) or only its darkness
function areaArg(a) {
  if (!a || typeof a !== "object") return { dark: a || 0, id: null, cat: null };
  return { dark: a.darkness ?? a.Darkness ?? 0, id: a.id || a.Id || null, cat: a.category || a.Category ? short(a.category || a.Category) : null };
}
// what a place itself does in every fight there (CombatAreasComponent.AddCurrentArea): its effect, unless you bought its
// removal (CombatAreasStats.ModifyAreaEffectMagnitude), and its passives. Dungeons have them too. null = nothing
function areaOff(ctx, a) {
  return !!a.Effect && (ctx.O.ShopPurchase || []).some((s) => { if (!ctx.baseBON.ownedShop?.has(s.Id)) return false; const b = JSON.stringify(s.Provides?.Bonuses || ""); return b.includes('"DisableAreaEffect"') && b.includes('"Area":"MelvorBase:' + a.Id + '"'); });
}
function areaKit(ctx, id) {
  if (!id) return null; ctx.kits = ctx.kits || new Map(); if (ctx.kits.has(id)) return ctx.kits.get(id);
  const a = ctx.areaObj.get(id) || (ctx.O.Dungeon || []).find((d) => d.Id === id), off = a && areaOff(ctx, a);
  const mods = [a?.Effect && !off ? a.Effect.Modifiers : null, ...(a?.Passives || []).map((p) => (ctx.O.CombatPassive || []).find((x) => x.Id === short(p))?.Modifiers)].filter(Boolean);
  const stats = mods.flatMap((m) => CM.flattenBonuses({ c: m.Component, g: m.Global }, "area " + id)), trig = SIM.collectTriggers(mods.map((m) => m.CombatEffect).filter(Boolean)), foe = (b) => b.ctx?.Component?.Component === "Enemy";
  const k = mods.length ? { id, you: stats.filter((b) => !foe(b)), foe: stats.filter(foe), trig, n: trig.Player.length + trig.Enemy.length } : null;
  ctx.kits.set(id, k); return k;
}
function keepB(ctx, list) {
  const out = [];
  for (const b0 of list) {
    if (!["Character", "Target", "CombatAction", "CombatFood", "Experience", "CombatEffect", "CombatLoot"].includes(b0.type) || (b0.condition && !FIGHT_COND.has(short(b0.condition.Type || "")))) continue;
    const b = { ...b0 };
    if (b.scaling) { const ent = b.scaling.Data?.Experience?.Entity; if (short(b.scaling.Type) === "Level" && ent) b.value *= ctx.lv[short(ent)] || 1; }
    out.push(b);
  }
  return out;
}
// ---- guild ranks reached along a route ----
// Rank rewards switch on the moment a route's guild points reach the rank, as routes.js does for other skills.
// Every cache below depends on the rank set, so each set keeps its own caches (the next style's route goes back to
// today's ranks and finds them again). Shared by every set: _pool and _cand (no bonuses), lootC (keyed by its bonus
// values) and simF (rank bonuses barely move it).
const RANK_CACHES = ["memo", "enemyC", "simC", "_bt", "_q"];
function setRanks(ctx, ranks) {
  const sig = [...ranks].sort().join(",");
  if (sig === ctx.rankSig) return;
  ctx.rankBundles = ctx.rankBundles || new Map();
  const cur = { baseB: ctx.baseB }; for (const k of RANK_CACHES) cur[k] = ctx[k];
  ctx.rankBundles.set(ctx.rankSig, cur);
  const nb = ctx.rankBundles.get(sig);
  if (nb) { ctx.baseB = nb.baseB; for (const k of RANK_CACHES) ctx[k] = nb[k]; }
  else { ctx.baseB = CM.collectCombatBonuses(ctx.O, { ...ctx.baseBON, ranks }, { belt: ctx.belt }); for (const k of RANK_CACHES) ctx[k] = new Map(); }
  ctx.rankSig = sig;
}
// per guild skill: points now, the live total (tasks present in the save) and the 7 rank thresholds (guild.js rule)
function guildRankState(ctx, c, earnedNow) {
  const { decodeGuild, liveDone } = require("./guild");
  const O = ctx.O, BP = Object.fromEntries((O.MasteryGuildCategory || []).map((x) => ["MelvorBase:" + x.Id, x.BasePoints]));
  const out = {};
  for (const sk of GUILD_SKILLS) {
    const raw = c["MelvorBase:" + sk]?.MasteryGuild?._raw; if (!raw) continue;
    const state = decodeGuild(raw);
    let total = 0, earned = 0;
    const levelTasks = [];
    for (const t of O.MasteryGuildTask || []) {
      if (t.Id.replace(/(Pet)?Task[0-9]+$/, "") !== sk || !state[t.Id]) continue;
      const p = BP[t.Category] || 0; total += p;
      const cg = t.ConditionGoal, lvSk = cg && short(cg.Type) === "Level" ? short(cg.Data?.Component?.Entity) : null;
      if (lvSk) { // condition tasks: the save's flag means nothing, check the level (guild.js does the same)
        if ((ctx.lv[lvSk] || 1) >= cg.Data.Level) earned += p;
        else if (COMBAT.includes(lvSk) || lvSk === "Prayer" || lvSk === "Slayer") levelTasks.push({ id: t.Id, skill: sk, lvSkill: lvSk, level: cg.Data.Level, points: p, what: `Reach ${lvSk} level ${cg.Data.Level}` });
      } else if (liveDone(O, t.Id, state[t.Id])) earned += p;
    }
    // the Guild page also counts other condition tasks (items collected, pets...): use its total when we have it
    if (earnedNow && earnedNow[sk] != null) earned = earnedNow[sk];
    const i0 = O.MasteryGuildRank.findIndex((r) => r.Id === (sk === "Attack" ? "Melee" : sk) + "Initiate");
    const ranks = i0 < 0 ? [] : O.MasteryGuildRank.slice(i0, i0 + 7).map((r) => ({ id: r.Id, name: r.DisplayName, at: Math.ceil(total * r.PointPercentRequired) }));
    out[sk] = { total, earned, ranks, levelTasks };
  }
  return out;
}
// Slayer and Prayer ranks along their own routes: the points you have, plus the tasks the fights before them finish
// (`done`, from fightTasks), plus the "reach level N" tasks of that skill as the route gets there
const fightTasks = (routes) => { const m = new Map(); for (const R of routes) for (const s of R?.steps || []) for (const t of [...(s.guild || []), ...(s.detours || []).flatMap((d) => d.tasks || [])]) if (!m.has(t.id)) m.set(t.id, t); return [...m.values()]; };
function rankWalk(ctx, skill, done = []) {
  const RS = ctx.guildRanks || {}, pts = Object.fromEntries(Object.entries(RS).map(([k, v]) => [k, v.earned])), have = new Set(ctx.baseRanks), seen = new Set();
  const lvTasks = Object.entries(RS).flatMap(([k, R]) => (R.levelTasks || []).filter((t) => t.lvSkill === skill).map((t) => ({ ...t, skill: k })));
  const got = () => { const rows = []; for (const [k, R] of Object.entries(RS)) for (const r of R.ranks) if (!have.has(r.id) && pts[k] >= r.at) { have.add(r.id); rows.push({ id: r.id, name: r.name, skill: k, rewards: rankRewards(ctx, r.id), gives: rankGives(ctx, r.id) }); } return rows; };
  const credit = (list) => { for (const t of list) if (!seen.has(t.id) && pts[t.skill] != null) { seen.add(t.id); pts[t.skill] += t.points || 0; } };
  // level `lvl` reached: its tasks, and the ranks they bring (switched on at once)
  const at = (lvl) => { credit(lvTasks.filter((t) => t.level <= lvl)); const rows = got(); setRanks(ctx, have); return rows; };
  credit(done); got();
  return { at };
}
const rankRewards = (ctx, rankId) => (ctx.O.MasteryGuildBonus || []).filter((g) => (g.Requirements || []).some((r) => short(r.Type) === "MasteryGuildRank" && short(r.Data?.Rank) === rankId) && /Value/.test(JSON.stringify(g.Rewards?.Bonuses || {}))).map((g) => g.DisplayName);
// what a rank's rewards do, in plain words ("+10% Strength XP", "enemies: -10% evasion")
const BONUS_WORD = { PercentXPGained: "XP", PercentCombatStatValue: "combat stats", PercentEvasionRating: "evasion", PercentAccuracyRating: "accuracy", PercentPowerRating: "power",
  PercentProtectionRating: "protection", MinHitBasedOnMaxHit: "min hit (of max hit)", PercentMaxHit: "max hit", FoodPreservationChance: "chance to save food", AmmoPreservationChance: "chance to save ammo",
  RunePreservationChance: "chance to save runes", CostPreservationChance: "chance to save prayer points", PercentReward: "prayer points from bones" };
function rankGives(ctx, rankId) {
  const out = new Set();
  for (const g of ctx.O.MasteryGuildBonus || []) {
    if (!(g.Requirements || []).some((r) => short(r.Type) === "MasteryGuildRank" && short(r.Data?.Rank) === rankId)) continue;
    for (const arr of Object.values(g.Rewards?.Bonuses || {})) for (const b of Array.isArray(arr) ? arr : []) {
      const name = b.Stat?.Name, v = b.Value; if (!name || !v) continue;
      const ent = short(b.LocalContext?.Component?.Entity || ""), comp = b.LocalContext?.Component?.Component;
      const word = name === "PercentXPGained" ? `${ent} XP` : BONUS_WORD[name] || nice(name);
      out.add(`${comp === "Enemy" ? "enemies: " : ""}${v > 0 ? "+" : "−"}${Math.round(Math.abs(v) * 100)}% ${word}${b.Condition ? " (sometimes)" : ""}`);
    }
  }
  return [...out];
}
function gearBonuses(ctx, ids) {
  const key = ids.slice().sort().join(",");
  if (ctx.gearB.has(key)) return ctx.gearB.get(key);
  if (!ctx.itemB) {
    ctx.itemB = new Map(); ctx.setsOf = new Map();
    for (const it of ctx.O.Item) { const bz = it.Capabilities?.["MelvorBase:Equipment"]?.Bonuses; if (bz) ctx.itemB.set(it.Id, keepB(ctx, CM.flattenBonuses(bz, "item " + it.Id))); }
    for (const set of ctx.O.EquipmentSetBonus || []) for (const i of set.Items || []) { const k = short(i); if (!ctx.setsOf.has(k)) ctx.setsOf.set(k, []); ctx.setsOf.get(k).push(set); }
  }
  const out = [], sets = new Set(), have = new Set(ids);
  for (const id of ids) { out.push(...(ctx.itemB.get(id) || [])); for (const st of ctx.setsOf.get(id) || []) sets.add(st); }
  for (const set of sets) { const n = (set.Items || []).filter((i) => have.has(short(i))).length; for (const t of set.Bonuses || []) if (n >= t.ItemCount) out.push(...keepB(ctx, CM.flattenBonuses(t.Modifiers, "set " + set.Id))); }
  if (ctx.gearB.size > 20000) ctx.gearB.clear();
  ctx.gearB.set(key, out);
  return out;
}
function extraBonuses(ctx, o) {
  const key = [o.prayers.join("+"), o.stance, o.playerStyle, o.enemyStyle, o.playerElement, o.enemyElement].join("|");
  if (!ctx.extraB.has(key)) ctx.extraB.set(key, CM.collectCombatBonuses(ctx.O, {}, o));
  return ctx.extraB.get(key);
}
const setupItems = (setup) => Object.values(setup.items).filter(Boolean);
// what a setup wears, as a key: `raw` in slot order, `ids` the same as a list, `sorted` whatever the slots
const WORN = new Map();
function wornOf(setup) {
  let raw = ""; const it = setup.items; for (const k in it) if (it[k]) raw = raw ? raw + "," + it[k] : it[k];
  let x = WORN.get(raw);
  if (!x) { const ids = raw ? raw.split(",") : []; if (WORN.size > 50000) WORN.clear(); WORN.set(raw, (x = { raw, ids, sorted: ids.slice().sort().join(",") })); }
  return x;
}
const lvKey = (L) => { let s = ""; for (let i = 0; i < COMBAT.length; i++) s += L[COMBAT[i]] + ","; return s; };
function playerChar(ctx, L, setup, enemy, enemyStance, area) {
  const AR = areaArg(area), darkness = AR.dark;
  const w = weaponOf(ctx, setup), wc = w.Capabilities["MelvorBase:Weapon"];
  const style = ctx.stance.get(setup.stance).CombatStyle.replace(/^MelvorBase:/, "");
  let wn = wornOf(setup); if (!wn.ids.includes(w.Id)) wn = wornOf({ items: { ...setup.items, bare: w.Id } });
  const ids = wn.ids;
  const sp = setup.spell ? ctx.spell.get(setup.spell) : null;
  const element = short(sp?.Element || (wc.Elements || [])[0] || "Neutral");
  const enemyStyle = CM.enemyStyleOf(ctx.O, enemy, enemyStance);
  const key = lvKey(L) + "|" + wn.sorted + "|" + setup.stance + "|" + setup.spell + "|" + (setup.prayers?.length ? setup.prayers.join("+") : "") + "|" + enemyStyle + "|" + enemy.Element + "|" + darkness + "|" + AR.cat + "|" + AR.id + "|" + (setup.onTask ? "task" : "") + "|" + (setup.belt?.length ? setup.belt.join("+") : "");
  const known = ctx.memo.get(key); if (known) return known;
  // gear stats only when the answer isn't remembered yet
  const stats = {}, power = {}, protection = {};
  for (const id of ids) {
    let x = ctx.statE.get(id); if (!x) { const s = itemStats(ctx, id); ctx.statE.set(id, (x = [s.stats, s.power, s.protection].map((o) => Object.entries(o)))); }
    for (const [k, v] of x[0]) stats[k] = (stats[k] || 0) + v; for (const [k, v] of x[1]) power[k] = (power[k] || 0) + v; for (const [k, v] of x[2]) protection[k] = (protection[k] || 0) + v;
  }
  if (sp) for (const x of sp.Stats?.Stats || []) stats[short(x.Stat)] = (stats[short(x.Stat)] || 0) + x.Value;
  const extra = extraBonuses(ctx, { prayers: setup.prayers || [], stance: setup.stance, playerStyle: style, enemyStyle, playerElement: element, enemyElement: short(enemy.Element || "Neutral") });
  // bonuses with a condition count only when this fight meets it (setup.onTask: a Slayer-task fight)
  const fc = { onTask: setup.onTask, style, spell: setup.spell, stance: setup.stance, prayers: setup.prayers, items: setup.items, twoH: twoHanded(ctx, setup.items?.Weapon), area: AR.id, areaCat: AR.cat, enemyStyle };
  const meets = (b) => !b.condition || condOk(b.condition, fc);
  const gear = [...gearBonuses(ctx, ids), ...beltBonuses(ctx, setup.belt)].filter(meets);
  // your upgrades and ranks with a condition this fight meets (rank 4's weaker enemies: they go on the enemy's side below)
  const condB = (ctx.baseB.skipped || []).filter((b) => FIGHT_COND.has(short(b.condition?.Type || "")) && meets(b));
  const kit = areaKit(ctx, AR.id);
  const bonuses = [...ctx.baseB, ...condB, ...gear, ...extra, ...(kit?.you || [])];
  const spec = { component: "Player", style, stance: setup.stance, element, damageType: short(wc.DamageType || "Normal"), levels: Object.fromEntries(COMBAT.map((k) => [k, L[k] || 1])), stats, powerRatings: power, protectionRatings: protection, areaDarkness: darkness || 0, bonuses };
  const ch = CM.buildCharacter(ctx.O, spec);
  // your gear and prayers can also weaken the enemy (Penance: -20 enemy armour, Sand Toss Gloves, Black Opal bolts / amulet):
  // those bonuses target Component Enemy and go on the enemy's side, as the game (and CM.fightEstimate) does
  const foe = [...gear, ...prayerBonuses(ctx, setup.prayers), ...condB].filter((b) => b.ctx?.Component?.Component === "Enemy").concat(kit?.foe || []);
  const foeKey = foe.map((b) => b.source + ":" + b.type + "." + b.name + "=" + b.value).sort().join(",");
  const out = { ch, spec, key, bonuses, foe, foeKey, element, style, food: foodPer(ctx, bonuses), prayerCost: (setup.prayers || []).reduce((a, id) => a + (ctx.prayer.get(id)?.Cost?.Quantity || 0), 0) };
  if (ctx.memo.size > 60000) ctx.memo.clear();
  ctx.memo.set(key, out);
  return out;
}
function beltBonuses(ctx, belt) { // potions, charms and lures on your combat toolbelt (the fight you're in)
  if (!belt?.length) return [];
  return belt.flatMap((id) => { const cp = ctx.item.get(id)?.Capabilities; return keepB(ctx, CM.flattenBonuses((cp?.["MelvorBase:Toolbelt"] || cp?.["MelvorBase:Food"])?.Bonuses, "belt " + id)); });
}
function prayerBonuses(ctx, prayers) {
  if (!prayers?.length) return [];
  const k = prayers.slice().sort().join("+");
  ctx.prayB = ctx.prayB || new Map();
  if (!ctx.prayB.has(k)) ctx.prayB.set(k, CM.collectCombatBonuses(ctx.O, {}, { prayers }));
  return ctx.prayB.get(k);
}
function enemyChar(ctx, enemy, stance, pl) {
  const key = enemy.Id + "|" + stance + "|" + pl.style + "|" + pl.element + "|" + (pl.foeKey || "");
  const known = ctx.enemyC.get(key); if (known) return known;
  if (!ctx.enemyC.has(key)) ctx.enemyC.set(key, CM.buildCharacter(ctx.O, CM.enemySpec(ctx.O, enemy, stance, [...ctx.baseB, ...extraBonuses(ctx, { prayers: [], stance: null, playerStyle: pl.style, enemyStyle: CM.enemyStyleOf(ctx.O, enemy, stance), playerElement: pl.element, enemyElement: short(enemy.Element || "Neutral") }), ...(pl.foe || [])])));
  return ctx.enemyC.get(key);
}
// kill model: exact for small fights, a renewal estimate (mean hits + overkill) for huge HP pools
function kills(att, def, perHit) {
  const span = att.maxHit - att.minHit + 1;
  if (def.maxHp * span <= 6e5) return CM.killModel(att, def, perHit);
  const ts = CM.targetStats(att, def), p = ts.immune ? 0 : ts.hitChance;
  const dist = CM.hitDamageDistribution(att, def, ts, { armourBroken: true });
  let m = 0, m2 = 0; for (const [k, pr] of dist) { m += k * pr; m2 += k * k * pr; }
  const hits = m > 0 ? def.maxHp / m + m2 / (2 * m * m) : Infinity, attacks = p > 0 ? hits / p : Infinity;
  const g = perHit ? perHit(m) * hits : 0;
  // variance of attacks to kill (renewal CLT): hits ~ H sigma^2 / m^3, plus the geometric misses
  const hv = m > 0 ? (def.maxHp * Math.max(0, m2 - m * m)) / (m * m * m) : 0;
  const attacksVar = p > 0 ? hv / (p * p) + (hits * (1 - p)) / (p * p) : 0;
  return { hitChance: p, minHit: att.minHit, maxHit: att.maxHit, attacksPerKill: attacks, attacksVar, hitsPerKill: hits, perHitSumPerKill: g, msPerKill: attacks * att.interval };
}
// search = true: while hunting for gear / enemies, fights with specials use the exact model times a
// per-enemy correction measured by one simulation (same style, levels within 10); everything shown is simulated in full
function evalFight(ctx, L, setup, enemy, area = 0, search = false) {
  const AR = areaArg(area), darkness = AR.dark;
  const stances = (enemy.Stances || []).length ? enemy.Stances : [{ Stance: "Stab", Weight: 1 }];
  const wsum = stances.reduce((a, s) => a + (s.Weight || 1), 0);
  let ms = 0, hitChance = 0, taken = 0, enemyHit = 0, worst = 0, attacks = 0, pl = null, en = null, eSw = 0;
  const xpKill = {};
  for (const s of stances) {
    const w = (s.Weight || 1) / wsum, st = short(s.Stance);
    pl = playerChar(ctx, L, setup, enemy, st, area);
    en = enemyChar(ctx, enemy, st, pl);
    const xm = pl.xm || (pl.xm = CM.xpModsFromBonuses(pl.bonuses)), pm = xm.Prayer || {};
    const reward = pl.prayerCost > 0 ? (hd) => CM.modifyXp(CM.prayerXpPerHit(hd, pl.prayerCost), pm.flat, pm.pct) : null;
    if (reward) reward.key = pl.prayerCost + "/" + pm.flat + "/" + pm.pct; // what it depends on: killModel remembers its answer by it
    const k = kills(pl.ch, en, reward);
    pl.inc = pl.inc || new Map(); let inc = pl.inc.get(en); if (!inc) pl.inc.set(en, (inc = CM.incomingDamage(en, pl.ch)));
    ms += w * k.msPerKill; hitChance += w * k.hitChance; attacks += w * k.attacksPerKill;
    const enemyAttacks = CM.swingsPerKill(k.attacksPerKill, k.attacksVar, pl.ch.interval, en.interval);
    taken += w * enemyAttacks * inc.damagePerAttack; enemyHit += w * inc.hitChance; eSw += w * enemyAttacks;
    worst = Math.max(worst, inc.maxFinalHit || 0);
    const stance = ctx.stance.get(pl.ch.stance);
    for (const [sk, v] of Object.entries(CM.stanceXpPerDamage(stance, xm))) xpKill[sk] = (xpKill[sk] || 0) + w * (v * en.maxHp + CM.killXpBase(v, en.baseArmour, en.maxWard));
    if (pl.prayerCost > 0) xpKill.Prayer = (xpKill.Prayer || 0) + w * k.perHitSumPerKill;
  }
  const spawn = pl.spawn ?? (pl.spawn = CM.spawnInterval(CM.sumBonus(pl.bonuses, "CombatAction", "FlatSpawnInterval", { Component: "Action" }), CM.sumBonus(pl.bonuses, "CombatAction", "PercentSpawnInterval", { Component: "Action" })));
  let killsHr = isFinite(ms) ? 3600e3 / (ms + spawn) : 0;
  const maxHp = pl.ch.maxHp;
  let dmgHr = taken * killsHr, attacksHr = (killsHr * attacks) || 0, enemyAttacksHr = eSw * killsHr, sim = null, deaths = 0;
  // every hit of an attack (CharacterComponent.PerformAttack): what ammo is paid by, see paysHr
  let shotsHr = attacksHr;
  // special attacks, passives, damage over time, stuns...: play the fight out with the simulator
  // A search reuses a simulated fight as a correction only between setups with the same special attacks and effects
  // (weapon, gear, prayers), and never for a fight where neither side has any.
  const ps = playerSpecials(ctx, setup), kit = areaKit(ctx, AR.id), special = kit?.n > 0 || SIM.hasSpecials(ctx.O, enemy, ps.attacks, ps.trig);
  const simKey = special ? [enemy.Id, pl.style, COMBAT.map((k) => Math.floor((L[k] || 1) / 10)).join(","), Math.max(0, Math.min(20, pl.ch.darkness || 0)), AR.cat, ps.sig, setup.onTask ? "task" : "", kit?.n > 0 ? AR.id : ""].join("|") : null;
  ctx.simF = ctx.simF || new Map();
  const fac = search && special ? ctx.simF.get(simKey) : null;
  const S = fac || !special ? null : simFight(ctx, L, setup, enemy, area, stances, spawn, pl);
  if (fac) {
    killsHr *= fac.k; dmgHr = dmgHr * fac.d + fac.dAdd * killsHr; attacksHr *= fac.k; shotsHr = attacksHr * fac.s; worst = Math.max(worst, Math.round(worst * fac.w));
    for (const k of Object.keys(xpKill)) xpKill[k] *= fac.x; deaths = fac.deaths;
    sim = { estimated: true };
  }
  if (S) {
    const an = { k: killsHr, d: dmgHr, w: worst, x: { ...xpKill }, a: attacks };
    killsHr = isFinite(S.msPerKill) ? 3600e3 / S.msPerKill : 0;
    const P0 = S.plain, k0Hr = P0 && isFinite(P0.msPerKill) ? 3600e3 / P0.msPerKill : 0, usable = k0Hr > 0 && killsHr > 0 && an.k > 0;
    const simK = killsHr, same = (v, v0, exact) => (usable && v0 > 0 ? exact * v / v0 : v);
    if (usable) killsHr = an.k * killsHr / k0Hr;
    const stance = ctx.stance.get(pl.ch.stance), xm = pl.xm;
    for (const k of Object.keys(xpKill)) delete xpKill[k];
    for (const [sk, v] of Object.entries(CM.stanceXpPerDamage(stance, xm))) xpKill[sk] = v * S.playerDamagePerKill + CM.killXpBase(v, en.baseArmour, en.maxWard);
    if (pl.prayerCost > 0) xpKill.Prayer = S.prayerXpPerKill;
    hitChance = S.playerHitChance; enemyHit = S.enemyHitChance;
    const hurtHr = (s, k) => (s.takenPerKill - s.healedPerKill) * k;
    dmgHr = Math.max(0, usable ? an.d + hurtHr(S, simK) - hurtHr(P0, k0Hr) : hurtHr(S, killsHr));
    const perKill = same(S.playerAttacksPerKill, P0?.playerAttacksPerKill, an.a);
    attacksHr = perKill * killsHr; shotsHr = attacksHr * (S.playerAttacksPerKill > 0 ? S.playerShotsPerKill / S.playerAttacksPerKill : 1); enemyAttacksHr = S.enemyAttacksPerKill * killsHr;
    worst = Math.max(worst, S.worstHit); deaths = S.deathsPerKill * killsHr;
    sim = { stunnedShare: S.stunnedShare, takenBy: S.takenBy, specialDamage: S.specialDamage, effectsOnYou: S.effectsOnYou, enemyHealedPerKill: S.enemyHealedPerKill, worstBy: S.worstBy, deathsHr: deaths, simHours: S.hours };
    const k0 = Object.keys(an.x).find((k) => an.x[k] > 0);
    {
      if (!ctx.simF.has(simKey) && killsHr > 0) ctx.simF.set(simKey, { s: attacksHr > 0 ? shotsHr / attacksHr : 1, k: an.k > 0 ? killsHr / an.k : 1, d: an.d > 0 ? Math.min(5, dmgHr / an.d) : 1, dAdd: an.d > 0 ? 0 : dmgHr / Math.max(killsHr, 1e-9), w: an.w > 0 ? worst / an.w : 1, x: k0 && an.x[k0] > 0 ? xpKill[k0] / an.x[k0] : 1, deaths });
    }
  }
  const xpHr = Object.fromEntries(Object.entries(xpKill).map(([k, v]) => [k, v * killsHr]));
  const foodHr = pl.food && dmgHr > 0 ? (dmgHr / pl.food.heal) * (1 - pl.food.keep) : 0;
  const gp = gpOf(ctx, setup, { killsHr, dmgHr, attacksHr, shotsHr, foodHr }, enemy, pl.bonuses);
  // hours to catch and cook what an hour of this fight eats: your food at your own pace (supply.js makingHours), a fair guess when that isn't known
  const cook = ctx.making?.["MelvorBase:" + short(ctx.St.food?.item || "")], eatK = cook > 0 && pl.food ? foodHr * cook : (FOOD_HR * dmgHr) / (FOOD_BARS * maxHp);
  return {
    eatK, gp, makeHr: ctx.countMaking ? paysHr(setup, { attacksHr, shotsHr }) * usePerAttack(ctx, setup).reduce((a, u) => a + u.qty * (ctx.making[u.id] || 0), 0) * ctx.countMaking : 0,
    enemy: enemy.Id, killsHr, xpHr, hitChance, maxHit: pl.ch.maxHit, minHit: pl.ch.minHit, interval: pl.ch.interval, accuracy: pl.ch.accuracy,
    enemyHitChance: enemyHit, worstHit: worst, maxHp, dmgHr, foodHr, attacksHr, shotsHr, enemyAttacksHr, enemyMaxHp: en.maxHp, sim,
    safe: worst <= Math.round(ctx.eatShare * maxHp) && deaths === 0, foodLight: dmgHr <= FOOD_BARS * maxHp,
    styleXpHr: STYLE_SKILLS[pl.style].reduce((a, s) => a + (xpHr[s] || 0), 0),
  };
}
// the simulator for fights with anything beyond plain hits (memoised per setup + enemy)
function playerSpecials(ctx, setup) {
  const memo = (ctx.psC = ctx.psC || new Map()), mk = (setup.spell || "") + "|" + wornOf(setup).raw + "|" + (setup.prayers || []).join(",") + "|" + (setup.belt || []).join(",");
  let out = memo.get(mk);
  if (!out) { if (memo.size > 50000) memo.clear(); memo.set(mk, out = findSpecials(ctx, setup)); }
  return out;
}
function findSpecials(ctx, setup) {
  const w = weaponOf(ctx, setup);
  // a spell with its own attack replaces yours; any other spell leaves the weapon's special attacks in
  // (PlayerComponent.GetAvailableAttacks)
  const own = setup.spell ? ctx.spell.get(setup.spell)?.AttackOverride : null;
  const attacks = own ? [{ Attack: own, Chance: 1 }] : w.Capabilities?.["MelvorBase:Equipment"]?.Attacks || [];
  const objs = [], from = [], style = styleOfWeapon(ctx, w);
  // some effects only work in one combat style (the Belra rings, Stinger Arrows); one with a condition we can't check is left out
  const add = (id, list) => { const b = (list || []).filter((x) => !x.Condition || (short(x.Condition.Type) === "CharacterUsingCombatStyle" && short(x.Condition.Data?.Component?.Component || "Player") === "Player" && short(x.Condition.Data?.Style) === style)); if (b.length) { objs.push(b); from.push(id); } };
  for (const id of setupItems(setup)) add(id, ctx.item.get(id)?.Capabilities?.["MelvorBase:Equipment"]?.Bonuses?.CombatEffect);
  for (const id of [...ctx.belt, ...(setup.belt || [])]) add(id, ctx.item.get(id)?.Capabilities?.["MelvorBase:Toolbelt"]?.Bonuses?.CombatEffect);
  for (const id of setup.prayers || []) add(id, ctx.prayer.get(id)?.Bonuses?.CombatEffect);
  // sig: what makes this setup's fights special (its weapon's attacks, the gear and prayers with effects)
  return { attacks, trig: objs.length ? SIM.collectTriggers(objs).Player : [], sig: JSON.stringify(attacks.map((a) => [a.Attack, a.Chance])) + from.sort().join(",") };
}
function simFight(ctx, L, setup, enemy, area, stances, spawn, pl0) {
  const AR = areaArg(area), darkness = AR.dark;
  const ps = playerSpecials(ctx, setup), kit = areaKit(ctx, AR.id);
  if (!(kit?.n > 0) && !SIM.hasSpecials(ctx.O, enemy, ps.attacks, ps.trig)) return null;
  const key = [pl0.key, enemy.Id, setupItems(setup).slice().sort().join(","), setup.stance, setup.spell, (setup.prayers || []).join("+"), darkness, AR.cat, AR.id, ctx.simKills || 0].join("|");
  ctx.simC = ctx.simC || new Map();
  if (ctx.simC.has(key)) return ctx.simC.get(key);
  const t0 = Date.now();
  const enemyB = (st, pl) => [...ctx.baseB, ...extraBonuses(ctx, { prayers: [], stance: null, playerStyle: pl.style, enemyStyle: CM.enemyStyleOf(ctx.O, enemy, st), playerElement: pl.element, enemyElement: short(enemy.Element || "Neutral") })];
  const build = (side, st, extra) => {
    const pl = playerChar(ctx, L, setup, enemy, st, area);
    if (side === "Player") return extra.length ? CM.buildCharacter(ctx.O, { ...pl.spec, bonuses: [...pl.bonuses, ...extra] }) : pl.ch;
    return CM.buildCharacter(ctx.O, CM.enemySpec(ctx.O, enemy, st, [...enemyB(st, pl), ...(pl.foe || []), ...extra]));
  };
  const xm = CM.xpModsFromBonuses(pl0.bonuses), pm = xm.Prayer || {};
  const play = (playerAttacks, playerTrig, place) => SIM.simulate(ctx.O, {
    build, enemy, areaTrig: place, stances: stances.map((s) => [short(s.Stance), s.Weight || 1]), playerAttacks, playerTrig,
    spawnMs: spawn, eatShare: ctx.eatShare, foodHeal: pl0.food?.heal || ctx.St.food?.baseHealing || Math.max(1, Math.round(pl0.ch.maxHp / 10)),
    perHit: pl0.prayerCost > 0 ? (hd) => CM.modifyXp(CM.prayerXpPerHit(hd, pl0.prayerCost), pm.flat, pm.pct) : null,
    kills: ctx.simKills || 200, maxAttacks: ctx.simKills ? 10 * ctx.simKills : 2000, seed: 1234567,
  });
  const r = play(ps.attacks, ps.trig, kit?.trig || null);
  // a plain enemy has an exact answer: play the same fight, with the same luck, without your gear's effects (and the place's) too. What the
  // effects change is the difference between the two; the dice cancel out (evalFight puts it on top of the exact numbers)
  if (!SIM.hasSpecials(ctx.O, enemy, [], [])) r.plain = play([], []);
  ctx.simMs = (ctx.simMs || 0) + (Date.now() - t0); ctx.simN = (ctx.simN || 0) + 1;
  if (ctx.simC.size > 20000) ctx.simC.clear();
  ctx.simC.set(key, r);
  return r;
}
// expected loot per kill straight from the enemy's drop tables (Drops.FixedCurrencies / FixedItems / ItemTables),
// with CombatLoot doubling chances (each doubles a drop: x(1 + chance)); items at their sell price
function lootPerKill(ctx, enemy, bonuses) {
  const q = { Component: "Loot" };
  const dItem = CM.sumBonus(bonuses, "CombatLoot", "ItemDoublingChance", q), dGold = CM.sumBonus(bonuses, "CombatLoot", "CurrencyDoublingChance", q), dBury = CM.sumBonus(bonuses, "CombatLoot", "BuriableDoublingChance", q);
  const key = enemy.Id + "|" + dItem + "|" + dGold + "|" + dBury;
  ctx.lootC = ctx.lootC || new Map();
  if (ctx.lootC.has(key)) return ctx.lootC.get(key);
  const D = enemy.Drops || {}, items = {};
  const gold = (D.FixedCurrencies || []).filter((c) => short(c.Currency) === "GoldPieces").reduce((a, c) => a + (c.MinQuantity + c.MaxQuantity) / 2, 0) * (1 + Math.min(1, dGold));
  const add = (id, n) => { const it = ctx.item.get(short(id)); const bury = it?.Capabilities?.["MelvorBase:Bury"] ? dBury : 0; items[id] = (items[id] || 0) + n * (1 + Math.min(1, dItem + bury)); };
  for (const x of D.FixedItems || []) add(x.Item, (x.MinQuantity + x.MaxQuantity) / 2);
  for (const t of D.ItemTables || []) {
    const w = (t.Table || []).reduce((a, x) => a + (x.Weight || 1), 0) || 1;
    for (const x of t.Table || []) add(x.Item, (t.Chance ?? 1) * ((x.Weight || 1) / w) * (x.MinQuantity + x.MaxQuantity) / 2);
  }
  const itemGp = Object.entries(items).reduce((a, [id, n]) => a + n * price(ctx.O, id), 0);
  const out = { gold, itemGp, gp: gold + itemGp, items };
  ctx.lootC.set(key, out);
  return out;
}
function gpOf(ctx, setup, f, enemy, bonuses) {
  const loot = lootPerKill(ctx, enemy, bonuses);
  const food = ctx.St.food, foodHr = f.foodHr ?? (food?.baseHealing ? f.dmgHr / food.baseHealing : 0);
  const foodCost = food?.item ? foodHr * price(ctx.O, "MelvorBase:" + short(food.item)) : 0;
  const useCost = usePerAttack(ctx, setup).reduce((a, u) => a + u.qty * price(ctx.O, u.id), 0) * paysHr(setup, f);
  return { gpHr: loot.gp * f.killsHr - foodCost - useCost, lootHr: loot.gp * f.killsHr, goldHr: loot.gold * f.killsHr, foodCostHr: foodCost, useCostHr: useCost };
}
// an hour of a fight with the time to catch and cook what it eats
// is fight g better than f? Safe comes first, then kills an hour with supplies and food counted as time
const beatsFight = (g, f) => { const k = (x) => x.killsHr / ((x.makeHr || 0) + foodK(x)); return !!g.safe !== !!f.safe ? !!g.safe : k(g) > k(f) * 1.001; };
const foodK = (f) => 1 + (f.eatK ?? FOOD_HR * f.dmgHr / (FOOD_BARS * f.maxHp));
function score(f, skill) {
  const xp = skill === "any" ? f.styleXpHr : f.xpHr[skill] || 0;
  // routes also count the time to make the runes or arrows (f.makeHr: hours of making per hour of fighting)
  return (xp / (1 + (f.makeHr || 0) + foodK(f) - 1)) * (f.safe ? 1 : 0.05); // catching and cooking the food is time too: a steady cost, not a wall
}

// ---- choosing gear ----
function stanceFor(ctx, weaponId, skill, style) {
  const w = ctx.item.get(weaponId || "DefaultWeapon");
  const t = short(w?.Capabilities?.["MelvorBase:Weapon"]?.Type || "Melee");
  const opts = (ctx.A.weaponTypes[t] || ["Stab"]).map((id) => ctx.A.stances.find((s) => s.id === id)).filter(Boolean);
  if (skill === "any") return opts.find((s) => (s.xpPerDamage.Defence || 0) === 0)?.id || opts[0].id;
  return opts.slice().sort((a, b) => (b.xpPerDamage[skill] || 0) - (a.xpPerDamage[skill] || 0))[0].id;
}
const twoHanded = (ctx, id) => (ctx.gear.get(id)?.alsoOccupies || []).includes("Offhand");
// thrown weapons (javelins, boomerangs, throwing hammers) are their own ammo: the game takes one off the weapon itself
// (EquipmentComponent.ConsumeAmmo), and nothing else goes in the ammo slot
const selfAmmo = (ctx, id) => { const g = ctx.gear.get(id); return !!g?.requiredAmmo && g.ammoType === g.requiredAmmo; };
const ammoFits = (ctx, weaponId, ammoId) => { const need = ctx.gear.get(weaponId)?.requiredAmmo; return need && !selfAmmo(ctx, weaponId) ? ctx.gear.get(ammoId)?.ammoType === need : !ammoId; };
// best spell you can cast at Magic level L (by max hit; the element bonus is applied in the fight model)
function spellsFor(ctx, L) {
  return ctx.A.spells.filter((s) => s.book === "StandardSpells" && (s.level || 1) <= (L.Magic || 1)).sort((a, b) => b.maxHit - a.maxHit);
}
// the spells worth a look once making their runes counts: per element, only those no other spell beats on both max hit and runes
function spellsWorth(ctx, L) {
  const all = spellsFor(ctx, L), cost = (s) => (ctx.spell.get(s.id)?.RuneCosts || []).reduce((a, r) => a + r.Quantity * (ctx.making[r.Item] || 0), 0);
  const el = (s) => short(ctx.spell.get(s.id)?.Element || "");
  return all.filter((a) => !all.some((b) => b !== a && el(b) === el(a) && b.maxHit >= a.maxHit && cost(b) <= cost(a) && (b.maxHit > a.maxHit || cost(b) < cost(a))));
}
// a wand or staff only casts spells of its own element (MagicSpellsComponent.SelectSpell, PlayerComponent.UpdateAvailableElements)
function canCast(ctx, weapon, spell) {
  return !spell || (ctx.item.get(weapon)?.Capabilities?.["MelvorBase:Weapon"]?.Elements || []).includes(ctx.spell.get(spell)?.Element);
}
// coordinate ascent over slots, then the weapon; objective = XP/hr of `skill` on `enemy` (safe, food-light)
function bestSetup(ctx, L, style, skill, enemyRef, pool, seed, types = null) { // types: only weapons of these kinds
  const cand = slotCandidates(ctx, style, L, pool);
  const e = enemyRef.e, dark = enemyRef.area || 0;
  const weapons = (cand.Weapon || []).filter((x) => !types || types.includes(x.g.weaponType)).map((x) => x.id);
  if (!weapons.length) return null;
  const known = style === "Magic" ? (ctx.countMaking ? spellsWorth(ctx, L) : spellsFor(ctx, L)).map((s) => s.id) : null;
  const spellsOf = (w) => (known ? known.filter((s) => canCast(ctx, w, s)).slice(0, ctx.countMaking ? undefined : 4) : [null]);
  const ev = (setup) => score(evalFight(ctx, L, setup, e, dark, true), skill);
  const fix = (setup) => {
    const w = setup.items.Weapon;
    if (twoHanded(ctx, w)) setup.items.Offhand = null;
    if ((ctx.gear.get(w)?.alsoOccupies || []).includes("Ammo")) setup.items.Ammo = null;
    else if (!ammoFits(ctx, w, setup.items.Ammo)) setup.items.Ammo = (cand.Ammo || []).map((x) => x.id).find((a) => ammoFits(ctx, w, a)) || null;
    setup.stance = stanceFor(ctx, w, skill, style);
    return setup;
  };
  // start from the seed (or your current gear where it fits this style)
  const start = { items: {} };
  for (const s of SLOTS) { const cur = seed?.items?.[s] ?? ctx.equipped[s]; if (cur && cand[s]?.some((x) => x.id === cur)) start.items[s] = cur; }
  if (!start.items.Weapon) start.items.Weapon = weapons[0];
  for (const sl of ["Helmet", "Torso", "Legs", "Gloves", "Boots", "Offhand"]) {
    if (start.items[sl] || !cand[sl]?.length) continue;
    start.items[sl] = cand[sl].slice().sort((a, b) => protOf(ctx, b.id, style) - protOf(ctx, a.id, style))[0].id;
  }
  // the same without armour: a set made for another style can hold this one at no accuracy at all (melee armour on a mage),
  // and then taking off any one piece changes nothing, so the slot-by-slot tuning below would never leave it
  const bare = { ...start.items };
  for (const sl of ["Helmet", "Torso", "Legs", "Gloves", "Boots", "Offhand"]) bare[sl] = null;
  // weapon first (with the rest as is, or bare when that does better), keep the best 3, then tune every other slot around each
  const wScores = [];
  for (const w of weapons) for (const sp of spellsOf(w)) {
    let top = null;
    for (const items of [start.items, bare]) {
      const s = fix({ items: { ...items, Weapon: w }, prayers: [], spell: sp });
      if (!ammoFits(ctx, w, s.items.Ammo)) continue;
      const v = ev(s); if (!top || v > top[0]) top = [v, s];
    }
    if (top) wScores.push(top);
  }
  wScores.sort((a, b) => b[0] - a[0]);
  let best = null, bestV = -1;
  for (const [, s0] of wScores.slice(0, 3)) {
    let s = s0, v = ev(s);
    for (let pass = 0; pass < 2; pass++) {
      let changed = false;
      for (const slot of SLOTS) {
        if (slot === "Weapon") continue;
        if (slot === "Offhand" && twoHanded(ctx, s.items.Weapon)) continue;
        if (slot === "Ammo" && (!ctx.gear.get(s.items.Weapon)?.requiredAmmo || selfAmmo(ctx, s.items.Weapon))) continue;
        for (const x of [null, ...(cand[slot] || []).map((y) => y.id)]) {
          if (x === s.items[slot] || (slot === "Ammo" && (!x || !ammoFits(ctx, s.items.Weapon, x)))) continue;
          const t = { ...s, items: { ...s.items, [slot]: x } };
          const tv = ev(t);
          if (tv > v * 1.0005) { s = t; v = tv; changed = true; }
        }
      }
      if (!changed) break;
    }
    if (v > bestV) { best = s; bestV = v; }
  }
  return best;
}
// how much light a piece gives, and whether it burns up a little each time you're hit (the lit lanterns: one per hit)
function lightOf(ctx, id) { const m = (ctx._light = ctx._light || new Map()); if (!m.has(id)) m.set(id, (ctx.item.get(id)?.Capabilities?.["MelvorBase:Equipment"]?.Bonuses?.Component || []).reduce((a, b) => a + (b.Stat?.Name === "FlatLight" ? b.Value : 0), 0)); return m.get(id); }
const burnsUp = (ctx, id) => !!id && (ctx.item.get(id)?.Capabilities?.["MelvorBase:Equipment"]?.ConsumesOn || []).some((x) => short(x.Type) === "CharacterDefended" && x.Data?.WasHit);
// best place + gear to train `skill` (or "any" = all style XP) at levels L
function bestTraining(ctx, L, style, skill, pool, seed) {
  // the seed (last step's fight) picks the starting enemy and gear, so it is part of the key too
  const su = seed?.setup, seedKey = seed ? [seed.enemy, su ? Object.entries(su.items || {}).filter(([, v]) => v).map(([k, v]) => k + ":" + (v.id || v)).sort().join(",") : "", su?.stance, su?.spell?.id || su?.spell || ""].join("/") : "";
  const key = ["T", ctx.craftKey || "", ctx.countMaking || "", style, skill, pool, COMBAT.map((k) => L[k]).join(","), L.Slayer, seedKey].join("|");
  ctx._bt = ctx._bt || new Map();
  if (ctx._bt.has(key)) return ctx._bt.get(key);
  const enemies = enemyPool(ctx, L);
  if (!enemies.length) return null;
  let ref = (seed?.enemy && enemies.find((x) => x.e.Id === seed.enemy)) || enemies.find((x) => x.e.Id === ctx.St.area?.enemy) || enemies[0];
  let setup = bestSetup(ctx, L, style, skill, ref, pool, seed?.setup);
  if (!setup) { ctx._bt.set(key, null); return null; }
  const sweep = (su) => enemies.map((x) => ({ x, f: evalFight(ctx, L, su, x.e, x.area, true) })).sort((a, b) => score(b.f, skill) - score(a.f, skill));
  let ranked = sweep(setup);
  let best = { setup, x: ranked[0].x, f: ranked[0].f };
  for (const r of ranked.slice(0, 2)) {
    const su = bestSetup(ctx, L, style, skill, r.x, pool, setup);
    const f = evalFight(ctx, L, su, r.x.e, r.x.area, true);
    if (score(f, skill) > score(best.f, skill)) best = { setup: su, x: r.x, f };
  }
  // with the final gear, one more look at the top few enemies, played out in full
  best.f = evalFight(ctx, L, best.setup, best.x.e, best.x.area);
  for (const r of sweep(best.setup).slice(0, 3)) { const f = evalFight(ctx, L, best.setup, r.x.e, r.x.area); if (score(f, skill) > score(best.f, skill)) best = { setup: best.setup, x: r.x, f }; }
  const out = { style, skill, setup: best.setup, enemy: best.x.e.Id, area: best.x.area.id, f: best.f };
  ctx._bt.set(key, out);
  return out;
}

// ---- presentation helpers ----
const nameOf = (ctx, id) => (id ? ctx.gear.get(id)?.name || ctx.item.get(id)?.DisplayName?.Singular || nice(id) : null);
const enemyName = (ctx, id) => ctx.A.enemies[id]?.name || nice(id);
const areaName = (ctx, id) => ctx.A.areas.find((a) => a.id === id)?.name || nice(id);
function fightOut(ctx, f) {
  if (!f) return null;
  const food = ctx.St.food;
  const heal = food?.baseHealing || null;
  return {
    killsHr: f.killsHr, xpHr: f.xpHr, hitChance: f.hitChance, maxHit: f.maxHit, minHit: f.minHit, interval: f.interval,
    enemyHitChance: f.enemyHitChance, worstHit: f.worstHit, maxHp: f.maxHp, dmgHr: f.dmgHr, safe: f.safe, foodLight: f.foodLight,
    foodHr: heal ? f.foodHr ?? f.dmgHr / heal : null, attacksHr: f.attacksHr, shotsHr: f.shotsHr, enemy: f.enemy, gp: f.gp || null, enemyAttacksHr: f.enemyAttacksHr,
    sim: f.sim ? { estimated: !!f.sim.estimated, stunnedShare: f.sim.stunnedShare || 0, takenBy: f.sim.takenBy || null, enemyHealedPerKill: f.sim.enemyHealedPerKill || 0, effectsOnYou: f.sim.effectsOnYou || null, worstBy: f.sim.worstBy || null } : null,
  };
}
function setupOut(ctx, setup) {
  if (!setup) return null;
  const items = {};
  for (const s of SLOTS) if (setup.items[s]) items[s] = { id: setup.items[s], name: nameOf(ctx, setup.items[s]), owned: (ctx.owned[setup.items[s]] || 0) > 0, have: ctx.owned[setup.items[s]] || 0, how: (ctx.owned[setup.items[s]] || 0) > 0 ? [] : howToGet(ctx, setup.items[s]).filter((h) => h.ok && h.kind !== "drop").slice(0, 2) };
  const sp = setup.spell ? ctx.spell.get(setup.spell) : null;
  return { items, stance: setup.stance, spell: sp ? { id: sp.Id, name: sp.DisplayName, runes: (sp.RuneCosts || []).map((r) => ({ id: short(r.Item), name: nameOfId("Item", r.Item), qty: Math.round((usePerAttack(ctx, setup).find((u) => short(u.id) === short(r.Item))?.qty ?? r.Quantity) * 100) / 100, have: ctx.bank[r.Item] || 0 })) } : null };
}
function changesFrom(ctx, from, to, style) {
  const out = [];
  for (const s of SLOTS) {
    if (s === "Ammo" && style !== "Ranged") continue;
    const a = from?.items?.[s] || null, b = to?.items?.[s] || null;
    if (a === b) continue;
    if (!b && s === "Ammo" && selfAmmo(ctx, to?.items?.Weapon)) continue; // the thrown weapon takes the ammo slot
    const held = !b && s === "Offhand" && twoHanded(ctx, to?.items?.Weapon);
    if (held && !a) continue;
    out.push({ slot: s, held, from: a ? { id: a, name: nameOf(ctx, a) } : null, to: b ? { id: b, name: nameOf(ctx, b), how: howToGet(ctx, b).filter((h) => h.ok || h.kind === "drop").slice(0, 2) } : null });
  }
  return out;
}

// ---- routes ----
// next level (above `from`, at most `cap`) where something new opens for `skill`: a gear piece or an area
function breakpoints(ctx, style, skill) {
  const set = new Set();
  for (const g of ctx.gear.values()) {
    const need = g.levelReqs?.[skill]; if (!need) continue;
    const slot = g.slots?.[0]; if (!slot) continue;
    if (!obtainable(ctx, g.id, "plan")) continue;
    if (g.slots.includes("Weapon") && styleOfWeapon(ctx, ctx.item.get(g.id)) !== style && skill !== "Defence") continue;
    set.add(need);
  }
  return [...set].sort((a, b) => a - b);
}
function stepTarget(bps, from) {
  const nextBp = bps.find((b) => b > from);
  const ten = Math.min(99, Math.ceil((from + 1) / 10) * 10 === from ? from + 10 : Math.ceil((from + 1) / 10) * 10);
  return Math.min(99, nextBp ? Math.min(nextBp, ten) : ten);
}
function quickRate(ctx, L, style, seed) {
  const key = ["Q", ctx.craftKey || "", ctx.countMaking || "", style, COMBAT.map((k) => L[k]).join(","), seed.enemy].join("|");
  ctx._q = ctx._q || new Map();
  if (ctx._q.has(key)) return ctx._q.get(key);
  const cand = slotCandidates(ctx, style, L, "plan");
  const enemies = enemyPool(ctx, L);
  let best = 0;
  for (const w of (cand.Weapon || []).map((x) => x.id)) {
    const su = { ...seed.setup, items: { ...seed.setup.items, Weapon: w }, stance: stanceFor(ctx, w, "any", style) };
    if (!canCast(ctx, w, su.spell)) { su.spell = spellsFor(ctx, L).find((s) => canCast(ctx, w, s.id))?.id; if (!su.spell) continue; }
    if (twoHanded(ctx, w)) su.items.Offhand = null;
    if (selfAmmo(ctx, w)) su.items.Ammo = null;
    else if (ctx.gear.get(w)?.requiredAmmo && !ammoFits(ctx, w, su.items.Ammo)) { su.items.Ammo = (cand.Ammo || []).map((x) => x.id).find((a) => ammoFits(ctx, w, a)) || null; if (!su.items.Ammo) continue; }
    // better armour that opens at these levels
    for (const sl of ["Helmet", "Torso", "Legs", "Gloves", "Boots"]) { const c2 = cand[sl]; if (c2?.length && !c2.some((x) => x.id === su.items[sl])) su.items[sl] = c2.slice().sort((a, b) => protOf(ctx, b.id, style) - protOf(ctx, a.id, style))[0].id; }
    for (const x of enemies) best = Math.max(best, score(evalFight(ctx, L, su, x.e, x.area, true), "any"));
  }
  ctx._q.set(key, best);
  return best;
}
function hoursFor(skill, L, xpNow, to, rate) { const need = Math.max(0, XP[to] - xpNow); return rate > 0 ? need / rate : Infinity; }

// ---- Mastery Guild tasks along the route ----
// unfinished combat guild tasks you can move by fighting (kills, damage dealt, attacks evaded), read from the save
const GUILD_SKILLS = ["Attack", "Strength", "Defence", "Hitpoints", "Ranged", "Magic", "Prayer", "Slayer"];
function guildSpecs(ctx, c) {
  const { decodeGuild } = require("./guild");
  const O = ctx.O, BP = Object.fromEntries((O.MasteryGuildCategory || []).map((x) => ["MelvorBase:" + x.Id, x.BasePoints]));
  const out = [], skipped = {};
  ctx.guildSkipped = skipped;
  const wears = (ctx.wearTasks = []); // "Equip X" with an X you don't have: the ones fights drop are stops of their own (wearStops)
  for (const [cid, comp] of Object.entries(c)) {
    const sk = short(cid);
    if (!GUILD_SKILLS.includes(sk) || !comp?.MasteryGuild?._raw) continue;
    const state = decodeGuild(comp.MasteryGuild._raw);
    for (const t of O.MasteryGuildTask || []) {
      if (t.Id.replace(/(Pet)?Task\d+$/, "") !== sk || !state[t.Id] || state[t.Id].done || state[t.Id].flag) continue;
      if (short(t.TriggerGoal?.Type || "") === "EquipmentItemEquipped" && !(ctx.owned[short(t.TriggerGoal.Data.Item)] > 0)) wears.push({ id: t.Id, skill: sk, points: BP[t.Category] || 0, item: t.TriggerGoal.Data.Item });
      if (!t.Goal) { const k = "Not a fighting task (equip items, auto-eat, effects, big hits, drops…)"; (skipped[k] = skipped[k] || { tasks: 0, pts: 0 }); skipped[k].tasks++; skipped[k].pts += BP[t.Category] || 0; continue; }
      const D = t.Goal.Data || {}, kind = { CombatKillEnemy: "kills", CombatDamageEnemy: "dmg", CombatEvadeAttacks: "evades" }[short(t.Goal.Type)];
      if (!kind) { const k = "Not a fighting task (equip items, auto-eat, effects, big hits, drops…)"; (skipped[k] = skipped[k] || { tasks: 0, pts: 0 }); skipped[k].tasks++; skipped[k].pts += BP[t.Category] || 0; continue; }
      const g = { id: t.Id, skill: sk, points: BP[t.Category] || 0, kind, have: state[t.Id].progress || 0, need: D.MaxProgress || 1, enemy: D.Enemy ? short(D.Enemy) : null,
        pStyle: D.PlayerCombatStyle ? short(D.PlayerCombatStyle) : null, stance: D.PlayerStance ? short(D.PlayerStance) : null, min: 1, max: 9999, eStyle: null, armour: null, ward: null };
      let skip = false;
      for (const k of D.Conditions || []) {
        const ty = short(k.Type), who = k.Data?.Component?.Component;
        if (ty === "EnemyCombatLevelCondition") { g.min = k.Data.MinCombatLevel ?? 1; g.max = k.Data.MaxCombatLevel ?? 9999; }
        else if (ty === "CharacterUsingCombatStyle" && who === "Enemy") g.eStyle = short(k.Data.Style);
        else if (ty === "CharacterUsingCombatStyle" && who === "Player") g.pStyle = short(k.Data.Style);
        else if (ty === "CharacterUsingStance" && who === "Player") g.stance = short(k.Data.Stance);
        else if (ty === "CharacterHasArmour") g.armour = [k.Data.MinArmour ?? -Infinity, k.Data.MaxArmour ?? Infinity];
        else if (ty === "CharacterHasWard") g.ward = [k.Data.MinWard ?? -Infinity, k.Data.MaxWard ?? Infinity];
        else if (ty === "FightingSlayerTask") skip = "Only counts during a Slayer task";
        else skip = true; // prayer cost, etc.: not something the route does
      }
      if (g.have >= g.need) continue;
      if (skip) { const k = skip === true ? "Needs something the route doesn't do (prayer costs, special conditions)" : skip; (skipped[k] = skipped[k] || { tasks: 0, pts: 0 }); skipped[k].tasks++; skipped[k].pts += g.points; continue; }
      const tgt = g.enemy ? enemyName(ctx, g.enemy) : (g.max >= 9999 ? (g.min <= 1 ? "any " : "level " + g.min + "+ ") : "level " + g.min + "-" + g.max + " ") + (g.eStyle ? g.eStyle + " " : "") + "enemies";
      g.what = { kills: "Kill ", dmg: "Damage ", evades: "Evade attacks from " }[kind] + tgt + (g.pStyle ? " with " + g.pStyle : "") + (g.stance ? " in " + (ctx.stance.get(g.stance)?.DisplayName || g.stance) + " stance" : "");
      out.push(g);
    }
  }
  return out;
}
const eStat = (e, st) => ((e?.Stats?.Stats || []).find((x) => short(x.Stat) === st) || {}).Value || 0;
function guildMatch(ctx, g, style, stance, e) {
  if (g.enemy && g.enemy !== e.Id) return false;
  if (g.pStyle && g.pStyle !== style) return false;
  if (g.stance && stance !== "*" && g.stance !== stance) return false;
  const lv = enemyLevel(ctx.O, e);
  if (lv < g.min || lv > g.max) return false;
  if (g.eStyle && enemyStyle(ctx.O, e) !== g.eStyle) return false;
  if (g.armour && !(eStat(e, "Armour") >= g.armour[0] && eStat(e, "Armour") <= g.armour[1])) return false;
  if (g.ward && !(eStat(e, "MaximumWard") >= g.ward[0] && eStat(e, "MaximumWard") <= g.ward[1])) return false;
  return true;
}
const guildRate = (g, f) => g.kind === "kills" ? f.killsHr || 0 : g.kind === "dmg" ? (f.killsHr || 0) * ((f.enemyMaxHp || 0) + (f.sim?.enemyHealedPerKill || 0)) : (f.enemyAttacksHr || 0) * (1 - (f.enemyHitChance || 0));
// guild points a fight finishes in `h` hours, given progress so far (prog: id -> amount)
function guildGain(ctx, specs, prog, style, stance, e, f, h) {
  let pts = 0, part = 0;
  for (const g of specs) {
    if (prog[g.id] >= g.need || !guildMatch(ctx, g, style, stance, e)) continue;
    const add = guildRate(g, f) * h, before = prog[g.id];
    if (before + add >= g.need) pts += g.points; else part += g.points * add / g.need;
  }
  return { pts, part };
}
// a route step may fight a slightly slower enemy (within GUILD_SLACK of the best XP/hr) when it finishes more guild points
const GUILD_SLACK = 0.9;
function guildPick(ctx, L, style, s, tr, specs, prog, xpNeed) {
  if (!specs.length) return tr;
  const quick = (su, x) => evalFight(ctx, L, su, x.e, x.area, true);
  const w = ctx.item.get(tr.setup.items.Weapon || "DefaultWeapon");
  const wt = short(w?.Capabilities?.["MelvorBase:Weapon"]?.Type || "Melee");
  const stances = (ctx.A.weaponTypes[wt] || [tr.setup.stance]).filter((id) => (ctx.A.stances.find((q) => q.id === id)?.xpPerDamage?.[s] || 0) > 0);
  const enemies = enemyPool(ctx, L);
  const baseX = enemies.find((x) => x.e.Id === tr.enemy);
  if (!baseX) return tr;
  const xpOf = (f) => f.xpHr[s] || 0;
  const baseF = quick(tr.setup, baseX), baseXp = xpOf(baseF);
  if (!(baseXp > 0)) return tr;
  const base = { su: tr.setup, x: baseX, f: baseF, h: xpNeed / baseXp, g: guildGain(ctx, specs, prog, style, tr.setup.stance, baseX.e, baseF, xpNeed / baseXp) };
  let best = base;
  for (const stance of stances) {
    const su = stance === tr.setup.stance ? tr.setup : { ...tr.setup, stance };
    for (const x of enemies) {
      if (x === baseX && su === tr.setup) continue;
      const f = quick(su, x);
      if (!f.safe || score(f, s) < score(baseF, s) * GUILD_SLACK) continue;
      const h = xpNeed / xpOf(f);
      if (!isFinite(h)) continue;
      const g = guildGain(ctx, specs, prog, style, stance, x.e, f, h);
      const v = (c) => c.g.pts + 0.25 * c.g.part;
      if (g.pts > best.g.pts || (g.pts === best.g.pts && v({ g }) > v(best) + 0.5)) best = { su, x, f, h, g };
    }
  }
  if (best === base || best.g.pts <= base.g.pts) return tr;
  const f = evalFight(ctx, L, best.su, best.x.e, best.x.area);
  if (!(xpOf(f) > 0) || !f.safe) return tr;
  return { ...tr, setup: best.su, enemy: best.x.e.Id, area: best.x.area.id, f, guildSwap: { ptsGain: best.g.pts - base.g.pts, from: tr.enemy, fromName: enemyName(ctx, tr.enemy), fromStance: tr.setup.stance, xpLoss: 1 - xpOf(f) / Math.max(1e-9, xpOf(tr.f)) } };
}

// play a fight for h hours against the open tasks: which it finishes and which it moves part of the way (with progress before/after)
function guildApply(ctx, specs, prog, style, stance, e, f, h) {
  const done = [], moved = [];
  for (const g of specs) {
    if (prog[g.id] >= g.need || !e || !guildMatch(ctx, g, style, stance, e)) continue;
    const from = prog[g.id];
    prog[g.id] += guildRate(g, f) * h;
    const row = { id: g.id, skill: g.skill, what: g.what, points: g.points, need: g.need, kind: g.kind, from, to: Math.min(g.need, prog[g.id]) };
    if (prog[g.id] >= g.need) done.push(row); else if ((row.to - from) / g.need >= 0.02) moved.push(row);
  }
  return { done, moved };
}
// merge two lists of part-moved tasks (same task: keep the first "from" and the last "to"), dropping any that were finished
function mergeMoves(a, b, doneList) {
  const fin = new Set(doneList.map((x) => x.id)), m = new Map();
  for (const x of [...a, ...b]) { if (fin.has(x.id)) continue; const y = m.get(x.id); if (y) y.to = x.to; else m.set(x.id, { ...x }); }
  return [...m.values()];
}
// short side trips with the step's gear: guild tasks another enemy or stance finishes in a few minutes
// a single task longer than this at this step waits for a later step (better gear finishes it faster)
const DETOUR_MAX_H = 12, DETOUR_STOPS = 40;
function guildDetours(ctx, L, X, style, setups, specs, prog, natural) {
  const open = specs.filter((g) => prog[g.id] < g.need && !(natural && natural.has(g.id)));
  if (!open.length) return [];
  const bySt = new Map();
  for (const su0 of setups) {
    if (!su0) continue;
    const w = ctx.item.get(su0.items.Weapon || "DefaultWeapon");
    if (su0.items.Weapon && styleOfWeapon(ctx, w) !== style) continue;
    const wt = short(w?.Capabilities?.["MelvorBase:Weapon"]?.Type || "Melee");
    for (const id of ctx.A.weaponTypes[wt] || [su0.stance]) if (ctx.A.stances.some((q) => q.id === id)) { if (!bySt.has(id)) bySt.set(id, []); if (!bySt.get(id).includes(su0)) bySt.get(id).push(su0); }
  }
  const setup = setups.find(Boolean);
  const fights = [];
  for (const x of enemyPool(ctx, L)) {
    const fits = open.filter((g) => guildMatch(ctx, g, style, "*", x.e));
    if (!fits.length) continue;
    for (const [stance, sus] of bySt) {
      if (!fits.some((g) => guildMatch(ctx, g, style, stance, x.e))) continue;
      // the newest gear for the stance, or the older set you still have when the enemy hits too hard for it
      let su = null, f = null;
      for (const su0 of sus) { su = { ...su0, stance }; f = evalFight(ctx, L, su, x.e, x.area, true); if (f.safe && f.killsHr > 0) break; }
      if (!f.safe || !(f.killsHr > 0)) continue; // one that eats a lot counts its food as time (k)
      fights.push({ x, stance, f, su, k: foodK(f) });
    }
  }
  const out = [];
  // the stops train you too: each is priced at the levels the ones before it leave, and a long one in stretches of a few levels
  let lv = { ...L }, at = L; const xp = { ...X }, few = (k) => Math.max(2, Math.ceil((at[k] || 1) * 0.1));
  const grown = () => COMBAT.some((k) => (lv[k] || 1) - (at[k] || 1) >= few(k));
  const train = (f, h) => { lv = { ...lv }; for (const [k, v] of Object.entries(f.xpHr || {})) if (COMBAT.includes(k) && v > 0) { xp[k] = (xp[k] || 0) + v * h; lv[k] = Math.max(lv[k] || 1, Math.min(99, levelOfXp(xp[k]))); } };
  const stretch = (f) => Math.min(...Object.entries(f.xpHr || {}).filter(([k, v]) => COMBAT.includes(k) && v > 0 && (lv[k] || 1) < 99).map(([k, v]) => (XP[Math.min(99, (lv[k] || 1) + few(k))] - (xp[k] || 0)) / v).filter((h) => h > 0), Infinity);
  const reprice = (c) => { const f = evalFight(ctx, lv, c.su, c.x.e, c.x.area, true); if (f.safe && f.killsHr > 0) { c.f = f; c.k = foodK(f); } };
  for (let stops = 0; stops < DETOUR_STOPS; stops++) {
    if (grown()) { at = lv; for (const c of fights) reprice(c); }
    let best = null;
    for (const c of fights) {
      const tasks = [];
      for (const g of specs) {
        if (prog[g.id] >= g.need || (natural && natural.has(g.id)) || !guildMatch(ctx, g, style, c.stance, c.x.e)) continue;
        const r = guildRate(g, c.f), t = r > 0 ? (g.need - prog[g.id]) / r : Infinity;
        if (t * c.k <= DETOUR_MAX_H) tasks.push({ g, t });
      }
      if (!tasks.length) continue;
      const h = Math.max(1 / 60, ...tasks.map((q) => q.t)), pts = tasks.reduce((a, q) => a + q.g.points, 0);
      if (!best || pts / (h * c.k) > best.pts / (best.h * best.c.k)) best = { c, tasks, h, pts };
    }
    if (!best) break;
    for (let left = best.tasks.map((q) => q.g), n = 0; left.length; n++) {
    const f = best.c.f, need = left.map((g) => ({ g, t: (g.need - prog[g.id]) / guildRate(g, f) })), all = Math.max(1 / 60, ...need.map((q) => q.t)), cut = n < 60 ? stretch(f) : Infinity, h = cut < all * 0.95 ? Math.max(1 / 60, cut) : all;
    const pre = { ...prog }, ap = guildApply(ctx, specs, prog, style, best.c.stance, best.c.x.e, f, h);
    out.push({ enemy: best.c.x.e.Id, enemyName: enemyName(ctx, best.c.x.e.Id), area: best.c.x.area.id, areaName: best.c.x.area.name, stance: best.c.stance,
      stanceName: ctx.stance.get(best.c.stance)?.DisplayName || best.c.stance, hours: h, pts: ap.done.reduce((a, x) => a + x.points, 0), tasks: ap.done.map((t) => ({ ...t, atH: need.find((q) => q.g.id === t.id)?.t ?? h })), moves: ap.moved, xpHr: f.xpHr,
      weapon: { id: best.c.su.items.Weapon || null, name: nameOf(ctx, best.c.su.items.Weapon) || "no weapon" }, uses: usesFor(ctx, best.c.su, f, h), _su: best.c.su, _f: f, _h: h, _pre: pre });
    train(f, h);
    left = h < all ? left.filter((g) => prog[g.id] < g.need) : [];
    if (left.length) { at = lv; reprice(best.c); }
    }
  }
  // one stop per enemy + stance: a task the merged stop finishes counts from where it stood before the first of them
  const merged = [];
  for (const d of out) { const m = merged.find((x) => x.enemy === d.enemy && x.stance === d.stance); if (m) { m.xpHr = Object.fromEntries([...new Set([...Object.keys(m.xpHr), ...Object.keys(d.xpHr)])].map((k) => [k, ((m.xpHr[k] || 0) * m.hours + (d.xpHr[k] || 0) * d.hours) / (m.hours + d.hours)])); if (d._h > m._h) { m._h = d._h; m._f = d._f; } m.uses = addUses(m.uses, d.uses); m.pts += d.pts; m.tasks.push(...d.tasks.map((t) => ({ ...t, from: m._pre[t.id] ?? t.from, atH: m.hours + t.atH }))); m.hours += d.hours; m.moves = mergeMoves(m.moves, d.moves, m.tasks); } else merged.push(d); }
  for (const d of merged) { d.same = d.enemy === setup._enemy && d.stance === setup.stance; d.setup = setupOut(ctx, d._su); d.fight = fightOut(ctx, d._f); delete d._su; delete d._f; delete d._h; delete d._pre; }
  return merged;
}

function styleRoute(ctx, style, mode = {}) {
  ctx.countMaking = ctx.making && style !== "Melee" ? ctx.lambda ?? 1 : 0; // 0 = the fight alone
  try { return styleRoute1(ctx, style, mode); } finally { ctx.countMaking = 0; }
}
function styleRoute1(ctx, style, mode) {
  const specs = (ctx.guildSpecs || []).filter((g) => !g.pStyle || g.pStyle === style);
  const prog = Object.fromEntries(specs.map((g) => [g.id, g.have]));
  let gPts = 0, gTasks = 0, detH = 0;
  const mainDone = [], had = [];
  const skills = STYLE_SKILLS[style];
  // gear counts once the plan can make it: at the crafting levels it has when this style's turn comes, and from the step whose
  // runes or arrows train them further
  const made = ctx.craftAll?.[style], craftAt = (l) => { const e = entryAt(made?._by, l), lv = (k) => craftLevels(ctx, { ...made, ...e?.[k] }); return { stop: lv("stop"), main: lv("main") }; };
  let cr = craftAt(0);
  useCraft(ctx, cr.main);
  const L = { ...ctx.lv, ...(ctx.craft || {}) }; for (const k of COMBAT) L[k] = L[k] || 1;
  const canMake = (setup, lv) => { const now = ctx.craft; ctx.craft = lv; try { return setupItems(setup).every((id) => obtainable(ctx, id, "plan")); } finally { ctx.craft = now; } };
  const X = { ...ctx.xp };
  let bps = Object.fromEntries(skills.map((s) => [s, breakpoints(ctx, style, s)]));
  const steps = [];
  let prev = null, guard = 0, totalH = 0;
  // what to change for each fight, stops included: against what the fight before it left you wearing
  let worn = { items: ctx.equipped }; const wearFor = (su) => { const ch = changesFrom(ctx, worn, su, style); worn = su; return ch; };
  const dressStops = (stops) => { for (const d of stops) d.changes = wearFor({ items: Object.fromEntries(Object.entries(d.setup.items).map(([s, x]) => [s, x.id])) }); };
  const t0 = Date.now();
  const RS = ctx.guildRanks || {}, rPts = Object.fromEntries(Object.entries(RS).map(([k, v]) => [k, v.earned])), rHave = new Set(ctx.baseRanks);
  // ranks your points already reach count as had (never reported as "reached"), even if the caller's list missed one
  for (const R of Object.values(RS)) for (const r of R.ranks) if (R.earned >= r.at) rHave.add(r.id);
  setRanks(ctx, rHave);
  const lvOpen = Object.values(RS).flatMap((R) => R.levelTasks || []), lvDone = new Set();
  const levelUps = (L, from) => { const rows = []; for (const q of lvOpen) if (!lvDone.has(q.id) && (L[q.lvSkill] || 1) >= q.level) { lvDone.add(q.id); rows.push({ id: q.id, skill: q.skill, lvSkill: q.lvSkill, what: q.what, points: q.points, need: q.level, kind: "level", from: Math.min(q.level, from[q.lvSkill] || 1), to: q.level }); } return rows; };
  const credit = (stp, rows) => { for (const x of rows) { stp.guild.push(x); stp.guildPts += x.points; gPts += x.points; gTasks++; mainDone.push(x.id); } };
  // tasks just finished -> any new ranks (switched on right away), as rows for the step
  const reach = (done) => {
    const got = [];
    for (const x of done) { const R = RS[x.skill]; if (!R) continue; rPts[x.skill] += x.points; for (const r of R.ranks) if (!rHave.has(r.id) && rPts[x.skill] >= r.at) { rHave.add(r.id); got.push({ id: r.id, name: r.name, skill: x.skill, rewards: rankRewards(ctx, r.id), gives: rankGives(ctx, r.id) }); } }
    if (got.length) setRanks(ctx, rHave);
    return got;
  };
  try {
  while (skills.some((s) => L[s] < 99) && guard++ < 60) { // no clock limit: the result must not depend on how fast the PC is (the worker watchdog stops a stuck run)
    if (made?._by) { cr = craftAt(L[skills[0]]); const k0 = ctx.craftKey; useCraft(ctx, cr.main); if (ctx.craftKey !== k0) { Object.assign(L, cr.main || {}); bps = Object.fromEntries(skills.map((s) => [s, breakpoints(ctx, style, s)])); } }
    // which skill to raise next: the one whose next chunk buys the most extra XP/hr per hour spent
    let pick = null;
    const nowBest = bestTraining(ctx, L, style, "any", "plan", prev);
    const q0 = skills.length > 1 && nowBest ? quickRate(ctx, L, style, nowBest) : 0;
    for (const s of skills) {
      if (L[s] >= 99) continue;
      const to = stepTarget(bps[s], L[s]);
      const tr = skills.length > 1 ? null : bestTraining(ctx, L, style, s, "plan", prev);
      if (skills.length === 1 && !tr) continue;
      const h = hoursFor(s, L, X[s] || 0, to, tr ? tr.f.xpHr[s] || 0 : nowBest?.f.styleXpHr || 0);
      let gain = 0;
      if (skills.length > 1) {
        gain = nowBest ? (quickRate(ctx, { ...L, [s]: to }, style, nowBest) - q0) / Math.max(0.05, h) : 0;
      }
      const c = { s, to, tr, h, gain };
      // ties (no gain): raise the lowest skill so all three move together
      if (!pick || c.gain > pick.gain * 1.05 + 1 || (Math.abs(c.gain - pick.gain) <= Math.max(1, pick.gain * 0.05) && L[s] < L[pick.s])) pick = c;
    }
    if (!pick || !isFinite(pick.h)) break;
    const { s, to } = pick;
    let tr = pick.tr || bestTraining(ctx, L, style, s, "plan", prev);
    if (!tr) break;
    if (!mode.xpOnly) tr = guildPick(ctx, L, style, s, tr, specs, prog, Math.max(0, XP[to] - (X[s] || 0)));
    // guild stops before this step's training: gear you have now first (last step's), then this step's, then older
    const L0 = { ...L };
    const inHand = ctx.equipped.Weapon, mySpell = !tr.setup.spell || canCast(ctx, inHand, tr.setup.spell) ? tr.setup.spell : spellsFor(ctx, L).find((x) => canCast(ctx, inHand, x.id))?.id;
    const pre = prev ? prev.setup : (inHand && mySpell !== undefined && styleOfWeapon(ctx, ctx.item.get(inHand)) === style ? { items: { ...ctx.equipped }, prayers: [], spell: mySpell, stance: ctx.St.stance?.stance || tr.setup.stance } : null);
    const stops = mode.xpOnly ? [] : guildDetours(ctx, L, X, style, [pre, canMake(tr.setup, cr.stop) || !(pre || had.length) ? tr.setup : null, ...had.slice().reverse()].filter(Boolean), specs, prog, mode.natural);
    const stopXp = {};
    for (const d of stops) { gPts += d.pts; gTasks += d.tasks.length; detH += d.hours; totalH += d.hours; for (const [k, v] of Object.entries(d.xpHr || {})) if (COMBAT.includes(k)) stopXp[k] = (stopXp[k] || 0) + v * d.hours; }
    for (const [k, v] of Object.entries(stopXp)) { X[k] = (X[k] || 0) + v; L[k] = Math.max(L[k], Math.min(99, levelOfXp(X[k]))); }
    // ranks the stops reached count for this step's training: replay the same fight with them on
    const stopLv = levelUps(L, L0);
    const stepRanks = reach([...stops.flatMap((d) => d.tasks || []), ...stopLv]);
    if (stepRanks.length) { const e0 = ctx.enemy.get(tr.enemy), ar = ctx.A.areas.find((a) => a.id === tr.area); if (e0) tr = { ...tr, f: evalFight(ctx, L, tr.setup, e0, ar || 0) }; }
    const h = L[s] >= to ? 0 : hoursFor(s, L, X[s] || 0, to, tr.f.xpHr[s] || 0);
    if (!isFinite(h)) break;
    dressStops(stops);
    const hpXp = (tr.f.xpHr.Hitpoints || 0) * h;
    steps.push({
      // to: stops can already pass the target, then there is no training here
      skill: s, from: L[s], to: Math.max(to, L[s]), hours: h, xpHr: tr.f.xpHr[s] || 0, hpXpHr: tr.f.xpHr.Hitpoints || 0,
      enemy: tr.enemy, enemyName: enemyName(ctx, tr.enemy), area: tr.area, areaName: areaName(ctx, tr.area), uses: usesFor(ctx, tr.setup, tr.f, h), // runes or arrows this step goes through
      stance: tr.setup.stance, setup: setupOut(ctx, tr.setup), changes: h > 0.004 ? wearFor(tr.setup) : [], _same: !!prev && !changesFrom(ctx, prev.setup, tr.setup, style).length,
      fight: fightOut(ctx, tr.f), hpFrom: L.Hitpoints, _setup: tr.setup, _craft: ctx.craft, _L: L0, _T: totalH, detours: stops, stopXp, startFrom: L0[s],
      guildSwap: tr.guildSwap ? { ...tr.guildSwap, fromStance: tr.guildSwap.fromStance !== tr.setup.stance ? tr.guildSwap.fromStance : null } : null, guild: [], guildPts: 0,
      ranks: stepRanks,
    });
    // guild tasks this step's fight moves; the ones it finishes
    { const stp = steps[steps.length - 1], e = ctx.enemy.get(tr.enemy);
      const ap = guildApply(ctx, specs, prog, style, tr.setup.stance, e, tr.f, h);
      for (const x of ap.done) { stp.guild.push(x); stp.guildPts += x.points; gPts += x.points; gTasks++; mainDone.push(x.id); }
      stp.moves = ap.moved;
      // ranks this fight's tasks reach: on from the next step
      stp.ranks.push(...reach(ap.done));
      credit(stp, stopLv);
    }
    totalH += h;
    X[s] = Math.max(X[s] || 0, XP[to]); L[s] = Math.max(L[s], to); // never lower a level the stops already reached
    X.Hitpoints = (X.Hitpoints || 0) + hpXp; L.Hitpoints = levelOfXp(X.Hitpoints);
    // a stance that splits its XP (Slash: Attack and Strength) trains the other skill too
    for (const [k, v] of Object.entries(tr.f.xpHr)) if (k !== s && k !== "Hitpoints" && COMBAT.includes(k) && v > 0 && h > 0) { X[k] = (X[k] || 0) + v * h; L[k] = Math.max(L[k], Math.min(99, levelOfXp(X[k]))); }
    steps[steps.length - 1].hpTo = L.Hitpoints;
    { const stp = steps[steps.length - 1], rows = levelUps(L, L0); credit(stp, rows); stp.ranks.push(...reach(rows)); } // levels this step reached: their tasks, ranks on from the next step
    had.push(tr.setup);
    prev = tr;
  }
  // at 99 (reached on this route, or already there today) the guild tasks still open and within reach come last, as a step with no training
  if (!mode.xpOnly && !skills.some((s) => L[s] < 99)) {
    const tr = bestTraining(ctx, L, style, "any", "plan", prev), L0 = { ...L };
    const worn = ctx.equipped.Weapon, inHand = worn && style !== "Magic" && styleOfWeapon(ctx, ctx.item.get(worn)) === style ? { items: { ...ctx.equipped }, prayers: [], spell: null, stance: ctx.St.stance?.stance || tr?.setup.stance } : null;
    const setups = tr ? [prev?.setup, tr.setup, ...had.slice().reverse(), inHand] : [];
    // stances a guild task asks for that none of the weapons so far has (Powerful needs a throwing weapon): the best one you can make
    if (tr) {
      const typeOf = (id) => short(ctx.item.get(id || "DefaultWeapon")?.Capabilities?.["MelvorBase:Weapon"]?.Type || "Melee"), have = new Set(setups.filter(Boolean).flatMap((su) => ctx.A.weaponTypes[typeOf(su.items.Weapon)] || [])), all = enemyPool(ctx, L);
      const ref = all.find((x) => x.e.Id === tr.enemy) || all[0], open = specs.filter((g) => prog[g.id] < g.need);
      for (const st of ctx.A.stances) {
        if (have.has(st.id) || !open.some((g) => all.some((x) => guildMatch(ctx, g, style, st.id, x.e)))) continue;
        const types = Object.keys(ctx.A.weaponTypes).filter((t) => ctx.A.weaponTypes[t].includes(st.id)), su = bestSetup(ctx, L, style, "any", ref, "plan", tr.setup, types);
        if (su) { setups.push(su); for (const id of ctx.A.weaponTypes[typeOf(su.items.Weapon)] || []) have.add(id); }
      }
    }
    const stops = tr ? guildDetours(ctx, L, X, style, setups, specs, prog, null) : [];
    if (tr && !prev) prev = tr; // the reasons below are checked with this gear
    if (stops.length) {
      const stopXp = {}, h = stops.reduce((a, d) => a + d.hours, 0); dressStops(stops);
      for (const d of stops) { gPts += d.pts; gTasks += d.tasks.length; for (const [k, v] of Object.entries(d.xpHr || {})) if (COMBAT.includes(k)) stopXp[k] = (stopXp[k] || 0) + v * d.hours; }
      for (const [k, v] of Object.entries(stopXp)) { X[k] = (X[k] || 0) + v; L[k] = Math.max(L[k] || 1, Math.min(99, levelOfXp(X[k]))); }
      const rows = levelUps(L, L0);
      const stp = {
        skill: skills[0], from: 99, to: 99, hours: 0, xpHr: 0, hpXpHr: 0, final: true, enemy: tr.enemy, enemyName: enemyName(ctx, tr.enemy), area: tr.area, areaName: areaName(ctx, tr.area), uses: [],
        stance: tr.setup.stance, setup: setupOut(ctx, tr.setup), changes: [], fight: fightOut(ctx, tr.f), hpFrom: L0.Hitpoints, hpTo: L.Hitpoints, _setup: tr.setup, _craft: ctx.craft, _L: L0, _T: totalH, detours: stops, stopXp, startFrom: 99,
        guildSwap: null, guild: [], guildPts: 0, moves: [], ranks: reach([...stops.flatMap((d) => d.tasks || []), ...rows]),
      };
      credit(stp, rows);
      detH += h; totalH += h; steps.push(stp);
    }
  }
  } finally { setRanks(ctx, ctx.baseRanks); } // the next route (other style, Slayer, Prayer) starts from the ranks you have now
  // merge back-to-back steps that train the same skill in the same place with the same gear
  const merged = [];
  for (const st of steps) {
    const last = merged[merged.length - 1];
    if (last && !st.final && last.skill === st.skill && last.enemy === st.enemy && st._same && last.stance === st.stance && !st.detours.length) { if (!(last.hours > 0.004)) last.changes = st.changes; const H = last.hours + st.hours, wt = (a, b) => (H > 0 ? (a * last.hours + b * st.hours) / H : a); last.xpHr = wt(last.xpHr, st.xpHr); last.hpXpHr = wt(last.hpXpHr, st.hpXpHr); last.to = st.to; last.uses = addUses(last.uses, st.uses); last.hours = H; last.hpTo = st.hpTo; last.guild.push(...st.guild); last.guildPts += st.guildPts; last.ranks.push(...(st.ranks || [])); last.guildSwap = last.guildSwap || st.guildSwap; last.detours.push(...st.detours); last.moves = mergeMoves(last.moves || [], st.moves || [], last.guild); }
    else merged.push(st);
  }
  const left = specs.filter((g) => prog[g.id] < g.need);
  // why the rest stays open, checked at the route's final levels and gear
  const LF = { ...L }, why = {};
  const add = (k, g, h) => { (why[k] = why[k] || { reason: k, tasks: 0, pts: 0, hours: 0 }); why[k].tasks++; why[k].pts += g.points; if (h) why[k].hours += h; };
  const pool = enemyPool(ctx, LF), allAreas = areaList(ctx);
  const dgEnemies = new Set((ctx.O.Dungeon || []).flatMap((d) => (d.Enemies || []).flatMap((w) => (w.Enemies || []).map((x) => short(x.Enemy)))));
  const finSetup = prev?.setup;
  const wt = finSetup ? short(ctx.item.get(finSetup.items.Weapon || "DefaultWeapon")?.Capabilities?.["MelvorBase:Weapon"]?.Type || "Melee") : null;
  const finStances = finSetup ? (ctx.A.weaponTypes[wt] || [finSetup.stance]) : [];
  const fcache = new Map();
  const fightAt = (x, stance) => { const k = x.e.Id + "|" + stance; if (!fcache.has(k)) fcache.set(k, evalFight(ctx, LF, { ...finSetup, stance }, x.e, x.area, true)); return fcache.get(k); };
  for (const g of left) {
    const inPool = pool.filter((x) => guildMatch(ctx, g, style, "*", x.e));
    if (inPool.length && finSetup) {
      let bestH = Infinity;
      for (const x of inPool) for (const st of finStances) { if (!guildMatch(ctx, g, style, st, x.e)) continue; const f = fightAt(x, st); if (!f.safe) continue; const r = guildRate(g, f); if (r > 0) bestH = Math.min(bestH, (g.need - prog[g.id]) / r); }
      if (bestH === Infinity) add("Too strong for gear you can make now, even at the end of the route", g);
      else add("Long grinds on weak enemies (over " + DETOUR_MAX_H + " h each)", g, bestH);
      continue;
    }
    const areas = allAreas.filter((a) => a.enemies.some((id) => { const e = ctx.enemy.get(id); return e && guildMatch(ctx, g, style, "*", e); }));
    if (areas.length) add("Enemies in areas you haven't unlocked yet", g);
    else if (g.enemy ? dgEnemies.has(g.enemy) : [...dgEnemies].some((id) => { const e = ctx.enemy.get(id); return e && guildMatch(ctx, g, style, "*", e); })) add("Dungeon enemies", g);
    else add("No enemy that fits (warded or event enemies)", g);
  }
  const other = (ctx.guildSpecs || []).filter((g) => g.pStyle && g.pStyle !== style);
  if (other.length) why.other = { reason: "Must be done with another combat style", tasks: other.length, pts: other.reduce((a, g) => a + g.points, 0) };
  for (const [k, v] of Object.entries(ctx.guildSkipped || {})) why["skip" + k] = { reason: k, tasks: v.tasks, pts: v.pts };
  return { mainDone, guild: { why: Object.values(why).sort((a, b) => b.pts - a.pts), detourHours: detH, pts: gPts, tasks: gTasks, open: specs.length, openPts: specs.reduce((a, g) => a + g.points, 0), leftPts: left.reduce((a, g) => a + g.points, 0), left: left.length }, steps: merged, ranksReached: merged.flatMap((s) => s.ranks || []), totalHours: totalH, unfinished: skills.some((s) => L[s] < 99), endLevels: Object.fromEntries(skills.map((s) => [s, L[s]])) };
}

// gear you could get next (not owned), ranked by how much faster it makes your best training right now
function upgradesFor(ctx, style, skill, now) {
  if (!now) return [];
  const L = { ...ctx.lv };
  const e = ctx.enemy.get(now.enemy), area = areaList(ctx).find((a) => a.id === now.area);
  const base = score(evalFight(ctx, L, now.setup, e, area || 0, true), skill); // worked out like the tries below: the full simulation reads lower, which made worse gear look better
  const pool = enemyPool(ctx, L);
  const out = [];
  // an off-hand needs a one-handed weapon: with a two-handed one on, it is rated with the best one-handed one you own
  const oneHand = twoHanded(ctx, now.setup.items.Weapon) ? [...ctx.gear.values()].filter((w) => (ctx.owned[w.id] || 0) > 0 && w.slots?.includes("Weapon") && !twoHanded(ctx, w.id) && styleOfWeapon(ctx, ctx.item.get(w.id)) === style && wearable(ctx, w, L)) : null;
  for (const g of ctx.gear.values()) {
    if ((ctx.owned[g.id] || 0) > 0 || g.id === "DefaultWeapon" || !g.slots?.length) continue;
    const slot = g.slots.includes("Weapon") ? "Weapon" : g.slots.includes("RingSlot1") ? "RingSlot1" : g.slots[0];
    if (!SLOTS.includes(slot)) continue;
    if (slot === "Weapon" && styleOfWeapon(ctx, ctx.item.get(g.id)) !== style) continue;
    if (slot === "Ammo" && (style !== "Ranged" || !ammoFits(ctx, now.setup.items.Weapon, g.id))) continue;
    // drops only from enemies you can already fight safely, with the expected farming time
    const how = howToGet(ctx, g.id).filter((h) => h.ok && h.kind !== "drop" && h.kind !== "owned");
    for (const h of howToGet(ctx, g.id).filter((h) => h.kind === "drop")) {
      const px = pool.find((x) => x.e.Id === h.enemy); if (!px) continue;
      const fd = evalFight(ctx, L, now.setup, px.e, px.area, true);
      if (!fd.safe || !(fd.killsHr > 0)) continue;
      how.push({ ...h, area: px.area.name, hours: 1 / h.chance / fd.killsHr, text: `drop: ${h.text.replace(/^drop: /, "")} in ${px.area.name}, about ${Math.round(1 / h.chance)} kills` });
    }
    if (!how.length) continue;
    const reqs = Object.entries(g.levelReqs || {});
    const wearNow = wearable(ctx, g, L);
    const lack = reqs.filter(([sk, n]) => (L[sk] || 1) < n);
    if (!wearNow && lack.some(([sk, n]) => n - (L[sk] || 1) > 10)) continue; // only things within 10 levels
    const L2 = { ...L }; for (const [sk, n] of lack) L2[sk] = n;
    const t = { ...now.setup, items: { ...now.setup.items, [slot]: g.id } };
    if (slot === "Weapon") { if (twoHanded(ctx, g.id)) t.items.Offhand = null; t.stance = stanceFor(ctx, g.id, skill, style); if (selfAmmo(ctx, g.id)) t.items.Ammo = null; if (g.requiredAmmo && !ammoFits(ctx, g.id, t.items.Ammo)) continue; }
    const Lw = wearNow ? L : L2, simF = ctx.simF; if (slot === "Offhand" && oneHand) ctx.simF = new Map(simF || []); // these tries never change the numbers of other fights
    const alt = slot === "Offhand" && oneHand ? oneHand.map((w) => ({ w, t: { ...t, items: { ...t.items, Weapon: w.id, ...(selfAmmo(ctx, w.id) ? { Ammo: null } : {}) }, stance: stanceFor(ctx, w.id, skill, style) } })).filter((a) => !ctx.gear.get(a.w.id).requiredAmmo || ammoFits(ctx, a.w.id, a.t.items.Ammo)).map((a) => ({ ...a, f: evalFight(ctx, Lw, a.t, e, area || 0, true) })).sort((a, b) => score(b.f, skill) - score(a.f, skill))[0] : null;
    ctx.simF = simF; if (slot === "Offhand" && oneHand && !alt) continue;
    const f = alt ? alt.f : evalFight(ctx, Lw, t, e, area || 0, true);
    const ref = wearNow ? base : score(evalFight(ctx, L2, now.setup, e, area || 0, true), skill);
    const gain = ref > 0 ? score(f, skill) / ref - 1 : 0;
    if (gain < 0.01) continue;
    out.push({ id: g.id, name: g.name, slot, gain, needs: lack.map(([sk, n]) => `${sk} ${n}`), how: how.slice(0, 3), replaces: now.setup.items[slot] ? nameOf(ctx, now.setup.items[slot]) : null, ...(alt ? { with: alt.w.name } : {}) });
  }
  return out.sort((a, b) => (a.needs.length - b.needs.length) || b.gain - a.gain).slice(0, 12);
}

// ---- slayer ----
function slayerPlan(ctx, styles) { try { return slayerPlan1(ctx, styles); } finally { ctx.countMaking = 0; } }
function slayerPlan1(ctx, styles) {
  const L = { ...ctx.lv };
  const masters = [];
  ctx.countMaking = ctx.making ? 1 : 0; // the style for each task is picked with the time to make its runes or ammo
  const ownAny = Object.values(styles).some((st) => st.now?.setup && !st.now.fromPlan); // no gear of your own at all: judge with what you can make
  const bestStyle = (e, area) => {
    let best = null;
    for (const [style, st] of Object.entries(styles)) {
      const su = st.now?.setup; if (!su || (ownAny && st.now.fromPlan)) continue;
      const f = evalFight(ctx, L, { ...su, onTask: true }, e, area || 0, true);
      if (!best || score(f, "any") > score(best.f, "any")) best = { style, f, setup: su };
    }
    return best;
  };
  // can you fight in this area at Slayer level `lvl`? ("permit" = only a slayer permit from the shop is missing)
  const areaState = (a, lvl) => {
    if (a.fought) return "open";
    const miss = (a.unlock || []).filter((r) => reqOk(ctx, r, { ...L, Slayer: lvl }) !== true);
    if (!miss.length) return "open";
    return miss.every((r) => r.type === "ShopPurchase" && /SlayerPermit$/.test(r.shopPurchase)) ? "permit" : "locked";
  };
  const xm = CM.xpModsFromBonuses(ctx.baseB).Slayer || {};
  for (const m of ctx.A.slayerMasters) {
    const unlocked = reqsOk(ctx, m.unlock, L) === true;
    const rows = [];
    for (const pk of m.perKill || []) {
      const e = ctx.enemy.get(pk.enemy); if (!e) continue;
      const areas = areaList(ctx).filter((a) => m.areas.includes(a.id) && a.enemies.includes(pk.enemy));
      if (!areas.length) continue;
      const area = areas.find((a) => areaState(a, L.Slayer) === "open") || areas[0];
      const b = bestStyle(e, area);
      if (!b) continue;
      const xpKill = CM.modifyXp(pk.slayerXp, xm.flat, xm.pct), coinsKill = taskCoins(ctx, pk.hp, m.id, setupItems(b.setup));
      const st = areaState(area, L.Slayer);
      rows.push({
        enemy: pk.enemy, name: enemyName(ctx, pk.enemy), area: area.id, areaName: area.name, areaObj: area, xp0: pk.slayerXp, su: b.setup,
        areaLocked: st !== "open", lockText: st !== "open" ? (area.unlock || []).filter((r) => reqOk(ctx, r, L) !== true).map(reqText).join(", ") : null,
        style: b.style, killsHr: b.f.killsHr, slayerXpKill: xpKill, slayerXpHr: xpKill * b.f.killsHr, coinsKill, coinsHr: coinsKill * b.f.killsHr,
        makeHr: b.f.makeHr || 0, usesKill: b.f.killsHr > 0 ? usesFor(ctx, b.setup, b.f, 1 / b.f.killsHr) : [],
        combatXpHr: b.f.styleXpHr, safe: b.f.safe, foodLight: b.f.foodLight, worstHit: b.f.worstHit, maxHp: b.f.maxHp, foodHr: ctx.St.food?.baseHealing ? b.f.foodHr ?? b.f.dmgHr / ctx.St.food.baseHealing : null,
      });
    }
    masters.push({ m, id: m.id, name: m.name, unlocked, unlockText: (m.unlock || []).map(reqText).join(", "), level: (m.unlock || []).find((r) => r.type === "Level" && r.skill === "Slayer")?.level || 1, rows, reroll: m.rerollCost?.qty || null });
  }
  // a random task from a master: total Slayer XP over total time, rerolling the ones you can't do (or that hit too hard)
  // best: only that many of the enemies you can fight, the ones with the most XP for their time (food and supplies counted).
  // Without it, every enemy that is light on food
  const canDo = (mm, lvl, permits) => mm.rows.filter((r) => r.safe && r.killsHr > 0 && ["open", ...(permits ? ["permit"] : [])].includes(areaState(r.areaObj, lvl)));
  const rateAt = (mm, lvl, permits, best = 0) => {
    const xpT = (r) => r.slayerXpKill * r.killsHr / (1 + (r.makeHr || 0) + (r.eatK || 1) - 1), all = canDo(mm, lvl, permits);
    const ok = best ? all.slice().sort((a, b) => xpT(b) - xpT(a)).slice(0, best).sort((a, b) => mm.rows.indexOf(a) - mm.rows.indexOf(b)) : all.filter((r) => r.foodLight);
    // t: hours of fighting for one kill of each; tm: with the making of what it uses and the food it eats
    const t = ok.reduce((a, r) => a + 1 / r.killsHr, 0), tm = ok.reduce((a, r) => a + (1 + (r.makeHr || 0) + (r.eatK || 1) - 1) / r.killsHr, 0);
    const xp1 = ok.reduce((a, r) => a + r.slayerXpKill, 0);
    let uses = []; for (const r of ok) uses = addUses(uses, r.usesKill);
    const need = new Set(); for (const r of ok) for (const q of r.areaObj.unlock || []) if (q.type === "ShopPurchase" && reqOk(ctx, q, L) !== true) need.add(q.shopPurchase);
    return { ok, t, xpHr: t > 0 ? xp1 / t : 0, netHr: tm > 0 ? xp1 / tm : 0, uses: uses.map((u) => ({ id: u.id, qty: u.qty / t })), coinsHr: t > 0 ? ok.reduce((a, r) => a + r.coinsKill, 0) / t : 0, permits: [...need] };
  };
  // Slayer coins: a new task is a random one of the master's enemies that aren't blocked, and every one you turn down
  // costs the reroll price (ActiveSlayerMaster.SetNewTask, RerollTask: no coins, no new task). Blocking an enemy is paid once.
  const coinPrice = (mm, what, name) => {
    const fits = (c) => (!c.Master || short(c.Master) === short(mm.id)) && (!c.Currency || short(c.Currency) === "SlayerCoins");
    return Math.max(0, Math.trunc((mm.m[what]?.qty || 0) * (1 + modSum(prayMods(ctx, []), "SlayerTasks", name, fits))));
  };
  // what buying permits takes, at fight time T: their price, and what the shop asks for first (dungeon clears, kills that open
  // the dungeon, tasks done for a master, the permit before it). null = something this route can't do yet. `done` = the purse:
  // tasks and permits the route already has; the fights use the gear and levels you have by then
  const permitPlan = (ids, done, T) => {
    const out = { gp: 0, coins: 0, hours: 0, clears: [], ids: [] }, seen = new Set(done.permits), st = atT(T);
    const lv = st?._L || L, su = st?._setup || styles.Melee?.now?.setup;
    const fightH = (id, area, runs) => { // hours for `runs` kills, null when it isn't safe
      const e = ctx.enemy.get(short(id)); if (!e || !su || (e.Stats?.Stats || []).some((q) => short(q.Stat) === "MaximumWard" && q.Value > 0)) return null;
      const f = evalFight(ctx, lv, su, e, area || 0, true); return f.killsHr > 0 && f.safe ? runs / f.killsHr : null; // a few clears: the food they eat doesn't matter
    };
    const statOf = (s, k) => (ctx.S[s] || {})[k] || 0;
    const clear = (D) => {
      const dg = (ctx.O.Dungeon || []).find((x) => x.Id === short(D.Dungeon)), runs = D.Value - statOf(D.Statistic, D.Dungeon); if (!dg) return false; if (runs <= 0) return true;
      for (const q of dg.UnlockRequirements || []) {
        const X = q.Data || {}, ty = short(q.Type);
        if (ty === "EnemyStatistic") {
          const n = X.Value - statOf(X.Statistic, X.Enemy); if (n <= 0) continue;
          const x = enemyPool(ctx, lv).find((y) => y.e.Id === short(X.Enemy)), h = x ? fightH(X.Enemy, x.area, n) : null; if (h == null) return false;
          out.hours += h; out.clears.push({ kind: "kill", id: short(X.Enemy), name: enemyName(ctx, short(X.Enemy)), n, hours: h });
        } else if (ty === "Level") { const sk = short(X.Component?.Entity); if ((lv[sk] ?? ctx.lv[sk] ?? 1) < X.Level) return false; }
        else if (ty === "AgilityTechniqueLevel") { if ((ctx.techLevels[short(X.Technique)] || 1) < X.Level) return false; }
        else return false;
      }
      let h = 0;
      for (const wv of dg.Enemies || []) {
        const tw = (wv.Enemies || []).reduce((a, x) => a + (x.Weight || 1), 0) || 1;
        for (const x of wv.Enemies || []) { const k = fightH(x.Enemy, dg, runs * (wv.Count || 1) * ((x.Weight || 1) / tw)); if (k == null) return false; h += k; }
      }
      out.hours += h; out.clears.push({ kind: "dungeon", id: dg.Id, name: dg.DisplayName, n: runs, hours: h });
      return true;
    };
    const add = (id) => {
      id = short(id); if (seen.has(id) || ctx.baseBON.ownedShop?.has(id)) return true; seen.add(id);
      const sp = (ctx.O.ShopPurchase || []).find((x) => x.Id === id); if (!sp) return false;
      for (const q of sp.Requirements || []) {
        const D = q.Data || {}, ty = short(q.Type);
        if (ty === "ShopPurchase") { if (!add(D.ShopPurchase)) return false; }
        else if (ty === "DungeonStatistic") { if (!clear(D)) return false; }
        else if (ty === "SlayerMasterStatistic") { if (((slayerStats[D.Statistic] || {})[D.Master] || 0) + (done.tasks[short(D.Master)] || 0) < D.Value) return false; }
        else return false;
      }
      for (const c of sp.Costs?.Currencies || []) { if (short(c.Currency) === "SlayerCoins") out.coins += c.Quantity; else if (short(c.Currency) === "GoldPieces") out.gp += c.Quantity; }
      out.ids.push(id); return true;
    };
    return ids.every(add) ? out : null;
  };
  // the ways to work a master: which tasks you accept and how many of the others you block, with what it does to your coins
  const slayerStats = statsOf(ctx.c["MelvorBase:Slayer"]);
  const ways = (mm, lvl, xpNeed, purse, T, xpLeft) => {
    const out = [], N = (mm.m.perKill || []).length, kills = (2 * mm.m.baseTaskLength + 3 * lvl) / 2;
    for (const permits of [false, true]) for (let n = canDo(mm, lvl, permits).length; n > 0; n--) {
      const r = rateAt(mm, lvl, permits, n), heavy = r.ok.some((x) => !x.foodLight); if (!(r.netHr > 0)) continue;
      const h = xpNeed / r.xpHr, tasks = (h * n) / (kills * r.t), bad = Math.max(0, N - n), paid = purse.blocked[mm.id] || 0;
      const pp = r.permits.length ? permitPlan(r.permits, purse, T) : null; if (r.permits.length && !pp) continue;
      const permit = pp?.coins || 0, rate = xpLeft / (xpLeft / r.netHr + (pp?.hours || 0)); // a permit is got once: its hours count over all the XP still to come
      // a block slot opens after a few tasks for that master (counted on if half of this stretch gets there) or at a guild rank
      const slots = (mm.m.blockSlots || []).filter((b) => (b.unlock || []).every((q) => reqOk(ctx, q, L) === true || (q.type === "MasteryGuildRank" && ctx.baseBON.ranks?.has(short(q.rank))) || (q.type === "SlayerMasterStatistic" && q.value - ((slayerStats["MelvorBase:" + q.statistic] || {})[full(q.master)] || 0) <= tasks / 2))).length;
      for (let b = paid; b <= Math.max(paid, Math.min(bad, slots)); b++) {
        const rerolls = Math.max(0, bad - b) / n;
        out.push({ mm, r, h, rate, tasks, buy: pp, heavy, blocks: b, rerolls, coins: r.coinsHr * h - tasks * rerolls * mm.reroll - (b - paid) * mm.block - permit });
      }
    }
    return out;
  };
  // the quickest way that pays for itself, with the food counted as time, else the one that runs least short
  const bestWay = (list, coins) => {
    const from = list.filter((w) => coins + w.coins >= 0);
    if (from.length) return from.reduce((a, w) => (w.rate > a.rate * 1.0001 || (w.rate > a.rate * 0.9999 && w.coins > a.coins) ? w : a));
    return list.length ? list.reduce((a, w) => (w.coins > a.coins ? w : a)) : null;
  };
  for (const mm of masters) {
    mm.reroll = coinPrice(mm, "rerollCost", "PercentRerollCost"); mm.block = coinPrice(mm, "blockCost", "PercentBlockCost");
    const r = rateAt(mm, L.Slayer, false);
    mm.xpHr = r.netHr; mm.coinsHr = r.coinsHr; mm.skip = mm.rows.filter((x) => !r.ok.includes(x)).map((x) => x.name);
    mm.avgTaskKills = (mm.m.baseTaskLength + (mm.m.baseTaskLength + 3 * (L.Slayer || 1))) / 2;
  }
  const usable = masters.filter((m) => m.unlocked && m.xpHr > 0).sort((a, b) => b.xpHr - a.xpHr);
  const task = CS.currentTask(ctx.St.slayer, ctx.St.area?.enemy);
  let taskOut = null;
  if (task) {
    const m = masters.find((x) => x.id === task.master), r = m?.rows.find((x) => x.enemy === task.enemy);
    taskOut = { master: task.master, masterName: m?.name || task.master, enemy: task.enemy, name: enemyName(ctx, task.enemy), killsLeft: task.killsLeft, length: task.length, progress: task.progress, row: r ? { ...r, areaObj: undefined } : null, setup: r?.su ? setupOut(ctx, r.su) : null, hoursLeft: r?.killsHr ? task.killsLeft / r.killsHr : null,
      others: (ctx.St.slayer?.tasks || []).filter((t) => t !== task).map((t) => ({ masterName: masters.find((x) => x.id === t.master)?.name || t.master, name: enemyName(ctx, t.enemy), progress: t.progress, length: t.length })) };
  }
  // Slayer to 99: always on the best master open at that Slayer level (permits bought when a master needs one). The
  // whole-game plan puts it after the Melee route (combatUse), so its tasks are fought with the levels and gear that route
  // ends on. `today` is the same walk with what you have now, for when Melee is left out of the plan (Settings)
  const mSteps = styles.Melee?.route?.steps || [];
  const endM = mSteps.length ? (() => { const q = mSteps[mSteps.length - 1], lv = { ...q._L }; for (const s of mSteps) if (s.to > (lv[s.skill] || 1)) lv[s.skill] = s.to; if (q.hpTo > (lv.Hitpoints || 1)) lv.Hitpoints = q.hpTo; return { _L: lv, _setup: q._setup, sets: [...new Map(mSteps.filter((s) => s._setup).map((s) => [s.skill, s._setup])).values()].reverse() }; })() : null; // sets: what each skill's training ends in, the last one first
  let melee = endM; const sig0 = ctx.rankSig;
  const atT = () => melee;
  const projRows = (mm, T) => {
    const st = atT(T); if (!st && ctx.rankSig === sig0) return mm.rows;
    const xm = CM.xpModsFromBonuses(ctx.baseB).Slayer || {}; // with the ranks the route has by now
    return mm.rows.map((r) => {
      const e = ctx.enemy.get(r.enemy); let su = null, f = null;
      // each enemy is fought in whatever kills it quickest: a weapon that's best for one can be slow on another
      for (const s of st ? st.sets || [st._setup] : [r.su]) { const g = evalFight(ctx, st ? st._L : L, { ...s, onTask: true }, e, r.areaObj, true); if (!f || beatsFight(g, f)) { f = g; su = s; } }
      return { ...r, wear: st ? { weapon: nameOf(ctx, su.items?.Weapon) || null, stance: su.stance } : null, slayerXpKill: CM.modifyXp(r.xp0, xm.flat, xm.pct), killsHr: f.killsHr, safe: f.safe, foodLight: f.foodLight, eatK: foodK(f), makeHr: f.makeHr || 0, usesKill: f.killsHr > 0 ? usesFor(ctx, su, f, 1 / f.killsHr) : [] };
    });
  };
  // what to fight a step's tasks in: the outfit most of its enemies want, then the ones that want another
  const wearOf = (ok) => { const by = new Map(); for (const r of ok) if (r.wear?.weapon) { const k = r.wear.weapon + "|" + r.wear.stance; if (!by.has(k)) by.set(k, { ...r.wear, names: [] }); by.get(k).names.push(r.name); } return by.size ? [...by.values()].sort((a, b) => b.names.length - a.names.length) : undefined; };
  const walk = (done) => { try { return walk1(rankWalk(ctx, "Slayer", done)); } finally { setRanks(ctx, ctx.baseRanks); } };
  const walk1 = (ranks) => {
    const route = [], slow = new Map(); // each master's enemies at the levels of this walk
    const rowsOf = (mm) => { if (!slow.has(mm.id)) slow.set(mm.id, projRows(mm, 0)); return slow.get(mm.id); };
    let lvl = L.Slayer || 1, x = ctx.xp.Slayer || 0, T = 0;
    ranks.at(lvl);
    const purse = { coins: ctx.wallet.slayerCoins || 0, blocked: {}, tasks: {}, permits: new Set() };
    const marks = [...new Set([...masters.map((m) => m.level), ...areaList(ctx).flatMap((a) => (a.unlock || []).filter((r) => r.type === "Level" && r.skill === "Slayer").map((r) => r.level))])].sort((a, b) => a - b);
    while (lvl < 99 && route.length < 16) {
      const to = Math.min(99, marks.find((l) => l > lvl) || 99);
      const list = [];
      for (const mm of masters) {
        if (mm.level > lvl || !(mm.m.unlock || []).every((r) => r.type === "Level" && r.skill === "Slayer")) continue;
        list.push(...ways({ ...mm, rows: rowsOf(mm) }, lvl, XP[to] - x, purse, T, XP[99] - x));
      }
      const best = bestWay(list, purse.coins);
      if (!best) break; // no task you can do at these levels
      const h = best.h, short1 = Math.max(0, -(purse.coins + best.coins));
      purse.coins = Math.max(0, purse.coins + best.coins); purse.blocked[best.mm.id] = best.blocks; purse.tasks[best.mm.id] = (purse.tasks[best.mm.id] || 0) + best.tasks;
      // what to clear and buy before this step, and what it costs
      const buy = best.buy?.ids.length ? { gp: best.buy.gp, coins: best.buy.coins, hours: best.buy.hours, clears: best.buy.clears, permits: best.buy.ids.map(nice) } : null;
      for (const id of best.buy?.ids || []) purse.permits.add(id);
      best.r.permits = best.r.permits.map(nice);
      const st = atT(T);
      const last = route[route.length - 1];
      if (last && !buy && last.master === best.mm.id && Math.abs(last.xpHr - best.r.xpHr) < 1 && last.permits.join() === best.r.permits.join() && last.blocks === best.blocks) { last.to = to; last.foeHr = (last.foeHr * last.hours + (best.r.t > 0 ? h / best.r.t : 0)) / (last.hours + h); last.foes = [...new Set([...last.foes, ...best.r.ok.map((q) => q.enemy)])]; last.hours += h; last.coins += best.coins; last.short += short1; last.uses = addUses(last.uses, best.r.uses.map((u) => ({ id: u.id, qty: u.qty * h }))); }
      else route.push({ from: lvl, to, uses: best.r.uses.map((u) => ({ id: u.id, qty: u.qty * h })), master: best.mm.id, masterName: best.mm.name, xpHr: best.r.xpHr, coinsHr: best.r.coinsHr, coins: best.coins, rerolls: best.rerolls, reroll: best.mm.reroll, blocks: best.blocks, heavy: best.heavy, short: short1, hours: h, foes: best.r.ok.map((q) => q.enemy), foeHr: best.r.t > 0 ? 1 / best.r.t : 0, buy, permits: best.r.permits, skip: best.mm.rows.filter((q) => !best.r.ok.some((o) => o.enemy === q.enemy)).map((q) => q.name), melee: st ? { Attack: st._L.Attack, Strength: st._L.Strength, Defence: st._L.Defence } : null, wear: wearOf(best.r.ok) });
      lvl = to; x = XP[to]; T += h + (buy?.hours || 0);
      // tasks for reaching this level can bring a guild rank: on from the next step
      const up = ranks.at(lvl); if (up.length) { slow.clear(); const q = route[route.length - 1]; q.ranks = [...(q.ranks || []), ...up]; }
    }
    return { route, stuck: lvl >= 99 ? null : { level: lvl, why: route.length ? "no Slayer task above this level is safe with the gear you can make" : "every Slayer task hits too hard or eats too much food for now: train Attack, Strength and Defence first" } };
  };
  const main = walk(endM ? fightTasks([styles.Melee.route]) : []); melee = null;
  const today = endM ? walk([]) : main;
  // too weak for any task today: the melee step that has to be done first
  let after = null;
  if (endM && !today.route.length && main.route.length) for (const q of mSteps) {
    if (!(q._T > 0) || !(q.hours > 0)) continue;
    melee = q; const lv = L.Slayer || 1;
    after = { skill: q.skill, level: q.from, levels: { Attack: q._L.Attack, Strength: q._L.Strength, Defence: q._L.Defence } };
    if (masters.some((mm) => mm.level <= lv && rateAt({ ...mm, rows: projRows(mm, 0) }, lv, false, 1).netHr > 0)) break;
  }
  for (const mm of masters) { delete mm.m; for (const r of mm.rows) { delete r.areaObj; delete r.usesKill; delete r.xp0; delete r.su; } }
  const now1 = today.route[0] || main.route[0];
  return { task: taskOut, after, stuck: main.stuck, afterMelee: !!endM, today, masters, best: masters.find((m) => m.unlocked && m.id === now1?.master)?.id || usable[0]?.id || null, route: main.route, level: L.Slayer || 1, coins: ctx.wallet.slayerCoins };
}

// ---- prayer ----
const STAT_WORDS = { PercentMaxHit: "max hit", PercentAccuracyRating: "accuracy", FlatPowerRating: "power", FlatProtectionRating: "protection", AvoidanceChance: "chance to dodge a hit", NoDeathPenalty: "keep your items if you die", PercentDamageTaken: "damage taken", PercentDamageDealt: "damage dealt", Lifesteal: "lifesteal", PercentAttackInterval: "attack time", FlatCriticalHitChance: "critical chance", PercentResistance: "resistance", FlatResistance: "resistance", MinHitBasedOnMaxHit: "min hit (as a share of max hit)", PercentAttackReflect: "damage reflected", PercentEvasionRating: "evasion", FlatCriticalHitMultiplier: "critical damage", FlatLight: "light (cuts darkness)", DoubleWardDamageChance: "chance of double ward damage", FlatHitChance: "hit chance" };
function prayerEffect(p) {
  const groups = new Map();
  for (const b of p.bonuses || []) {
    if (b.combatEffect) { const k = "fx|" + b.combatEffect; if (!groups.has(k)) groups.set(k, { v: "", words: [], tail: null, what: "can " + nice(String(b.combatEffect).split(":")[0]).toLowerCase() + " the enemy" + (b.trigger === "OnAttack" ? " when you attack" : "") }); continue; }
    if (!b.stat) continue;
    const pctLike = /^Percent|Chance$|Resistance$|MinHitBasedOnMaxHit|CriticalHitMultiplier/.test(b.stat) && Math.abs(b.value) < 5;
    const v = b.stat === "NoDeathPenalty" ? "" : (b.value > 0 ? "+" : "−") + (pctLike ? Math.round(Math.abs(b.value) * 100) + "%" : Math.abs(b.value));
    const cs = b.context?.CombatStat ? nameOfId("CombatStat", b.context.CombatStat).replace(/ Bonus$/, "") : null;
    const m = cs && cs.match(/^(.*) (Attack|Defence)$/);
    const what = (/Enemy$/.test(b.context?.Component || "") ? "enemy " : "") + (cs || (STAT_WORDS[b.stat] || nice(b.stat).toLowerCase()) + (b.context?.CombatStyle ? " (" + short(b.context.CombatStyle) + ")" : ""));
    const tail = m ? m[2] : null;
    const k = v + "|" + (tail || what);
    if (!groups.has(k)) groups.set(k, { v, words: [], tail, what });
    groups.get(k).words.push(m ? m[1] : what);
  }
  return [...groups.values()].map((g) => (g.v ? g.v + " " : "") + (g.tail ? [...new Set(g.words)].join(" / ") + " " + g.tail : g.what)).slice(0, 4);
}
// your prayer points, and what the bones in your bank would give
function prayerStock(ctx) {
  const pts = ctx.c["MelvorBase:Combat"] ? ctx.St.prayerPoints || 0 : 0;
  const bones = [];
  for (const [id, q] of Object.entries(ctx.bank)) { const it = ctx.item.get(short(id)); const b = it?.Capabilities?.["MelvorBase:Bury"]; if (b && q > 0) bones.push({ id: short(id), name: nameOfId("Item", id), qty: q, each: buryPts(ctx, id, Object.values(ctx.equipped)) }); }
  return { pts, bones, bonePts: bones.reduce((a, b) => a + b.qty * b.each, 0) };
}
const routeOr = (...a) => { try { return prayerRoute(...a); } catch (e) { return { error: String(e && e.stack || e) }; } };
// the Prayer route with what you have now, for when a style is left out of the plan (a part of its own: it takes as long as the other one)
function prayerToday(ctx, styles) { if (!fightEnds(ctx, styles)) return null; const { pts, bonePts } = prayerStock(ctx); return routeOr(ctx, styles, pts + bonePts); }
function prayerPlan(ctx, styles) {
  const L = { ...ctx.lv }, { pts, bones, bonePts } = prayerStock(ctx);
  const unlocked = new Set(ctx.St.prayers?.unlocked || []);
  const slots = (ctx.A.prayerSlots || []).filter((s) => s.type === "CombatPrayer").map((s) => ({ id: s.id, open: reqsOk(ctx, s.unlock, L) === true, needs: (s.unlock || []).map(reqText).join(", ") }));
  const byStyle = {};
  for (const [style, st] of Object.entries(styles)) {
    const now = st.now; if (!now) continue;
    const e = ctx.enemy.get(now.enemy), area = areaList(ctx).find((a) => a.id === now.area), dark = area || 0;
    const f0 = evalFight(ctx, L, { ...now.setup, prayers: [] }, e, dark);
    const rows = [];
    for (const p of ctx.A.prayers) {
      if (p.slotType !== "CombatPrayer") continue;
      const f = evalFight(ctx, { ...L }, { ...now.setup, prayers: [p.id] }, e, dark);
      const enemyTurn = /Enemy/.test(p.consumedOn || "");
      // enemy swings while you fight: fighting time per hour / its attack interval
      const enemyAttacksHr = f.enemyAttacksHr ?? (f.attacksHr * f.interval) / (ctx.A.enemies[now.enemy]?.attackInterval || 3000);
      const ptsHr = prayPay(ctx, p, setupItems(now.setup)) * (enemyTurn ? Math.max(0, enemyAttacksHr) : f.attacksHr);
      rows.push({
        id: p.id, name: p.name, level: p.level, unlocked: (unlocked.has(p.id) || (L.Prayer || 1) >= p.level) && reqsOk(ctx, (p.requirements || []).filter((q) => q.type !== "Level"), L) !== false, cost: p.cost?.qty || 0, enemyTurn,
        xpGain: f0.styleXpHr > 0 ? f.styleXpHr / f0.styleXpHr - 1 : 0, dmgCut: f0.dmgHr > 0 ? 1 - f.dmgHr / f0.dmgHr : 0,
        prayerXpHr: f.xpHr.Prayer || 0, ptsHr, effect: prayerEffect(p),
      });
    }
    const useful = rows.filter((r) => r.unlocked && (r.xpGain > 0.005 || r.dmgCut > 0.05)).sort((a, b) => b.xpGain - a.xpGain);
    // bones this enemy always drops, buried: prayer points per hour that come back in
    const bonePtsKill = (e.Drops?.FixedItems || []).reduce((a, d) => a + buryPts(ctx, d.Item, setupItems(now.setup)) * ((d.MinQuantity + d.MaxQuantity) / 2), 0);
    byStyle[style] = { enemy: now.enemy, enemyName: enemyName(ctx, now.enemy), killsHr: f0.killsHr, bonePtsHr: bonePtsKill * f0.killsHr, bone: (e.Drops?.FixedItems || []).map((d) => nameOfId("Item", d.Item)).find((n) => /Bone/.test(n)) || null, rows: rows.sort((a, b) => a.level - b.level), best: useful[0]?.id || null };
  }
  let route;
  let along = null;
  try { along = prayerAlong(ctx, styles, pts + bonePts); } catch (e) { along = { error: String(e && e.stack || e) }; }
  // the route comes after the Melee, Ranged and Magic routes, so it fights with the levels, gear and ranks they end on;
  // `today` (prayerToday) is the same with what you have now, for when one of them is left out of the plan (Settings)
  const ends = fightEnds(ctx, styles), after = !!(ends && along && !along.error);
  route = !after ? routeOr(ctx, styles, pts + bonePts) : along.to >= 99 ? { steps: [], totalHours: 0, pointsNow: along.points } : routeOr(ctx, styles, along.points, along.xp, ends);
  return { afterFights: after, today: null, points: pts, bones, bonePoints: bonePts, level: L.Prayer || 1, xp: ctx.xp.Prayer || 0, active: ctx.St.prayers?.active || [], idle: ctx.St.prayers?.idle || [], slots, byStyle, along, route };
}

// Prayer route to 99. Prayer XP only comes from your hits while a prayer is on (combatstate XP_RULES), and points only
// from burying bones. Each band (a new prayer or slot unlocks) takes the fight + prayer with the most Prayer XP/hr that
// your points (now + bank bones) and that enemy's bones can pay for. It comes after the other styles' routes (fightEnds).
// What a prayer really costs and what a bone really gives, with your bonuses (game code):
//  PrayerStats.ModifyCost: cost = max(1, (long)(base x (1 + PercentPrayerCost) + FlatPrayerCost)); each time it is due,
//  CostPreservationChance rolls to skip paying (ActivePrayerSlot.ActivatedConsumesOnBufferStartedHandler). Prayer XP
//  uses the base cost (CombatPrayerComponent.SlotActiveChangedHandler), so only the points paid change.
//  ItemBuryingStats.GetRewardPerBury: points = max(0, (long)(base x (1 + PercentReward) + FlatReward)).
// Sources: shop, Astrology, pets, guild ranks (the ones in force) and the gear worn for that fight (`gear`).
const PRAY_TYPES = ["Prayer", "ItemBurying", "SlayerTasks"];
// belt: what only counts in the fight you're in (a potion); the rest of your toolbelt (ctx.belt) always does
function prayMods(ctx, gear = [], types = PRAY_TYPES, belt = null) {
  const ids = [...new Set(gear.filter(Boolean).map(short))].sort(), on = [...(ctx.belt || []), ...(belt || [])];
  const key = (types === PRAY_TYPES ? "" : types[0] + "|") + ctx.rankSig + "|" + ids.join(",") + (belt?.length ? "|" + belt.join(",") : "");
  ctx.prayModC = ctx.prayModC || new Map();
  if (!ctx.prayModC.has(key)) {
    // the same list collectCombatBonuses gives (worn pieces, sets, then the rest), from parts worked out once each
    const P = modParts(ctx, types), worn = new Set([...(ctx.baseBON.equipped || []), ...ids]), keep = [], skipped = [];
    const put = (x) => { keep.push(...x); skipped.push(...x.skipped); };
    for (const id of worn) put(P.item(id));
    for (const id of on) put(P.belt(id));
    for (const s of P.sets) { let have = 0; for (const i of s.items) if (worn.has(i)) have++; for (const t of s.tiers) if (have >= t.n) put(t.list); }
    put(P.rest(ctx.rankSig));
    keep.skipped = skipped;
    ctx.prayModC.set(key, keep);
  }
  return ctx.prayModC.get(key);
}
function modParts(ctx, types) {
  ctx.modPartC = ctx.modPartC || new Map();
  let P = ctx.modPartC.get(types); if (P) return P;
  const sort = (bonuses, src) => CM.sortBonuses(CM.flattenBonuses(bonuses, src), ctx.baseBON, { types });
  const items = new Map(), rests = new Map(), belts = new Map();
  const sets = (ctx.O.EquipmentSetBonus || []).map((set) => ({ items: (set.Items || []).map(short), tiers: (set.Bonuses || []).map((t) => ({ n: t.ItemCount, list: sort(t.Modifiers, "set " + set.Id) })).filter((t) => t.list.length || t.list.skipped.length) })).filter((s) => s.tiers.length);
  P = {
    sets,
    belt: (id) => { if (!belts.has(id)) belts.set(id, sort(ctx.item.get(short(id))?.Capabilities?.["MelvorBase:Toolbelt"]?.Bonuses, "belt " + id)); return belts.get(id); },
    item: (id) => { if (!items.has(id)) items.set(id, sort(ctx.item.get(short(id))?.Capabilities?.["MelvorBase:Equipment"]?.Bonuses, "item " + id)); return items.get(id); },
    rest: (sig) => { if (!rests.has(sig)) rests.set(sig, CM.collectCombatBonuses(ctx.O, { ...ctx.baseBON, ranks: new Set(sig ? sig.split(",") : []), equipped: new Set() }, { types })); return rests.get(sig); },
  };
  ctx.modPartC.set(types, P);
  return P;
}
// Runes or ammo used per attack, with what your gear, upgrades and guild ranks save.
// Runes (MagicSpellStats.ModifyRuneCosts, MagicSpellsComponent.TryConsumeAttackRuneCosts): each rune costs
// max(1, quantity + (int)FlatRuneCost), and RunePreservationChance rolls once per attack to pay nothing.
// Ammo (PlayerComponent.OnAttack): one per hit unless AmmoPreservationChance saves it.
const USE_TYPES = ["MagicSpell", "AmmoConsumption"];
function usePerAttack(ctx, setup) {
  const sp = setup.spell ? ctx.spell.get(setup.spell) : null;
  const w = ctx.gear.get(setup.items.Weapon), need = !sp && w?.requiredAmmo;
  // thrown weapons (javelins, boomerangs, throwing hammers) are their own ammo
  const ammo = !need ? null : w.ammoType === need ? setup.items.Weapon : setup.items.Ammo || null;
  if (!sp && !ammo) return [];
  const key = ctx.rankSig + "|" + wornOf(setup).raw + "|" + (setup.spell || "") + "|" + setup.stance + "|" + (setup.prayers || []).join("+") + "|" + (setup.belt || []).join(",");
  ctx.useC = ctx.useC || new Map();
  const known = ctx.useC.get(key); if (known) return known;
  ctx.useC.set(key, usePerAttack1(ctx, setupItems(setup), sp, ammo, setup));
  return ctx.useC.get(key);
}
function usePerAttack1(ctx, ids, sp, ammo, setup) {
  const m0 = prayMods(ctx, ids, USE_TYPES, setup.belt), fc = { stance: setup.stance, prayers: setup.prayers, items: setup.items, twoH: twoHanded(ctx, setup.items?.Weapon), spell: setup.spell };
  const m = [...m0, ...(m0.skipped || []).filter((b) => FIGHT_COND.has(short(b.condition?.Type || "")) && condOk(b.condition, fc))];
  const sum = (type, name, q) => m.reduce((a, b) => a + (b.type === type && b.name === name && ["Spell", "Element", "Rune", "AmmoType"].every((k) => !b.ctx?.[k] || short(b.ctx[k]) === short(q[k] || "")) ? b.value : 0), 0);
  const chance = (x) => 1 - Math.max(0, Math.min(1, x));
  if (ammo) return [{ id: full(ammo), qty: chance(sum("AmmoConsumption", "AmmoPreservationChance", { AmmoType: ctx.gear.get(ammo)?.ammoType || "" })) }];
  const q = { Spell: sp.Id, Element: sp.Element || "" }, keep = chance(sum("MagicSpell", "RunePreservationChance", q));
  return (sp.RuneCosts || []).map((r) => ({ id: r.Item, qty: Math.max(1, r.Quantity + Math.trunc(sum("MagicSpell", "FlatRuneCost", { ...q, Rune: r.Item }))) * keep }));
}
// how many times an hour that is paid: runes once per attack, however many hits it has (PlayerComponent.CanAttack only
// asks for them before the first), ammo for every hit (a boomerang's throw and return are two)
const paysHr = (setup, f) => (setup.spell ? f.attacksHr : f.shotsHr ?? f.attacksHr) || 0;
// the same for a whole fight of `hours`
// the food it eats too: auto-eat heals what the enemy takes off you, one food at a time (the food you have selected)
const foodUse = (ctx, f, hours) => { const fd = ctx.St.food; return fd?.item && fd.baseHealing > 0 && f.dmgHr > 0 ? [{ id: "MelvorBase:" + short(fd.item), qty: (f.foodHr ?? f.dmgHr / fd.baseHealing) * hours, food: true }] : []; };
const usesFor = (ctx, setup, f, hours) => (hours > 0 ? [...usePerAttack(ctx, setup).map((u) => ({ id: u.id, qty: u.qty * paysHr(setup, f) * hours })), ...foodUse(ctx, f, hours)] : []);
const addUses = (a, b) => { const out = (a || []).map((x) => ({ ...x })); for (const u of b || []) { const o = out.find((x) => x.id === u.id); if (o) o.qty += u.qty; else out.push({ ...u }); } return out; };
const modSum = (mods, type, name, fits) => mods.reduce((a, b) => a + (b.type === type && b.name === name && fits(b.ctx || {}) ? b.value : 0), 0);
// points one prayer takes, on average, each time it is due
function prayPay(ctx, p, gear) {
  const base = p?.cost?.qty || 0; if (!base) return 0;
  const m = prayMods(ctx, gear);
  const fits = (c) => (!c.Prayer || short(c.Prayer) === p.id) && (!c.SlotType || short(c.SlotType) === p.slotType) && (!c.Component?.Entity || short(c.Component.Entity) === "Combat");
  const cost = Math.max(1, Math.trunc(base * (1 + modSum(m, "Prayer", "PercentPrayerCost", fits)) + modSum(m, "Prayer", "FlatPrayerCost", fits)));
  return cost * (1 - Math.min(1, Math.max(0, modSum(m, "Prayer", "CostPreservationChance", fits))));
}
// prayer points one bone gives when buried
// Slayer coins per kill on a task (SlayerTasksStats.ComputeRewardCurrency): max(1, (long)(0.1 x HP^1.15 x (1 + PercentRewardCurrency)
// + FlatRewardCurrency)), with that master's bonuses (permits, Astrology) and the coin gear worn (Gold Ruby Ring, Beastslayer Gloves)
function taskCoins(ctx, hp, master, gear) {
  const m = prayMods(ctx, gear), fits = (c) => (!c.Master || short(c.Master) === short(master)) && (!c.Currency || short(c.Currency) === "SlayerCoins");
  return CS.slayerCoinsPerKill(hp || 0, modSum(m, "SlayerTasks", "PercentRewardCurrency", fits), modSum(m, "SlayerTasks", "FlatRewardCurrency", fits));
}
function buryPts(ctx, itemId, gear) {
  const q = ctx.item.get(short(itemId))?.Capabilities?.["MelvorBase:Bury"]?.CurrencyGain?.Quantity || 0; if (!q) return 0;
  const m = prayMods(ctx, gear), fits = (c) => !c.Item || short(c.Item) === short(itemId);
  return Math.max(0, Math.trunc(q * (1 + modSum(m, "ItemBurying", "PercentReward", fits)) + modSum(m, "ItemBurying", "FlatReward", fits)));
}
// burnLv: the Firemaking and Smithing levels you have by then. A blessed log or core you can burn pays points too (burnPoints)
function prayerKit(ctx, burnLv = null) {
  const L = { ...ctx.lv };
  const burns = ctx.burns = ctx.burns || require("./gearskills").burnPoints(ctx.O, ctx.BON);
  const canBurn = (id) => { const b = burnLv && burns.get(short(id)); return b && !b.other && Object.entries(b.needs).every(([sk, l]) => (burnLv[sk] ?? L[sk] ?? 1) >= l) ? b : null; };
  // logs and cores one kill drops: the points they burn for, and the hours that takes
  const burnKill = (e) => {
    let pts = 0, h = 0, log = null, qty = 0;
    const add = (id, q) => { const b = canBurn(id); if (b) { pts += b.pts * q; h += b.h * q; qty += q; log = log || b; } };
    for (const d of e.Drops?.FixedItems || []) add(d.Item, (d.MinQuantity + d.MaxQuantity) / 2);
    return { pts, h, qty, log };
  };
  const boneKill = (e, gear) => {
    let v = 0, name = null;
    for (const d of e.Drops?.FixedItems || []) { const b = buryPts(ctx, d.Item, gear); if (b) { v += b * ((d.MinQuantity + d.MaxQuantity) / 2); name = name || nameOfId("Item", d.Item); } }
    for (const t of e.Drops?.ItemTables || []) {
      const W = (t.Table || []).reduce((a, r) => a + (r.Weight || 0), 0) || 1;
      for (const r of t.Table || []) { const b = buryPts(ctx, r.Item, gear); if (b) { v += (t.Chance ?? 1) * ((r.Weight || 0) / W) * b * ((r.MinQuantity + r.MaxQuantity) / 2); name = name || nameOfId("Item", r.Item); } }
    }
    return { pts: v, name };
  };
  const prayers = ctx.A.prayers.filter((p) => p.slotType === "CombatPrayer" && reqsOk(ctx, (p.requirements || []).filter((q) => q.type !== "Level"), L) !== false);
  const pById = new Map(prayers.map((p) => [p.id, p]));
  const slotDefs = (ctx.A.prayerSlots || []).filter((s) => s.type === "CombatPrayer");
  const slotsAt = (lvl) => slotDefs.filter((s) => reqsOk(ctx, s.unlock, { ...L, Prayer: lvl }) === true).length;
  // points a prayer set drains per hour: its cost on each of your attacks, or each of the enemy's (Prayer.ConsumesOn)
  const ptsHrOf = (f, ids, gear) => ids.reduce((a, id) => { const p = pById.get(id); return a + prayPay(ctx, p, gear) * (/Enemy/.test(p?.consumedOn || "") ? f.enemyAttacksHr || 0 : f.attacksHr || 0); }, 0);
  return { boneKill, burnKill, prayers, pById, slotsAt, ptsHrOf };
}

// Keep a prayer on while training Melee / Ranged / Magic. Walks every combat route step in Plan order (shortest style
// first, as master.js orders them: by fight hours. Making runes and arrows trains other skills that go to 99 anyway, and
// counting it made the whole game 300 h longer) and gives each the prayer (or pair) with the most Prayer XP/hr it can afford for
// the whole step, else the most XP per point until the points run out. The step's own hours stay as they are.
function prayerAlong(ctx, styles, pointsNow) {
  const K = prayerKit(ctx);
  let x = ctx.xp.Prayer || 0, P = pointsNow;
  const order = Object.keys(styles).filter((s) => styles[s].route?.steps?.length && !styles[s].route.error).sort((a, b) => styles[a].route.totalHours - styles[b].route.totalHours);
  const from = levelOfXp(x);
  for (const style of order) {
    for (const q of styles[style].route.steps) {
      if (!(q.hours > 0.004) || !q._setup) continue;
      const e = ctx.enemy.get(q.enemy); if (!e) continue;
      const dark = areaList(ctx).find((a) => a.id === q.area) || 0;
      const lvl = levelOfXp(x), open = K.prayers.filter((p) => (p.level || 1) <= lvl);
      const plain = evalFight(ctx, q._L, { ...q._setup, prayers: [] }, e, dark, true).killsHr || 0;
      // H: the step's time with it on (the same kills, quicker when the prayer adds damage)
      const ev = (ids) => { const f = evalFight(ctx, q._L, { ...q._setup, prayers: ids }, e, dark, true); return f.safe && f.killsHr > 0 && f.xpHr.Prayer > 0 ? { ids, H: q.hours * (plain > 0 ? plain / f.killsHr : 1), xpHr: f.xpHr.Prayer, ptsHr: K.ptsHrOf(f, ids, setupItems(q._setup)), boneHr: K.boneKill(e, setupItems(q._setup)).pts * f.killsHr } : null; };
      let opts = open.map((p) => ev([p.id])).filter(Boolean);
      if (K.slotsAt(lvl) >= 2) { const s3 = opts.slice().sort((a, b) => b.xpHr - a.xpHr).slice(0, 3); for (let i = 0; i < s3.length; i++) for (let j = i + 1; j < s3.length; j++) { const o = ev([s3[i].ids[0], s3[j].ids[0]].sort()); if (o) opts.push(o); } }
      let best = null;
      for (const o of opts) if (P + (o.boneHr - o.ptsHr) * o.H >= 0 && (!best || o.xpHr > best.xpHr)) best = { ...o, h: o.H };
      if (!best) { // nothing lasts the whole step: the most XP per point, until the points run out
        for (const o of opts) { const net = o.ptsHr - o.boneHr, h = Math.min(o.H, P / net); if (h > 0.05 && (!best || o.xpHr / net > best.xpHr / (best.ptsHr - best.boneHr))) best = { ...o, h }; }
      }
      if (!best) { q.prayer = null; continue; }
      const gain = best.xpHr * best.h;
      // the Prayer level it takes (its own level, and a second slot for a pair): the page says so until you're there
      let need = Math.max(1, ...best.ids.map((id) => K.pById.get(id)?.level || 1)); while (need < lvl && K.slotsAt(need) < best.ids.length) need++;
      q.prayer = { need, ids: best.ids, names: best.ids.map((id) => K.pById.get(id)?.name || nice(id)), xpHr: best.xpHr, hours: best.h, partial: best.h < best.H - 0.01, ptsHr: best.ptsHr, boneHr: best.boneHr, xp: gain, levelFrom: lvl, levelTo: levelOfXp(x + gain) };
      P += (best.boneHr - best.ptsHr) * best.h; x += gain;
    }
  }
  return { order, from, xp: x, gained: x - (ctx.xp.Prayer || 0), to: levelOfXp(x), points: P };
}

// how you stand once the styles' routes are done: combat levels, the setups each style trained its skills with last, tasks done
function fightEnds(ctx, styles) {
  const lv = { ...ctx.lv }, setups = {}, routes = []; let hp = ctx.xp.Hitpoints || 0;
  for (const [style, st] of Object.entries(styles)) {
    const R = st.route; if (!R?.steps?.length || R.error) continue;
    const sets = new Map(); routes.push(R);
    for (const s of R.steps) {
      for (const [k, v] of Object.entries({ ...s._L, [s.skill]: s.to })) if (k !== "Hitpoints" && k !== "Prayer" && COMBAT.includes(k) && v > (lv[k] || 1)) lv[k] = v;
      hp += (s.hpXpHr || 0) * (s.hours || 0) + (s.stopXp?.Hitpoints || 0);
      if (s._setup) sets.set(s.skill, s._setup);
    }
    for (const [k, v] of Object.entries(R.endLevels || {})) if (v > (lv[k] || 1)) lv[k] = v;
    setups[style] = [...sets.values()];
  }
  if (!routes.length) return null;
  lv.Hitpoints = Math.max(lv.Hitpoints || 1, Math.min(99, levelOfXp(hp)));
  return { lv, setups, done: fightTasks(routes) };
}
const addBurn = (a, b) => { const out = (a || []).map((x) => ({ ...x })); for (const q of b) { const o = out.find((x) => x.id === q.id); if (o) { o.qty += q.qty; o.pts += q.pts; o.hours += q.hours; } else out.push({ ...q }); } return out; };
function prayerRoute(...a) { try { return prayerRoute1(...a); } finally { a[0].countMaking = 0; setRanks(a[0], a[0].baseRanks); } }
function prayerRoute1(ctx, styles, pointsNow, xpStart = ctx.xp.Prayer || 0, ends = null) {
  const L = { ...ctx.lv, ...(ends?.lv || {}), Prayer: levelOfXp(xpStart) };
  const ranks = rankWalk(ctx, "Prayer", ends?.done || []); ranks.at(L.Prayer);
  // after the other fights Firemaking goes first (master.js), so the logs its trees drop can be burned for points
  const made = Object.values(ctx.craftAll || {}), burnLv = ends ? { Firemaking: 99, Smithing: Math.max(ctx.lv.Smithing || 1, ...made.map((x) => Math.max(x?.Smithing || 1, ...(x?._by || []).map((e) => e.main.Smithing || 1)))) } : { Firemaking: ctx.lv.Firemaking || 1, Smithing: ctx.lv.Smithing || 1 };
  const { boneKill, burnKill, prayers, pById, slotsAt, ptsHrOf } = prayerKit(ctx, burnLv);
  const cheapest = prayers.filter((p) => (p.level || 1) <= (L.Prayer || 1)).sort((a, b) => (a.cost?.qty || 0) - (b.cost?.qty || 0))[0] || prayers[0];
  if (!cheapest) return { steps: [], totalHours: 0, stuck: "no combat prayers" };
  // fights: the setup you own per style, on every enemy you can reach; keep the best few for Prayer XP and for bones
  const fights = [];
  // what counts is Prayer XP per hour with the making of the runes or ammo the fight uses
  ctx.countMaking = ctx.making ? 1 : 0;
  for (const [style, st] of Object.entries(styles)) {
    const own = !st.now?.setup || st.now.fromPlan ? [] : [st.now.setup, ...Object.values(st.perSkill || {}).map((p) => p?._setup)];
    const try_ = [...(ends?.setups[style] || []), ...own]; if (!try_.length) continue;
    // every setup you own that's best for something: the one for the most XP isn't always the one for Prayer
    const sets = new Map(); for (const su of try_) if (su) { const k = su.stance + "|" + Object.entries(su.items || {}).filter(([, v]) => v).map(([a, b]) => a + ":" + b).sort().join(",") + "|" + (su.spell || ""); if (!sets.has(k)) sets.set(k, su); }
    for (const [k, su] of sets) for (const { e, area } of enemyPool(ctx, L)) {
      const f = evalFight(ctx, L, { ...su, prayers: [cheapest.id] }, e, area, true);
      if (!(f.killsHr > 0) || !f.safe) continue;
      const bk = boneKill(e, setupItems(su));
      fights.push({ style, su, key: e.Id + "|" + style + "|" + k, e, area, xp1: (f.xpHr.Prayer || 0) / (1 + (f.makeHr || 0)), boneHr: bk.pts * f.killsHr, bone: bk.name, burnHr: burnKill(e).pts * f.killsHr });
    }
  }
  if (!fights.length) return { steps: [], totalHours: 0, stuck: "no safe fight" };
  const top = (k, fn) => fights.slice().sort((a, b) => fn(b) - fn(a)).slice(0, k);
  const short_ = [...new Set([...top(6, (x) => x.xp1), ...top(6, (x) => x.boneHr), ...top(6, (x) => Math.min(x.xp1, x.boneHr * 3)), ...top(6, (x) => (x.burnHr > 0 ? x.xp1 : 0)).filter((x) => x.burnHr > 0)])];
  // one (fight, prayer set) -> Prayer XP/hr, points spent/hr, bone points/hr
  const memo = new Map();
  const rate = (fx, ids) => {
    const k = ctx.rankSig + "|" + fx.key + "|" + ids.join("+");
    if (memo.has(k)) return memo.get(k);
    const f = evalFight(ctx, L, { ...fx.su, prayers: ids }, fx.e, fx.area, true);
    const pts = ptsHrOf(f, ids, setupItems(fx.su));
    const r = f.safe && f.killsHr > 0 ? { xpHr: f.xpHr.Prayer || 0, ptsHr: pts, boneHr: boneKill(fx.e, setupItems(fx.su)).pts * f.killsHr, killsHr: f.killsHr, mk: 1 + (f.makeHr || 0) } : null;
    if (r) { const b = burnKill(fx.e); r.burnHr = b.pts * f.killsHr; r.burnH = b.pts > 0 ? b.h / b.pts : 0; }
    if (r) r.netHr = r.xpHr / r.mk;
    memo.set(k, r); return r;
  };
  const marks = [...new Set([...prayers.map((p) => p.level || 1), ...[...Array(99).keys()].filter((l) => l > 1 && slotsAt(l) > slotsAt(l - 1))])].sort((a, b) => a - b);
  const steps = [];
  let lvl = L.Prayer || 1, x = xpStart, P = pointsNow, T = 0, stuck = null;
  let kept = { pts: 0, h: 0, qty: 0, log: null }; // logs from earlier steps you haven't burned: their points, and the hours that takes
  // points a step of h hours is short after your points and its bones -> hours of burning, or null when nothing covers it
  const burnFor = (r, h) => { const need = (r.ptsHr - r.boneHr) * h - P; if (need <= 1e-6) return 0; const own = r.burnHr * h; if (need > own + kept.pts) return null; const a = Math.min(need, own); return a * r.burnH + (need - a > 0 ? (need - a) * (kept.h / kept.pts) : 0); };
  while (lvl < 99 && steps.length < 40) {
    const to = Math.min(99, marks.find((l) => l > lvl) || 99);
    const open = prayers.filter((p) => (p.level || 1) <= lvl);
    const nSlots = Math.max(1, slotsAt(lvl));
    let best = null;
    for (const fx of short_) {
      const singles = open.map((p) => ({ ids: [p.id], r: rate(fx, [p.id]) })).filter((o) => o.r && o.r.xpHr > 0);
      let opts = singles;
      if (nSlots >= 2) { const s4 = singles.slice().sort((a, b) => b.r.xpHr - a.r.xpHr).slice(0, 4); for (let i = 0; i < s4.length; i++) for (let j = i + 1; j < s4.length; j++) { const ids = [s4[i].ids[0], s4[j].ids[0]].sort(); const r = rate(fx, ids); if (r && r.xpHr > 0) opts = [...opts, { ids, r }]; } }
      for (const o of opts) {
        const h = (XP[to] - x) / o.r.xpHr;
        const bh = burnFor(o.r, h); if (bh == null) continue; // your points, the bones you'd bury and the logs you'd burn can't pay for it
        const net = (XP[to] - x) / (h * o.r.mk + bh);
        if (!best || net > best.net) best = { fx, ids: o.ids, r: o.r, h, bh, net };
      }
    }
    if (!best) { stuck = { level: lvl, points: Math.max(0, P) }; break; }
    // stay on the fight you're on unless the new one is clearly faster (no flip-flopping every few levels)
    const prev = steps[steps.length - 1];
    if (prev && !(prev._key === best.fx.key && prev.prayers.join() === best.ids.join())) {
      const fx = short_.find((q) => q.key === prev._key), r = fx && rate(fx, prev.prayers);
      // switching must save at least an hour and 10% of the step
      if (r && r.xpHr > 0 && prev.prayers.every((id) => (pById.get(id)?.level || 1) <= lvl)) { const h = (XP[to] - x) / r.xpHr, bh = burnFor(r, h); if (bh != null && h * r.mk + bh - best.h * best.r.mk - best.bh < Math.max(1, 0.1 * h * r.mk)) best = { fx, ids: prev.prayers, r, h, bh }; }
    }
    // the step shown uses the full fight simulation, not the search estimate
    const f = evalFight(ctx, L, { ...best.fx.su, prayers: best.ids }, best.fx.e, best.fx.area);
    const xpHr = f.xpHr.Prayer > 0 ? f.xpHr.Prayer : best.r.xpHr;
    const h = (XP[to] - x) / xpHr, ptsHr = best.r.ptsHr * (f.killsHr / Math.max(1e-9, best.r.killsHr)), boneHr = boneKill(best.fx.e, setupItems(best.fx.su)).pts * f.killsHr;
    const last = steps[steps.length - 1], uses = usesFor(ctx, best.fx.su, f, h);
    // what's short is burned: this step's logs first, then the ones you kept; the rest is kept
    const bk = burnKill(best.fx.e), kills = f.killsHr * h, own = { pts: bk.pts * kills, h: bk.h * kills, qty: bk.qty * kills, log: bk.log };
    let burn = null;
    { const need = Math.max(0, (ptsHr - boneHr) * h - P), a = Math.min(need, own.pts), b = Math.min(need - a, kept.pts), fa = own.pts > 0 ? a / own.pts : 0, fb = kept.pts > 0 ? b / kept.pts : 0;
      if (a + b > 0.5) burn = [[own, fa], [kept, fb]].filter(([, k]) => k > 0).map(([o, k]) => ({ id: o.log.id, item: o.log.name, qty: o.qty * k, pts: o.pts * k, hours: o.h * k }));
      P += a + b; kept = { pts: own.pts * (1 - fa) + kept.pts * (1 - fb), h: own.h * (1 - fa) + kept.h * (1 - fb), qty: own.qty * (1 - fa) + kept.qty * (1 - fb), log: own.log || kept.log }; }
    const burnHours = (burn || []).reduce((s, q) => s + q.hours, 0); T += burnHours;
    if (last && last._key === best.fx.key && last.prayers.join() === best.ids.join()) { last.to = to; last.hours += h; last.uses = addUses(last.uses, uses); last.pointsAfter = P + (boneHr - ptsHr) * h; if (burn) { last.burnHours = (last.burnHours || 0) + burnHours; last.burn = addBurn(last.burn, burn); } }
    else steps.push({
      _key: best.fx.key, from: lvl, to, hours: h, uses, xpHr, style: best.fx.style, enemy: best.fx.e.Id, enemyName: enemyName(ctx, best.fx.e.Id), area: best.fx.area.id, areaName: best.fx.area.name,
      stance: best.fx.su.stance, weapon: setupOut(ctx, best.fx.su).items?.Weapon?.name || null, prayers: best.ids, prayerNames: best.ids.map((id) => pById.get(id)?.name || nice(id)),
      ptsHr, boneHr, bone: boneKill(best.fx.e, setupItems(best.fx.su)).name, pointsAfter: P + (boneHr - ptsHr) * h, burn: burn || undefined, burnHours: burnHours || undefined,
    });
    P += (boneHr - ptsHr) * h; T += h; x = XP[to]; lvl = to;
    steps[steps.length - 1].keep = own.log && kept.qty >= 1 ? { id: kept.log.id, item: kept.log.name, qty: Math.round(kept.qty) } : undefined; // for the steps after
    const up = ranks.at(lvl); if (up.length) { const q = steps[steps.length - 1]; q.ranks = [...(q.ranks || []), ...up]; } // on from the next step
  }
  for (const q of steps) delete q._key;
  return { steps, totalHours: T, pointsNow, stuck };
}

// ---- main ----
// the context every combat plan part starts from (also used on its own by the helper threads: plan-helper.js)
function planCtx(O, c, BON, opts = {}) {
  const ctx = makeCtx(O, c, BON);
  ctx.making = opts.making || null; // hours to make each rune and arrow (supply.js makingHours)
  ctx.craftAll = opts.craft || null; // { style: { skill: level } } when its turn comes (styleRoutePair)
  try { ctx.guildSpecs = guildSpecs(ctx, c); } catch (e) { ctx.guildSpecs = []; ctx.guildErr = String(e); }
  try { ctx.guildRanks = guildRankState(ctx, c, opts.guildEarned); } catch (e) { ctx.guildRanks = {}; ctx.guildErr = (ctx.guildErr ? ctx.guildErr + " | " : "") + String(e); }
  return ctx;
}
// The levels that make gear, as the whole-game plan has them when a style's turn comes (opts.craft, from master.js): a
// style after 1,000 hours of other skills isn't fought in what you can smith today. Only those above today's count.
const FIGHT_SKILLS = new Set([...COMBAT, "Prayer", "Slayer"]);
function craftLevels(ctx, lv) {
  const out = {};
  for (const [k, v] of Object.entries(lv || {})) if (k !== "_by" && !FIGHT_SKILLS.has(k) && v > (ctx.lv[k] || 1)) out[k] = v;
  return Object.keys(out).length ? out : null;
}
// the levels where something wearable opens, per skill that makes or asks for it: between two of them nothing changes
function craftMarks(ctx) {
  const m = {}, add = (sk, l) => { if (sk && l > 1 && !FIGHT_SKILLS.has(sk)) (m[sk] = m[sk] || new Set()).add(l); };
  for (const g of ctx.gear.values()) {
    if (!g.slots?.length) continue;
    for (const r of g.sources.craft || []) for (const q of r.requirements || []) if (q.type === "Level") add(q.skill, q.level);
    for (const [sk, l] of Object.entries(g.levelReqs || {})) add(sk, l);
  }
  return Object.fromEntries(Object.entries(m).map(([k, v]) => [k, [...v].sort((a, b) => a - b)]));
}
// one style's route to 99: an XP-only pass (which guild tasks the main fights finish anyway), then the guild pass
function useCraft(ctx, lv) { ctx.craft = lv; ctx.craftKey = lv ? JSON.stringify(lv) : ""; }
function styleRoutePair(ctx, style) {
  // the route's fight corrections stay its own: which thread made it must not change what's planned after it
  const keep = ctx.simF; ctx.simF = new Map();
  try { const r = styleRoutePair1(ctx, style); r.craft = ctx.craftAll?.[style] ? usedCraft(ctx, r) : null; r.gearFrom = gearFrom(ctx, style); return r; } finally { ctx.simF = keep; useCraft(ctx, null); }
}
// whose gear the style lives on: per crafting skill, the share of its speed that is lost when that skill stays where it is today
// (master.js weighs it: a style can wait until the skill that makes its gear is done)
function gearFrom(ctx, style) {
  const all = Object.fromEntries(Object.keys(craftMarks(ctx)).map((k) => [k, 99])), out = {}, AT = [80, 99];
  const best = (lv, l) => { useCraft(ctx, craftLevels(ctx, lv)); const L = { ...ctx.lv, ...lv }; for (const k of COMBAT) L[k] = Math.max(l, L[k] || 1); return bestTraining(ctx, L, style, "any", "plan", null); };
  ctx.countMaking = ctx.making && style !== "Melee" ? 1 : 0;
  try {
    for (const l of AT) {
      const top = best(all, l), s0 = top ? score(top.f, "any") : 0; if (!(s0 > 0)) continue;
      for (const sk of Object.keys(usedCraft(ctx, { steps: [{ _setup: top.setup, _craft: all }] }) || {})) { const o = best({ ...all, [sk]: ctx.lv[sk] || 1 }, l); out[sk] = (out[sk] || 0) + Math.max(0, 1 - (o ? score(o.f, "any") : 0) / s0) / AT.length; }
    }
  } finally { ctx.countMaking = 0; }
  return Object.fromEntries(Object.entries(out).filter(([, v]) => v > 0.005).map(([k, v]) => [k, +v.toFixed(4)]));
}
// which of those levels the route's gear really counts on: { skill: level } of what you couldn't make today
function usedCraft(ctx, r) {
  const out = {};
  for (const st of r.steps) for (const id of setupItems(st._setup)) {
    if ((ctx.owned[id] || 0) > 0) continue;
    const g = ctx.gear.get(id), ways = (g?.sources.craft || []).filter((x) => reqsOk(ctx, x.requirements, st._craft) === true);
    if (!ways.length || ways.some((x) => reqsOk(ctx, x.requirements, null) === true)) continue;
    for (const q of ways[0].requirements || []) if (q.type === "Level" && (ctx.lv[q.skill] || 1) < q.level) out[q.skill] = Math.max(out[q.skill] || 0, q.level);
  }
  return Object.keys(out).length ? out : null;
}
function styleRoutePair1(ctx, style) {
  const base = styleRoute(ctx, style, { xpOnly: true });
  const r = styleRoute(ctx, style, { natural: new Set(base.mainDone) });
  r.baseHours = base.totalHours; r.baseUnfinished = base.unfinished;
  delete r.mainDone;
  return r;
}
// opts.styleRoutes(styles) -> { style: route } lets the caller plan the routes elsewhere (other threads); missing ones are planned here
function combatPlan(O, c, BON, opts = {}) {
  const t0 = Date.now();
  const ctx = planCtx(O, c, BON, opts);
  const perf = {}; let pt = Date.now(); const mark = (k) => { const n = Date.now(); perf[k] = (perf[k] || 0) + n - pt; pt = n; }; // where the time goes (returned as perf)
  const L = { ...ctx.lv };
  const routes = opts.startRoutes ? opts.startRoutes(Object.keys(STYLE_SKILLS)) : null;
  // what you're doing right now, with exactly your gear, stance and prayers
  let current = null;
  try {
    const e = ctx.enemy.get(ctx.St.area?.enemy);
    if (e) {
      const area = areaList(ctx).find((a) => a.id === ctx.St.area.area);
      const setup = { items: { ...ctx.equipped }, stance: ctx.St.stance?.stance, prayers: ctx.St.prayers?.active || [], spell: ctx.St.magic?.spell || null, belt: ctx.beltNow };
      if (!setup.stance) setup.stance = stanceFor(ctx, setup.items.Weapon, "any", "Melee");
      const f = evalFight(ctx, L, setup, e, area || 0);
      // the same fight with your prayers the other way (out of points, or paid for again): they switch by themselves
      // while you fight, so the rate check needs both without a new plan
      const lootOf = (s) => (({ items, gold }) => ({ items, gold }))(lootPerKill(ctx, e, playerChar(ctx, L, s, e, short((e.Stances || []).at(-1)?.Stance || "Stab"), area || 0).bonuses));
      const idle = ctx.St.prayers?.idle || [], s2 = setup.prayers.length || idle.length ? { ...setup, prayers: idle.length ? [...setup.prayers, ...idle] : [] } : null, f2 = s2 && evalFight(ctx, L, s2, e, area || 0);
      // a rare event: what it adds to this fight, started or not
      const evId = ctx.event && "event:" + ctx.event.id, rest = setup.belt.filter((x) => x !== evId), sumX = (x) => Object.values(x?.xpHr || {}).reduce((a, v) => a + v, 0);
      const evGain = evId ? sumX(evalFight(ctx, L, { ...setup, belt: [...rest, evId] }, e, area || 0)) / Math.max(1e-9, sumX(evalFight(ctx, L, { ...setup, belt: rest }, e, area || 0))) - 1 : null;
      const style = ctx.stance.get(setup.stance)?.CombatStyle ? short(ctx.stance.get(setup.stance).CombatStyle) : "Melee";
      const trains = Object.keys(ctx.A.stances.find((s) => s.id === setup.stance)?.xpPerDamage || {}).filter((k) => k !== "Hitpoints");
      const skill = trains.length === 1 ? trains[0] : "any";
      // the same fight with the best of what you own
      const su = bestSetup(ctx, L, style, skill, { e, area }, "owned", setup);
      const fb = su ? evalFight(ctx, L, { ...su, prayers: setup.prayers, belt: setup.belt }, e, area || 0) : null;
      current = {
        enemy: e.Id, enemyName: enemyName(ctx, e.Id), area: area?.id, areaName: area?.name, style, stance: setup.stance, trains,
        setup: setupOut(ctx, setup), prayers: setup.prayers, fight: fightOut(ctx, f), loot: lootOf(setup), ...(evId ? { event: { id: ctx.event.id, on: ctx.event.on, gain: evGain } } : {}),
        other: f2 ? { prayers: s2.prayers, fight: { xpHr: f2.xpHr, killsHr: f2.killsHr }, loot: lootOf(s2) } : null,
        swap: su && fb && score(fb, skill) > score(f, skill) * 1.01 ? { setup: setupOut(ctx, su), changes: changesFrom(ctx, setup, su, style), fight: fightOut(ctx, fb), gain: score(fb, skill) / Math.max(1e-9, score(f, skill)) - 1 } : null,
      };
    }
  } catch (e) { current = { error: String(e && e.stack || e) }; }
  mark("setup+current");
  const styles = {};
  for (const style of Object.keys(STYLE_SKILLS)) {
    try {
      const skills = STYLE_SKILLS[style];
      let now = bestTraining(ctx, L, style, "any", "owned");
      if (!now) { now = bestTraining(ctx, L, style, "any", "plan"); if (now) now = { ...now, fromPlan: true }; }
      const perSkill = {};
      for (const s of skills) {
        const tr = bestTraining(ctx, L, style, s, now?.fromPlan ? "plan" : "owned", now);
        perSkill[s] = tr ? { _setup: tr.setup, enemy: tr.enemy, enemyName: enemyName(ctx, tr.enemy), area: tr.area, areaName: areaName(ctx, tr.area), stance: tr.setup.stance, setup: setupOut(ctx, tr.setup), fight: fightOut(ctx, tr.f), changes: changesFrom(ctx, { items: ctx.equipped }, tr.setup, style), hoursTo99: hoursFor(s, L, ctx.xp[s] || 0, 99, tr.f.xpHr[s] || 0) } : null;
      }
      const main = skills.length === 1 ? skills[0] : "any";
      styles[style] = {
        skills, levels: Object.fromEntries(skills.map((s) => [s, L[s] || 1])),
        now: now ? { enemy: now.enemy, enemyName: enemyName(ctx, now.enemy), area: now.area, areaName: areaName(ctx, now.area), setup: now.setup, view: setupOut(ctx, now.setup), uses: usesFor(ctx, now.setup, now.f, 1), fight: fightOut(ctx, now.f), changes: changesFrom(ctx, { items: ctx.equipped }, now.setup, style), fromPlan: now.fromPlan || false } : null,
        perSkill,
        upgrades: now ? upgradesFor(ctx, style, main, now) : [],
      };
    } catch (e) { styles[style] = { error: String(e && e.stack || e) }; }
    mark("now:" + style);
  }
  let far = {};
  try { far = (routes ? routes(ctx) : opts.styleRoutes && opts.styleRoutes(Object.keys(STYLE_SKILLS).filter((s) => !styles[s].error), ctx)) || {}; } catch (e) { far = {}; }
  for (const style of Object.keys(STYLE_SKILLS)) {
    if (styles[style].error) continue;
    try { styles[style].route = far[style] || styleRoutePair(ctx, style); }
    catch (e) { styles[style].route = { error: String(e && e.stack || e) }; }
    mark("route:" + style);
  }
  let slayer = null, prayer = null, gpTable = null;
  try { gpTable = gpTableOf(ctx, styles); } catch (e) { gpTable = { error: String(e && e.stack || e) }; }
  mark("gpTable");
  let parts = {};
  try { parts = (opts.parts && opts.parts(HUNT.key === huntKey(ctx) ? PARTS.filter((k) => k !== "hunt") : PARTS, ctx, styles)) || {}; } catch (e) { parts = {}; }
  if (HUNT.key === huntKey(ctx)) parts.hunt = { v: HUNT.v };
  for (const k of PARTS) if (!parts[k]) parts[k] = planPart(ctx, styles, k);
  if (parts.hunt.v && !parts.hunt.v.error) { HUNT.key = huntKey(ctx); HUNT.v = parts.hunt.v; }
  for (const [s, l] of Object.entries(parts.prayer.marks || {})) l.forEach((x, i) => { if (x !== undefined) styles[s].route.steps[i].prayer = x; });
  slayer = parts.slayer.v; prayer = parts.prayer.v; if (prayer?.afterFights) prayer.today = parts.prayerToday.v; const gear = parts.gear.v?.error ? null : parts.gear.v, hunt = !parts.hunt.v || parts.hunt.v.error ? null : { ...parts.hunt.v, ...routeKills(ctx, styles) }; const guild = parts.guild.v; guildXp(guild, prayer, slayer);
  mark("slayer+prayer+guild");
  let nodes = {}; try { nodes = nodeGains(ctx, styles); } catch (e) { nodes = {}; }
  mark("nodes");
  let charms = {}; try { charms = charmGains(ctx, styles); } catch (e) { charms = {}; }
  mark("charms");
  for (const st of Object.values(styles)) { if (st.now) delete st.now.setup; for (const p of Object.values(st.perSkill || {})) if (p) delete p._setup; for (const q of st.route?.steps || []) { delete q._setup; delete q._craft; delete q._L; delete q._T; delete q._same; } } // internal
  return {
    levels: Object.fromEntries([...COMBAT, "Prayer", "Slayer"].map((k) => [k, L[k] || 1])),
    hp: { now: ctx.St.hp, max: ctx.St.maxHpBase },
    food: ctx.St.food ? { id: ctx.St.food.item, name: ctx.St.food.name, heal: ctx.St.food.baseHealing, qty: ctx.St.food.inBank } : null,
    equipped: setupOut(ctx, { items: ctx.equipped }),
    current, styles, slayer, prayer, gpTable, guild, enemyInfo: enemyInfo(ctx, { current, styles, slayer, prayer }),
    rules: { safeHit: ctx.eatShare, foodBars: FOOD_BARS }, craftMarks: craftMarks(ctx), nodeGains: nodes, charms, gear, hunt,
    foeAreas: Object.fromEntries(areaList(ctx).flatMap((a) => a.enemies.map((e) => [enemyName(ctx, e), a.name]))), // where each enemy is, for the page
    places: Object.fromEntries([...(ctx.O.CombatArea || []), ...(ctx.O.Dungeon || [])].filter((a) => a.Effect || a.Passives?.length).map((a) => [a.DisplayName || a.Id, SIM.describeArea(ctx.O, a, areaOff(ctx, a))]).filter(([, w]) => w)), // what a place does to every fight there
    computeMs: Date.now() - t0, perf: (mark("enemyInfo+out"), perf), simStats: { n: ctx.simN || 0, ms: ctx.simMs || 0 },
  };
}

// charms from the Agility shop (Marks): each style's route to 99 fought again with the charm on. Per style, per charm: the
// hours the fights take, the hours the charm takes off, and how many it uses (one per attack you make, or per attack you
// take in that style: CharacterAttacked and CharacterDefended, both raised once per attack in PerformAttack)
function charmGains(ctx, styles, lasting = null) { // lasting: the same for pieces that never run out
  const out = {}, areas = areaList(ctx), L0 = lasting || usedUp(ctx.O).filter((x) => /CombatUtility$/.test(x.slot));
  for (const [style, st] of Object.entries(styles)) {
    const steps = (st.route?.steps || []).filter((q) => q.hours > 0 && q._setup && q._L && ctx.enemy.get(q.enemy)); if (!steps.length) continue;
    for (const x of L0) {
      const of = short(x.on?.Data?.Conditions?.[0]?.Data?.Style || ""), mine = short(x.on?.Type) === "CharacterAttacked"; if (mine && of && of !== style) continue;
      let h = 0, saved = 0, used = 0;
      for (const q of steps) {
        const e = ctx.enemy.get(q.enemy), area = areas.find((a) => a.id === q.area) || 0, a = evalFight(ctx, q._L, q._setup, e, area, true), b = evalFight(ctx, q._L, { ...q._setup, belt: [...(q._setup.belt || []), x.id] }, e, area, true);
        const va = score(a, q.skill), vb = score(b, q.skill); if (!(va > 0) || !(vb > 0)) continue;
        const now = q.hours * va / vb; h += q.hours; saved += q.hours - now;
        if (x.on) used += now * (mine ? b.shotsHr ?? b.attacksHr : !of || CM.enemyStyleOf(ctx.O, e, short(e.Stances?.[0]?.Stance || "Stab")) === of ? b.enemyAttacksHr : 0);
      }
      if (h > 0) (out[style] = out[style] || []).push(lasting ? { id: x.id, name: x.name, h, saved } : { id: x.id, name: x.name, h, saved, used, marks: used / x.qty * x.marks });
    }
  }
  return out;
}

// what each star node you don't have would add to the XP/hr of every combat skill: the fights your route has to 99, fought
// again with the node and averaged by their hours (today's fight alone misleads: +4 Magic levels are +16% at Magic 1 and
// 2% at 20). { now: { nodeId: { skill: gain } }, "Magic 20": … }: the same from the level a node asks for. Only the ones
// that help. A node whose effect is a special (MeleeChaining, Safety...) is left out: fights don't play nodes' specials.
function nodeGains(ctx, styles) {
  const out = { now: {} }, seen = new Map(), cur = { baseB: ctx.baseB }; for (const k of RANK_CACHES) cur[k] = ctx[k];
  const marks = {}; // the levels nodes ask for, above yours
  for (const n of ctx.O.AstrologyNode || []) for (const r of n.UnlockRequirements || []) if (short(r.Type) === "Level") { const s = short(r.Data?.Component?.Entity); if (r.Data.Level > (ctx.lv[s] || 1)) (marks[s] = marks[s] || new Set()).add(r.Data.Level); }
  const fights = {}, areas = areaList(ctx), xpB = (skill) => 1 + (CM.xpModsFromBonuses(ctx.baseB)[skill]?.pct || 0);
  const rate = (f, skill) => score(evalFight(ctx, f.L, f.setup, f.e, f.area, true), skill);
  for (const st of Object.values(styles)) for (const [skill, p] of Object.entries(st.perSkill || {})) {
    const add = (L, setup, e, area, h, to) => { const x = { L, setup, e: ctx.enemy.get(e), area: areas.find((q) => q.id === area) || 0, h, to }; x.v = x.e ? rate(x, skill) : 0; if (x.v > 0) (fights[skill] = fights[skill] || []).push(x); };
    for (const q of st.route?.steps || []) if (q.skill === skill && q.hours > 0 && q._setup && q._L) add(q._L, q._setup, q.enemy, q.area, q.hours, q.to);
    if (!fights[skill] && p?._setup) add(ctx.lv, p._setup, p.enemy, p.area, 1, 99);
    if (fights[skill]) for (const l of marks[skill] || []) out[skill + " " + l] = {};
  }
  const soft = ["Prayer", "Slayer"].map((s) => [s, xpB(s)]);
  try {
    for (const n of ctx.O.AstrologyNode || []) {
      if (ctx.baseBON.nodes?.has(n.Id)) continue;
      const key = JSON.stringify(n.Bonuses);
      if (!seen.has(key)) {
        const g = {}, put = (at, s, x) => { if (x > 1e-4) (g[at] = g[at] || {})[s] = x; }; seen.set(key, g);
        ctx.baseB = CM.collectCombatBonuses(ctx.O, { ...ctx.baseBON, ranks: ctx.baseRanks, nodes: new Set([...(ctx.baseBON.nodes || []), n.Id]) }, { belt: ctx.belt });
        if (ctx.baseB.length + ctx.baseB.skipped.length > cur.baseB.length + cur.baseB.skipped.length) {
          for (const k of RANK_CACHES) ctx[k] = new Map();
          for (const [s, list] of Object.entries(fights)) {
            const r = list.map((f) => ({ to: f.to, h: f.h, h2: f.h * f.v / rate(f, s) }));
            const from = (l) => { let h = 0, h2 = 0; for (const x of r) if (x.to > l) { h += x.h; h2 += x.h2; } return h2 > 0 ? h / h2 - 1 : 0; };
            put("now", s, from(0)); for (const l of marks[s] || []) put(s + " " + l, s, from(l));
          }
          for (const [s, b] of soft) put("now", s, xpB(s) / b - 1);
        }
      }
      for (const [at, x] of Object.entries(seen.get(key))) (out[at] = out[at] || {})[n.Id] = x;
    }
  } finally { ctx.baseB = cur.baseB; for (const k of RANK_CACHES) ctx[k] = cur[k]; }
  return out;
}

// fight rates for the Mastery Guild page: every enemy you can reach x each style you own gear for x each stance that weapon has,
// every dungeon (one run, in your default stance), and the best XP/hr per combat skill
function guildFights(ctx, styles) {
  const L = { ...ctx.lv }, rows = [], dungeons = [], drops = {}, xp = {}, questRows = [];
  // prayers that go through the most points in a fight, one per open prayer slot (each counts its own cost every time it's due)
  const K = prayerKit(ctx), slots = K.slotsAt(L.Prayer || 1);
  const can = K.prayers.filter((p) => (L.Prayer || 1) >= p.level && p.cost?.qty > 0);
  const prayOf = (f) => {
    const by = can.map((p) => ({ p, v: p.cost.qty * (/Enemy/.test(p.consumedOn || "") ? f.enemyAttacksHr || 0 : f.attacksHr || 0) })).sort((a, b) => b.v - a.v).slice(0, slots);
    const prayHr = by.reduce((a, x) => a + x.v, 0), paid = by.reduce((a, x) => a + x.v * (prayPay(ctx, x.p, Object.values(ctx.equipped)) / x.p.cost.qty), 0);
    return { prayHr, prayPaid: prayHr > 0 ? paid / prayHr : 1, prayNames: by.map((x) => x.p.name) };
  };
  const out1 = (f, e) => {
    const sec = f.killsHr > 0 ? 3600 / f.killsHr : Infinity;
    return { xpHr: Object.entries(f.xpHr || {}).reduce((a, [k, v]) => a + (k === "Hitpoints" ? 0 : v), 0), hpXpHr: f.xpHr?.Hitpoints || 0, killsHr: f.killsHr, dmgHr: f.killsHr * ((f.enemyMaxHp || 0) + (f.sim?.enemyHealedPerKill || 0)), evadesHr: (f.enemyAttacksHr || 0) * (1 - (f.enemyHitChance || 0)),
      hitsHr: (f.attacksHr || 0) * (f.hitChance || 0), takenHr: f.dmgHr || 0, ...prayOf(f), minHit: f.minHit, maxHit: f.maxHit, secPerKill: sec, safe: !!(f.safe && f.foodLight), hitSafe: !!f.safe, eatHr: f.foodHr ?? f.dmgHr / (ctx.St.food?.baseHealing || 1e9), foodK: foodK(f) };
  };
  for (const [style, st] of Object.entries(styles)) {
    const su = st.now?.setup; if (!su) continue;
    // each stance with the first of your setups (best overall, then best per skill) whose weapon has it
    const bySt = new Map();
    for (const x of [su, ...Object.values(st.perSkill || {}).map((p) => p?._setup)]) {
      if (!x) continue;
      const w = ctx.item.get(x.items.Weapon || "DefaultWeapon");
      const t = short(w?.Capabilities?.["MelvorBase:Weapon"]?.Type || "Melee");
      for (const id of ctx.A.weaponTypes[t] || [x.stance]) if (!bySt.has(id) && ctx.A.stances.some((q) => q.id === id)) bySt.set(id, x);
    }
    for (const { e, area } of enemyPool(ctx, L)) {
      if (!drops[e.Id]) drops[e.Id] = lootPerKill(ctx, e, []).items;
      for (const [stance, x] of bySt) {
        const f = evalFight(ctx, L, { ...x, stance }, e, area || 0, true);
        if (!(f.killsHr > 0)) continue;
        rows.push({ enemy: e.Id, name: enemyName(ctx, e.Id), area: area.name, style, stance, stanceName: ctx.stance.get(stance)?.DisplayName || stance, fromPlan: !!st.now.fromPlan, ...out1(f, e) });
      }
    }
    for (const dg of ctx.O.Dungeon || []) {
      const waves = dg.Enemies || [];
      let sec = 0, safe = true, hitSafe = true, eat = 0, dmg = 0, ok = true; const counts = {}, secs = {};
      for (const wv of waves) {
        const tw = (wv.Enemies || []).reduce((q, x) => q + (x.Weight || 1), 0) || 1;
        for (const x of wv.Enemies || []) {
          const e = ctx.enemy.get(short(x.Enemy)); if (!e) { ok = false; continue; }
          if ((e.Stats?.Stats || []).some((q) => short(q.Stat) === "MaximumWard" && q.Value > 0)) { ok = false; continue; }
          const f = evalFight(ctx, L, su, e, dg, true);
          if (!(f.killsHr > 0)) { ok = false; continue; }
          const n = (wv.Count || 1) * ((x.Weight || 1) / tw), s1 = 3600 / f.killsHr;
          sec += n * s1; safe = safe && !!(f.safe && f.foodLight); hitSafe = hitSafe && !!f.safe; eat += n * s1 * (f.foodHr ?? f.dmgHr / (ctx.St.food?.baseHealing || 1e9)); dmg += n * s1 * (foodK(f) - 1);
          counts[e.Id] = (counts[e.Id] || 0) + n; secs[e.Id] = s1;
        }
      }
      if (ok && sec > 0) dungeons.push({ id: dg.Id, name: dg.DisplayName, style, stance: su.stance, fromPlan: !!st.now.fromPlan, runsHr: 3600 / sec, counts, secPerKill: secs, safe, hitSafe, eatHr: eat / sec, foodK: 1 + dmg / sec });
    }
    // quest enemies (quest-only areas, which the pool leaves out): your setup for this style in its own stance; kept apart
    // in questRows so nothing else plans on fights you can only reach during a quest step
    for (const id of questEnemies(ctx)) {
      const e = ctx.enemy.get(id); if (!e) continue;
      if ((e.Stats?.Stats || []).some((q) => short(q.Stat) === "MaximumWard" && q.Value > 0)) continue;
      const area = ctx.A.areas.find((a) => a.enemies.includes(id));
      if (!drops[e.Id]) drops[e.Id] = lootPerKill(ctx, e, []).items;
      const f = evalFight(ctx, L, su, e, ctx.areaObj.get(area?.id) || 0, true);
      if (!(f.killsHr > 0)) continue;
      questRows.push({ enemy: e.Id, name: enemyName(ctx, e.Id), area: area?.name || null, style, stance: su.stance, stanceName: ctx.stance.get(su.stance)?.DisplayName || su.stance, fromPlan: !!st.now.fromPlan, quest: true, ...out1(f, e), hitSafe: !!f.safe, foodLight: !!f.foodLight, worstHit: f.worstHit, maxHp: f.maxHp, dmgHr: f.dmgHr });
    }
    for (const [sk, p] of Object.entries(st.perSkill || {})) if (p?.fight?.xpHr?.[sk] > 0 && (!xp[sk] || p.fight.xpHr[sk] > xp[sk].xpHr)) xp[sk] ={ xpHr: p.fight.xpHr[sk], how: "fight " + p.enemyName + " with " + style + (st.now.fromPlan ? " (needs gear first)" : "") };
    for (const p of Object.values(st.perSkill || {})) { const h = p?.fight?.xpHr?.Hitpoints || 0; if (h > 0 && (!xp.Hitpoints || h > xp.Hitpoints.xpHr)) xp.Hitpoints = { xpHr: h, how: "fight " + p.enemyName + " with " + style }; }
  }
  return { rows, dungeons, drops, xp, spawnSec: CM.spawnInterval(0, 0) / 1000, questRows, food: ctx.St.food?.name || null };
}
// Prayer and Slayer XP for the Guild page, from their own plans
function guildXp(guild, prayer, slayer) {
  const xp = guild?.xp; if (!xp) return;
  for (const [style, b] of Object.entries(prayer?.byStyle || {})) for (const r of b.rows || []) if (r.unlocked && r.prayerXpHr > 0 && (!xp.Prayer || r.prayerXpHr > xp.Prayer.xpHr)) xp.Prayer = { xpHr: r.prayerXpHr, how: "fight " + b.enemyName + " with " + style + " and " + r.name + " on" };
  const sr = (slayer?.today?.route || slayer?.route || [])[0]; // the Guild page is about today, the route about after Melee
  if (sr?.xpHr > 0) xp.Slayer = { xpHr: sr.xpHr, how: "Slayer tasks from " + sr.masterName };
}
// Toolbelt pieces that come from fights: dropped by an enemy, or in the chest a dungeon gives. The hours the first one takes
// on average (food included), per style: with the gear and levels you have today (now), and with what the routes end on
// (later, with the levels of other skills and the Slayer permits it needs by then). Only fights where no hit can kill you,
// with what the place does to the fight. `from`: where each piece comes from and what still closes that place today
// materials only a fight gives (Storm Dragonhide, Slime...): used by a recipe, made by nothing else
const FIGHT_ONLY = new WeakMap();
function fightOnly(O) {
  if (FIGHT_ONLY.has(O)) return FIGHT_ONLY.get(O);
  const uses = new Set(), made = new Set();
  for (const [k, L] of Object.entries(O)) if (Array.isArray(L) && !/^(Enemy|Dungeon|Item|ShopPurchase|MasteryGuildTask|Quest.*)$/.test(k)) for (const o of L) {
    if (/Recipe$/.test(k)) for (const g of [o.Costs, o.Ingredients, o.Inputs]) for (const i of (Array.isArray(g) ? g : g?.Items) || []) uses.add(i.Item);
    for (const m of JSON.stringify({ ...o, Costs: 0, Ingredients: 0, Inputs: 0, Requirements: 0, UnlockRequirements: 0 }).matchAll(/"Item":"([^"]+)"/g)) made.add(m[1]);
  }
  const out = [...uses].filter((x) => !made.has(x)); FIGHT_ONLY.set(O, out); return out;
}
// "Equip X" guild tasks whose X an enemy drops: per piece the quickest safe fight of each style, average time for one.
// Listed after the routes, with the gear and levels they end on
function wearStops(ctx, drops, L) {
  const by = new Map();
  for (const t of ctx.wearTasks || []) {
    const g = ctx.gear.get(short(t.item)); if (!g || !wearable(ctx, g, L)) continue;
    const ways = { ...drops.now[t.item], ...drops.later[t.item] }; if (!Object.keys(ways).length) continue;
    const o = by.get(t.item) || { item: t.item, name: nameOf(ctx, short(t.item)), ways, tasks: [] }; o.tasks.push({ id: t.id, skill: t.skill, points: t.points, what: "Equip " + o.name }); by.set(t.item, o);
  }
  return [...by.values()];
}
function dropTimes(ctx, styles) {
  const want = new Set([...piecesOf(ctx.O).map((p) => "MelvorBase:" + p.item), ...fightOnly(ctx.O), ...(ctx.wearTasks || []).map((t) => t.item)]), out = { now: {}, later: {}, from: {} }, ends = fightEnds(ctx, styles);
  const from = new Map(), inside = new Map(), put = (m, k, id, n) => { if (n > 0) { if (!m.has(k)) m.set(k, {}); m.get(k)[id] = (m.get(k)[id] || 0) + n; } };
  for (const e of ctx.enemy.values()) for (const [id, n] of Object.entries(lootPerKill(ctx, e, []).items)) if (want.has(id)) put(from, e.Id, id, n);
  for (const it of ctx.O.Item || []) { const T = it.Capabilities?.["MelvorBase:Openable"]?.DropTable; if (!T) continue; const all = T.reduce((a, x) => a + (x.Weight || 1), 0); for (const x of T) if (want.has(x.Item)) put(inside, "MelvorBase:" + it.Id, x.Item, (x.Weight || 1) / all); }
  const dungeons = [];
  for (const d of ctx.O.Dungeon || []) {
    const got = {}, add = (id, n) => { if (want.has(id)) got[id] = (got[id] || 0) + n; for (const [x, p] of Object.entries(inside.get(id) || {})) got[x] = (got[x] || 0) + n * p; };
    for (const x of d.Rewards?.FixedItems || []) add(x.Item, x.MinQuantity || 1);
    for (const t of d.Rewards?.ItemTables || []) { const all = (t.Table || []).reduce((a, x) => a + (x.Weight || 1), 0); for (const x of t.Table || []) add(x.Item, (t.Chance ?? 1) * ((x.Weight || 1) / all) * (x.MinQuantity || 1)); }
    if (Object.keys(got).length) dungeons.push({ d, got, unlock: CS.reqs(d.UnlockRequirements) });
  }
  // what is still in the way: levels and permits can come later, the rest is only known once it's done. null = never planned
  const missing = (unlock, L) => { const o = { levels: [], permits: [], kills: [] }; for (const r of unlock || []) { if (reqOk(ctx, r, L) === true) continue; if (r.type === "Level") o.levels.push({ skill: r.skill, level: r.level }); else if (r.type === "AgilityTechniqueLevel") o.levels.push({ skill: "Agility", level: 99 }); else if (r.type === "ShopPurchase" && /Permit$/.test(r.shopPurchase)) o.permits.push(nice(r.shopPurchase)); else if (r.type === "EnemyStatistic") o.kills.push({ enemy: r.enemy, n: r.value - (ctx.killed[full(r.enemy)] || 0) }); else return null; } return o; };
  const words = (unlock) => (unlock || []).filter((r) => reqOk(ctx, r, ctx.lv) !== true).map(reqText);
  for (const [id, got] of from) for (const a of areaList(ctx)) if (a.enemies.includes(id)) for (const item of Object.keys(got)) if (!out.from[item]) {
    const need = words(a.unlock); out.from[item] = { how: "Fight " + enemyName(ctx, id), need: need.length ? need : a.darkness > 0 ? ["enough light in " + a.name] : [] };
  }
  for (const { d, got, unlock } of dungeons) for (const item of Object.keys(got)) if (!out.from[item]) { const need = words(unlock); out.from[item] = { how: "Clear " + d.DisplayName, need: need }; }
  const cost = (f) => foodK(f); // catching and cooking the food too
  const walk = (to, L, later, setsOf) => {
    // kills a place asks for first: hours, or Infinity when that fight isn't safe or its place is closed
    const killH = (su, k) => Math.min(Infinity, ...areaList(ctx).filter((a) => a.enemies.includes(k.enemy) && (a.fought || reqsOk(ctx, a.unlock, L) === true)).map((a) => { const e = ctx.enemy.get(k.enemy), f = e && evalFight(ctx, L, su, e, a, true); return f?.killsHr > 0 && f.safe ? (k.n * cost(f)) / f.killsHr : Infinity; }));
    const add = (got, style, su, h1, how, m, x) => { const h0 = m.kills.reduce((a, k) => a + killH(su, k), 0); if (!(h0 < Infinity)) return; for (const [id, n] of Object.entries(got)) { const h = h0 + h1 / n, was = (to[id] = to[id] || {})[style]; if (!was || h < was.h) to[id][style] = { h, how, style, stance: su.stance, ...x, ...(m.levels.length ? { levels: m.levels } : {}), ...(m.permits.length ? { permits: m.permits } : {}), ...(m.kills.length ? { first: m.kills.map((k) => ({ n: k.n, name: enemyName(ctx, k.enemy) })) } : {}) }; } };
    for (const [style, st] of Object.entries(styles)) for (const su of setsOf(style, st)) if (su) {
      for (const [id, got] of from) for (const a of areaList(ctx)) {
        if (!a.enemies.includes(id)) continue;
        const e = ctx.enemy.get(id), quest = (ctx.A.enemies[id]?.requirements || []).filter((r) => /^Quest/.test(r.type)), m = quest.length && reqsOk(ctx, quest, L) !== true ? null : a.fought ? { levels: [], permits: [], kills: [] } : missing(a.unlock, L); if (!e || !m || (!later && (m.levels.length || m.permits.length)) || (e.Stats?.Stats || []).some((q) => short(q.Stat) === "MaximumWard" && q.Value > 0)) continue;
        const f = evalFight(ctx, L, su, e, a, true); if (f.killsHr > 0 && f.safe) add(got, style, su, cost(f) / f.killsHr, "Fight " + enemyName(ctx, id), m, { enemy: id });
      }
      for (const { d, got, unlock } of dungeons) {
        const m = missing(unlock, L); if (!m || (!later && (m.levels.length || m.permits.length))) continue;
        let h = 0; for (const wv of d.Enemies || []) { const tw = (wv.Enemies || []).reduce((q, x) => q + (x.Weight || 1), 0) || 1; for (const x of wv.Enemies || []) { const e = ctx.enemy.get(short(x.Enemy)), f = e && !(e.Stats?.Stats || []).some((q) => short(q.Stat) === "MaximumWard" && q.Value > 0) ? evalFight(ctx, L, su, e, d, true) : null; h += f?.killsHr > 0 && f.safe ? ((wv.Count || 1) * (x.Weight || 1) / tw) * cost(f) / f.killsHr : Infinity; } }
        if (h > 0 && h < Infinity) add(got, style, su, h, "Clear " + d.DisplayName, m, { dungeon: d.Id });
      }
    }
  };
  walk(out.now, ctx.lv, false, (s, st) => (st.now?.fromPlan ? [] : [st.now?.setup, ...Object.values(st.perSkill || {}).filter((p) => !p?.fromPlan).map((p) => p?._setup)]));
  if (ends) walk(out.later, { ...ctx.lv, ...ends.lv }, true, (s) => ends.setups[s] || []);
  return out;
}
// Every enemy you haven't killed, and every one or dungeon that drops something you never had, with what the routes end on
// (completion.js): hours for one kill or clear per style, the chance of each drop, and what still has to open. Only fights
// where no single hit kills you. `why`: the ones that can't be planned, with the reason
const TOP = 99, MAIN = { Melee: "Strength", Ranged: "Ranged", Magic: "Magic" };
function huntTable(ctx, styles) {
  const O = ctx.O, found = foundItems(ctx.c), killed = killedFoes(ctx.c), wanted = new Set(counted(O.Item).map((x) => "MelvorBase:" + x.Id).filter((id) => !found.has(id)));
  // it's the end of the plan: every skill is 99, so any gear those make counts too
  const ends = fightEnds(ctx, styles), L = { ...ctx.lv, ...(ends?.lv || {}) }, rows = [], why = {}, dropAll = {}, had = ctx.craft;
  for (const k of [...COMBAT, "Slayer"]) if (styles.Melee?.route || k === "Slayer") L[k] = Math.max(L[k] || 1, TOP);
  useCraft(ctx, Object.fromEntries(Object.keys(craftMarks(ctx)).map((k) => [k, TOP])));
  const sets = Object.entries(styles).map(([style, st]) => [style, (ends?.setups?.[style]?.length ? ends.setups[style] : [st.now?.setup]).filter(Boolean)]);
  // materials: how many a kill gives on average, for what's made or upgraded from them
  const needed = new Set(); for (const [k, list] of Object.entries(O)) if (/Recipe$/.test(k)) for (const x of list) for (const i of x.Ingredients?.Items || []) needed.add(i.Item);
  for (const x of [...(O.ItemUpgrade || []), ...(O.ShopPurchase || [])]) for (const i of x.Costs?.Items || []) needed.add(i.Item);
  const ward = (e) => (e.Stats?.Stats || []).some((q) => short(q.Stat) === "MaximumWard" && q.Value > 0);
  // what a place still asks for once everything is 99: levels and permits can be met, kills are more fights, the rest can't be planned
  const asks = (unlock) => { const o = { levels: [], permits: [], kills: [], clears: [], tasks: [], quests: [], wears: [], other: [] }; for (const q of unlock || []) { if (reqOk(ctx, q, L) === true) continue; if (q.type === "Level" || q.type === "AgilityTechniqueLevel") { if (q.level > 99) o.other.push(reqText(q)); else o.levels.push({ skill: q.skill || "Agility", level: q.level }); } else if (q.type === "ShopPurchase") o.permits.push(q.shopPurchase); else if (q.type === "EnemyStatistic") o.kills.push({ enemy: q.enemy, n: q.value - (ctx.killed[full(q.enemy)] || 0) }); else if (q.type === "DungeonStatistic") o.clears.push({ dungeon: short(q.dungeon), name: nameOfId("Dungeon", q.dungeon), n: q.value }); else if (q.type === "SlayerMasterStatistic") o.tasks.push({ master: short(q.master), name: nameOfId("SlayerMaster", q.master), n: q.value }); else if (q.type.startsWith("Quest")) { if (!o.quests.includes(short(q.quest))) o.quests.push(short(q.quest)); } else if (/^(Toolbelt|Equipment)ItemEquipped$/.test(q.type) && q.item) o.wears.push(full(q.item)); else o.other.push(reqText(q)); } return o; };
  // a lit lantern is used up each time you're hit, so making them is part of the fight
  const a_dark = (a) => areaArg(a).dark > 0, lampH = (id) => (id && ctx.making?.[full(id)]) || 0, HARD = "hits too hard for the gear the plan ends with", WARD = "has a ward, which the app can't work out yet";
  // the gear for one enemy: what the routes end on, and when that isn't enough the best that can be made for this fight
  // when what the routes end on isn't enough: the armour that takes the most off a hit, a light where it's dark, and the two
  // best weapons for it per style, one choice per place and kind of enemy
  const tough = new Map(), armour = ["Helmet", "Torso", "Legs", "Gloves", "Boots", "Offhand", "Cape", "Amulet", "RingSlot1"];
  const safe = (f) => f.safe && f.killsHr > 0, pace = (f) => (safe(f) ? 1e6 : 0) + f.killsHr / foodK(f);
  const toughFor = (x) => {
    const type = short(x.e.DamageType || "Normal"), dark = areaArg(x.area).dark > 0, k = [x.area.id || x.area.Id, CM.enemyStyleOf(O, x.e, short((x.e.Stances || [])[0]?.Stance)), type].join("|");
    if (tough.has(k)) return tough.get(k); const out = {}; tough.set(k, out);
    const keepF = ctx.simF, keepN = ctx.simKills; ctx.simF = new Map(); ctx.simKills = 15; // a rough look is enough to pick a weapon; bestOf plays the winner out in full
    for (const [style] of sets) {
      const cand = slotCandidates(ctx, style, L, "plan"), items = {}, prot = (id) => (itemStats(ctx, id).protection[type] || 0) + protOf(ctx, id, style) / 1e4;
      for (const sl of armour) { const c = (cand[sl] || []).filter((y) => sl !== "Offhand" || !burnsUp(ctx, y.id)); if (c.length) items[sl] = c.reduce((q, y) => (prot(y.id) > prot(q.id) ? y : q)).id; }
      // the dimmest light that is enough, else the brightest
      const lights = dark ? (cand.Offhand || []).map((y) => [y.id, lightOf(ctx, y.id)]).filter((y) => y[1] >= 10).sort((p, q) => p[1] - q[1]) : [], lamp = (lights.find((y) => y[1] >= areaArg(x.area).dark) || lights[lights.length - 1])?.[0]; if (lamp) items.Offhand = lamp;
      const tried = [], spells = style === "Magic" ? spellsFor(ctx, L).map((q) => q.id) : null;
      for (const { id: w } of cand.Weapon || []) {
        const two = twoHanded(ctx, w); if (lamp && two) continue;
        const ammo = !ctx.gear.get(w)?.requiredAmmo || (ctx.gear.get(w)?.alsoOccupies || []).includes("Ammo") ? [null] : (cand.Ammo || []).map((y) => y.id).filter((y) => ammoFits(ctx, w, y));
        for (const am of ammo.length ? ammo : []) for (const sp of spells ? spells.filter((q) => canCast(ctx, w, q)).slice(0, 2) : [null]) { const su = { items: { ...items, Weapon: w, Ammo: am, Offhand: two ? null : items.Offhand }, prayers: [], spell: sp, stance: stanceFor(ctx, w, MAIN[style], style) }; tried.push([pace(evalFight(ctx, L, su, x.e, x.area, true)), su]); }
      }
      out[style] = tried.sort((p, q) => q[0] - p[0]).slice(0, 2).map((q) => q[1]);
    }
    ctx.simF = keepF; ctx.simKills = keepN;
    return out;
  };
  const setsFor = (list) => {
    const out = sets.map(([s, l]) => [s, l.slice()]);
    for (const x of list) if (!out.some(([, l]) => l.some((su) => safe(evalFight(ctx, L, su, x.e, x.area, true))))) { const t = toughFor(x); for (const [s, l] of out) l.push(...(t[s] || []).filter((su) => !l.includes(su))); }
    return out;
  };
  // the quickest safe fight per style; the best of them played out in full, the others as the search left them
  const bestOf = (e, place, use = sets) => {
    const by = {}, all = use.flatMap(([style, list]) => list.map((su) => { const f = evalFight(ctx, L, su, e, place, true); return { style, su, f, v: pace(f) }; })).filter((q) => safe(q.f)).sort((p, q) => q.v - p.v);
    for (let i = 0, sure = false; i < all.length; i++) {
      const { style, su } = all[i]; if (by[style]) continue; let f = all[i].f;
      if (!sure) { f = evalFight(ctx, L, su, e, place); if (!safe(f)) continue; sure = true; }
      const lamp = a_dark(place) && burnsUp(ctx, su.items?.Offhand) ? su.items.Offhand : null;
      const n = lamp ? ((f.enemyAttacksHr || 0) * (f.enemyHitChance || 0)) / f.killsHr : 0;
      by[style] = { h: foodK(f) / f.killsHr + n * lampH(lamp), stance: su.stance, weapon: nameOf(ctx, su.items?.Weapon) || null, xpHr: f.xpHr, ...(lamp ? { lamp: { id: full(lamp), name: nameOf(ctx, lamp), n } } : {}) };
    }
    return by;
  };
  const out = (o, m) => ({ ...o, ...(m.levels.length ? { levels: m.levels } : {}), ...(m.permits.length ? { permits: m.permits } : {}), ...Object.fromEntries([["first", m.kills], ["clears", m.clears], ["tasks", m.tasks], ["quests", m.quests], ["wears", m.wears]].filter(([, x]) => x?.length)) });
  for (const e of ctx.enemy.values()) {
    const { p, n } = dropsOf(e.Drops, wanted, needed), fresh = !e.IgnoreCompletion && !killed.has(full(e.Id)); if (!fresh && !Object.keys(p).length && !Object.keys(n).length) continue;
    if (Object.keys(p).length) dropAll[e.Id] = Object.keys(p);
    const homes = areaList(ctx).filter((a) => a.enemies.includes(e.Id)), no = (t) => { why[e.Id] = t; };
    if (!homes.length) { if (!(O.Dungeon || []).some((d) => JSON.stringify(d.Enemies || "").includes('"MelvorBase:' + e.Id + '"'))) no("not in any place yet"); continue; }
    if (ward(e)) { no(WARD); continue; }
    let done = false;
    for (const a of homes) {
      const m = a.fought ? asks([]) : asks([...(a.unlock || []), ...(ctx.A.enemies[e.Id]?.requirements || [])]);
      if (m.other.length) { if (!done) no("needs " + asNeed(m.other)); continue; }
      let by = bestOf(e, a); if (!Object.keys(by).length) by = bestOf(e, a, setsFor([{ e, area: a }])); if (!Object.keys(by).length) { if (!done) no(HARD); continue; }
      delete why[e.Id]; done = true; rows.push(out({ enemy: e.Id, name: enemyName(ctx, e.Id), area: a.name, by, p, n, foes: [e.Id], dark: a.darkness > 0 || undefined }, m));
    }
  }
  for (const d of O.Dungeon || []) {
    const { p, n } = dropsOf(d.Rewards, wanted, needed), foes = [...new Set((d.Enemies || []).flatMap((w) => (w.Enemies || []).map((x) => short(x.Enemy))))];
    // the chest it gives opens into more
    for (const [id, c] of Object.entries(dropsChest(ctx, d))) { if (wanted.has(id)) p[id] = 1 - (1 - (p[id] || 0)) * (1 - c.p); if (needed.has(id)) n[id] = (n[id] || 0) + c.n; }
    if (Object.keys(p).length) dropAll["d:" + d.Id] = Object.keys(p);
    const m = asks(CS.reqs(d.UnlockRequirements)), no = (t) => { for (const x of foes) if (!killed.has(full(x)) && !rows.some((r) => r.enemy === x)) why[x] = why[x] || t; why["d:" + d.Id] = t; };
    if (!Object.keys(p).length && !Object.keys(n).length && !foes.some((x) => !killed.has(full(x)) && ctx.enemy.get(x) && !ctx.enemy.get(x).IgnoreCompletion)) continue;
    if (m.other.length) { no("needs " + asNeed(m.other)); continue; }
    if (foes.some((x) => ctx.enemy.get(x) && ward(ctx.enemy.get(x)))) { no(WARD); continue; }
    const by = {}, use = setsFor(foes.map((x) => ({ e: ctx.enemy.get(x), area: d })).filter((x) => x.e));
    for (const [style, list] of use) for (const su of list) {
      let h = 0, lit = 0; const lamp = a_dark(d) && burnsUp(ctx, su.items?.Offhand) ? su.items.Offhand : null; for (const wv of d.Enemies || []) { const tw = (wv.Enemies || []).reduce((q, x) => q + (x.Weight || 1), 0) || 1; for (const x of wv.Enemies || []) { const e = ctx.enemy.get(short(x.Enemy)), f = e && evalFight(ctx, L, su, e, d, h === Infinity); h += f?.killsHr > 0 && f.safe ? ((wv.Count || 1) * (x.Weight || 1) / tw) * foodK(f) / f.killsHr : Infinity; if (lamp && f?.killsHr > 0) lit += ((wv.Count || 1) * (x.Weight || 1) / tw) * ((f.enemyAttacksHr || 0) * (f.enemyHitChance || 0)) / f.killsHr; } }
      h += lit * lampH(lamp);
      if (h > 0 && h < Infinity && (!by[style] || h < by[style].h)) by[style] = { h, stance: su.stance, weapon: nameOf(ctx, su.items?.Weapon) || null, ...(lamp ? { lamp: { id: full(lamp), name: nameOf(ctx, lamp), n: lit } } : {}) };
    }
    if (Object.keys(by).length) rows.push(out({ dungeon: d.Id, name: d.DisplayName, area: d.DisplayName, by, p, n, foes }, m)); else no(HARD);
  }
  useCraft(ctx, had);
  return { rows, why, dropAll };
}
// the hunt table takes a few seconds and hardly depends on the routes (everything in it is at 99): made again only when you
// found or killed something new, or your bonuses changed
const HUNT = { key: null, v: null }, huntKey = (ctx) => [foundItems(ctx.c).size, killedFoes(ctx.c).size, ctx.baseB.length, ctx.baseB.reduce((a, b) => a + (b.value || 0), 0).toFixed(4)].join("|");
// how often the routes kill each enemy on the way, and the chance of each drop of theirs you never had
function routeKills(ctx, styles) {
  const found = foundItems(ctx.c), wanted = new Set(counted(ctx.O.Item).map((x) => "MelvorBase:" + x.Id).filter((id) => !found.has(id)));
  const kills = {}; for (const st of Object.values(styles)) for (const s of st.route?.steps || []) { if (s.hours > 0) kills[s.enemy] = (kills[s.enemy] || 0) + s.hours * (s.fight?.killsHr || 0); for (const x of s.detours || []) kills[x.enemy] = (kills[x.enemy] || 0) + (x.hours || 0) * (x.fight?.killsHr || 0); }
  const dropP = {}; for (const [id, n] of Object.entries(kills)) if (n > 0) dropP[id] = dropsOf(ctx.enemy.get(id)?.Drops, wanted).p;
  return { kills, dropP };
}
// the chance of at least one of each wanted item, and how many of each needed one on average, from one roll of a drop list
function dropsOf(D, wanted, needed = null) {
  const p = {}, n = {}, add = (id, c, q) => { if (!(c > 0)) return; if (wanted.has(id)) p[id] = 1 - (1 - (p[id] || 0)) * (1 - Math.min(1, c)); if (needed?.has(id)) n[id] = (n[id] || 0) + c * q; };
  for (const x of D?.FixedItems || []) add(x.Item, 1, ((x.MinQuantity ?? 1) + (x.MaxQuantity ?? 1)) / 2);
  for (const t of D?.ItemTables || []) { const all = (t.Table || []).reduce((a, x) => a + (x.Weight || 1), 0) || 1; for (const x of t.Table || []) add(x.Item, (t.Chance ?? 1) * ((x.Weight || 1) / all), ((x.MinQuantity ?? 1) + (x.MaxQuantity ?? 1)) / 2); }
  return { p, n };
}
// what opening a dungeon's chest gives: item -> chance per clear
function dropsChest(ctx, d) {
  const out = {}, put = (id, c, q) => { const o = (out[id] = out[id] || { p: 0, n: 0 }); o.p = 1 - (1 - o.p) * (1 - c); o.n += c * q; }, chest = (id, c) => { const T = ctx.item.get(short(id))?.Capabilities?.["MelvorBase:Openable"]; if (!T) return; const all = (T.DropTable || []).reduce((a, x) => a + (x.Weight || 1), 0) || 1; for (const x of T.DropTable || []) put(x.Item, c * (x.Weight || 1) / all, ((x.MinQuantity ?? 1) + (x.MaxQuantity ?? 1)) / 2); for (const x of T.AlwaysDrops || []) put(x.Item, c, x.Quantity || x.MinQuantity || 1); };
  for (const x of d.Rewards?.FixedItems || []) chest(x.Item, 1);
  for (const t of d.Rewards?.ItemTables || []) { const all = (t.Table || []).reduce((a, x) => a + (x.Weight || 1), 0) || 1; for (const x of t.Table || []) chest(x.Item, (t.Chance ?? 1) * (x.Weight || 1) / all); }
  return out;
}
// The parts that come after the routes don't need each other, so they can run side by side (combat-worker.js). Each starts
// from the same fight corrections (ctx.simF) and keeps its own, so it doesn't matter where or in what order they run.
const PARTS = ["prayer", "slayer", "guild", "prayerToday", "gear", "hunt"];
function planPart(ctx, styles, name) {
  const base = ctx.simF; ctx.simF = new Map(base || []);
  try {
    if (name === "slayer") return { v: slayerPlan(ctx, styles) };
    if (name === "guild") return { v: guildFights(ctx, styles) };
    if (name === "hunt") return { v: huntTable(ctx, styles) };
    if (name === "gear") { const drops = dropTimes(ctx, styles); return { v: { drops, wear: wearStops(ctx, drops, { ...ctx.lv, ...(fightEnds(ctx, styles)?.lv || {}) }), belt: charmGains(ctx, styles, piecesOf(ctx.O, "Combat").filter((p) => p.type === "CombatUtility" && !ctx.belt.includes(p.item)).map((p) => ({ id: p.item, name: p.name }))) } }; }
    if (name === "prayerToday") return { v: prayerToday(ctx, styles) };
    const v = prayerPlan(ctx, styles); // it also writes the prayer to use on the routes' steps
    return { v, marks: Object.fromEntries(Object.entries(styles).map(([s, st]) => [s, (st.route?.steps || []).map((q) => q.prayer)])) };
  } catch (e) { return { v: { error: String(e && e.stack || e) } }; } finally { ctx.simF = base; }
}
// enemies quests ask you to kill or loot: named in a quest goal, living in a quest-only area, or dropping a quest loot item
function questEnemies(ctx) {
  if (ctx._questEnemies) return ctx._questEnemies;
  const ids = new Set(), loot = new Set();
  for (const q of ctx.O.Quest || []) for (const s of q.Steps || []) for (const t of s.TasksInOrder || []) for (const g of t.Goals || []) {
    const D = g.Data || {}, ty = short(g.Type);
    if (ty === "CombatKillEnemy" && D.Enemy) ids.add(short(D.Enemy));
    if (ty === "ActionGainItem" && D.Component?.Entity === "MelvorBase:Combat" && D.Item) loot.add(D.Item);
  }
  for (const a of ctx.O.CombatArea || []) if (short(a.Category) === "Quests") for (const x of a.Enemies || []) ids.add(short(x.Enemy || x));
  if (loot.size) for (const e of ctx.O.Enemy || []) { const s = JSON.stringify(e.Drops || e.Loot || ""); if ([...loot].some((i) => s.includes('"' + i + '"'))) ids.add(e.Id); }
  return (ctx._questEnemies = [...ids]);
}

// GP/hr of every enemy you can fight now, with your best owned setup per style (loot at sell price, minus food / arrows / runes)
function gpTableOf(ctx, styles) {
  const L = { ...ctx.lv }, rows = [];
  for (const { e, area } of enemyPool(ctx, L)) {
    let best = null;
    for (const [style, st] of Object.entries(styles)) {
      const su = st.now?.setup; if (!su || st.now.fromPlan) continue;
      const f = evalFight(ctx, L, su, e, area || 0, true);
      if (!(f.killsHr > 0) || !f.gp) continue;
      const ok = f.safe && f.foodLight;
      if (!best || (ok && !best.ok) || (ok === best.ok && f.gp.gpHr > best.f.gp.gpHr)) best = { style, f, ok };
    }
    if (!best) continue;
    const f = best.f;
    rows.push({ enemy: e.Id, name: enemyName(ctx, e.Id), area: area.id, areaName: area.name, style: best.style, safe: f.safe, foodLight: f.foodLight,
      killsHr: f.killsHr, gpHr: f.gp.gpHr, lootHr: f.gp.lootHr, goldHr: f.gp.goldHr, foodCostHr: f.gp.foodCostHr, useCostHr: f.gp.useCostHr,
      hpHr: f.dmgHr, xpHr: f.styleXpHr, hpXpHr: f.xpHr.Hitpoints || 0, specials: !!f.sim });
  }
  return rows.sort((a, b) => b.gpHr - a.gpHr);
}

// plain-language specials and passives of every enemy the plan mentions
function enemyInfo(ctx, out) {
  const ids = new Set([...JSON.stringify(out).matchAll(/"enemy":"([A-Za-z0-9_]+)"/g)].map((m) => m[1]));
  const info = {};
  for (const id of ids) { const e = ctx.enemy.get(id); if (e && ((e.Attacks || []).length || (e.Passives || []).length)) info[id] = SIM.describeEnemy(ctx.O, e); }
  return info;
}
module.exports = { beatsFight, score, usePerAttack, usesFor, ammoFits, planCtx, styleRoutePair, planPart, combatPlan, makeCtx, evalFight, bestSetup, bestTraining, enemyPool, XP, prayPay, buryPts, taskCoins };
