// Melvor Idle 2 fight simulator: special attacks, multi-hits, damage over time, stuns, buffs, enemy healing,
// reflect, lifesteal and passives, played tick by tick as the game's combat engine does (rules from the IL).
// Per-hit maths comes from combatmath.js. Deterministic: a fixed seed gives the same answer for the same setup.
"use strict";
const CM = require("./combatmath");
// remembered: called for every effect on every tick of every simulated fight
const SHORT = new Map();
const short = (id) => { if (!id) return ""; let v = SHORT.get(id); if (v === undefined) { v = String(id).replace(/^MelvorBase:/, ""); if (SHORT.size < 50000) SHORT.set(id, v); } return v; };
const trunc = Math.trunc;
const TICK = 1000 / 60; // CombatEntity runs once per physics tick (60/s)
const ticks = (ms) => Math.max(1, Math.round((ms || 0) / TICK)); // TickTimer: Math.Round(ms / TickInterval)

// ---- game data lookups (built once per O) ----
const LOOK = new WeakMap();
function look(O) {
  if (LOOK.has(O)) return LOOK.get(O);
  const by = (arr) => new Map((arr || []).map((x) => [x.Id, x]));
  const L = {
    attack: by(O.Attack), passive: by(O.CombatPassive),
    fx: {
      DamageOverTime: by(O.DamageOverTimeEffect), Stun: by(O.StunEffect), TurnCounting: by(O.TurnCountingEffect),
      Stacking: by(O.StackingEffect), EndOfTurnDamage: by(O.EndOfTurnDamageEffect), EndOfTurnHealing: by(O.EndOfTurnHealingEffect),
      RandomMagnitude: by(O.RandomMagnitudeEffect),
    },
    mods: new Map(), // effect id -> flattened modifiers (per stack)
  };
  L.normal = L.attack.get("Normal") || { Id: "Normal", DisplayName: "Normal Attack", Hits: [{ Count: 1, Damage: [{ Character: "Attacker", Formula: { Type: "MelvorBase:NormalDamage", Data: { Percent: 1 } } }], Interval: 1 }], IsAvoidable: true, PreHitEffects: [], OnHitEffects: [] };
  LOOK.set(O, L);
  return L;
}
const FXD = new WeakMap(); // each effect reference in the game data, read once
const fxDef = (L, ref) => { let d = ref && FXD.get(ref); if (d) return d; const t = short(ref?.Type), id = short(ref?.Data?.Effect); d = { type: t, id, def: L.fx[t]?.get(id) || null, cfg: ref?.Data?.Configuration || {} }; if (ref) FXD.set(ref, d); return d; };

// CharacterComponent.NormalizeAttackChances: chances < 1 leave the rest to the plain attack; > 1 are scaled down
function attackTable(L, list) {
  const m = new Map();
  for (const a of list || []) { const at = L.attack.get(short(a.Attack)); if (at) m.set(at, (m.get(at) || 0) + (a.Chance || 0)); }
  const tot = [...m.values()].reduce((s, v) => s + v, 0);
  const out = [];
  if (tot < 1) out.push([L.normal, 1 - tot]);
  for (const [a, c] of m) out.push([a, tot < 1 ? c : c / tot]);
  let acc = 0; return out.map(([a, c]) => [a, (acc += c)]);
}

// trigger tables: (effect, event, sub-type, applies to) with summed chance (CombatPassivesComponent)
function triggerEntries(entries) {
  const g = new Map();
  for (const e of entries || []) {
    const m = e.Modifier; if (!m?.Effect || !m.Trigger) continue;
    const ev = short(m.Trigger.Type), sub = m.Trigger.Data?.Type || ev;
    const k = JSON.stringify(m.Effect) + "|" + ev + "|" + sub + "|" + m.AppliesTo;
    if (!g.has(k)) g.set(k, { ref: m.Effect, ev, sub, to: m.AppliesTo, chance: 0 });
    g.get(k).chance += e.Chance ?? 1;
  }
  return [...g.values()];
}
// all CombatEffect trigger entries inside a bonus object (passives, gear, prayers, sets), split by the side they sit on
function collectTriggers(objs) {
  const out = { Player: [], Enemy: [] };
  const walk = (o) => {
    if (!o || typeof o !== "object") return;
    if (o.Modifier?.Trigger && o.Modifier?.Effect) { (out[o.Character?.Component] || out.Player).push(o); return; }
    for (const v of Object.values(o)) walk(v);
  };
  for (const o of objs) walk(o);
  return out;
}
// stat modifiers of an enemy's passives (Modifiers.Component), in combatmath's bonus format
function passiveStatBonuses(O, enemy) {
  const L = look(O), out = [];
  for (const pid of enemy.Passives || []) { const p = L.passive.get(short(pid)); if (p) out.push(...CM.flattenBonuses({ c: p.Modifiers?.Component, g: p.Modifiers?.Global }, "passive " + p.Id)); }
  return out;
}
function passiveTriggers(O, enemy) {
  const L = look(O);
  return collectTriggers((enemy.Passives || []).map((pid) => L.passive.get(short(pid))?.Modifiers?.CombatEffect).filter(Boolean));
}
// does this fight need the simulator (anything beyond plain hits)?
function hasSpecials(O, enemy, playerAttacks, playerTrig) {
  return (enemy.Attacks || []).length > 0 || (enemy.Passives || []).length > 0 || (playerAttacks || []).length > 0 || (playerTrig || []).length > 0;
}

// ---- rng (mulberry32) ----

// ---- simulate ----
// opts: {
//   build(side "Player"|"Enemy", stance, extraBonuses) -> combatmath character (memoised here),
//   enemy (game Enemy), stances [[stanceId, weight]], playerAttacks [{Attack, Chance}] (weapon specials; [] = plain),
//   playerTrig [trigger entries from gear / prayers], spawnMs, foodHeal (HP one auto-eat food restores),
//   perHit(hd) -> prayer XP for a player hit of hd HP, kills (how many to play), seed }
function simulate(O, opts) {
  // luck: each fight, side and hit count has its own random stream and effects draw from R0, so the same fight with
  // and without an effect differs only by the effect (see simFight in combatplan.js).
  const L = look(O), seed = (opts.seed || 12345) | 0, dice = new Int32Array(2); // [the stream in use, R0 while a hit uses its own]
  dice[0] = seed;
  let fightNo = 0;
  const R = () => { let t = (dice[0] = (dice[0] + 0x6d2b79f5) | 0); t = Math.imul(t ^ (t >>> 15), t | 1); t ^= t + Math.imul(t ^ (t >>> 7), t | 61); return ((t ^ (t >>> 14)) >>> 0) / 4294967296; };
  const luckSeed = (s, n) => seed ^ Math.imul(fightNo + 1, 0x9e3779b1) ^ Math.imul(n + 1, 0x85ebca6b) ^ (s.side === "Player" ? 0 : 0x5bd1e995);
  const luck1 = (s, n) => { const keep = dice[0]; dice[0] = luckSeed(s, n); const v = R(); dice[0] = keep; return v; }; // one roll from its own stream
  const roll = (p) => (p <= 0 ? false : p >= 1 ? true : R() <= p); // IRandom.RollChance
  const rint = (lo, hi) => (hi <= lo ? lo : lo + Math.floor(R() * (hi - lo + 1)));
  const eTrig = passiveTriggers(O, opts.enemy);
  const aTrig = opts.areaTrig || { Player: [], Enemy: [] }; // what the area does in every fight there
  const trig = { Player: triggerEntries([...(opts.playerTrig || []), ...eTrig.Player, ...aTrig.Player]), Enemy: triggerEntries([...eTrig.Enemy, ...aTrig.Enemy]) };
  const trigOn = { Player: {}, Enemy: {} }; for (const side of ["Player", "Enemy"]) for (const t of trig[side]) (trigOn[side][t.ev] = trigOn[side][t.ev] || []).push(t);
  const pBonus = passiveStatBonuses(O, opts.enemy);
  const tables = { Player: attackTable(L, opts.playerAttacks || []), Enemy: attackTable(L, opts.enemy.Attacks || []) };
  const stances = opts.stances.length ? opts.stances : [["Stab", 1]];
  const sw = stances.reduce((a, s) => a + s[1], 0);
  // characters with the current effect modifiers, memoised by (side, stance, active modifier set)
  const chMemo = opts.memo || new Map(), tsMemo = new Map();
  let stance = stances[0][0];
  const S = {};
  for (const side of ["Player", "Enemy"]) S[side] = { side, bare: new Map(), tsA: null, tsD: null, ts: null, fx: new Map(), hp: 0, broken: false, action: "idle", timer: Infinity, hitTimer: Infinity, executing: false, attack: null, hg: 0, hc: 0, stunTurns: 0, lastDmg: 0, nAtk: 0, nHit: 0, nDefHit: 0, dirty: true, ch: null, key: "" };
  const P = S.Player, E = S.Enemy;
  P.foe = E; E.foe = P;
  const modsOf = (s) => {
    const parts = [], extra = [];
    for (const f of s.fx.values()) {
      const n = f.stacks || 1, m = f.def?.Modifiers;
      if (!m || !m.length) continue;
      parts.push(f.id + ":" + n);
      if (!L.mods.has(f.id)) L.mods.set(f.id, CM.flattenBonuses(m, "effect " + f.id));
      for (const b of L.mods.get(f.id)) extra.push({ ...b, value: b.value * n, ctx: { ...(b.ctx || {}), Component: { Entity: "MelvorBase:Combat", Component: s.side } } });
    }
    return { key: parts.sort().join(","), extra };
  };
  const ch = (s) => {
    if (!s.dirty && s.ch) return s.ch;
    if (!s.fx.size) { // nothing on it: the plain character for this stance
      let c = s.bare.get(stance); if (!c) { const k0 = s.side + "|" + stance + "|"; if (!chMemo.has(k0)) chMemo.set(k0, opts.build(s.side, stance, s.side === "Enemy" ? [...pBonus] : [])); s.bare.set(stance, (c = chMemo.get(k0))); }
      s.ch = c; s.dirty = false; return c;
    }
    const { key, extra } = modsOf(s);
    const k = s.side + "|" + stance + "|" + key;
    if (!chMemo.has(k)) chMemo.set(k, opts.build(s.side, stance, s.side === "Enemy" ? [...pBonus, ...extra] : extra));
    s.ch = chMemo.get(k); s.key = k; s.dirty = false;
    return s.ch;
  };
  const TS = (a, d) => { const ca = ch(a), cd = ch(d); if (a.tsA === ca && a.tsD === cd) return a.ts; a.tsA = ca; a.tsD = cd; return (a.ts = TS1(ca, cd)); };
  const TS1 = (ca, cd) => { let m = tsMemo.get(ca); if (!m) tsMemo.set(ca, (m = new Map())); let t = m.get(cd); if (!t) { t = CM.targetStats(ca, cd); m.set(cd, t); } return t; };
  const fxBonus = (s, name, id) => {
    const c = ch(s), by = c.fxB || (c.fxB = {}), m = by[name] || (by[name] = new Map());
    let v = m.get(id); if (v === undefined) m.set(id, (v = CM.sumBonus(c.bonuses, "CombatEffect", name, { Component: s.side, Effect: id })));
    return v;
  };

  // ---- stats we collect
  const st = { kills: 0, deaths: 0, pAtk: 0, pAtt: 0, pHits: 0, pDmg: 0, prayerXp: 0, eAtk: 0, eAtt: 0, eHits: 0, taken: 0, takenBy: { attack: 0, special: 0, effect: 0, reflect: 0 }, healed: 0, eHealed: 0, worst: 0, worstBy: "", eaten: 0, stunnedTicks: 0, specials: {}, applied: {}, ticks: 0 };
  let fighting = false, spawnTimer = ticks(opts.spawnMs ?? 3000);
  const foodHeal = Math.max(1, opts.foodHeal || 1);

  // ---- health
  function heal(s, n) { const c = ch(s); const before = s.hp; s.hp = Math.min(c.maxHp, s.hp + Math.max(0, n)); return s.hp - before; }
  function autoEat() { // FoodComponent.AutoEat (threshold 25%, more with Auto Eat 2 / 3: opts.eatShare; eat up to full)
    const max = ch(P).maxHp;
    if (P.hp > Math.round((opts.eatShare ?? CM.CONST.AUTO_EAT_THRESHOLD) * max) || P.hp <= 0) return;
    const n = Math.max(1, Math.floor((CM.CONST.AUTO_EAT_LIMIT * max - P.hp) / foodHeal));
    heal(P, n * foodHeal); st.eaten += n;
  }
  function hurt(s, dmg, kind, maxPossible) { // CharacterHealth.Damage: capped at current HP; auto-eat right after
    const dealt = Math.min(dmg, Math.max(0, s.hp));
    s.hp -= dealt;
    if (s === P) {
      st.taken += dealt; st.takenBy[kind] = (st.takenBy[kind] || 0) + dealt;
      const w = Math.max(dmg, maxPossible || 0); if (w > st.worst) { st.worst = w; st.worstBy = kind; }
      if (s.hp > 0) autoEat();
    }
    return dealt;
  }

  // ---- damage formulas (DamageFormula.RollDamage); who = the character whose stats it reads
  function rollFormula(f, who) {
    const t = short(f?.Type), P_ = f?.Data?.Percent ?? 1, c = ch(who);
    switch (t) {
      case "NormalDamage": return rint(trunc(c.minHit * P_), trunc(c.maxHit * P_));
      case "MaxHit": return trunc(c.maxHit * P_);
      case "MaxHitpoints": return trunc(c.maxHp * P_);
      case "CurrentHitpoints": return trunc(who.hp * P_);
      case "DamageDealt": return trunc(who.lastDmg * P_);
      case "Fixed": return f.Data?.Damage || 0;
      case "FixedRange": return rint(f.Data?.Min || 0, f.Data?.Max || 0);
      default: return 0;
    }
  }
  function maxFormula(f, who) {
    const t = short(f?.Type), P_ = f?.Data?.Percent ?? 1, c = ch(who);
    if (t === "NormalDamage") return trunc(c.maxHit * P_);
    if (t === "FixedRange") return f.Data?.Max || 0;
    return rollFormula(f, who);
  }

  // ---- effect damage (ActiveCombatEffect.Damage / ModifyEffectDamage): no crit, no negation, min 1
  function effectDamage(holder, src, amount, id, kind = "effect") {
    if (holder.hp <= 0) return 0;
    const ch_ = ch(holder), cs = ch(src);
    let d = amount * (1 + (cs.percentDamageDealt || 0));
    const live = src === holder || (fighting && src.foe === holder);
    const ts = live && src !== holder ? TS(src, holder) : null;
    d *= 1 + (ts ? ts.percentDamageTaken : ch_.percentDamageTaken || 0) + fxBonus(holder, "PercentDamageTaken", id);
    if (ts) d *= 1 - ts.resistance;
    if (!holder.broken) d -= ch_.armour || 0;
    const fin = trunc(Math.max(d, 1));
    const dealt = hurt(holder, fin, kind);
    if (holder === E && src === P) st.pEffDmg = (st.pEffDmg || 0) + dealt;
    const ls = fxBonus(src, "EffectLifesteal", id);
    if (ls > 0 && src.hp > 0 && dealt > 0) { const h = heal(src, Math.max(1, trunc(dealt * ls))); if (src === E) st.eHealed += h; else st.healed += h; }
    return dealt;
  }

  // ---- effects (CombatEffectsComponent.ApplyEffect)
  function applyFx(ref, holder, src) {
    const { type, id, def, cfg } = fxDef(L, ref);
    if (!def) return;
    if (src !== holder && fighting && TS(src, holder).immune) return; // style immunity blocks effects too
    if (roll(fxBonus(holder, "AvoidanceChance", id))) return;
    const have = holder.fx.get(id);
    if (holder === P) st.applied[id] = (st.applied[id] || 0) + 1;
    switch (type) {
      case "DamageOverTime": {
        const add = cfg.StacksToAdd ?? def.DefaultStacksToAdd ?? 1, max = def.MaxStacks ?? 1;
        const per = () => Math.max(1, rollFormula(def.DamagePerProc?.Formula, short(def.DamagePerProc?.Character) === "Target" ? holder : src));
        if (have) { if (have.stacks >= max) return; const n = Math.min(max - have.stacks, add); have.stacks += n; have.dmg += per() * n; holder.dirty = true; return; }
        const n = Math.min(add, max);
        holder.fx.set(id, { kind: "dot", id, def, src, stacks: n, dmg: per() * n, procs: 0, timer: ticks(def.ProcInterval) });
        holder.dirty = true;
        return;
      }
      case "Stun": {
        if (have) return; // reapply does nothing
        const turns = cfg.Turns ?? def.DefaultTurns ?? 1;
        holder.fx.set(id, { kind: "turns", id, def, src, turns, during: holder.executing, stacks: 1 });
        holder.dirty = true;
        stun(holder, turns);
        return;
      }
      case "TurnCounting": case "RandomMagnitude": {
        if (have) return;
        const stacks = type === "RandomMagnitude" ? rint(cfg.MinStacks ?? def.DefaultMinStacks ?? 1, cfg.MaxStacks ?? def.DefaultMaxStacks ?? 1) : 1;
        holder.fx.set(id, { kind: "turns", id, def, src, turns: cfg.Turns ?? def.DefaultTurns ?? 1, during: holder.executing, stacks });
        holder.dirty = true;
        return;
      }
      case "Stacking": {
        const add = cfg.StacksToAdd ?? def.DefaultStacksToAdd ?? 1, max = def.MaxStacks ?? 1;
        if (have) { if (have.stacks >= max) return; have.stacks += Math.min(max - have.stacks, add); }
        else holder.fx.set(id, { kind: "stack", id, def, src, stacks: Math.min(add, max) });
        holder.dirty = true;
        return;
      }
      case "EndOfTurnDamage": case "EndOfTurnHealing": {
        if (have) return;
        holder.fx.set(id, { kind: type === "EndOfTurnDamage" ? "eotD" : "eotH", id, def, src, stacks: 1 });
        holder.dirty = true;
        return;
      }
      default: return; // AttackCounting / AttackCharging: player-only, not used by enemies
    }
  }
  function removeFx(s, f) { s.fx.delete(f.id); s.dirty = true; }
  // TurnEnded: count down turn effects (skipping the turn they arrived in), end-of-turn damage / healing
  function turnEnded(s) {
    if (s.fx.size) for (const f of [...s.fx.values()]) {
      if (f.kind === "turns") {
        if (f.during) { f.during = false; continue; }
        if (--f.turns <= 0) { removeFx(s, f); if (f.def.RemovalEffect) applyFx(f.def.RemovalEffect, s, s); }
      } else if (f.kind === "eotD") {
        const dp = f.def.DamagePerTurn; effectDamage(s, f.src, rollFormula(dp?.Formula, short(dp?.Character) === "Target" ? s : f.src), f.id);
      } else if (f.kind === "eotH") {
        const hp = f.def.HealingPerTurn; const h = heal(s, rollFormula(hp?.Formula, short(hp?.Character) === "Target" ? s : f.src)); if (s === E) st.eHealed += h; else st.healed += h;
      }
    }
  }
  function fire(s, ev, wasHit) { // passive / gear triggers on s
    const list = trigOn[s.side][ev]; if (!list) return;
    for (const t of list) {
      let ok;
      switch (t.sub) {
        case "OnAttack": case "WhenAttacked": case "AtStartOfFight": case "OnDeath": ok = true; break;
        case "OnHit": case "WhenHit": ok = wasHit; break;
        case "OnMiss": case "WhenAttackEvaded": ok = !wasHit; break;
        case "OnFirstAttack": ok = s.nAtk === 1; break;
        case "OnFirstHit": ok = wasHit && s.nHit === 1; break;
        case "OnFirstAttackHit": ok = wasHit && s.nAtk === 1; break;
        case "WhenFirstHit": ok = wasHit && s.nDefHit === 1; break;
        default: ok = false;
      }
      if (!ok || !roll(t.chance)) continue;
      if (t.to === "Self") applyFx(t.ref, s, s); else if (fighting) applyFx(t.ref, s.foe, s);
    }
  }

  // ---- turns (CharacterComponent)
  function startAttackTurn(s, finished) {
    if (finished) turnEnded(s);
    const tb = tables[s.side]; const r = luck1(s, 1e6 + s.turnNo++); let a = tb[0][0]; for (const [x, c] of tb) if (r < c) { a = x; break; }
    // "first hit of an attack" effects count per attack (StartAttackTurn makes a new AttackAction with fresh counters)
    s.nAtk = 0; s.nHit = 0; s.foe.nDefHit = 0;
    s.action = "attack"; s.attack = a; s.hg = 0; s.hc = 0; s.executing = false; s.hitTimer = Infinity;
    s.timer = ticks(ch(s).interval);
  }
  function stun(s, turns) {
    const finished = s.executing; // an attack already under way counts as finished
    if (finished) turnEnded(s);
    s.action = "stunned"; s.stunTurns = turns; s.executing = false; s.hitTimer = Infinity;
    s.timer = ticks(ch(s).interval);
  }
  // CM.modifyAttackDamage for a hit (no ward)
  function modHit(raw, ca, cd, ts, broken) {
    let d = raw * (1 + (ca.percentDamageDealt || 0)) * (1 + (ts.percentDamageTaken || 0));
    d *= 1 - (ts.resistance || 0);
    if (!broken) d -= cd.armour || 0;
    return trunc(Math.max(d, 1));
  }
  function performHit(a) { // CharacterComponent.PerformAttack, one hit
    const d = a.foe, atk = a.attack, hit0 = atk.Hits[a.hg];
    for (const e of atk.PreHitEffects || []) if (roll(e.Chance ?? 1)) applyFx(e.Effect, short(e.AppliesTo) === "Self" ? a : d, a);
    const ts = TS(a, d), ca = ch(a), cd = ch(d);
    dice[1] = dice[0]; dice[0] = luckSeed(a, a.hitNo++); // this hit's own stream
    const hit = ts.immune ? false : atk.IsAvoidable === false ? true : roll(ts.hitChance);
    let health = 0;
    a.nAtk++;
    if (a === P) st.pAtt++; else st.eAtt++;
    if (hit) {
      let raw = 0, rawMax = 0;
      for (const dm of hit0.Damage || []) { const who = short(dm.Character) === "Defender" ? d : a; raw += rollFormula(dm.Formula, who); rawMax += maxFormula(dm.Formula, who); }
      if (roll(ca.critChance)) raw = trunc(raw * ca.critMultiplier);
      if (ca.critChance > 0) rawMax = trunc(rawMax * ca.critMultiplier);
      if (roll(cd.negationChance)) raw = 0;
      if (raw > 0) {
        const broken = d.broken, md = modHit(raw, ca, cd, ts, broken);
        health = hurt(d, md, a === E ? (atk === L.normal ? "attack" : "special") : "attack", d === P ? modHit(Math.max(raw, rawMax), ca, cd, ts, broken) : 0);
        if (a === E && atk !== L.normal) st.specials[atk.Id] = (st.specials[atk.Id] || 0) + health;
        // reflect (never kills), armour break, lifesteal
        if (cd.attackReflect > 0 && health > 0 && a.hp > 1) {
          const rts = TS(d, a);
          const r = CM.modifyAttackDamage(trunc(health * cd.attackReflect), { percentDamageDealt: cd.percentDamageDealt, percentDamageTaken: rts.percentDamageTaken, resistance: rts.resistance, armour: ca.armour, armourBroken: a.broken });
          hurt(a, Math.min(r, a.hp - 1), "reflect");
        }
        if ((cd.armour || 0) > 0 && md >= cd.armour) d.broken = true;
        if ((ca.lifesteal || 0) > 0 && a.hp > 0 && health > 0) { const h = heal(a, Math.max(1, trunc(health * ca.lifesteal))); if (a === E) st.eHealed += h; else st.healed += h; }
      }
      a.nHit++; if (health > 0 || hit) d.nDefHit++;
      if (a === P) st.pHits++; else st.eHits++;
    }
    dice[0] = dice[1];
    a.lastDmg = health;
    if (a === P && health > 0) { st.pDmg += health; if (opts.perHit) st.prayerXp += opts.perHit(health); }
    if (hit) for (const e of atk.OnHitEffects || []) if (roll(e.Chance ?? 1)) applyFx(e.Effect, short(e.AppliesTo) === "Self" ? a : d, a);
    fire(a, "OnAttack", hit);
    fire(d, "WhenAttacked", hit);
  }
  function turnFire(s) { // the TurnTimer fired
    if (s.action === "stunned") {
      if (s === P) st.stunnedTicks += 0; // counted via time below
      s.executing = true;
      const t = s.stunTurns - 1;
      if (t <= 0) startAttackTurn(s, true);
      else { turnEnded(s); s.stunTurns = t; s.executing = false; s.timer = ticks(ch(s).interval); }
      return;
    }
    if (s.action !== "attack") return;
    s.executing = true;
    if (s === P) st.pAtk++; else st.eAtk++;
    nextHit(s);
  }
  function nextHit(s) {
    s.hitTimer = Infinity;
    if (s.action !== "attack" || !s.attack) return;
    performHit(s);
    if (s.action !== "attack") return; // stunned mid-attack (e.g. by a passive): the rest of the hits are lost
    s.hc++;
    if (s.hc >= (s.attack.Hits[s.hg].Count || 1)) { s.hg++; s.hc = 0; }
    if (s.hg >= s.attack.Hits.length) startAttackTurn(s, true);
    else s.hitTimer = ticks(s.attack.Hits[s.hg].Interval);
  }
  function stopFighting(s) { s.action = "idle"; s.timer = Infinity; s.hitTimer = Infinity; s.executing = false; s.attack = null; s.lastDmg = 0; }
  function spawn() {
    fightNo++;
    let r = luck1(P, 2e6) * sw; stance = stances[0][0];
    for (const [id, w] of stances) { if ((r -= w) < 0) { stance = id; break; } }
    P.dirty = E.dirty = true;
    E.fx.clear(); E.hp = ch(E).maxHp; E.broken = false; P.broken = false;
    for (const s of [P, E]) { s.nAtk = 0; s.nHit = 0; s.nDefHit = 0; s.hitNo = 0; s.turnNo = 0; }
    fighting = true;
    startAttackTurn(P, false); startAttackTurn(E, false);
    fire(P, "AtStartOfFight", false); fire(E, "AtStartOfFight", false);
  }

  // ---- main loop
  P.hp = ch(P).maxHp;
  const want = opts.kills || 200, maxTicks = ticks((opts.maxHours || 6) * 3600e3);
  let t = 0; const both = [P, E];
  const maxAtk = opts.maxAttacks || 2500;
  while (st.kills < want && t < maxTicks && st.pAtk + st.eAtk < 2 * maxAtk) {
    let dt = Math.min(spawnTimer, P.timer, P.hitTimer, E.timer, E.hitTimer);
    for (const s of both) if (s.fx.size) for (const f of s.fx.values()) if (f.kind === "dot" && f.timer < dt) dt = f.timer;
    if (!isFinite(dt)) break;
    t += dt;
    if (P.action === "stunned") st.stunnedTicks += dt;
    spawnTimer -= dt;
    for (const s of both) { s.timer -= dt; s.hitTimer -= dt; if (s.fx.size) for (const f of s.fx.values()) if (f.kind === "dot") f.timer -= dt; }
    // 1. damage over time on both sides
    for (const s of both) if (s.fx.size) for (const f of [...s.fx.values()]) {
      if (f.kind !== "dot" || f.timer > 0 || s.fx.get(f.id) !== f) continue;
      effectDamage(s, f.src, f.dmg, f.id);
      if (++f.procs >= (f.def.ProcCount || 1)) removeFx(s, f); else f.timer = ticks(f.def.ProcInterval);
    }
    // 2. player, 3. enemy (turn timer, then the next hit of a multi-hit attack)
    for (const s of both) {
      if (s.timer <= 0) { s.timer = Infinity; turnFire(s); }
      if (s.hitTimer <= 0) nextHit(s);
    }
    // 4. deaths
    if (P.hp <= 0) { st.deaths++; P.fx.clear(); P.dirty = true; P.hp = ch(P).maxHp; }
    if (fighting && E.hp <= 0) {
      st.kills++;
      fire(E, "OnDeath", false);
      E.fx.clear(); E.dirty = true;
      stopFighting(P); stopFighting(E); fighting = false;
      for (const f of [...P.fx.values()]) if (f.kind !== "dot") removeFx(P, f); // FightEnded keeps damage over time
      spawnTimer = ticks(opts.spawnMs ?? 3000);
    }
    // 5. spawn
    if (!fighting && spawnTimer <= 0) { spawnTimer = Infinity; spawn(); }
  }
  st.ticks = t;
  // stopped mid-fight: count the unfinished kill by the share of its HP removed, so slow fights still get a rate
  const part = fighting && E.hp > 0 && st.kills < want ? Math.max(0, 1 - E.hp / ch(E).maxHp) : 0;
  const k = Math.max(st.kills + part, 1e-9), ms = t * TICK;
  return {
    kills: st.kills, msPerKill: st.kills + part > 0.05 ? ms / k : Infinity, hours: ms / 3600e3,
    playerAttacksPerKill: st.pAtk / k, playerShotsPerKill: st.pAtt / k, playerHitChance: st.pAtt ? st.pHits / st.pAtt : 0, playerDamagePerKill: st.pDmg / k, prayerXpPerKill: st.prayerXp / k,
    enemyAttacksPerKill: st.eAtk / k, enemyHitChance: st.eAtt ? st.eHits / st.eAtt : 0, enemyHealedPerKill: st.eHealed / k,
    takenPerKill: st.taken / k, healedPerKill: st.healed / k, takenBy: Object.fromEntries(Object.entries(st.takenBy).map(([a, b]) => [a, b / k])),
    specialDamage: Object.fromEntries(Object.entries(st.specials).map(([a, b]) => [a, b / k])),
    effectsOnYou: Object.fromEntries(Object.entries(st.applied).map(([a, b]) => [a, b / k])),
    worstHit: st.worst, worstBy: st.worstBy, deathsPerKill: st.deaths / k, foodPerKill: st.eaten / k,
    stunnedShare: t ? st.stunnedTicks / t : 0,
  };
}

// plain-language summary of an enemy's specials and passives (for the page)
function describeEnemy(O, enemy) {
  const L = look(O), out = { attacks: [], passives: [] };
  const fxWords = (ref, chance, to) => {
    const { type, id, def, cfg } = fxDef(L, ref); if (!def) return null;
    const nm = def.DisplayName || id, pct = chance != null && chance < 1 ? `${Math.round(chance * 100)}% chance: ` : "";
    const who = to === "Self" ? "itself" : "you";
    let what;
    if (type === "DamageOverTime") {
      const f = def.DamagePerProc?.Formula, p = f?.Data?.Percent ?? 0, n = def.ProcCount || 1, iv = (def.ProcInterval || 0) / 1000;
      const base = short(f?.Type) === "DamageDealt" ? `${Math.round(p * 100)}% of the hit's damage` : short(f?.Type) === "CurrentHitpoints" ? `${+(p * 100).toFixed(1)}% of current HP` : `${Math.round(p * 100)}% of its max hit`;
      what = n > 9999 ? `${nm} on ${who}: ${base} every ${iv}s for the whole fight` : `${nm} on ${who}: ${base} every ${iv}s, ${n} times${(def.MaxStacks || 1) > 1 ? `, stacks up to ${def.MaxStacks}×` : ""}`;
    } else if (type === "Stun") what = `${nm}s ${who} for ${cfg.Turns ?? def.DefaultTurns ?? 1} turn${(cfg.Turns ?? def.DefaultTurns) > 1 ? "s" : ""} (you skip your attacks)`;
    else if (type === "EndOfTurnHealing") what = `heals ${who} every turn (${nm})`;
    else if (type === "EndOfTurnDamage") what = `${nm}: damages ${who} after each of your turns`;
    else what = `${nm} on ${who}${(cfg.Turns ?? def.DefaultTurns) ? ` for ${cfg.Turns ?? def.DefaultTurns} turn${(cfg.Turns ?? def.DefaultTurns) > 1 ? "s" : ""}` : ""}`;
    return pct + what;
  };
  for (const a of enemy.Attacks || []) {
    const at = L.attack.get(short(a.Attack)); if (!at) continue;
    const hits = (at.Hits || []).reduce((s, h) => s + (h.Count || 1), 0);
    const dmg = (at.Hits || []).flatMap((h) => (h.Damage || []).map((d) => ({ t: short(d.Formula?.Type), p: d.Formula?.Data?.Percent ?? 1, who: short(d.Character) })));
    const d0 = dmg[0];
    const per = !d0 ? "no damage" : d0.t === "CurrentHitpoints" ? `${Math.round(d0.p * 100)}% of your current HP` : d0.t === "MaxHit" ? `${Math.round(d0.p * 100)}% of its max hit (fixed)` : d0.p === 0 ? "no damage" : `${Math.round(d0.p * 100)}% damage`;
    out.attacks.push({ id: at.Id, name: at.DisplayName || at.Id, chance: a.Chance, hits, text: `${hits > 1 ? hits + " hits of " : ""}${per}${at.IsAvoidable === false ? ", can't miss" : ""}`, effects: [...(at.PreHitEffects || []), ...(at.OnHitEffects || [])].map((e) => fxWords(e.Effect, e.Chance, short(e.AppliesTo))).filter(Boolean) });
  }
  for (const pid of enemy.Passives || []) {
    const p = L.passive.get(short(pid)); if (!p) continue;
    const words = [];
    for (const e of triggerEntries(p.Modifiers?.CombatEffect)) {
      const when = { OnHit: "when it hits you", OnAttack: "when it attacks", OnFirstAttack: "on its first attack", WhenHit: "when you hit it", WhenAttackEvaded: "when it dodges", AtStartOfFight: "at the start of each fight", OnDeath: "when it dies", WhenAttacked: "when you attack it" }[e.sub] || e.sub;
      const w = fxWords(e.ref, e.chance, e.to); if (w) words.push(`${w} ${when}`);
    }
    for (const b of CM.flattenBonuses({ c: p.Modifiers?.Component }, "")) {
      if (b.name === "AvoidanceChance") words.push(`${b.value >= 1 ? "immune to" : Math.round(b.value * 100) + "% resistant to"} ${short(b.ctx?.Effect)}`);
      else if (b.name === "ImmunityFrom") words.push(`immune to ${short(b.ctx?.CombatStyle)}`);
      else if (b.name === "PercentAttackReflect") words.push(`reflects ${Math.round(b.value * 100)}% of damage`);
      else if (b.name === "MinHitBasedOnMaxHit") words.push(`+${Math.round(b.value * 100)}% min hit`);
      else words.push(`${b.name} ${b.value}`);
    }
    out.passives.push({ id: p.Id, name: p.DisplayName || p.Id, text: words.join("; ") });
  }
  return out;
}

// what a place does in every fight there, in words. a: the area or dungeon, off: its effect is switched off (bought away)
function describeArea(O, a, off) {
  const L = look(O), words = [], mods = [a.Effect && !off ? a.Effect.Modifiers : null, ...(a.Passives || []).map((p) => L.passive.get(short(p))?.Modifiers)].filter(Boolean), immune = [];
  const pct = (v) => Math.round(Math.abs(v) * 100) + "%", sp = (id) => String(id || "").replace(/([a-z])([A-Z])/g, "$1 $2");
  for (const m of mods) {
    for (const b of CM.flattenBonuses({ c: m.Component }, "")) {
      const foe = b.ctx?.Component?.Component === "Enemy", who = foe ? "enemies have" : "you have", more = (w) => `${who} ${pct(b.value)} ${b.value < 0 ? "less" : "more"} ${w}`;
      const W = { PercentAccuracyRating: "accuracy", PercentEvasionRating: "evasion", PercentProtectionRating: "protection" };
      if (W[b.name]) words.push(more(W[b.name]));
      else if (b.name === "PercentHealing") words.push(`food heals ${pct(b.value)} ${b.value < 0 ? "less" : "more"}`);
      else if (b.name === "EffectLifesteal") words.push(`enemies heal from ${sp(short(b.ctx?.Effect))} (${pct(b.value)} of its damage)`);
      else if (b.name === "ImmunityFrom") immune.push(short(b.ctx?.CombatStyle));
    }
    const T = collectTriggers([m.CombatEffect].filter(Boolean)), by = new Map();
    for (const e of ["Player", "Enemy"].flatMap((who) => triggerEntries(T[who]).map((x) => ({ ...x, who })))) {
      const { id, def } = fxDef(L, e.ref), nm = def?.DisplayName || sp(id), onYou = (e.who === "Player") === (e.to === "Self"), p = e.chance != null && e.chance < 1 ? ` (${pct(e.chance)})` : "";
      const when = e.sub === "AtStartOfFight" || e.sub === "OnFirstAttack" ? "every fight starts with" : (e.who === "Player" ? { OnAttack: "each of your attacks", OnHit: "each of your hits", WhenHit: "each hit you take", WhenAttacked: "each attack on you" } : { OnAttack: "each enemy attack", OnHit: "each hit you take", WhenHit: "each of your hits", WhenAttacked: "each of your attacks" })[e.sub];
      if (!when) continue;
      if (when.startsWith("every")) { words.push(`${when} ${nm} on ${onYou ? "you" : "the enemy"}`); continue; }
      const k = `${when} ${p ? "can give" : "gives"} ${onYou ? "you" : "the enemy"} |${p}`; if (!by.has(k)) by.set(k, []); by.get(k).push(nm);
    }
    for (const [k, L1] of by) { const [a1, p] = k.split("|"); words.push(a1 + (L1.length > 1 ? L1.slice(0, -1).join(", ") + (p ? " or " : " and ") : "") + L1[L1.length - 1] + (p && L1.length > 1 ? p.replace(")", " each)") : p)); }
  }
  if (immune.length) words.push("enemies can't be hurt by " + [...new Set(immune)].join(" or "));
  return [...new Set(words)].join(", ");
}

module.exports = { simulate, describeEnemy, describeArea, hasSpecials, collectTriggers, passiveStatBonuses, attackTable, TICK };
