// Quests: every quest in the game, what each step needs, what you already have (from the save), and how long the rest takes.
//
// Save (MelvorBase:Quests -> Quests._raw), from ActiveQuest / ActiveQuestStep / ActiveQuestTask.WriteTo:
//   int32 n, then n x (7-bit-length string "MelvorBase:<QuestId>", int32 size, quest)
//   quest = int32 state (QuestState: 0 Unstarted, 1 InProgress, 2 Completed = rewards ready, 3 Claimed), int32 n x (step id, int32 size, step)
//   step  = int32 n x (task id, int32 size, task), bool visible, int32 state (QuestStepState: 0 Inactive, 1 Active, 2 Complete)
//   task  = int32 n x (goal id, int32 size, goal), bool visible, bool costsMet, bool conditionGoalsConfirmed, int32 state
//   goal  = f64 progress, bool completed, 1 more byte
//   then (after the list) the tracked quest and the companion/NPC names.
// Only quests present in the save are live; the rest (later acts, side quests) are "coming soon" in the game data.
//
// Goals use the same goal types as Mastery Guild tasks, so they are rated by guildModel (extraTasks): combat from the
// combat planner's fights (quest enemies included, see questRows in combatplan.js), skills from the gear-driven models.
// Quest-only recipes (Fortress Wall, Braziers, Warm Hat, Relief Rations...) are built here with the same model code.
const MD = require("./models");
const GS = require("./gearskills");
const S2 = require("./skills2");
const { guildModel } = require("./guild");
const { autoEatShare, rowRisk } = require("./danger");
const M = require("./mechanics"), names = require("./names");
const { short } = MD;

function decodeQuests(hex) {
  const b = Buffer.from(hex || "", "hex");
  let p = 0;
  const i32 = () => { const v = b.readInt32LE(p); p += 4; return v; };
  const u8 = () => b[p++];
  const str = () => { let len = 0, sh = 0, c; do { c = b[p++]; len |= (c & 0x7f) << sh; sh += 7; } while (c & 0x80); const s = b.toString("utf8", p, p + len); p += len; return s; };
  const out = {};
  const nq = i32();
  for (let q = 0; q < nq; q++) {
    const id = short(str()), sz = i32(), end = p + sz;
    try {
      const state = i32(), ns = i32(), steps = {};
      for (let s = 0; s < ns; s++) {
        const sid = str(), ssz = i32(), send = p + ssz;
        const nt = i32(), tasks = {};
        for (let t = 0; t < nt; t++) {
          const tid = str(), tsz = i32(), tend = p + tsz;
          const ng = i32(), goals = {};
          for (let g = 0; g < ng; g++) { const gid = str(), gsz = i32(); goals[gid] = gsz >= 9 ? { progress: b.readDoubleLE(p), done: b[p + 8] === 1 } : {}; p += gsz; }
          const visible = u8(), costsMet = u8(), confirmed = u8(), tstate = i32();
          p = tend;
          tasks[tid] = { goals, visible: !!visible, costsMet: !!costsMet, confirmed: !!confirmed, state: tstate };
        }
        const visible = u8(), sstate = i32();
        p = send;
        steps[sid] = { tasks, visible: !!visible, state: sstate };
      }
      out[id] = { state, steps };
    } catch { out[id] = { state: 0, steps: {}, broken: true }; }
    p = end;
  }
  return out;
}

// quest-only recipes, with the same gear-driven math as every other model (QM switches the builders' filter)
function questRowModels(O, components, levelOf, BON) {
  const out = {};
  const lv = (s) => levelOf(components["MelvorBase:" + s]?.Experience || 0);
  const run = (s, f) => { const c = components["MelvorBase:" + s]; if (!c) return; try { const m = f(c, lv(s)); if (m?.rows?.length) out[s] = m.rows; } catch {} };
  MD.QM.on = true;
  try {
    run("Woodcutting", (c, l) => GS.woodcutting(O, c, l, BON));
    run("Mining", (c, l) => MD.mining(O, c, l, BON));
    run("Firemaking", (c, l) => GS.firemaking(O, c, l, BON));
    run("Cooking", (c, l) => GS.cooking(O, c, l, BON));
    run("Herblore", (c, l) => GS.herblore(O, c, l, BON));
    run("Hunting", (c, l) => GS.hunting(O, c, l, BON, components));
    run("Fishing", (c, l) => GS.fishing(O, c, l, BON));
    run("Thieving", (c, l) => GS.thieving(O, c, l, BON, components));
    run("Agility", (c, l) => S2.agility(O, c, l, BON));
    for (const s of ["Smithing", "Crafting", "Fletching", "Runecrafting", "Beastcrafting"]) run(s, (c, l) => GS.artisan(O, c, s, l, BON));
  } finally { MD.QM.on = false; }
  return out;
}

const VERB = { Woodcutting: "Cut", Fishing: "Fish", Mining: "Mine", Smithing: "Smith", Crafting: "Craft", Fletching: "Fletch", Runecrafting: "Craft", Beastcrafting: "Make",
  Cooking: "Cook", Herblore: "Brew", Firemaking: "Burn", Thieving: "Steal from", Hunting: "Trap", Agility: "Run", Astrology: "Study", Farming: "Grow", Ranching: "Raise" };
const PASSIVE = new Set(["Farming", "Ranching"]);
// an in-game action with a verb in front ("Cut Teak Tree"), from a row name and its skill
const VERBS = new Set(Object.values(VERB).map((v) => v.split(" ")[0]).concat(["Make", "Kill", "Fight", "Buy", "Plant", "Clear", "Get", "Hand"]));
const doOf = (skill, how) => { if (!how) return null; const h = String(how); if (/^[a-z]/.test(h)) return h.charAt(0).toUpperCase() + h.slice(1); return VERBS.has(h.split(" ")[0]) ? h : (VERB[skill] ? VERB[skill] + " " : "") + h; };
const plain = (s) => String(s || "").replace(/\[\/?[a-z]+(=[^\]]*)?\]/gi, "").trim();

function questModel(opts) {
  const { O, components, BON, levelOf, XP_TABLE, combat, skills, playtimeMs } = opts;
  const bank = opts.bank || {};
  const eat = Math.round(autoEatShare(O, BON) * 100); // auto-eat keeps you above this share of your HP
  const raw = components["MelvorBase:Quests"]?.Quests?._raw;
  if (!raw) return { error: "no quest data in the save" };
  const live = decodeQuests(raw);
  const item = new Map((O.Item || []).map((i) => ["MelvorBase:" + i.Id, i]));
  const itemName = (id, n = 1) => { const it = item.get(id); const d = it?.DisplayName; return (n === 1 ? d?.Singular : d?.Plural || d?.Singular) || d || short(id).replace(/([a-z])([A-Z])/g, "$1 $2"); };
  const nm = (list, id) => { const x = (O[list] || []).find((y) => "MelvorBase:" + y.Id === id || y.Id === id); const d = x?.DisplayName; return d?.Singular || d || short(id).replace(/([a-z])([A-Z])/g, "$1 $2"); };
  const cats = new Map((O.QuestCategory || []).map((c) => ["MelvorBase:" + c.Id, c]));
  const fmtN = (n) => Math.round(n).toLocaleString("en-GB");

  // every skill's rows, plus the quest-only recipes
  const qrows = questRowModels(O, components, levelOf, BON), risk = rowRisk(O, BON, components, 10 * levelOf(components["MelvorBase:Hitpoints"]?.Experience || 0));
  for (const L of Object.values(qrows)) for (const r of L) if (r.maxHit) r.risk = risk(r);
  const models = (opts.models || []).filter((m) => m && !m.error).map((m) => (qrows[m.skill] ? { ...m, rows: [...m.rows, ...qrows[m.skill].map((r) => ({ ...r, quest: true }))] } : m));
  const bySkill = Object.fromEntries(models.map((m) => [m.skill, m]));
  const rowOf = (skill, id) => bySkill[skill]?.rows.find((r) => r.id === id || r.pathId === id) || null;

  // combat: the planner's fights plus its quest-enemy fights; for a quest a few big-food fights are fine, so only
  // "can a single hit kill you" counts as unsafe there
  const CG0 = opts.cpGuild && !opts.cpGuild.error && opts.cpGuild.rows ? opts.cpGuild : null;
  const qFights = (CG0?.questRows || []);
  const CG = CG0 ? { ...CG0, rows: [...CG0.rows, ...qFights].map((r) => ({ ...r, safe: r.hitSafe ?? r.safe })) } : null;

  // goals of every quest not finished yet, plus the levels each quest asks for, rated by the guild engine
  const order = (O.Quest || []).filter((q) => live[q.Id]);
  const extraTasks = [];
  for (const q of order) {
    const L = live[q.Id];
    if (L.state >= 2) continue;
    (q.VisualOnlyRequiredRequirements?.Conditions || []).forEach((c, i) => extraTasks.push({ Id: `${q.Id}|req|${i}`, ConditionGoal: c, state: {} }));
    for (const s of q.Steps || []) {
      const ls = L.steps[s.Id] || { tasks: {} };
      if (ls.state === 2) continue;
      for (const t of s.TasksInOrder || []) {
        const lt = ls.tasks[t.Id] || { goals: {} };
        if (lt.state === 2) continue;
        for (const g of t.Goals || []) extraTasks.push({ Id: `${q.Id}|${s.Id}|${t.Id}|g${g.Data?.Id}`, Goal: g, state: lt.goals[g.Data?.Id] || {} });
        (t.ConditionGoals || []).forEach((g, i) => extraTasks.push({ Id: `${q.Id}|${s.Id}|${t.Id}|c${i}`, ConditionGoal: g, state: {} }));
      }
    }
  }
  let rated = new Map();
  if (extraTasks.length) {
    const G = guildModel(O, components, models, combat?.rows ? combat : null, skills, levelOf, XP_TABLE, { bank, playtimeMs, BON, cpGuild: CG, extraTasks, extraOnly: true, ignoreMats: true, careful: opts.careful });
    rated = new Map((G.rows || []).map((r) => [r.task, r]));
  }

  // ---- materials: a running copy of the bank, walked in quest order (earlier quests use things up, rewards add) ----
  const vbank = { ...bank };
  const take = (it, n) => { const h = Math.min(n, Math.max(0, vbank[it] || 0)); vbank[it] = (vbank[it] || 0) - h; return n - h; };
  // XP each skill has reached in the plan so far (a level asked for by two quests is only trained once)
  const vxp = {};
  const lvNow = (sk) => levelOf(components["MelvorBase:" + sk]?.Experience || 0);
  // a quest-only recipe can only be used while its own quest step is on ("MQ8|1"; "MQ8|*" when any step will do)
  const questOf = new Map();
  for (const list of ["ArtisanRecipe", "CookingRecipe", "HerbloreRecipe", "FiremakingRecipe", "WoodcuttingRecipe", "MiningRecipe", "HuntingAnimal", "FishingRecipe", "ThievingRecipe"]) for (const r of O[list] || []) {
    const qs = (r.DisplayRequirements || []).filter((x) => /^Quest/.test(short(x.Type)) && x.Data?.Quest).map((x) => short(x.Data.Quest) + "|" + (x.Data.Step ?? "*"));
    if (qs.length) questOf.set(r.Id, new Set(qs));
  }
  const rowAllowed = (r, qid) => { if (!r.quest || !questOf.has(r.id)) return true; const set = questOf.get(r.id); return set.has(qid) || set.has(String(qid).split("|")[0] + "|*"); };
  // locked only by a skill level (no other lock): usable once you've trained it
  // a locked action you can still plan on: only levels stand in the way, or toolbelt gear you'll have by then (made
  // earlier in the quest, or already in the bank); { after: "Hunting 42", equip: [item ids] } or null
  const RAW = { Woodcutting: "WoodcuttingRecipe", Mining: "MiningRecipe", Firemaking: "FiremakingRecipe", Cooking: "CookingRecipe", Herblore: "HerbloreRecipe", Hunting: "HuntingAnimal", Thieving: "ThievingRecipe", Agility: "AgilityCourse" };
  const rawReqs = (sk, id) => ((O[RAW[sk] || "ArtisanRecipe"] || []).find((x) => x.Id === id) || {}).Requirements || null;
  const canUnlock = (sk, r) => {
    const raw = rawReqs(sk, r.id);
    if (!raw) return r.level > lvNow(sk) && (r.otherReqs || []).every((x) => /^Quest/.test(x)) ? { after: sk + " " + r.level, equip: [] } : null;
    const after = [], equip = [];
    for (const q of raw) {
      const t = short(q.Type), D = q.Data || {};
      if (t === "Level") { const s2 = short(D.Component?.Entity); if (lvNow(s2) < D.Level) after.push(s2 + " " + D.Level); continue; }
      if (/^Quest/.test(t)) continue;
      if (t === "ToolbeltItemEquipped" && ((vbank[D.Item] || 0) >= 1 || (bank[D.Item] || 0) >= 1 || BON.toolbelt?.[short(D.Component?.Entity)]?.has(short(D.Item)))) { equip.push(D.Item); continue; }
      return null;
    }
    return { after: after.join(", ") || null, equip };
  };
  const shopOk = (reqs) => (reqs || []).every((q) => { const t = short(q.Type), D = q.Data || {};
    if (t === "Level") return levelOf(components[D.Component?.Entity]?.Experience || 0) >= D.Level;
    if (t === "ShopPurchase") return !!BON.ownedShop?.has(short(D.ShopPurchase));
    if (t === "MasteryGuildRank") return !!BON.ranks?.has?.(short(D.Rank));
    return false; });
  const SHOP = (O.ShopPurchase || []).filter((p) => (p.Provides?.Items || []).length === 1 && !(p.Costs?.Currencies || []).some((c) => short(c.Currency) !== "GoldPieces"));
  // every way to get an item: an action (its row's rate and materials), a fight (drops x kills), the shop, a farm plot
  const byAnimal = new Map((O.RanchingAnimal || []).map((a) => [a.Id, a]));
  const sources = (it, qid) => {
    const out = [], locked = [];
    for (const m of models) for (const r of m.rows) {
      // animals you keep, or can buy into free enclosure space, make it in the background
      if (m.skill === "Ranching" && r.unlocked && (r.items || {})[it] > 0 && (r.owned > 0 || (r.free > 0 && r.cost > 0))) {
        const a = byAnimal.get(r.id), num = r.owned || r.free, hr = (num * 3600e3) / a.ProductInterval * r.items[it];
        if (hr > 0) out.push({ kind: "ranch", skill: "Ranching", r, num, buy: !r.owned, own: (n) => n / hr, ins: () => [], gp: () => (r.owned ? 0 : num * r.cost) });
        continue;
      }
      if (!(r.perHr > 0) || !((r.items || {})[it] > 0) || !rowAllowed(r, qid)) continue;
      const attempts = r.perHr / (r.successRate || 1);
      if (m.skill === "Farming") {
        if (!r.unlocked || !(r.plots > 0)) continue;
        const growH = r.msPer / 3600e3;
        out.push({ kind: "farm", skill: "Farming", r, own: (n) => growH * Math.ceil(n / (r.items[it] * r.plots)), ins: (n) => (r.inputs || []).map((i) => ({ Item: i.Item, n: Math.ceil(n / r.items[it]) * i.Quantity })) });
        continue;
      }
      if (PASSIVE.has(m.skill)) continue;
      const c = { kind: "skill", skill: m.skill, r, risk: r.risk || null, own: (n) => n / (r.perHr * r.items[it]), ins: (n) => (r.inputs || []).map((i) => ({ Item: i.Item, n: useOf(i, (n / (r.perHr * r.items[it])) * attempts) })) };
      if (r.unlocked) out.push(c); else { const cu = canUnlock(m.skill, r); if (cu?.after) locked.push({ ...c, after: cu.after }); }
    }
    for (const f of CG?.rows || []) {
      const d = (CG.drops || {})[f.enemy]?.[it];
      if (d > 0 && f.safe && f.killsHr > 0) out.push({ kind: "fight", skill: "Combat", f, own: (n) => n / (f.killsHr * d), ins: () => [] });
    }
    for (const p of SHOP) {
      const pr = p.Provides.Items[0];
      if (pr.Item !== it || !shopOk(p.Requirements)) continue;
      const gp = (p.Costs?.Currencies || []).reduce((q, c) => q + c.Quantity, 0);
      out.push({ kind: "shop", skill: "Shop", p, gp: (n) => Math.ceil(n / pr.Quantity) * gp, own: () => 0, ins: (n) => (p.Costs?.Items || []).map((i) => ({ Item: i.Item, n: Math.ceil(n / pr.Quantity) * i.Quantity })) });
    }
    return out.length ? out : locked;
  };
  const STAT = Object.assign({}, ...Object.values(components).filter((c) => c?.Statistics).map((c) => MD.stats(c)));
  // dropped by an enemy you can't fight yet: who, where and what opens the place
  const lockedDrop = (it) => {
    const by = require("./routes").droppedBy(O, it); if (!by) return null;
    const area = (O.CombatArea || []).find((a) => by.endsWith(" in " + a.DisplayName)), miss = area ? M.reqStatus(area.UnlockRequirements, components, levelOf, STAT, O).filter((m) => !(m.shop && BON.ownedShop?.has(short(m.shop)))) : [];
    return "dropped by " + by + (miss.length ? ", which needs " + names.needList(miss) : ", which you can't fight safely yet");
  };
  const lockedSource = (it) => {
    let best = null;
    for (const m of models) for (const r of m.rows) if (!r.unlocked && (r.items || {})[it] > 0 && (!best || (r.level || 0) < (best.r.level || 0))) best = { skill: m.skill, r };
    if (!best) return null;
    return best.r.level > lvNow(best.skill) ? `needs ${best.skill} ${best.r.level} (you have ${lvNow(best.skill)})` : `${best.r.name} is still locked`;
  };
  // hours to train a skill from `xp` to a level, level by level with the best action open at each (the guild engine's rate
  // is today's, for the whole way: 5 times too long for a level 1 skill). Combat skills: null.
  const climbed = new Map();
  const climb = (sk, xp, to) => { const k = sk + "|" + xp + "|" + to; if (!climbed.has(k)) climbed.set(k, climb1(sk, xp, to)); return climbed.get(k); };
  const climb1 = (sk, xp, to) => {
    let h = 0;
    for (let l = levelOf(xp); l < to; l++) {
      const r = trainRate(O, components, BON, XP_TABLE, sk, l, opts.careful ? risk : null); if (!(r?.xpHr > 0)) return null;
      h += Math.max(0, XP_TABLE[l + 1] - Math.max(xp, XP_TABLE[l])) / r.xpHr;
    }
    return h;
  };
  // the training a locked source still needs ("Crafting 3, Hunting 5"), after what earlier steps trained
  const trainFor = (after) => String(after || "").split(", ").filter(Boolean).map((x) => { const i = x.lastIndexOf(" "); return { sk: x.slice(0, i), lv: +x.slice(i + 1) }; })
    .map((q) => ({ ...q, h: climb(q.sk, Math.max(components["MelvorBase:" + q.sk]?.Experience || 0, vxp[q.sk] || 0), q.lv) }));
  const restore = (save) => { Object.assign(vbank, save); for (const k of Object.keys(vbank)) if (!(k in save)) delete vbank[k]; };
  // the quickest way to get n of an item, with its own materials (3 deep); the bank is used first
  function plan(it, n, qid, depth = 0, seen = new Set(), commit = true) {
    const label = { item: it, name: itemName(it, n), qty: Math.ceil(n) };
    if (n <= 0.001) return { ...label, hours: 0 };
    if (depth > 6 || seen.has(it)) return { ...label, hours: null, why: "made from itself" };
    const seen2 = new Set(seen); seen2.add(it);
    // careful: a target that can kill you only when nothing safe gives it, or that takes over 3 times as long (then it warns)
    let best = null, safe = null;
    for (const c of sources(it, qid)) {
      let total = c.own(n), ok = true;
      if (c.after) { const t = trainFor(c.after); total += t.some((q) => q.h == null) ? 1e6 : t.reduce((a, q) => a + q.h, 0); } // the levels it takes first: Crafting 3 beats Thieving 94
      const save = { ...vbank };
      for (const i of c.ins(n)) {
        const left = take(i.Item, i.n);
        if (left > 0.001) { const p = plan(i.Item, left, qid, depth + 1, seen2, false); if (p.hours == null) { ok = false; break; } total += p.hours; }
      }
      restore(save);
      // the shop wins ties (no time); otherwise the quickest
      if (ok && (!best || total < best.total - 1e-9)) best = { c, total };
      if (ok && opts.careful && !c.risk && (!safe || total < safe.total - 1e-9)) safe = { c, total };
    }
    if (safe && best.c.risk && safe.total <= Math.max(3 * best.total, best.total + 2)) best = safe;
    if (!best) { const rl = riskyLoot(it); return { ...label, hours: null, why: lockedSource(it) || (rl ? "only from an enemy that hits too hard for you right now: " + rl.text : lockedDrop(it) || "nothing you can do right now gives it") }; }
    if (!commit) return { ...label, hours: best.total }; // only comparing: the whole chain counts, materials of materials too
    const { c } = best, sub = [], tr = c.after ? trainFor(c.after) : [], own = c.own(n) + tr.reduce((a, q) => a + (q.h || 0), 0);
    if (commit) for (const q of tr) vxp[q.sk] = Math.max(vxp[q.sk] || 0, XP_TABLE[q.lv] || 0);
    if (commit) for (const i of c.ins(n)) { const left = take(i.Item, i.n); if (left > 0.001) sub.push(plan(i.Item, left, qid, depth + 1, seen2, true)); }
    const how = c.kind === "fight" ? `Fight ${c.f.name} with ${c.f.style}` : c.kind === "shop" ? "Buy " + itemName(it, n) + (c.gp(n) ? ` (${fmtN(c.gp(n))} GP)` : "") + " in the shop"
      : c.kind === "ranch" ? (c.buy ? `Buy ${c.num} ${c.r.name} (${fmtN(c.num * c.r.cost)} GP) and let them make it` : `Let your ${c.num} ${c.r.name} make it`) + " (runs in the background)"
      : c.kind === "farm" ? `Grow ${c.r.name} (${c.r.plots} plot${c.r.plots > 1 ? "s" : ""}, runs in the background)` : `${VERB[c.skill] || c.skill} ${c.r.name}`;
    const match = c.kind === "fight" ? { skill: "Combat", action: c.f.enemy } : c.kind === "skill" || c.kind === "farm" ? { skill: c.skill, action: c.r.id } : null;
    const subH = sub.reduce((a, x) => (a == null || x.hours == null ? null : a + x.hours), 0);
    return { ...label, hours: subH == null ? null : own + subH, why: subH == null ? sub.find((x) => x.hours == null)?.why : undefined, own, how, ...(c.risk ? { risk: c.risk } : {}), kind: c.kind, skill: c.skill, match, sub, enemy: c.f?.enemy || null, after: c.after || null, gp: c.gp ? c.gp(n) : 0 };
  }
  // materials an action uses for `hours` of work, from the bank first
  // the game checks the whole recipe before it rolls your chance to keep materials (CraftingActionComponent.ActionTimerFiredHandler):
  // the last of n actions still needs all of it in your bank, so the need is never under one full recipe
  const useOf = (i, n) => (n > 0 ? Math.max(0, n - 1) * i.Quantity + i.Quantity / Math.max(1e-9, 1 - (i.keep || 0)) : 0);
  const matsFor = (r, hours, qid) => {
    const out = [];
    if (!r?.inputs?.length || !(hours > 0)) return out;
    const attemptsHr = r.perHr / (r.successRate || 1);
    // whole items: what this step gets from what's left (your bank and earlier steps' leftovers) and what it still
    // needs, so "short 94", "Get 94" and the next step that wants the same item all agree
    for (const i of r.inputs) {
      const need = Math.ceil(useOf(i, hours * attemptsHr) - 1e-6), got = Math.min(need, Math.floor(Math.max(0, vbank[i.Item] || 0) + 1e-6)), left = need - got;
      vbank[i.Item] = (vbank[i.Item] || 0) - got;
      out.push({ item: i.Item, name: itemName(i.Item, need), need, have: bank[i.Item] || 0, got, ...(left > 0 ? { gather: plan(i.Item, left, qid) } : {}) });
    }
    return out;
  };
  const credit = (r, hours) => { if (r?.items && hours > 0) for (const [it, q] of Object.entries(r.items)) vbank[it] = (vbank[it] || 0) + q * r.perHr * hours; };

  // "Kill Grumpy Golem" + 5 -> "Kill 5 Grumpy Golems"; "Steal from X" + 2 -> "Steal from X ×2"
  const COUNTED = new Set(["CombatKillEnemy", "ActionGainItem", "ArtisanCreateRecipe", "FiremakingBurnRecipe", "HuntingTrapAnimal", "WoodcuttingCutTree", "MiningMineRock"]);
  const wording = (g, row) => {
    const D = g.Data || {}, ty = short(g.Type), n = D.MaxProgress || 1;
    const NO_ROW = { CombatKillEnemy: ["Kill", "Enemy", D.Enemy], ThievingPickpocketTarget: ["Steal from", "ThievingRecipe", D.Target], HuntingTrapAnimal: ["Trap", "HuntingAnimal", D.Animal],
      CompleteDungeon: ["Clear", "Dungeon", D.Dungeon], AgilityCompleteCourse: ["Run", "AgilityCourse", D.Course], FarmingPlantRecipe: ["Plant", "FarmingRecipe", D.Recipe] }[ty];
    let w = row?.what || (NO_ROW && NO_ROW[2] ? NO_ROW[0] + " " + nm(NO_ROW[1], NO_ROW[2]) : ty.replace(/([a-z])([A-Z])/g, "$1 $2"));
    if (ty === "ActionGainItem") w = "Get " + itemName(D.Item, n);
    if (ty === "ArtisanCreateRecipe" && D.Recipe) w = "Make " + itemName(D.Recipe, n);
    const RL = { FiremakingBurnRecipe: ["Burn", "FiremakingRecipe"], WoodcuttingCutTree: ["Cut", "WoodcuttingRecipe"], MiningMineRock: ["Mine", "MiningRecipe"] }[ty];
    if (RL && D.Recipe) w = RL[0] + " " + (item.has(D.Recipe) ? itemName(D.Recipe, n) : nm(RL[1], D.Recipe));
    if (n > 1 && COUNTED.has(ty)) w = w.replace(/^(\S+) /, `$1 ${fmtN(n)} `);
    else if (n > 1) w += " ×" + fmtN(n);
    return w;
  };
  const QUEST_AREA = new Set((O.CombatArea || []).filter((a) => short(a.Category) === "Quests").flatMap((a) => (a.Enemies || []).map((x) => short(x.Enemy || x))));
  // why a kill can't be timed: show the fight anyway when it's only risky (not impossible)
  const riskyFight = (enemy) => {
    const f = qFights.filter((r) => r.enemy === enemy && r.killsHr > 0).sort((a, b) => b.killsHr - a.killsHr)[0];
    if (!f) return null;
    const pct = f.maxHp ? Math.round((100 * (f.worstHit || 0)) / f.maxHp) : null;
    // safe once no single hit is above the auto-eat share of your HP: the HP that takes, for the page to turn into a level
    return { style: f.style, minPerKill: 60 / f.killsHr, worstPct: pct, worst: f.worstHit || 0, maxHp: f.maxHp || 0, needHp: f.worstHit && eat ? Math.ceil((100 * f.worstHit) / eat) : null, text: `with ${f.style} a kill takes about ${Math.max(1, Math.round(60 / f.killsHr))} min, but its biggest hit is ${pct}% of your HP (auto-eat only saves you below ${eat}%)` };
  };

  // the row a skill goal uses (for goals the guild engine left untimed because the row is still level-locked)
  const goalRow = (ty, D) => {
    const sk = short(D.Component?.Entity), id = short(D.Recipe || D.Animal || D.Target || D.Course || "");
    const S2 = { HuntingTrapAnimal: "Hunting", ThievingPickpocketTarget: "Thieving", AgilityCompleteCourse: "Agility" }[ty] || sk;
    if (ty === "ActionGainItem") {
      const rs = (bySkill[S2]?.rows || []).filter((r) => (r.items || {})[D.Item] > 0 && r.perHr > 0).sort((x, y) => y.perHr * y.items[D.Item] - x.perHr * x.items[D.Item]);
      const r = rs[0]; return r ? { skill: S2, r, unitsHr: r.perHr * r.items[D.Item] } : null;
    }
    const r = id && rowOf(S2, id);
    if (r && ty === "FarmingPlantRecipe") return { skill: S2, r, unitsHr: Infinity }; // planting is one click: the level is what takes time
    if (!r || !(r.perHr > 0)) return null;
    const out = Object.values(r.items || {}).reduce((q, x) => q + x, 0) || 1;
    // trees cut, rocks broken and catches are counted one by one, not per item
    const per = /^(MiningMineRock|WoodcuttingCutTree|FishingFishRecipe)$/.test(ty) ? r.perEvent || 1 : 1;
    return { skill: S2, r, unitsHr: ty === "ArtisanCreateRecipe" && D.UseOutputQuantity ? r.perHr * out : r.perHr / per };
  };
  // quest loot from an enemy that hits too hard: say so, with the drop chance and fight time
  const riskyLoot = (itemId) => {
    const f = qFights.map((r) => ({ r, d: (CG0?.drops || {})[r.enemy]?.[itemId] || 0 })).filter((x) => x.d > 0 && x.r.killsHr > 0).sort((a, b) => b.r.killsHr * b.d - a.r.killsHr * a.d)[0];
    if (!f) return null;
    const rf = riskyFight(f.r.enemy);
    return rf && { ...rf, enemy: f.r.enemy, text: `${f.r.name} drops it (${f.d > 2 / 3 ? "nearly every kill" : `about 1 in ${Math.round(1 / f.d)} kills`}); ${rf.text}` };
  };
  const goalItem = (key, g, live1, qid) => {
    const r = rated.get(key), D = g.Data || {}, ty = short(g.Type);
    const need = r?.need ?? D.MaxProgress ?? 1, have = r?.have ?? live1?.progress ?? 0;
    const done = !!(live1?.done) || !!r?.done;
    const it = { kind: "goal", type: ty, what: wording(g, r), have, need, done, hours: done ? 0 : r?.hours ?? null, how: r?.how || null, why: done ? null : r?.why || (r ? null : "not modelled") };
    if (r?.rowSkill && r?.row) it.match = { skill: r.rowSkill, action: r.row };
    if (r?.risk && !done) it.risk = r.risk;
    if (r?.enemy || D.Enemy) { it.enemy = r?.enemy || short(D.Enemy); it.match = it.match || { skill: "Combat", action: it.enemy }; }
    if (D.Item) it.item = D.Item;
    if (done) return it;
    it.do = doOf(it.match?.skill, it.how);
    if (ty === "CombatKillEnemy" && it.hours == null && D.Enemy) {
      const rf = riskyFight(short(D.Enemy));
      if (rf && rf.worstPct > eat) { it.risky = rf; it.why = "hits too hard for you right now: " + rf.text; }
      else if (!rf && QUEST_AREA.has(short(D.Enemy))) it.why = "the app can't rate this fight yet";
    }
    if (ty === "ActionGainItem" && it.hours == null && D.Component?.Entity === "MelvorBase:Combat") { const rl = riskyLoot(D.Item); if (rl && rl.worstPct > eat) { it.risky = rl; it.enemy = rl.enemy; it.why = "hits too hard for you right now: " + rl.text; } }
    let row = r?.rowSkill && r?.row ? rowOf(r.rowSkill, r.row) : null, rowSkill = r?.rowSkill;
    // only a level stands in the way: time it at your current speed, after that level
    if (it.hours == null && /^locked/.test(it.why || "")) {
      const gr = goalRow(ty, D);
      const cu = gr && canUnlock(gr.skill, gr.r);
      if (cu) {
        row = gr.r; rowSkill = gr.skill;
        it.hours = Math.max(0, need - have) / gr.unitsHr; it.how = gr.r.name; it.why = null; it.after = cu.after;
        if (cu.equip.length) it.equip = cu.equip.map((x) => itemName(x));
        it.match = { skill: gr.skill, action: gr.r.id }; it.do = doOf(gr.skill, it.how); if (gr.r.risk) it.risk = gr.r.risk;
      }
    }
    if (it.hours > 0 && row) {
      if (row.level > lvNow(rowSkill) && !it.after) it.after = rowSkill + " " + row.level;
      it.mats = matsFor(row, it.hours, qid);
      if (ty === "ActionGainItem") vbank[D.Item] = (vbank[D.Item] || 0) + Math.max(0, need - have); else credit(row, it.hours);
    } else if (ty === "ActionGainItem" && it.hours != null) vbank[D.Item] = (vbank[D.Item] || 0) + Math.max(0, need - have);
    if (ty === "FarmingPlantRecipe") {
      const crop = (O.FarmingRecipe || []).find((x) => "MelvorBase:" + x.Id === D.Recipe), seed = crop?.Ingredients?.Items?.[0];
      if (seed?.Item) { const q = seed.Quantity || 1, left = take(seed.Item, q); it.mats = [{ item: seed.Item, name: itemName(seed.Item, q), need: q, have: bank[seed.Item] || 0, ...(left > 0 ? { gather: plan(seed.Item, left, qid) } : {}) }]; }
    }
    return it;
  };
  const costItem = (c, done, qid) => {
    const need = c.Quantity, have = bank[c.Item] || 0;
    const it = { kind: "give", item: c.Item, what: `Hand in ${fmtN(need)} ${itemName(c.Item, need)}`, have, need, done, hours: 0 };
    if (!done) { const left = take(c.Item, need); if (left > 0.001) { it.gather = plan(c.Item, left, qid); it.hours = it.gather.hours; if (it.hours == null) it.why = it.gather.why; } }
    return it;
  };

  const sumH = (items) => items.reduce((a, x) => a + (x.done ? 0 : (x.hours || 0) + (x.mats || []).reduce((q, m) => q + (m.gather?.hours || 0), 0)), 0);
  const unknownOf = (items) => items.filter((x) => !x.done && (x.hours == null || (x.mats || []).some((m) => m.gather && m.gather.hours == null))).length;

  const quests = [];
  for (const q of order) {
    const L = live[q.Id], cat = cats.get(q.Category);
    const reqQ = (q.Requirements || []).filter((x) => short(x.Type) === "QuestComplete").map((x) => short(x.Data?.Quest));
    const reqOk = reqQ.every((id) => (live[id]?.state || 0) >= 3);
    const status = L.state >= 3 ? "done" : L.state === 2 ? "claim" : L.state === 1 ? "active" : reqOk ? "ready" : "locked";
    const Q = { id: q.Id, name: q.DisplayName, act: cat?.DisplayName || null, actTitle: plain(cat?.Subtitle) || null, status, needs: reqQ.map((id) => nm("Quest", id)),
      rewards: [...(q.Rewards?.Currencies || q.Rewards?.Currency || []).map((c) => ({ item: c.Currency, name: short(c.Currency) === "GoldPieces" ? "GP" : nm("Currency", c.Currency), qty: c.Quantity, gp: short(c.Currency) === "GoldPieces" })),
        ...(q.Rewards?.Items || []).map((i) => ({ item: i.Item, name: itemName(i.Item, i.Quantity), qty: i.Quantity }))],
      unlocks: plain(q.Rewards?.CustomRewards) || null, custom: (q.VisualOnlyRequiredRequirements?.CustomConditions || []).map(plain), levels: [], steps: [] };
    if (status !== "done" && status !== "claim") {
      const inSteps = new Set((q.Steps || []).flatMap((s) => (s.TasksInOrder || []).flatMap((t) => (t.ConditionGoals || []).map((g) => JSON.stringify(g)))));
      (q.VisualOnlyRequiredRequirements?.Conditions || []).forEach((c, i) => {
        if (inSteps.has(JSON.stringify(c))) return;
        const r = rated.get(`${q.Id}|req|${i}`), D = c.Data || {};
        const lvl = short(c.Type) === "Level", sk = short(D.Component?.Entity);
        const xp0 = components[D.Component?.Entity]?.Experience || 0, cur = lvl ? levelOf(xp0) : null;
        let hours = r?.done ? 0 : r?.hours ?? null, earlier = false;
        if (lvl && hours > 0) {
          // level by level; combat and the rest: the guild engine's rate. Starts from where earlier quests' levels left it
          const from = Math.max(xp0, vxp[sk] || 0), to = XP_TABLE[D.Level] || 0, rate = (to - xp0) / hours, h = from < to ? climb(sk, from, D.Level) : 0;
          hours = h != null ? h : rate > 0 ? Math.max(0, to - from) / rate : hours;
          if (from >= to) earlier = true;
          vxp[sk] = Math.max(vxp[sk] || 0, to);
        }
        Q.levels.push({ what: lvl ? `${sk} ${D.Level}` : r?.what || short(c.Type), skill: lvl ? sk : null, level: D.Level ?? null, cur, done: !!r?.done || (lvl && cur >= D.Level), hours, how: r?.how || null, do: doOf(sk, r?.how), why: r?.why || null, ...(r?.risk && !r.done ? { risk: r.risk } : {}), match: lvl ? { skill: sk } : null, earlier });
      });
    }
    (q.Steps || []).forEach((s, si) => {
      const ls = L.steps[s.Id] || { tasks: {}, state: 0 };
      const stepDone = L.state >= 2 || ls.state === 2;
      const items = [];
      for (const t of s.TasksInOrder || []) {
        const lt = ls.tasks[t.Id] || { goals: {}, state: 0 };
        const taskDone = stepDone || lt.state === 2;
        for (const g of t.Goals || []) {
          const key = `${q.Id}|${s.Id}|${t.Id}|g${g.Data?.Id}`;
          items.push(taskDone ? { kind: "goal", type: short(g.Type), what: wording(g, null), need: g.Data?.MaxProgress || 1, have: g.Data?.MaxProgress || 1, done: true, hours: 0 } : goalItem(key, g, lt.goals[g.Data?.Id], q.Id + "|" + s.Id));
        }
        (t.ConditionGoals || []).forEach((g, i) => {
          const r = rated.get(`${q.Id}|${s.Id}|${t.Id}|c${i}`);
          // once it's met, the game still waits for the quest's Confirm button (ActiveQuestTask.CheckCompletion)
          const done = taskDone || lt.confirmed, confirm = !done && !!r?.done;
          items.push({ kind: "goal", type: short(g.Type), what: r?.what || short(g.Type), have: r?.have ?? null, need: r?.need ?? null, done, hours: done || confirm ? 0 : r?.hours ?? null, how: confirm ? null : r?.how || null, why: done || confirm ? null : r?.why || null, confirm, ...(r?.risk && !done && !confirm ? { risk: r.risk } : {}) });
        });
        for (const c of t.Costs?.Items || []) items.push(costItem(c, taskDone || lt.costsMet, q.Id + "|" + s.Id));
      }
      Q.steps.push({ n: si + 1, state: stepDone ? "done" : ls.state === 1 ? "active" : "todo", text: plain(s.Description), items, hours: sumH(items), unknown: unknownOf(items) });
    });
    const open = [...Q.levels.filter((x) => !x.done), ...Q.steps.flatMap((s) => s.items.filter((x) => !x.done))];
    Q.hours = Q.levels.reduce((a, x) => a + (x.done ? 0 : x.hours || 0), 0) + Q.steps.reduce((a, s) => a + s.hours, 0);
    Q.unknown = Q.levels.filter((x) => !x.done && x.hours == null).length + Q.steps.reduce((a, s) => a + s.unknown, 0);
    Q.left = open.length;
    Q.total = Q.levels.length + Q.steps.reduce((a, s) => a + s.items.length, 0);
    Q.doneItems = Q.steps.reduce((a, s) => a + s.items.filter((x) => x.done).length, 0);
    // rewards land in the bank for later quests
    if (L.state < 3) for (const r of q.Rewards?.Items || []) vbank[r.Item] = (vbank[r.Item] || 0) + r.Quantity;
    quests.push(Q);
  }

  // quests in the game data that the game doesn't have live yet
  const soon = (O.Quest || []).filter((q) => !live[q.Id]).map((q) => ({ id: q.Id, name: /^MQ\d+$/.test(q.DisplayName) ? null : q.DisplayName, act: cats.get(q.Category)?.DisplayName || null }));
  const doneN = quests.filter((q) => q.status === "done").length;
  return {
    quests, done: doneN, total: quests.length,
    hoursLeft: quests.reduce((a, q) => a + (q.status === "done" ? 0 : q.hours), 0), unknown: quests.reduce((a, q) => a + (q.status === "done" ? 0 : q.unknown), 0),
    soon: { count: soon.length, named: soon.filter((x) => x.name).map((x) => x.name), unnamed: soon.filter((x) => !x.name).length },
    tracked: null,
  };
}

// the best action of a skill at level l: { xpHr, name } (materials not counted, as in the guild engine's own rate). Built
// from the skill's own model at that level, remembered until your bonuses or stats that open actions change.
const TRAIN = new Map();
let trainSig = "";
// risk (careful, danger.js rowRisk): actions that can kill you are left out while a safe one is open
function trainRate(O, components, BON, XP_TABLE, sk, l, risk = null) {
  if (PASSIVE.has(sk)) return null; // runs in the background on plots and animals
  const set = (x) => [...(x || [])].sort().join(",");
  const sig = [O.Item?.length, set(BON.ownedShop), set(BON.ranks), set(BON.equipped), set(BON.nodes), set(BON.pets), JSON.stringify(Object.values(BON.toolbelt || {}).map(set)), risk ? XP_TABLE.filter((x) => x <= (components["MelvorBase:Hitpoints"]?.Experience || 0)).length : ""].join("|");
  if (sig !== trainSig) { TRAIN.clear(); trainSig = sig; }
  const k = sk + "|" + l; if (TRAIN.has(k)) return TRAIN.get(k);
  const make = require("./routes").builders(O, components, BON)[sk];
  let out = null;
  try {
    // a model every 5 levels is enough: in between, what opens at that level is read from the one below
    const at = l - (l % 5) || 1, key = sk + "#" + at;
    if (make && !TRAIN.has(key)) TRAIN.set(key, make({ ...components["MelvorBase:" + sk], Experience: XP_TABLE[at] }, at));
    const rows = (TRAIN.get(key)?.rows || []).filter((r) => r.xpPerHr > 0 && !r.quest && (r.unlocked || (r.level > at && r.level <= l && !(r.otherReqs || []).length)));
    const safe = risk ? rows.filter((r) => !risk(r)) : rows;
    const b = (safe.length ? safe : rows).reduce((a, r) => (!a || r.xpPerHr > a.xpPerHr ? r : a), null);
    if (b) out = { xpHr: b.xpPerHr, name: b.name };
  } catch { out = null; }
  TRAIN.set(k, out); return out;
}
module.exports = { trainRate, questModel, decodeQuests, questRowModels };
