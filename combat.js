// Combat ranking from your own fight history (per-enemy hits, misses, damage and kills in the save).
// Combat XP rules come from the game data: each stance gives 0.4 XP per damage to its skill(s) and 0.133 to Hitpoints.
const { stats, short } = require("./models");
const { reqStatus, skillLevel } = require("./mechanics");

const lvlOf = (e, k) => (e.Levels.find((x) => x.Key === "MelvorBase:" + k) || {}).Value || 1;

// Enemy combat level, as the game works it out (Enemy.get_CombatLevel): the highest of CombatStyle.ComputeCombatLevel over
// the styles its own stances use (Enemy.get_AvailableStyles), each max(1, floor(sum of level x ratio)). Hitpoints don't count.
// A level an enemy doesn't list is 1. (The ratios are the style's CombatLevelRatios in the game data.)
const levelMemo = new WeakMap();
function enemyLevel(O, e) {
  let v = levelMemo.get(e); if (v != null) return v;
  const styles = new Set((e.Stances || []).map((w) => O.AttackStance.find((s) => "MelvorBase:" + s.Id === w.Stance)?.CombatStyle));
  v = 1;
  for (const s of O.CombatStyle || []) if (styles.has("MelvorBase:" + s.Id)) v = Math.max(v, Math.floor((s.CombatLevelRatios || []).reduce((a, r) => a + lvlOf(e, short(r.Level)) * r.Ratio, 0)));
  levelMemo.set(e, v);
  return v;
}

function enemyStyle(O, e) {
  const st = (e.Stances || [])[0]?.Stance;
  const s = O.AttackStance.find((x) => "MelvorBase:" + x.Id === st);
  return s ? short(s.CombatStyle) : "Melee";
}

function avgGold(e) {
  return (e.Drops?.FixedCurrencies || []).filter((c) => c.Currency === "MelvorBase:GoldPieces")
    .reduce((a, c) => a + (c.MinQuantity + c.MaxQuantity) / 2, 0);
}

function dropsPerKill(e) {
  const out = {};
  for (const f of e.Drops?.FixedItems || []) out[f.Item] = (out[f.Item] || 0) + (f.MinQuantity + f.MaxQuantity) / 2;
  for (const t of e.Drops?.ItemTables || []) {
    const w = (t.Table || []).reduce((a, x) => a + (x.Weight || 1), 0) || 1;
    for (const x of t.Table || []) out[x.Item] = (out[x.Item] || 0) + (t.Chance ?? 1) * ((x.Weight || 1) / w) * (x.MinQuantity + x.MaxQuantity) / 2;
  }
  return out;
}

function combatModel(O, components, BON) {
  const comp = components["MelvorBase:Combat"];
  if (!comp) return null;
  const st = stats(comp);
  const killed = st["MelvorBase:CombatEnemyKilled"] || {};
  const dealt = st["MelvorBase:CombatDamageDealtToEnemy"] || {};
  const taken = st["MelvorBase:CombatDamageTakenFromEnemy"] || {};
  const hit = st["MelvorBase:CombatEnemyHit"] || {}, missed = st["MelvorBase:CombatEnemyMissed"] || {};
  const enc = st["MelvorBase:CombatEncounteredEnemy"] || {};
  const evaded = st["MelvorBase:CombatEvadedEnemy"] || {};
  const attacks = st["MelvorBase:CombatTotalAttacksMade"], fightMs = st["MelvorBase:CombatTimeSpentFighting"];
  const spawnMs = st["MelvorBase:CombatTimeSpentSpawning"], damage = st["MelvorBase:CombatTotalDamageDealt"];
  if (!attacks || !fightMs || !damage) return null;
  const encounters = Object.values(enc).reduce((a, b) => a + b, 0) || 1;
  const attackSec = fightMs / 1000 / attacks, spawnSec = spawnMs / 1000 / encounters;
  const xp = (k) => components["MelvorBase:" + k]?.Experience || 0;
  const styleXp = xp("Attack") + xp("Strength") + xp("Defence") + xp("Ranged") + xp("Magic");
  const xpFactor = styleXp / (0.4 * damage), hpFactor = xp("Hitpoints") / (0.133 * damage);
  let goldPred = 0;
  const E = Object.fromEntries(O.Enemy.map((e) => [e.Id, e]));
  const rows = Object.entries(killed).map(([id, kills]) => {
    const e = E[short(id)];
    if (!e || !kills) return null;
    const atk = (hit[id] || 0) + (missed[id] || 0);
    const secPerKill = (atk / kills) * attackSec + spawnSec;
    const killsPerHr = 3600 / secPerKill, dmgPerKill = (dealt[id] || 0) / kills;
    goldPred += kills * avgGold(e);
    return {
      id: e.Id, name: e.DisplayName, level: enemyLevel(O, e), style: enemyStyle(O, e), hp: lvlOf(e, "Hitpoints") * 10,
      kills, hitPct: atk ? (100 * (hit[id] || 0)) / atk : null, secPerKill, killsPerHr,
      dmgPerHr: dmgPerKill * killsPerHr,
      xpPerHr: dmgPerKill * killsPerHr * 0.4 * xpFactor, hpXpPerHr: dmgPerKill * killsPerHr * 0.133 * hpFactor,
      gpPerHr: avgGold(e) * killsPerHr, takenPerKill: (taken[id] || 0) / kills, few: kills < 20,
      items: dropsPerKill(e), evadesPerKill: (evaded[id] || 0) / kills,
    };
  }).filter(Boolean);
  const gold = (st["MelvorBase:CombatCurrencyGained"] || {})["MelvorBase:GoldPieces"] || 0;
  const gpFactor = goldPred ? gold / goldPred : 1;
  for (const r of rows) r.gpPerHr *= gpFactor;
  rows.sort((a, b) => b.xpPerHr - a.xpPerHr);
  // Rough estimates for enemies you haven't fought. Hit chance uses the Melvor-style rule
  // (evasion = (Defence+9) x (defence bonus+64); hit = 0.5 acc/eva or 1 - 0.5 eva/acc), with your accuracy
  // back-solved from your recent, well-sampled fights (level 10+, 20+ kills) and the enemy's weakest melee stance.
  const bonus = (e, n) => ((e.Stats?.Stats || []).find((x) => x.Stat === "MelvorBase:" + n) || {}).Value || 0;
  const evasion = (e) => (lvlOf(e, "Defence") + 9) * (Math.min(bonus(e, "StabDefenceBonus"), bonus(e, "SlashDefenceBonus"), bonus(e, "CrushDefenceBonus")) + 64);
  const hitFrom = (acc, eva) => (acc < eva ? 0.5 * acc / eva : 1 - 0.5 * eva / acc);
  const recent = rows.filter((r) => !r.few && r.level >= 10 && r.hitPct != null);
  const accs = recent.map((r) => { const h = r.hitPct / 100, ev = evasion(E[r.id]); return h < 0.5 ? 2 * h * ev : 0.5 * ev / (1 - h); }).sort((x, y) => x - y);
  const acc = accs.length ? accs[Math.floor(accs.length / 2)] : 1500;
  const hitsBy = st["MelvorBase:CombatEnemyHit"] || {};
  const rd = recent.reduce((q, r) => q + (dealt["MelvorBase:" + r.id] || 0), 0), rh = recent.reduce((q, r) => q + (hitsBy["MelvorBase:" + r.id] || 0), 0);
  const dmgPerHit = rh ? rd / rh : damage / (st["MelvorBase:CombatTotalAttacksHit"] || 1);
  const maxFought = Math.max(...rows.map((r) => r.level));
  // what each area still asks for; an enemy in more than one counts the one that asks least ([] = open)
  const all = {}; for (const c of Object.values(components)) if (c?.Statistics) Object.assign(all, stats(c));
  const areaLack = new Map();
  for (const ar of O.CombatArea) {
    const miss = reqStatus(ar.UnlockRequirements, components, skillLevel, all, O).filter((m) => !(m.shop && BON?.ownedShop.has(short(m.shop)))).map((m) => (m.unknown ? (/quest/.test(m.text) ? "a quest" : "an unlock") : m.text.replace(/^shop: |^you to /, "")));
    for (const e of (ar.Enemies || []).map(short)) if (!areaLack.has(e) || miss.length < areaLack.get(e).length) areaLack.set(e, miss);
  }
  const estimates = O.Enemy.filter((e) => !killed["MelvorBase:" + e.Id] && areaLack.has(e.Id)).map((e) => {
    const level = enemyLevel(O, e);
    if (level > maxFought + 10) return null;
    const hit = Math.min(0.95, Math.max(0.05, hitFrom(acc, evasion(e))));
    const hp = lvlOf(e, "Hitpoints") * 10;
    const secPerKill = (hp / (dmgPerHit * hit)) * attackSec + spawnSec, killsPerHr = 3600 / secPerKill;
    return {
      id: e.Id, name: e.DisplayName, level, style: enemyStyle(O, e), hp, kills: 0, hitPct: 100 * hit, secPerKill, killsPerHr,
      dmgPerHr: hp * killsPerHr, xpPerHr: hp * killsPerHr * 0.4 * xpFactor, hpXpPerHr: hp * killsPerHr * 0.133 * hpFactor,
      gpPerHr: avgGold(e) * killsPerHr * gpFactor, takenPerKill: null, items: dropsPerKill(e), evadesPerKill: 0,
      estimate: true, areaLocked: areaLack.get(e.Id).length > 0, lockText: [...new Set(areaLack.get(e.Id))].join(", ") || null,
    };
  }).filter(Boolean).sort((x, y) => y.xpPerHr - x.xpPerHr);
  const unfought = O.Enemy.filter((e) => !killed["MelvorBase:" + e.Id]).length;
  return {
    title: "Combat: enemies you've fought, ranked",
    calibration: `one attack every ${attackSec.toFixed(2)}s on average, ${spawnSec.toFixed(1)}s between enemies, ×${xpFactor.toFixed(2)} combat XP and ×${hpFactor.toFixed(2)} Hitpoints XP vs base, ×${gpFactor.toFixed(2)} gold vs average drops`,
    note: `Combat XP/hr goes to the skill your stance trains, with Hitpoints XP on top. Rates come from your past fights with each enemy, older weapons included. ${unfought} enemies you haven't fought yet aren't ranked.`,
    rows, estimates,
    // fight-time estimator from your recent accuracy and damage per hit (used for timed-kill guild tasks)
    est: { acc, dmgPerHit, attackSec, spawnSec },
    estimateFight: (id) => {
      const e = E[id]; if (!e) return null;
      const hit = Math.min(0.95, Math.max(0.05, hitFrom(acc, evasion(e))));
      const hp = lvlOf(e, "Hitpoints") * 10;
      return { hit, hp, level: enemyLevel(O, e), fightSec: (hp / (dmgPerHit * hit)) * attackSec };
    },
    estimateNote: `Rough guesses for enemies you haven't fought (up to level ${maxFought + 10}), from your recent accuracy and damage. They ignore armour and how hard the enemy hits.`,
  };
}

module.exports = { combatModel, enemyLevel, enemyStyle };
