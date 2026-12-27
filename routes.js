// Per-skill routes to level 99 and Mastery Guild completion.
// Walks one level at a time from where you are now. At each level it rebuilds that skill's model at that level
// (your gear and bonuses, read from the save, plus everything the route has bought or earned so far), then:
//   1. buys any shop upgrade that saves more time over the rest of the route than it costs (gold at your best
//      overnight GP/hr, materials at the fastest way you can make them)
//   2. picks the action that gets the next level fastest, counting the time to gather its materials once your
//      bank runs out (and the XP you get while gathering, if it's the same skill: smelting bars for Smithing)
//   3. ticks off Mastery Guild tasks: along the way if the main action counts for them, else as a detour as soon
//      as they're possible; points reaching a new rank switch that rank's rewards on for the rest of the route.
// Each route starts from your save as it is now, so you can pick any of them up at any time.
const { short, price, keptGp } = require("./models");
const MD = require("./models");
const GS = require("./gearskills");
const S2 = require("./skills2");
const { guildModel, partsLeft } = require("./guild");
const { statReq } = require("./mechanics");
const { wallet, goldRate } = require("./upgrades");
const { autoEatShare, eatHeal, killRisk } = require("./danger");
const { enemyLevel } = require("./combat");
const { anyOf } = require("./gamedata");
const clothes = require("./clothes");
const belt = require("./belt");
const P = require("./potions");

const GP = "MelvorBase:GoldPieces", SC = "MelvorBase:SlayerCoins";
const TARGET = 99;
const SKIP_SUB = /BankCapacity|SlayerAreaRemoval|QuestRewards|AgilityArenaRewardShop/;
const keyOf = (r) => r.pathId || r.id;
// materials the shop sells for gold alone (Cowhide, dragonhides, buckets of sand): item -> its purchases. The ones with a
// buying limit (tree seeds), a quest lock or another currency are left out. Blood Essence is sold for Slayer Coins (`coins`).
const SHOP_ITEMS = new WeakMap();
function shopItems(O) {
  if (SHOP_ITEMS.has(O)) return SHOP_ITEMS.get(O);
  const m = new Map();
  for (const sp of O.ShopPurchase || []) {
    const it = sp.Provides?.Items || [], cur = sp.Costs?.Currencies || [];
    if (it.length !== 1 || !(it[0].Quantity > 0) || sp.Provides.Bonuses?.length || sp.DefaultBuyLimit > 0 || sp.DisplayRequirements?.length || sp.Costs?.Items?.length || cur.length !== 1 || (cur[0].Currency !== GP && cur[0].Currency !== SC)) continue;
    if (!m.has(it[0].Item)) m.set(it[0].Item, []);
    m.get(it[0].Item).push({ name: sp.DisplayName, ...(cur[0].Currency === GP ? { gp: cur[0].Quantity / it[0].Quantity } : { coins: cur[0].Quantity / it[0].Quantity }), reqs: sp.Requirements || [] });
  }
  SHOP_ITEMS.set(O, m);
  return m;
}

// items enemies and dungeons drop: item -> "Storm Dragon (Storm Valley)" / "the Wurm Hunt dungeon", the easiest enemy first
const DROPS = new WeakMap();
const names = require("./names");
function droppedBy(O, item) {
  if (!DROPS.has(O)) {
    const m = new Map(), put = (d, text, lv) => {
      const got = {};
      for (const f of d?.FixedItems || []) got[f.Item] = (got[f.Item] || 0) + ((f.MinQuantity ?? 1) + (f.MaxQuantity ?? 1)) / 2;
      for (const t of d?.ItemTables || []) { const tot = (t.Table || []).reduce((a, x) => a + (x.Weight || 0), 0) || 1; for (const x of t.Table || []) got[x.Item] = (got[x.Item] || 0) + ((t.Chance ?? 1) * (x.Weight || 0) / tot) * ((x.MinQuantity ?? 1) + (x.MaxQuantity ?? 1)) / 2; }
      for (const [it, n] of Object.entries(got)) if (n > 0) { if (!m.has(it)) m.set(it, []); m.get(it).push({ n, text, lv }); }
    };
    const nm = (x) => x.DisplayName?.Singular || x.DisplayName || short(x.Id);
    const home = new Map(); for (const a of O.CombatArea || []) for (const e of a.Enemies || []) { const id = short(e.Enemy || e); if (!home.has(id)) home.set(id, nm(a)); }
    for (const e of O.Enemy || []) put(e.Drops, nm(e) + (home.has(e.Id) && home.get(e.Id) !== nm(e) ? " in " + home.get(e.Id) : ""), home.has(e.Id) ? enemyLevel(O, e) : 9999);
    for (const d of O.Dungeon || []) put(d.Rewards, "the " + nm(d) + " dungeon", 5000);
    // what's inside a chest a dungeon gives comes from that dungeon
    for (const it of O.Item || []) { const T = it.Capabilities?.["MelvorBase:Openable"]?.DropTable, at = T && m.get("MelvorBase:" + it.Id)?.find((x) => x.lv === 5000); if (at) for (const x of T) { if (!m.has(x.Item)) m.set(x.Item, []); m.get(x.Item).push({ n: 0, text: at.text, lv: 6000 }); } }
    for (const l of m.values()) l.sort((a, b) => a.lv - b.lv || b.n - a.n);
    DROPS.set(O, m);
  }
  return DROPS.get(O).get(item)?.[0]?.text || null;
}

function builders(O, components, BON, levelOf) {
  let bank = null; // Ranching reads food and treats from the bank
  const art = (s) => (c, L) => GS.artisan(O, c, s, L, BON);
  return {
    Woodcutting: (c, L) => GS.woodcutting(O, c, L, BON),
    Fishing: (c, L) => GS.fishing(O, c, L, BON),
    Mining: (c, L) => MD.mining(O, c, L, BON),
    Astrology: (c, L) => GS.astrology(O, c, L, BON),
    Smithing: art("Smithing"), Crafting: art("Crafting"), Fletching: art("Fletching"), Runecrafting: art("Runecrafting"), Beastcrafting: art("Beastcrafting"),
    Cooking: (c, L) => GS.cooking(O, c, L, BON),
    Herblore: (c, L) => GS.herblore(O, c, L, BON),
    Firemaking: (c, L) => GS.firemaking(O, c, L, BON),
    Thieving: (c, L) => GS.thieving(O, c, L, BON, components),
    Agility: (c, L) => S2.agility(O, c, L, BON),
    Hunting: (c, L) => GS.hunting(O, c, L, BON, components),
    Farming: (c, L) => GS.farming(O, c, L, BON, S2.plotsInOf(O, c)),
    // the exact model (your lands and animals, the game's formulas), the same one the Guild and Ranching pages use
    Ranching: (c, L) => (BON && levelOf ? require("./ranchplan").ranchModel(O, c, L, BON, { ...components, "MelvorBase:Ranching": c }, levelOf, (bank = bank || S2.bankItems(components))) : S2.ranching(O, c, L)),
  };
}

const MODEL_IX = new WeakMap(); // a skill model -> what each of its actions gives
function routePlan(opts) {
  const { O, components, BON, models, extras, levelOf, XP_TABLE, gpBoard, combat, skills, only } = opts;
  const B = builders(O, components, BON, levelOf);
  if (opts.listSkills) return Object.keys(B); // the skills a full run covers, in its order (for splitting the work across threads)
  // the bank (and what your toolbelts hold), or what earlier steps of the whole-game plan left of it (opts.bag)
  const stock = S2.stockItems(components), bank0 = opts.bag?.pool || stock;
  const W = opts.bag?.coins || wallet(components);
  // your settings (server.js settings.js): shop for materials, gold the plan must not spend, and whether risky actions wait
  const PS = opts.plan || {}, shopOk = PS.shop !== false, careful = PS.careful !== false, keep = Math.max(0, Math.min(W[GP] || 0, PS.keepGold || 0));
  const gold0 = Math.max(0, (W[GP] || 0) - keep);
  // null = nothing earns GP yet: then a buy you can't afford isn't planned
  const bestGpHr = opts.bestGpHr > 0 ? opts.bestGpHr : goldRate(gpBoard);
  const lvlNow = (sk) => levelOf(components["MelvorBase:" + sk]?.Experience || 0);
  // Thieving and Agility: a target or course whose hits can kill you through auto-eat (danger.js) is never picked while a safe one will do
  const eatShare = autoEatShare(O, BON), maxHp = 10 * lvlNow("Hitpoints"), heals = { Thieving: eatHeal(O, BON, components, "Thieving"), Agility: eatHeal(O, BON, components, "Agility") };
  // deadly at the Hitpoints you have now, when the whole-game plan is already past them: you may do this step sooner, so
  // such a target is never picked just for its extra XP
  const deadlyNow = (r) => !!(careful && opts.now && r.maxHit && killRisk({ maxHit: r.maxHit, hitsHr: r.hitsHr, ...opts.now }));
  const riskOf = (r) => (r.maxHit ? killRisk({ maxHit: r.maxHit, hitsHr: r.hitsHr, maxHp, share: eatShare, heal: r.food?.heal || heals[r.eats || "Thieving"] }) : null);
  // a chest whose key you wear takes no lockpicks any more, but you still eat
  const noPick = (ins) => { const l = (ins || []).filter((i) => i.food); return l.length ? l : undefined; };
  // the rows to choose from: the safe ones, unless every open one can kill you
  const safeRows = (rows) => { if (!careful) return rows; const s = rows.filter((r) => !r.risk); return s.some((r) => r.unlocked && r.xpPerHr > 0) ? s : rows; };
  const ITEM_BY = new Map(); for (const x of O.Item || []) { if (!ITEM_BY.has("MelvorBase:" + x.Id)) ITEM_BY.set("MelvorBase:" + x.Id, x); if (!ITEM_BY.has(x.Id)) ITEM_BY.set(x.Id, x); }
  const SETS = clothes.forSale(O, BON, stock); // clothes and gloves for Agility Marks: bought as a set, worn instead of what's there
  const itemName = (id) => { const it = ITEM_BY.get(id); return it?.DisplayName?.Singular || it?.DisplayName || short(id); };
  // why a skill can't be planned at level L, in words: the first thing it could train and what that still needs
  // one level that would mostly be waiting (over this many hours, and 10x the work) for your plots or animals to make the
  // materials isn't a plan: the skill is stuck until other skills open a faster way
  const WAIT_MAX_H = 200, NO_WAY = " (no way to make it)";
  const waitsTooLong = (e) => e.hP > WAIT_MAX_H && e.hP > 10 * (e.hMain + e.hG);
  const hoursTxt = (h) => Math.round(h).toLocaleString("en-GB") + " h";
  const grown = (how) => [...new Set(how.filter((x) => x.plots).map((x) => Math.ceil(x.qty - 1e-6).toLocaleString("en-GB") + " " + x.item))].join(", ");
  const waitWhy = (e, L) => "level " + L + " would mean waiting about " + hoursTxt(e.hP) + " for your plots and animals to make " + grown(e.how) + " (for " + e.r.name + "): get more of them, or train other skills first";
  // the cheapest one to start with: "Allotment 1 (3,000 GP)"
  const firstOf = (list) => { const gp = (x) => (x.Costs?.Currencies || []).find((c) => c.Currency === GP)?.Quantity || 0, x = [...(O[list] || [])].filter((y) => gp(y) > 0).sort((a, b) => gp(a) - gp(b))[0]; return x ? (x.DisplayName || x.Id) + " (" + gp(x).toLocaleString("en-GB") + " GP)" : "one"; };
  const stuckWhy = (rows, L, passiveSkill) => {
    if (passiveSkill === "Ranching") return require("./ranchplan").parseRanch(components["MelvorBase:Ranching"]?.Passive?._raw).lands.some((l) => l.owned) ? "no animals to raise yet: get your first ones on the Ranching page" : "you don't own any land yet: buy " + firstOf("RanchingLand");
    if (passiveSkill) return Object.keys(S2.plotsInOf(O, components["MelvorBase:Farming"])).length ? "no seeds for any crop you can grow: get some first (the Farming page says where)" : "you don't own a plot yet: buy " + firstOf("FarmingPlot");
    const low = rows.filter((r) => (r.level || 1) <= L).sort((a, b) => (a.level || 1) - (b.level || 1));
    const lock = low.find((r) => !r.unlocked);
    if (!low.some((r) => r.unlocked) && lock) return lock.name + " isn't unlocked yet" + (lock.otherReqs?.length ? " (needs " + names.andList(lock.otherReqs) + ")" : "");
    const mat = low.find((r) => r.unlocked && r.inputs?.length);
    if (mat) return "everything at level " + L + " needs materials you can't get yet (" + mat.name + " needs " + mat.inputs.map((i) => itemName(i.Item)).join(" + ") + ")";
    const any = rows.slice().sort((a, b) => (a.level || 1) - (b.level || 1))[0];
    return any ? "nothing to train at level " + L + " (the first action, " + any.name + ", needs level " + (any.level || 1) + ")" : "nothing to train at level " + L;
  };
  const nice = (id) => short(id).replace(/([a-z])([A-Z])/g, "$1 $2");
  // "the 2nd major node of the Hyden star (Astrology 80)"
  const starNodeText = (nodeId) => {
    const id = short(nodeId), c = (O.AstrologyConstellation || []).find((x) => (x.MajorNodes || []).some((n) => short(n) === id));
    if (!c) return "Astrology star node " + nice(id);
    const n = c.MajorNodes.findIndex((x) => short(x) === id) + 1, lv = (c.Requirements || []).find((q) => short(q.Type) === "Level")?.Data?.Level;
    return `Astrology: major node ${n} of the ${c.DisplayName} star${lv ? `, which needs Astrology ${lv}` : ""}`;
  };
  // locks you open by doing something: "50 laps of Torag Grounds Trail", "seeing Moonlit Hills of Ceedyr while studying Ceedyr"
  const doText = (q) => {
    const D = q.Data || {}, ty = short(q.Type);
    if (ty === "AgilityCourseStatistic") return D.Value + " laps of " + ((O.AgilityCourse || []).find((x) => x.Id === short(D.Course))?.DisplayName || nice(D.Course));
    const ev = (O.AstrologyObservationEvent || []).find((x) => x.Id === short(D.Event)), c = (O.AstrologyConstellation || []).find((x) => short(D.Event).startsWith(x.Id));
    return "seeing " + (ev?.DisplayName?.Singular || nice(D.Event)) + (c ? " while studying " + c.DisplayName : "");
  };
  // what each action needs besides a level (recipes, trees, rocks, courses...), by id
  const ACTION_LISTS = { Woodcutting: ["WoodcuttingRecipe"], Mining: ["MiningRecipe"], Fishing: ["FishingRecipe"], Astrology: ["AstrologyConstellation"],
    Smithing: ["ArtisanRecipe"], Crafting: ["ArtisanRecipe"], Fletching: ["ArtisanRecipe"], Runecrafting: ["ArtisanRecipe"], Beastcrafting: ["ArtisanRecipe"],
    Cooking: ["CookingRecipe"], Herblore: ["HerbloreRecipe"], Firemaking: ["FiremakingRecipe"], Thieving: ["ThievingRecipe"], Agility: ["AgilityCourse"],
    Hunting: ["HuntingAnimal"], Farming: ["FarmingRecipe"], Ranching: ["RanchingAnimal"] };
  const reqMaps = {};
  const REQof = (skill) => {
    if (reqMaps[skill]) return reqMaps[skill];
    const mp = new Map();
    for (const k of ACTION_LISTS[skill] || []) for (const x of O[k] || []) { const q = x?.Requirements || x?.UnlockRequirements; if (x?.Id && q?.length && !mp.has(x.Id)) mp.set(x.Id, q); }
    return (reqMaps[skill] = mp);
  };
  const statCache = new Map();
  const statVal = (stat, item) => {
    const k = stat + "|" + item; if (statCache.has(k)) return statCache.get(k);
    let v = 0; for (const c of Object.values(components)) { const st = c && typeof c === "object" && c.Statistics ? MD.stats(c)[stat] : null; if (st && typeof st === "object") { v = st[item] || 0; break; } }
    statCache.set(k, v); return v;
  };
  const current = [...models, ...extras].filter((m) => m.rows?.length && !m.error);
  // another skill's actions at a level the route's own gathering got it to (its gear and bonuses as they are now)
  const raisedMemo = new Map();
  const modelAt = (sk, L) => {
    const k = sk + "|" + L;
    if (!raisedMemo.has(k)) raisedMemo.set(k, B[sk]({ ...components["MelvorBase:" + sk], Experience: XP_TABLE[L] }, L));
    return raisedMemo.get(k);
  };
  const csRaw = components["MelvorBase:CharacterStatistics"]?.Statistics || {};
  const playtimeMs = (csRaw._seq ? Object.assign({}, ...csRaw._seq) : csRaw)["MelvorBase:TotalPlaytime"];

  const rankList = (skill) => { const i0 = O.MasteryGuildRank.findIndex((r) => r.Id === (skill === "Attack" ? "Melee" : skill) + "Initiate"); return i0 < 0 ? [] : O.MasteryGuildRank.slice(i0, i0 + 7); };
  const rankRewards = (rankId) => (O.MasteryGuildBonus || []).filter((g) => (g.Requirements || []).some((r) => short(r.Type) === "MasteryGuildRank" && short(r.Data?.Rank) === rankId));

  // what a rank's bonuses do, in words ("+10% Smithing XP", "Arrows: +1 each time"); a bonus without words here is left out
  const RANK_WORD = { PercentInterval: ["%", "time"], DoublingChance: ["%", "chance of double items"], PreservationChance: ["%", "chance to keep materials"], DoubleDamageChance: ["%", "chance of double chop damage"], PercentMaxHealth: ["%", "tree health"],
    IncreasedSpecialProductChance: ["%", "special catch chance"], PercentProductQuantity: ["%", "items"], PercentMaintenanceInterval: ["%", "time between repairs"], PercentFoodConsumptionInterval: ["%", "time between feedings"], PercentLifespanInterval: ["%", "animal lifespan"],
    FlatTrappingSuccessChance: ["%", "trapping chance"], PercentSurveyInterval: ["%", "survey time"], PercentRareLootChance: ["%", "rare loot chance"], SkipObstacleChance: ["%", "chance to skip an obstacle"], PercentEventChance: ["%", "chance"],
    FlatProficiency: ["", "proficiency"], FlatStealth: ["", "stealth"], FlatFortune: ["", "fortune"], FlatProductQuantity: ["", "each time"], FlatOnHitItemQuantity: ["", "each time"] };
  const rankGives = (rw, skill) => [...new Set(rw.flatMap((g) => BON.bonusesOf(g.Rewards?.Bonuses)).map((b) => {
    const C = b.ctx || {}, [unit, w] = b.name === "PercentXPGained" ? ["%", skill + " XP"] : RANK_WORD[b.name] || [], at = C.Item ? itemName(C.Item) : (C.Event || C.Category || C.Subcategory ? names.anyName(C.Event || C.Category || C.Subcategory) : "").replace(new RegExp("^" + skill + " "), "");
    return w && b.value ? `${at ? at + ": " : ""}${b.value > 0 ? "+" : "−"}${+Math.abs(b.value * (unit ? 100 : 1)).toFixed(1)}${unit} ${w}` : null;
  }).filter(Boolean))];

  let buying = true, bought = false, eyed = false; // may this walk use the shop for materials, did it, and did a shop price ever look best
  let stop99 = !!opts.stop99; // the whole-game plan's first phase only uses the way to 99
  // the traps a Hunting route picks are its own: every other route hunts with what you have selected
  function route(skill, mode = "full") { const was = BON.trapPick; BON.trapPick = null; try { return route1(skill, mode); } finally { BON.trapPick = was; } }
  function route1(skill, mode) {
    const cid = "MelvorBase:" + skill, comp = components[cid];
    if (!comp || !B[skill]) return null;
    const xp0 = comp.Experience || 0;
    let xp = xp0;
    const owned = new Set(BON.ownedShop), ranks = new Set(BON.ranks);
    const extra = [];
    // what a purchase gives you: for clothes, the difference with what you'd be wearing by then
    const givesOf = (sp, own = owned) => (belt.isWorn(sp.Id) ? belt.gives(O, BON, sp, own) : BON.bonusesOf(sp.Provides?.Bonuses));
    let gold = gold0, goldEarned = 0;
    const coins = { ...W }; // every other currency (Slayer coins...): what this route has left to spend
    const otherCosts = (sp) => (sp.Costs?.Currencies || []).filter((c) => c.Currency !== GP);
    const pay = (sp, cost) => { gold = Math.max(0, gold - cost.gp); for (const c of otherCosts(sp)) coins[c.Currency] = (coins[c.Currency] || 0) - c.Quantity; };
    // selling what the route makes pays for later upgrades (materials were gathered by the route, so no gold cost)
    const earn = (R, h) => { if (passive || !(h > 0) || !(R?.gpPerHr > 0)) return; gold += R.gpPerHr * h; goldEarned += R.gpPerHr * h; };
    const pool = { ...bank0 };
    const routeDone = new Map(); // task id -> how it got done
    const blocked = new Map(); // task id -> [task, why]: its materials can't be got at today's other-skill levels
    const preDone = new Set(opts.doneTasks?.[skill] || []);
    // tasks a level by itself finishes ("Reach level 80"): their points are in what guildModel counts, so they're only listed.
    // opts.met = the ones done in the save or listed by an earlier step of the whole-game plan
    let met = opts.met?.[skill] ? new Set(opts.met[skill]) : null, met0 = null;
    const ownLevel = new RegExp("^Reach " + skill + " level "), levelIn = (what) => +(/ level ([0-9]+)$/.exec(what)?.[1] || 0);
    const progress = new Map(Object.entries(opts.preProgress?.[skill] || {})); // task id -> fraction done along the way
    let at99 = null; // tasks done / progress when the route reaches 99 (for the all-skills plan)
    const levels = []; // one entry per level walked
    const t = { main: 0, gather: 0, wait: 0, detour: 0, upgrades: 0, background: 0 };
    // gathering for this route trains the skills that do it: XP so far, and the level each one works at (never past 99)
    const trained = {};
    const xpOf = (sk) => (components["MelvorBase:" + sk]?.Experience || 0) + (trained[sk] || 0);
    const lvl = (sk) => (trained[sk] ? Math.max(lvlNow(sk), Math.min(TARGET, levelOf(xpOf(sk)))) : lvlNow(sk));
    // ... and moves their guild tasks: how much of each of their actions it did (skill|action -> its own count, perHr's unit).
    // This skill's own (smelting the bars for its recipes) count in credit(); the others' go to their route (opts.preActs)
    const acts = {};
    const did = (as, n) => { for (const [k, v] of Object.entries(as || {})) acts[k] = (acts[k] || 0) + v * n; };
    const REQ = REQof(skill);
    const beltReqs = (id) => ITEM_BY.get(id)?.Capabilities?.["MelvorBase:Toolbelt"]?.Requirements || [];
    const produced = { ...(opts.bag?.produced || {}) }; // items got so far, by this route or the plan's earlier steps (for "make 1,000 of X first" unlocks)
    // "HerbloreItemGained" only counts what Herblore made, never the potions you steal: each skill's own count sits under "HerbloreItemGained|item"
    const got = (it, n, sk) => { produced[it] = (produced[it] || 0) + n; if (sk) { const k = short(sk) + "ItemGained|" + it; produced[k] = (produced[k] || 0) + n; } };
    const madeBy = (stat, it) => (/ItemGained$/.test(stat || "") ? produced[short(stat) + "|" + it] : produced[it]) || 0;
    const reqMet = (q, L, own) => {
      const ty = short(q.Type), D = q.Data || {};
      if (ty === "Level") { const sk = short(D.Component?.Entity); return (sk === skill ? L : lvl(sk)) >= D.Level; }
      if (ty === "AnyOf") { const st = D.Any.map((a) => reqMet(a, L, own)); return st.includes(true) ? true : st.every((x) => x === false) ? false : null; }
      if (ty === "ShopPurchase") return own.has(short(D.ShopPurchase));
      if (ty === "MasteryGuildRank") return ranks.has(short(D.Rank));
      if (ty === "AstrologyMajorNodeUnlocked") return BON.nodes.has(short(D.MajorNode));
      // worn now, or yours (in the bank, or made by the plan) with the levels to wear it: the step that uses it says to put it on
      if (ty === "ToolbeltItemEquipped") return BON.equipped.has(short(D.Item)) || (((stock[D.Item] || 0) > 0 || (produced[D.Item] || 0) > 0) && beltReqs(D.Item).every((x) => reqMet(x, L, own)));
      if (ty === "ItemStatistic") return statVal(D.Statistic, D.Item) + madeBy(D.Statistic, D.Item) >= D.Value - 1e-6;
      if (ty === "AgilityCourseStatistic") return statVal(D.Statistic, D.Course) >= D.Value;
      if (ty === "AstrologyEventStatistic") return statVal(D.Statistic, D.Event) >= D.Value;
      return null; // anything else: keep what the model says
    };
    // never re-locks what the model already counts as unlocked (you've done it before)
    const unlockedNow = (r, L, own = owned) => {
      if (r.unlocked) return true;
      const req = REQ.get(r.id); if (!req) return false;
      if (r.level != null && L < r.level) return false;
      for (const q of req) if (!reqMet(q, L, own)) return false;
      return true;
    };
    let others = current.filter((m) => m.skill !== skill);
    // ---- potions: one you drink while you work is one more thing the action uses up, brewed like any other material
    const POTIONS = skill === "Farming" || skill === "Ranching" || skill === "Agility" || opts.dry ? [] : P.potionsOf(O, skill).filter(P.plain);
    // the one on your belt now won't last: the plan counts it only while it pays for it
    for (const p of POTIONS) if (BON.equipped.has(short(p.id))) extra.push(...BON.bonusesOf(p.gives).map((b) => ({ ...b, value: -b.value })));
    // plot hours of herbs taken from what stood idle before this step (opts.herbs), and all of them
    const herbsGot = {}; let grew = 0;
    const idleOf = (k) => Math.max(0, (opts.herbs?.[k] || 0) - (herbsGot[k] || 0)), idleFor = (p) => idleOf(P.herbsOf(O, p)[0]?.id);
    const useIdle = (h) => { for (const k in opts.herbs || {}) herbsGot[k] = (herbsGot[k] || 0) + h; };
    const rejected = new Map(); // shop id -> when it was last turned down
    // a piece of gear bought: the rest of its set is looked at again
    const setChanged = (sp, no) => { if (!sp.gear) return; const M = belt.mates(O, sp.gear); for (const id of [...no.keys()]) if (M.has(belt.itemOf(id))) no.delete(id); };
    const keyed = new Set(); // locked chests whose own key the route has put together: no more lockpicks
    const cantMake = new Map(); // locked action (by name) -> what the items it asks for first are waiting on
    const notWorth = new Map(); // action -> {saved, cost}: an unlock after 99 that costs more time than it saves
    const passive = skill === "Farming" || skill === "Ranching";
    let lastGuild = null, lastRows = [], lastL = 0, seedHours = 0; // seedHours: your own time getting seeds, next to the growing
    // a route that can't go on: the level it gets to, how fast (plots and animals), and its guild tasks, so none of them goes unsaid
    const stuckAt = (L, error) => ({ skill, level: L, error, pace: passive ? levels.map((l) => [l.to, l.clock]) : undefined,
      outside: (lastGuild?.rows || []).map((g) => ({ task: g.task, what: g.what, need: g.need, have: g.have, type: g.type, points: g.points, why: "locked: " + skill + " can't be planned yet" })) });

    const buildAt = (L) => {
      const c2 = { ...comp, Experience: Math.max(xp, XP_TABLE[L] || 0), ...(skill === "Thieving" ? { _found: { ...produced } } : {}) };
      let m = B[skill](c2, L);
      if (skill === "Hunting" && trapsFor(m, L)) m = B[skill](c2, L);
      return { m, rows: rowsAt(m, L), c2 };
    };
    // Hunting: the trap of each type that catches quickest with its making counted (a day's worth in the bank costs nothing).
    // Set on BON while this route runs: gearskills.js builds the actions with it
    const trapsFor = (m, L) => {
      const was = BON.trapPick || {}, now = {}, open = new Set(m.rows.filter((r) => unlockedNow(r, L)).map((r) => r.id));
      for (const { type, ways } of m.trapWays?.((a) => open.has(a.Id), extra) || []) {
        let best = null;
        for (const w of ways) { const u = (pool[w.id] || 0) >= 24 * w.perHr * w.qty ? { h: 0, hp: 0 } : unit(w.id); if (!u) continue; const h = w.h + w.qty * (u.h + u.hp); if (!best || h < best.h) best = { h, trap: w.trap }; }
        if (best) now[type] = best.trap;
      }
      const same = Object.keys(now).length === Object.keys(was).length && Object.entries(now).every(([k, t]) => was[k] === t);
      if (!same) BON.trapPick = now; return !same;
    };
    const rowsAt = (m, L) => {
      const rr = m.rerate && extra.length ? m.rerate(extra) : m.rows.map((r) => ({ id: keyOf(r), name: r.name, unlocked: r.unlocked, xpPerHr: r.xpPerHr, gpPerHr: r.gpPerHr, costHr: 0 }));
      const by = new Map(rr.map((x) => [x.id, x]));
      const rows = m.rows.map((r) => {
        const x = by.get(keyOf(r)) || r;
        // the whole row with what the route has bought and ranked up to: how many it makes, what it uses and keeps
        if (x.full) return { ...r, ...x, inputs: keyed.has(r.id) ? noPick(x.inputs) : x.inputs, unlocked: unlockedNow(r, L), actHr: (x.perHr || 0) / (x.successRate || 1), risk: riskOf({ ...r, ...x }) };
        const f = r.xpPerHr > 0 ? x.xpPerHr / r.xpPerHr : 1;
        return { ...r, inputs: keyed.has(r.id) ? noPick(r.inputs) : r.inputs, unlocked: unlockedNow(r, L), xpPerHr: x.xpPerHr, gpPerHr: x.gpPerHr, perHr: (r.perHr || 0) * f, actHr: ((r.perHr || 0) * f) / (r.successRate || 1), risk: riskOf(r), ...(r.bait ? { bait: { ...r.bait, perHr: r.bait.perHr * f } } : {}) };
      });
      return rows;
    };
    // the same actions with a potion on: each one uses some up (Quantity: for one go), and what it doesn't help stays as it was
    const bonusOf = new Map(), kept = new Map();
    const withPotion = (m, L, p) => {
      if (!bonusOf.has(p)) bonusOf.set(p, BON.bonusesOf(p.gives));
      if (!kept.has(p)) kept.set(p, Math.max(0, 1 - (BON.chance("Toolbelt", "PreservationChance", { skill, Item: p.id, SlotCategory: "MelvorBase:Potion" }) || 0)));
      const n0 = extra.length; extra.push(...bonusOf.get(p));
      try { return rowsAt(m, L).map((r) => { const q = (P.drinksHr(O, p, r) * kept.get(p)) / r.actHr; return q > 0 ? { ...r, potion: p, inputs: [...(r.inputs || []), { Item: p.id, Quantity: q, potion: true }] } : r; }); } finally { extra.length = n0; }
    };
    const millHr = skill === "Farming" && BON ? require("./farmplan").millOf(O, components["MelvorBase:Farming"], BON)?.xpHr || 0 : 0; // the Grain Mill grinds next to the crops
    // the rate a set of rows gives: best single action, or every plot/pen at once for passive skills
    const rateOf = (rows) => {
      if (!passive) { let b = null; for (const r of safeRows(rows)) if (r.unlocked && r.xpPerHr > 0 && (!b || r.xpPerHr > b.xpPerHr)) b = r; return b ? b.xpPerHr : 0; }
      if (skill === "Farming") { const x = sown(rows).reduce((a, r) => a + r.xpPerHr, 0); return x > 0 ? x + millHr : 0; }
      const per = {}; for (const r of rows) if (r.unlocked && r.xpPerHr > 0) { const k = r.category || r.id; per[k] = Math.max(per[k] || 0, r.xpPerHr); }
      return Object.values(per).reduce((a, b) => a + b, 0);
    };
    // the crop each plot type grows: the best one whose seeds you have (a day's worth) or can keep getting without giving
    // more than SEED_MAX of your time to it. Compost bins are left out: 1 XP an hour isn't worth the crops they eat
    const SEED_MAX = 0.25, sownHr = (r) => (r.inputs || []).map((i) => ({ id: i.Item, hr: r.perHr * i.Quantity }));
    const sown = (rows, have = pool) => {
      const per = new Map();
      for (const r of rows) {
        if (!r.unlocked || !(r.xpPerHr > 0) || short(r.category) === "CompostBins" || r.xpPerHr <= (per.get(r.category)?.xpPerHr || 0)) continue;
        if (sownHr(r).every((s) => { if ((have[s.id] || 0) >= s.hr * 24) return true; const u = unit(s.id); return !!u && s.hr * (u.h + u.hp) <= SEED_MAX; })) per.set(r.category, r);
      }
      return [...per.values()];
    };
    // dXP of growing: crops change when the bank's seeds run out; the rest of the seeds are got meanwhile (one hour at a
    // seed stall gives every kind it has). Seeds are active time next to the growing, so they only count when slower
    const grow = (rows, dXP, take) => {
      const have = { ...pool }, got = new Map(), name = "Best crop in every plot"; let left = dXP, h = 0;
      for (let i = 0; i < 60 && left > 1e-6; i++) {
        const set = sown(rows, have), crops = set.reduce((a, r) => a + r.xpPerHr, 0), rate = crops + millHr; if (!(crops > 0)) return null;
        const need = new Map(); for (const r of set) for (const s of sownHr(r)) need.set(s.id, (need.get(s.id) || 0) + s.hr);
        let dt = left / rate; for (const [id, hr] of need) if ((have[id] || 0) > 0 && hr > 0 && have[id] / hr < dt) dt = Math.max(1, have[id] / hr);
        for (const [id, hr] of need) { const n = hr * dt, b = Math.min(have[id] || 0, n); have[id] = (have[id] || 0) - b; if (n - b > 1e-9) got.set(id, (got.get(id) || 0) + n - b); }
        left -= dt * rate; h += dt;
      }
      const how = [], by = {};
      for (const [id, n] of got) { const u = unit(id); if (!u) continue; how.push({ id, item: itemName(id), qty: n, how: u.how, h: n * (u.h + u.hp), plots: false, xs: {}, risk: u.risk, gp: n * (u.gp || 0) }); by[u.how] = Math.max(by[u.how] || 0, n * (u.h + u.hp)); }
      const hG = Object.values(by).reduce((a, b) => a + b, 0), T = Math.max(h, hG);
      if (take) Object.assign(pool, have);
      return { r: { id: "passive", name, xpPerHr: dXP / h, gpPerHr: 0, items: {} }, hMain: T, hG: 0, seedH: hG, xG: 0, how, eff: dXP / T };
    };

    // fastest way to make one of an item: every skill at the level the route has got it to by now
    const unitMemo = new Map(), wayMemo = new Map(); // wayMemo: every way, not only the best (opts.collect)
    let rowsL = [], prodL = new Map();
    const prodIndex = (list) => { const ix = new Map(); for (const x of list) for (const it of Object.keys(x.r.items || {})) { if (!ix.has(it)) ix.set(it, []); ix.get(it).push(x); } return ix; };
    let prodOthers;
    const ofModel = (m) => { let ix = MODEL_IX.get(m); if (!ix) MODEL_IX.set(m, (ix = prodIndex(m.rows.map((r) => ({ r, skill: m.skill, pas: !!m.passive }))))); return ix; }; // a model's own index is made once
    const indexOthers = () => { const ixs = others.map(ofModel), memo = new Map(); prodOthers = { get: (it) => { let l = memo.get(it); if (!l) memo.set(it, (l = ixs.flatMap((ix) => ix.get(it) || []))); return l; } }; unitMemo.clear(); };
    indexOthers();
    // XP a batch of gathering gave: a level gained rebuilds that skill's actions, so the next batch is gathered faster
    const train = (xs, qty) => {
      let up = false;
      for (const [sk, v] of Object.entries(xs || {})) {
        if (sk === skill || !(v > 0)) continue;
        const was = lvl(sk); trained[sk] = (trained[sk] || 0) + v * qty;
        const L = lvl(sk); if (L === was || !B[sk] || !others.some((m) => m.skill === sk)) continue;
        others = others.map((m) => (m.skill === sk ? modelAt(sk, L) : m)); up = true;
      }
      if (up) indexOthers();
    };
    // how many more at these XP per unit until the first of the gathering skills gains a level
    const toNextLevel = (xs) => {
      let n = Infinity;
      for (const [sk, v] of Object.entries(xs || {})) { const L = lvl(sk); if (sk !== skill && v > 0 && L < TARGET) n = Math.min(n, (XP_TABLE[L + 1] - xpOf(sk) + 1e-3) / v); }
      return Math.max(n, 1e-6);
    };
    // ---- opening a skill the save hasn't started: the game keeps it shut until a few small things are done (Agility:
    // Cooking 15, Cooking: 20 Raw Shrimp...). `opens`: those things, in order, with their hours; the XP they give counts
    const opened = new Set(), opens = [], onBelt = new Set(); // onBelt: gear the route has told you to put on
    const gateOf = (sk) => anyOf((O.SkillNavigationOption || []).find((x) => x.Id === sk)?.Requirements);
    const closed = (sk) => !opened.has(sk) && !(xpOf(sk) > 0) && sk !== "Shop" && gateOf(sk).length > 0;
    const rowsOf = (sk) => others.find((m) => m.skill === sk)?.rows || [];
    // train another skill to a level with its quickest action you can get the materials for; null = can't
    function raise(sk, to, take, why, depth) {
      if (sk === skill || !B[sk] || sk === "Farming" || sk === "Ranching" || !others.some((m) => m.skill === sk)) return null;
      let h = closed(sk) ? openSkill(sk, take, depth + 1) : 0; if (h == null) return null;
      let at = xpOf(sk);
      for (let g = 0; levelOf(at) < to && g < 200; g++) {
        const l = levelOf(at), dXP = XP_TABLE[l + 1] - at; let best = null;
        for (const r of modelAt(sk, l).rows) {
          if (!r.unlocked || !(r.xpPerHr > 0) || (careful && riskOf(r))) continue;
          const acts = (r.perHr || 0) / (r.successRate || 1) / r.xpPerHr; let c = 1 / r.xpPerHr, ok = true;
          for (const i of r.inputs || []) { const u = unit(i.Item); if (!u) { if (i.food) continue; ok = false; break; } c += acts * i.Quantity * (u.h + u.hp); }
          if (ok && (!best || c < best.c)) best = { r, c, acts };
        }
        if (!best) return null;
        let own = dXP / best.r.xpPerHr, mats = 0;
        if (take) {
          for (const i of best.r.inputs || []) mats += matHours(gatherCost(i.Item, best.acts * dXP * i.Quantity, true));
          at = xpOf(sk) >= XP_TABLE[l + 1] ? xpOf(sk) : at; // its materials may have trained it
          own = Math.max(0, XP_TABLE[l + 1] - at) / best.r.xpPerHr; did({ [sk + "|" + keyOf(best.r)]: best.r.perHr || 0 }, own);
          train({ [sk]: 1 }, XP_TABLE[l + 1] - at + 1e-3); at = Math.max(XP_TABLE[l + 1], xpOf(sk));
          const last = opens[opens.length - 1];
          if (last?.kind === "train" && last.skill === sk && last.action === best.r.name) { last.to = l + 1; last.hours += own + mats; } else opens.push({ kind: "train", skill: sk, action: best.r.name, from: l, to: l + 1, hours: own + mats, why });
          h += own + mats;
        } else { h += dXP * best.c; at = XP_TABLE[l + 1]; }
      }
      return h;
    }
    const matHours = (g) => (g ? g.h + g.hp : 0);
    // what makes an item once its skill is a few levels higher (nothing else in the way)
    const laterMaker = (item) => (prodOthers.get(item) || []).filter((x) => !x.pas && x.r.level > lvl(x.skill) && x.r.level <= TARGET && (x.r.inputs || []).every((i) => i.food || unit(i.Item)) && (REQof(x.skill).get(x.r.id) || []).every((y) => short(y.Type) === "Level" ? short(y.Data?.Component?.Entity) === x.skill || reqMet(y, lastL || 1, owned) : reqMet(y, lastL || 1, owned))).sort((a, b) => a.r.level - b.r.level)[0];
    // one condition of a skill's lock: hours to meet it (0 = met), null = can't be planned
    function meet(q, take, why, depth) {
      if (reqMet(q, lastL || 1, owned) === true) return 0;
      const ty = short(q.Type), D = q.Data || {};
      if (ty === "AnyOf") {
        let best = null; for (const a of D.Any) { const h = meet(a, false, why, depth + 1); if (h != null && (!best || h < best.h)) best = { a, h }; }
        return best ? (take ? meet(best.a, true, why, depth + 1) : best.h) : null;
      }
      if (depth > 6) return null;
      if (ty === "Level") return raise(short(D.Component?.Entity), D.Level, take, why, depth);
      if (ty === "ToolbeltItemEquipped") { // gear a place asks for: the levels to wear it, then make one
        let h = 0;
        for (const w of beltReqs(D.Item)) { const x = meet(w, take, why, depth + 1); if (x == null) return null; h += x; }
        if ((stock[D.Item] || 0) + (produced[D.Item] || 0) > 0) return h;
        if (!unit(D.Item)) { // its recipe is a few levels away
          const mk = laterMaker(D.Item);
          const x = mk ? raise(mk.skill, mk.r.level, take, itemName(D.Item), depth + 1) : null; if (x == null) return null;
          h += x; if (!take) return h;
        }
        const u = unit(D.Item); if (!u) return take ? h : null;
        if (!take) return h + u.h + u.hp;
        const mh = matHours(gatherCost(D.Item, 1, true)); got(D.Item, 1, unit(D.Item)?.skill);
        opens.push({ kind: "get", item: itemName(D.Item), need: 1, have: 0, target: D.Item, why, skill: u.skill, action: u.how.split(": ").slice(1).join(": "), hours: mh });
        return h + mh;
      }
      const target = D.Item || D.Enemy || D.Animal || D.Recipe || D.Currency, have = statVal(D.Statistic, target) + (D.Item ? madeBy(D.Statistic, D.Item) : 0), need = D.Value - have;
      if (!(need > 0)) return 0;
      const put = (o) => { if (take) opens.push({ need: D.Value, have, stat: D.Statistic, target, why, hours: 0, ...o }); return o.hours || 0; };
      if (ty === "ItemStatistic") {
        const u = unit(D.Item); let h = 0;
        if (u && closed(u.skill)) { h = openSkill(u.skill, take, depth + 1); if (h == null) return null; }
        if (u && take) { train(u.xs, need); did(actsOf(u), need); if (!/Bank/.test(D.Statistic)) got(D.Item, need, /ItemGained$/.test(D.Statistic) ? short(D.Statistic).replace(/ItemGained$/, "") : u.skill); else pool[D.Item] = (pool[D.Item] || 0) + need; }
        return h + put({ kind: "get", item: itemName(D.Item), skill: u?.skill || null, action: u ? u.how.split(": ").slice(1).join(": ") : null, hours: u ? need * (u.h + u.hp) : 0 });
      }
      if (ty === "HuntingAnimalStatistic") {
        const r = rowsOf("Hunting").find((x) => x.id === short(D.Animal)); let h = 0;
        if (closed("Hunting")) { h = openSkill("Hunting", take, depth + 1); if (h == null) return null; }
        return h + put({ kind: "trap", item: r?.name || nice(D.Animal), skill: "Hunting", action: r?.name || null, hours: r?.perHr > 0 ? need / r.perHr : 0 });
      }
      if (ty === "EnemyStatistic") return put({ kind: "kill", item: names.nameOf("Enemy", D.Enemy), skill: "Combat", action: names.nameOf("Enemy", D.Enemy) });
      if (ty === "CurrencyStatistic") return put({ kind: "sell", item: "GP", skill: null, hours: bestGpHr > 0 ? need / bestGpHr : 0 });
      if (ty === "FarmingRecipeStatistic" || ty === "FarmingRecipe") return put({ kind: "harvest", item: rowsOf("Farming").find((x) => x.id === short(D.Recipe))?.name || nice(D.Recipe), skill: "Farming", action: null });
      return null;
    }
    function openSkill(sk, take, depth = 0) {
      if (!closed(sk)) return 0;
      if (depth > 6) return null;
      if (take) opened.add(sk); // also ends a loop between two skills
      let h = 0;
      for (const q of gateOf(sk)) { const x = meet(q, take, sk, depth); if (x == null) { if (take) opens.push({ kind: "other", why: sk, item: names.needText(q), hours: 0 }); else return null; } else h += x; }
      return h;
    }
    const setRows = (rows) => { rowsL = rows; prodL = new Map([...prodIndex(rows.map((r) => ({ r }))).entries()].map(([k, v]) => [k, v.map((x) => x.r)])); unitMemo.clear(); };
    // what XP gathered on the way is worth (0 at 99: nothing more). It shortens the end of the road to 99, so it counts at
    // the XP/hr the skill has there, not at today's slower one
    const rateMemo = new Map(), NEAR = 1.5;
    const bestRate = (sk) => {
      const L = sk === skill ? lastL : lvl(sk), k = sk + "|" + L; if (L >= TARGET || sk === "Farming" || sk === "Ranching") return 0; // those two run by themselves
      if (!rateMemo.has(k)) {
        const end = B[sk] ? modelAt(sk, TARGET - 1) : null, top = (rs) => Math.max(0, ...(rs || []).filter((r) => r.unlocked && r.xpPerHr > 0).map((r) => r.xpPerHr));
        // a chest you have the key for by then trains a lot faster; only a key whose own half drops within 10 hours counts
        const keys = end?.rerate ? end.rows.filter((r) => r.key && r.unlocked && r.key.parts.some((p) => r.perHr * ((r.items || {})[p] || 0) >= 0.1)).map((r) => end.rerate(BON.bonusesOf(r.key.bonuses)).filter((x) => x.id === keyOf(r))) : [];
        rateMemo.set(k, Math.max(top(sk === skill ? rowsL : others.find((m) => m.skill === sk)?.rows), top(end?.rows), ...keys.map(top)));
      }
      return rateMemo.get(k);
    };
    // what opening gives (a Seaweed Clump: 100 Seaweed): the ones in the bank count as the items inside, and where the clump comes from is where they come from
    const OPENS = S2.opensOf(O), haveOf = (item) => (OPENS.get(item) || []).reduce((a, c) => a + Math.floor(pool[c.id] || 0) * c.qty, pool[item] || 0);
    const openUp = (item, qty) => { for (const c of OPENS.get(item) || []) { const n = Math.min(Math.floor(pool[c.id] || 0), Math.ceil((qty - (pool[item] || 0)) / c.qty - 1e-9)); if (n > 0) { pool[c.id] -= n; pool[item] = (pool[item] || 0) + n * c.qty; } } };
    // Herblore has the level for it and the shop's research is bought; the potions its recipe asks for first are brewed on the way
    const brewable = (p) => P.plain(p) && P.levelOf(p) <= (skill === "Herblore" ? lastL : lvl("Herblore")) && P.shopOf(p).every((id) => owned.has(id));
    let cut = 0; // times a search stopped for going round in circles or too deep
    function unit(item, seen = new Set()) {
      if (unitMemo.has(item)) return unitMemo.get(item);
      if (seen.has(item) || seen.size > 4) { cut++; return null; }
      const cut0 = cut, s2 = new Set(seen); s2.add(item);
      let best = null; const all = [];
      const consider = (r, sk, pas) => {
        const per = (r.items || {})[item]; if (!(r.unlocked || (r.potionGroup && sk === "Herblore" && P.isPotion(O, item) && brewable(P.potionOf(O, item)))) || !(per > 0) || !(r.perHr > 0) || (r.inputs || []).some((i) => i.Item === item)) return;
        const risk = riskOf(r); if (careful && risk && best && !best.risk) return; // a safe way always beats a deadly one
        // a fish set as the spot's priority fish comes faster (Skilled Angler rank, maybe reached on this route)
        const prio = r.prio?.[item] > 1 && (r.prioOk || (sk === skill && r.prioRank && ranks.has(r.prioRank))) ? r.prio[item] : 1;
        const made = r.perHr * per * prio, actPerUnit = (r.actHr || r.perHr / (r.successRate || 1)) / made;
        // growing in plots runs in the background: kept apart from active hours
        let cu = 0, gpu = 0, h = pas ? 0 : 1 / made, hp = pas ? 1 / made : 0, x = sk === skill ? r.xpPerHr / made : 0;
        // XP per unit for every skill in the chain (cutting the logs AND burning them for ash), for the master plan
        const xs = {}, inp = []; if (!pas && r.xpPerHr > 0) xs[sk] = r.xpPerHr / made;
        for (const i of r.inputs || []) {
          const u = unit(i.Item, s2); if (!u) { if (i.food) continue; return; } const k = actPerUnit * i.Quantity; // food that can't be timed (the chest gives the grain for the sushi you eat there) never closes a way
          h += k * u.h; hp += k * u.hp; x += k * u.xp; cu += k * (u.cu || 0); gpu += k * (u.gpu || 0); inp.push([k, u, i.Item]);
          for (const s3 in u.xs) xs[s3] = (xs[s3] || 0) + k * u.xs[s3];
        }
        const way = { r, h, hp, cu, gpu, xp: x, xs, own: pas ? null : [sk, r.perHr / made], inp, risk, how: sk + ": " + r.name + (pas ? (sk === "Ranching" ? " (from your animals)" : " (grows in your plots)") : prio > 1 ? " (set it as your priority fish)" : ""), skill: sk, acts: actPerUnit };
        all.push(way); if (!best || (careful && best.risk && !risk) || h + hp < best.h + best.hp) best = way;
      };
      for (const r of prodL.get(item) || []) consider(r, skill, passive);
      for (const x of prodOthers.get(item) || []) consider(x.r, x.skill, x.pas);
      for (const c of OPENS.get(item) || []) {
        const u = unit(c.id, s2); if (!u || !u.r) continue; const per = (o) => Object.fromEntries(Object.entries(o || {}).map(([k, v]) => [k, v / c.qty]));
        const way = { ...u, h: u.h / c.qty, hp: u.hp / c.qty, cu: (u.cu || 0) / c.qty, gpu: (u.gpu || 0) / c.qty, xp: u.xp / c.qty, xs: per(u.xs), own: null, inp: [[1 / c.qty, u, c.id]], acts: u.acts / c.qty, how: u.how.replace(/ \([^)]*\)$/, "") + " (then open the " + (ITEM_BY.get(c.id)?.DisplayName?.Plural || itemName(c.id)) + ")" };
        all.push(way); if (!best || (careful && best.risk && !way.risk) || (!(careful && way.risk && !best.risk) && way.h + way.hp < best.h + best.hp)) best = way;
      }
      // gathering also trains its skill, so the hours its XP saves there count for it: the Thug Chief gives lockpicks a
      // little slower than the Thug but far more XP. Only among ways at most NEAR times as slow: training needs no more than 99
      const saved = (w) => Object.entries(w.xs).reduce((a, [sk, v]) => a + (bestRate(sk) > 0 ? v / bestRate(sk) : 0), 0);
      if (best) { const T = (w) => w.h + w.hp, T0 = T(best), safe = !(careful && !best.risk); if (all.length > 1) { let net = T(best) - saved(best); for (const w of all) if (w !== best && T(w) <= T0 * NEAR && (safe || !w.risk) && !deadlyNow(w.r)) { const x = T(w) - saved(w); if (x < net - 1e-12) { best = w; net = x; } } } }
      // or the shop: its gold is time at your best overnight GP/hr
      for (const b of bestGpHr > 0 && buying ? shopItems(O).get(item) || [] : []) {
        if (!(b.gp > 0) || !b.reqs.every((q) => reqMet(q, lastL, owned) === true)) continue;
        const h = b.gp / bestGpHr, saves = best ? saved(best) : 0;
        if (!best || (careful && best.risk) || h < best.h + best.hp - saves) eyed = true, best = { h, hp: 0, xp: 0, xs: {}, risk: null, gp: b.gp, gpu: b.gp, buy: { [item]: 1 }, how: "Shop: " + b.name, skill: "Shop" };
      }
      // after 99, for the guild: what nothing else gives can come from the Slayer shop, for coins you have by then, or from
      // an enemy's drops (opts.fights: the hours for one, only from fights that can't kill you)
      if (!best && lastL >= TARGET) {
        const b = (shopItems(O).get(item) || []).find((b) => b.coins > 0 && b.reqs.every((q) => reqMet(q, lastL, owned) === true)), f = opts.fights?.[item];
        if (b) best = { h: 0, hp: 0, cu: b.coins, xp: 0, xs: {}, risk: null, how: "Shop: " + b.name, skill: "Shop" };
        else if (f && !f.first?.length && (f.levels || []).every((n) => n.skill === "Slayer" || lvl(n.skill) >= n.level)) best = { h: f.h, hp: 0, xp: 0, xs: {}, risk: null, how: "Combat: " + f.how, skill: "Combat" };
      }
      // an answer from a search that was cut off only holds for that search: asked by itself, the item may be easy to get
      if (cut === cut0 || !seen.size) unitMemo.set(item, best);
      if (opts.collect && !seen.size) wayMemo.set(item, all);
      return best;
    }
    // what one of an item takes: how much of each action ("Skill|row"), and the things it's made from
    function actsOf(w) {
      if (w.as) return w.as; const as = w.own ? { [w.own[0] + "|" + keyOf(w.r)]: w.own[1] } : {};
      for (const [k, u] of w.inp || []) { const a = actsOf(u); for (const s3 in a) as[s3] = (as[s3] || 0) + k * a[s3]; }
      return (w.as = as);
    }
    // ... and what of it comes from the shop: item -> how many (gpu = what they cost, for one)
    function buyOf(w) { if (w.buy) return w.buy; const o = {}; if (w.gpu > 0) for (const [k, u] of w.inp || []) { const a = buyOf(u); for (const x in a) o[x] = (o[x] || 0) + k * a[x]; } return (w.buy = o); }
    // the hours in a price are for earning its gold: what's in the plan's wallet by then takes none of them off your hands
    const paidH = (gp) => (gp > 0 && bestGpHr > 0 ? Math.min(gold, gp) / bestGpHr : 0);
    // making n of something: what the bank already has of the things it's made from, at every depth (the Grain for the sushi you eat
    // while stealing), and so the time and XP that come off. used = what is spoken for when only comparing
    function covered(w, n, take, used = new Map(), out = { h: 0, hp: 0, xp: 0, cu: 0, gpu: 0, xs: {}, acts: {}, took: {}, buy: {} }, depth = 0) {
      for (const [k, u, id] of depth < 8 ? w.inp || [] : []) {
        const need = k * n, b = Math.min(need, Math.max(0, haveOf(id) - (used.get(id) || 0)));
        if (b > 1e-9) {
          if (take) { openUp(id, b); pool[id] = Math.max(0, (pool[id] || 0) - b); } else used.set(id, (used.get(id) || 0) + b);
          out.h += b * u.h; out.hp += b * u.hp; out.xp += b * u.xp; out.cu += b * (u.cu || 0); if (u.gpu > 0) { out.gpu += b * u.gpu; const y = buyOf(u); for (const x in y) out.buy[x] = (out.buy[x] || 0) + b * y[x]; } out.took[id] = (out.took[id] || 0) + b;
          for (const s3 in u.xs) out.xs[s3] = (out.xs[s3] || 0) + b * u.xs[s3];
          const a = actsOf(u); for (const s3 in a) out.acts[s3] = (out.acts[s3] || 0) + b * a[s3];
        }
        if (need - b > 1e-9 && u.inp?.length) covered(u, need - b, take, used, out, depth + 1);
      }
      return out;
    }
    const less = (all, n, off) => Object.fromEntries(Object.entries(all || {}).map(([k, v]) => [k, Math.max(0, n * v - (off[k] || 0))]).filter(([, v]) => v > 0));
    const fromOf = (w) => (w.r ? (w.r.inputs || []).map((i) => ({ id: i.Item, per: w.acts * i.Quantity })) : []);
    function whyNoItem(item, depth = 0) {
      if (depth > 4) return itemName(item);
      const all = [...(prodL.get(item) || []).map((r) => ({ r, sk: skill })), ...(prodOthers.get(item) || []).map((x) => ({ r: x.r, sk: x.skill }))];
      if (!all.length && OPENS.has(item)) return whyNoItem(OPENS.get(item)[0].id, depth + 1);
      if (!all.length) { const b = shopItems(O).get(item)?.[0]; return itemName(item) + (b ? " (" + (b.coins ? b.coins.toLocaleString("en-GB") + " Slayer Coins" : b.gp.toLocaleString("en-GB") + " GP") + " each in the shop)" : droppedBy(O, item) ? " (dropped by " + droppedBy(O, item) + ")" : NO_WAY); }
      const open1 = all.filter((x) => x.r.unlocked);
      // the action that's named after the item (Mining "Dawnsteel Ore"), not a rare drop somewhere else
      const nm = itemName(item).toLowerCase(), main1 = all.filter((x) => String(x.r.name || "").toLowerCase() === nm);
      if (!open1.length) { const real = all.filter((x) => ((x.r.items || {})[item] || 0) >= 0.5); // a main product, not a rare drop
      const lo = (main1.length ? main1 : real.length ? real : all).sort((a, b) => (a.r.level || 0) - (b.r.level || 0))[0];       // its level if that's what is missing, else the lock itself
      const q = (REQof(lo.sk).get(lo.r.id) || []).find((x) => short(x.Type) !== "Level" && reqMet(x, lastL, owned) === false), D = q?.Data || {}, ty = short(q?.Type || "");
      const lock = /^(AgilityCourse|AstrologyEvent)Statistic$/.test(ty) ? doText(q) : ty === "ToolbeltItemEquipped" ? itemName(D.Item) + " in your toolbelt" : lo.sk + ": locked";
      return itemName(item) + " (" + (lo.r.level > (lo.sk === skill ? lastL : lvl(lo.sk)) ? lo.sk + " " + lo.r.level : lock) + ")"; }
      for (const x of open1) for (const i of x.r.inputs || []) if (!unit(i.Item)) return whyNoItem(i.Item, depth + 1);
      return itemName(item);
    }
    // gather what's missing for qty of an item: bank first; returns hours, XP for this skill, and how (parts: a better
    // way can open as the gathering skill levels up). take = really do it: the bank is used up and the XP counts
    function gatherCost(item, qty, take) {
      const have = Math.max(0, Math.min(haveOf(item), qty)), miss = qty - have;
      if (take && OPENS.has(item)) openUp(item, have);
      if (take) pool[item] = (pool[item] || 0) - have;
      if (miss <= 1e-9) return { h: 0, hp: 0, xp: 0, how: null, bank: have };
      const u = unit(item);
      if (!u) return null;
      const c0 = !take || u.cu > 0 ? covered(u, miss, false) : null;
      if (u.cu > 0 && !(opts.coinHr > 0) && miss * u.cu - c0.cu > (coins[SC] || 0) + 1e-6) return null;
      const coinH = (cu) => (cu > 0 && opts.coinHr > 0 ? Math.max(0, cu - (coins[SC] || 0)) / opts.coinHr : 0); // the coins you're short of: more Slayer tasks
      if (!take) { const h = Math.max(0, miss * u.h - c0.h - paidH(miss * (u.gpu || 0) - c0.gpu)) + coinH(miss * (u.cu || 0) - c0.cu), hp = Math.max(0, miss * u.hp - c0.hp); return { h, hp, xp: Math.max(0, miss * u.xp - c0.xp), how: u.how, item, qty: miss, bank: have, from: fromOf(u), parts: [{ id: item, how: u.how, qty: miss, h, hp, xs: less(u.xs, miss, c0.xs), risk: u.risk || null, gp: Math.max(0, miss * (u.gpu || 0) - c0.gpu), coins: Math.max(0, miss * (u.cu || 0) - c0.cu), took: c0.took }] }; }
      const parts = [];
      const add = (w, n, c, xs) => {
        let p = parts.find((x) => x.how === w.how);
        if (!p) parts.push((p = { id: item, how: w.how, qty: 0, h: 0, hp: 0, xs: {}, risk: w.risk || null, gp: 0, coins: 0, took: {}, buy: {} }));
        if (w.cu > 0) { const q = Math.max(0, n * w.cu - c.cu), more = coinH(q); p.h += more; p.coinH = (p.coinH || 0) + more; coins[SC] = Math.max(0, (coins[SC] || 0) - q); p.coins += q; }
        const gp = Math.max(0, n * (w.gpu || 0) - c.gpu); p.gp += gp; p.qty += n; p.h += Math.max(0, n * w.h - c.h - paidH(gp)); gold = Math.max(0, gold - gp);
        if (gp > 0) for (const [k, v] of Object.entries(less(buyOf(w), n, c.buy))) p.buy[k] = (p.buy[k] || 0) + v; p.hp += Math.max(0, n * w.hp - c.hp);
        for (const [k, v] of Object.entries(xs)) p.xs[k] = (p.xs[k] || 0) + v;
        for (const [k, v] of Object.entries(c.took)) p.took[k] = (p.took[k] || 0) + v;
      };
      let xpOwn = 0;
      for (let left = miss; left > 0; ) {
        const w = unit(item) || u, n = Math.min(left, toNextLevel(w.xs));
        if (w.gpu > 0) bought = true;
        for (const sk of Object.keys(w.xs)) if (sk !== skill && closed(sk)) openSkill(sk, true);
        const c = covered(w, n, true), xs = less(w.xs, n, c.xs);
        if (w.r?.potionGroup && skill !== "Herblore") got(item, n, "Herblore");
        add(w, n, c, xs); xpOwn += Math.max(0, n * w.xp - c.xp); left = left - n > 1e-9 ? left - n : 0;
        did(less(actsOf(w), n, c.acts), 1); train(xs, 1);
      }
      return { h: parts.reduce((a, p) => a + p.h, 0), hp: parts.reduce((a, p) => a + p.hp, 0), xp: xpOwn, how: u.how, item, qty: miss, bank: have, from: fromOf(u), parts };
    }
    // effective rate of a row for dXP: main action time + gathering what the bank doesn't cover
    function evalRow(r, dXP, take) {
      const hMain = dXP / r.xpPerHr, att = r.actHr * hMain;
      // nothing is taken or trained for a batch that can't be finished
      if (take && !passive && (r.inputs || []).some((i) => !i.food && att * i.Quantity - haveOf(i.Item) > 1e-9 && !gatherCost(i.Item, att * i.Quantity, false))) return null;
      let hG = 0, hP = 0, xG = 0, hB = 0, hO = 0, idle = Infinity; const how = [], use = []; // plot hours of herbs: hB for its potion, hO its own
      const early = skill === "Herblore" && opts.herbs && levelOf(xp) < TARGET; // training: its herbs can be grown ahead too (guild tasks: master.js does that)
      for (const i of passive ? [] : r.inputs || []) {
        const g = gatherCost(i.Item, att * i.Quantity, take);
        if (!g) { if (i.food) continue; return null; }
        use.push({ id: i.Item, item: itemName(i.Item), need: att * i.Quantity, acts: att, keep: i.keep || 0, bank: g.bank || 0, gather: g.qty || 0, how: g.how || null, from: g.from || null });
        if (i.potion) hB += g.hp;
        else if (early && g.hp > 0 && /Herb$/.test(i.Item)) { hO += g.hp; idle = Math.min(idle, idleOf(i.Item)); }
        hG += g.h; hP += g.hp; xG += g.xp; for (const p of g.parts || []) how.push({ id: g.item, item: itemName(g.item), qty: p.qty, how: p.how, ...(i.potion ? { potion: true, grow: p.hp } : {}), h: p.h + (i.potion ? 0 : p.hp), plots: !i.potion && p.hp > 0, xs: p.xs, risk: p.risk, gp: p.gp || 0, coins: p.coins || 0, took: p.took, buy: Object.entries(p.buy || {}).map(([id, q]) => ({ item: itemName(id), qty: q })) });
      }
      // herbs can grow in the hours the plots stood idle before this step
      if (hO > 0) {
        const off = Math.max(0, Math.min(hO, idle, hP - hMain - hG)); hP -= off; if (take && off > 0) { useIdle(off); for (const x of how) if (x.plots) x.ahead = true; }
      }
      if (hB > 0) {
        // Herblore's own herbs need the same plots; other crops have their own
        const own = hP - hB, both = skill === "Herblore", off = Math.max(0, Math.min(hB, idleFor(r.potion), (both ? own + hB : hB) - hMain - hG));
        if (take) { grew += hB; useIdle(off); }
        hB -= off; hP = both ? own + hB : Math.max(own, hB);
      }
      // plots grow while you work: you only wait if they're slower than your active time
      return { r, hMain, hG, hP, hB, xG, how, use, eff: (dXP + xG) / Math.max(hMain + hG, hP) };
    }

    // what a potion's recipe still asks for first: earlier potions, in the order to brew them
    const brewFirst = (p, out = new Map()) => { for (const q of P.firstOf(p)) { const need = q.need - statVal(q.stat, q.id) - madeBy(q.stat, q.id) - (out.get(q.id) || 0); if (!(need > 1e-6)) continue; brewFirst(P.potionOf(O, q.id), out); out.set(q.id, (out.get(q.id) || 0) + need); } return out; };
    // XP the brewing gives other skills shortens their own way to 99 (never more than nine tenths of what it takes)
    const brewSaves = (how, id) => { let a = 0, h = 0; for (const x of how) if (!id || x.id === id) { h += x.h; for (const [sk, v] of Object.entries(x.xs || {})) if (sk !== skill && bestRate(sk) > 0) a += v / bestRate(sk); } return Math.min(a, 0.9 * h); };
    // hours to open a potion (the XP it gives taken off); null = can't
    const openCost = (p) => { let h = 0; for (const [id, n] of brewFirst(p)) { const u = unit(id); if (!u) return null; h += n * u.h + Math.max(0, n * u.hp - idleFor(P.potionOf(O, id))) - Math.min(0.9 * n * u.h, Object.entries(u.xs).reduce((a, [sk, v]) => a + (sk !== skill && bestRate(sk) > 0 ? (n * v) / bestRate(sk) : 0), 0)); } return h; };
    const openPotion = (p) => {
      for (const [id, n] of brewFirst(p)) {
        const held = pool[id] || 0, own = skill === "Herblore"; pool[id] = 0; const g = gatherCost(id, n, true); pool[id] = held; if (!g) return false;
        const off = Math.min(g.hp, idleFor(P.potionOf(O, id))); useIdle(off); grew += g.hp;
        pool[id] += n; if (own) got(id, n, skill); xp += g.xp; // you keep them: they're good to drink
        opens.push({ kind: "get", item: itemName(id), need: n, have: 0, target: id, why: p.name, skill: "Herblore", action: itemName(id), hours: g.h + g.hp - off, grow: g.hp, potion: true });
      }
      return true;
    };

    // shop upgrades for this skill the route could buy right now
    const touches = (sp) => (BON.bonusesOf(sp.Provides?.Bonuses) || []).some((b) => short(b.ctx?.Component?.Entity) === skill);
    const unlockIds = new Set();
    for (const r of B[skill](comp, levelOf(xp0)).rows) for (const q of REQ.get(r.id) || []) if (short(q.Type) === "ShopPurchase") unlockIds.add(short(q.Data?.ShopPurchase));
    const shopFor = [...O.ShopPurchase.filter((sp) => !SKIP_SUB.test(short(sp.Subcategory)) && (touches(sp) || unlockIds.has(sp.Id))), ...SETS.filter((s) => !opts.dress && s.skill === skill && s.pieces.some((p) => !BON.equipped.has(p.id)))];
    const available = (sp, L) => {
      if (owned.has(sp.Id)) return false;
      for (const r of sp.Requirements || []) {
        const ty = short(r.Type), D = r.Data || {};
        if (ty === "ShopPurchase") { if (!owned.has(short(D.ShopPurchase))) return false; }
        else if (ty === "Level") { const sk = short(D.Component?.Entity); if ((sk === skill ? L : lvl(sk)) < D.Level) return false; }
        else if (ty === "MasteryGuildRank") { if (!ranks.has(short(D.Rank))) return false; }
        else return false;
      }
      for (const c of otherCosts(sp)) if ((coins[c.Currency] || 0) < c.Quantity) return false;
      return true;
    };
    // what stops a shop purchase, following its chain of earlier purchases (other skills' levels, guild ranks)
    const shopBlockers = (sp, L, depth = 0) => {
      const out = [];
      for (const r of sp.Requirements || []) {
        const ty = short(r.Type), D = r.Data || {};
        if (ty === "ShopPurchase") { if (owned.has(short(D.ShopPurchase))) continue; const pre = O.ShopPurchase.find((x) => x.Id === short(D.ShopPurchase)); if (pre && depth < 6) out.push(...shopBlockers(pre, L, depth + 1)); }
        else if (ty === "Level") { const sk = short(D.Component?.Entity); if ((sk === skill ? L : lvl(sk)) < D.Level) out.push(sk + " " + D.Level); }
        else if (ty === "MasteryGuildRank") { if (!ranks.has(short(D.Rank))) out.push("guild rank " + names.nameOf("MasteryGuildRank", D.Rank)); }
        else out.push(names.needText({ Type: ty, Data: D }));
      }
      for (const c of otherCosts(sp)) if ((coins[c.Currency] || 0) < c.Quantity) out.push(c.Quantity + " " + nice(c.Currency));
      // one entry per skill (the highest level asked for)
      const lv = {}, rest = [];
      for (const b of out) { const m2 = b.match(/^([A-Za-z]+) (\d+)$/); if (m2) lv[m2[1]] = Math.max(lv[m2[1]] || 0, +m2[2]); else rest.push(b); }
      return [...new Set([...Object.entries(lv).map(([k, v]) => k + " " + v), ...rest])];
    };
    // Toolbelt gear: its price is the time it takes to get one (stolen, fished, crafted, or dropped in a fight: opts.fights),
    // less what the XP on the way saves. One you already have only needs putting on. null = can't be got yet, or only from
    // an action that can kill you
    const LUCK = 0.05; // a rare drop can take a lot longer than its average, so it has to win by a margin
    const MIN_GAIN = 0.25; // hours: under a quarter of an hour isn't worth a step
    // what could go on now. A piece is left out when a better one of its kind costs about the same
    const gearNow = (L) => {
      const all = belt.offers(O, BON, skill, { own: owned, ranks }).filter((sp) => !owned.has(sp.Id) && !shopBlockers(sp, L).length), h = new Map();
      const cost = (sp) => { if (!h.has(sp.gear)) h.set(sp.gear, gearCost(sp, false)?.h ?? Infinity); return h.get(sp.gear); };
      return all.filter((sp) => { const b = belt.betterThan(O, BON, sp.gear); return cost(sp) < Infinity && !(b.size && all.some((x) => x.over === sp.over && b.has(x.gear) && cost(x) <= cost(sp) + 0.1)); });
    };
    const xpWorth = (g) => (bestRate(skill) > 0 ? g.xp / bestRate(skill) : 0) + (g.parts || []).reduce((a, p) => a + Object.entries(p.xs || {}).reduce((b, [sk, v]) => b + (sk !== skill && bestRate(sk) > 0 ? v / bestRate(sk) : 0), 0), 0);
    // where a piece comes from is still locked: a few levels, or clothes the place wants (the Mage Tower: a wizard hat and
    // robes). Those levels are on the way to 99 anyway, so only a tenth of them counts as a price
    const OPEN_MAX_H = opts.collect ? 1000 : 10, laterMemo = new Map();
    function fromLocked(id, take, why) {
      const mk = laterMemo.get(id + "|" + lvl("Thieving") + "|" + lvl("Beastcrafting") + "|" + lvl("Crafting") + "|" + owned.size);
      let best = mk || null;
      if (mk === undefined) {
        for (const x of prodOthers.get(id) || []) {
          if (x.pas || x.r.unlocked || x.r.level > TARGET || closed(x.skill)) continue;
          const L = Math.max(x.r.level || 0, lvl(x.skill)), r = L > lvl(x.skill) ? modelAt(x.skill, L).rows.find((y) => keyOf(y) === keyOf(x.r)) : x.r;
          if (!r || !(r.items?.[id] * r.perHr > 0) || (careful && riskOf(r)) || (r.inputs || []).some((q) => !q.food && !unit(q.Item))) continue;
          let h0 = 0, price = 0; const reqs = (REQof(x.skill).get(x.r.id) || []).filter((q) => !(short(q.Type) === "Level" && lvl(short(q.Data?.Component?.Entity)) >= q.Data.Level));
          for (const q of reqs) { const a = short(q.Type) === "Level" && short(q.Data?.Component?.Entity) === skill ? null : meet(q, false, why, 1); if (a == null) { h0 = null; break; } h0 += a; price += short(q.Type) === "Level" ? a / 10 : a; }
          if (h0 == null || h0 > OPEN_MAX_H) continue;
          const own = GS.firstN(r.dbl, 1) / (r.items[id] * r.perHr), acts = (r.perHr / (r.successRate || 1)) * own; let h = own;
          for (const q of r.inputs || []) { const u = unit(q.Item); if (u) h += Math.max(0, acts * q.Quantity - haveOf(q.Item)) * (u.h + u.hp); }
          if (!best || price + h < best.net) best = { sk: x.skill, r, reqs, own, acts, h: h0 + h, net: price + h, how: x.skill + ": " + r.name };
        }
        laterMemo.set(id + "|" + lvl("Thieving") + "|" + lvl("Beastcrafting") + "|" + lvl("Crafting") + "|" + owned.size, best);
      }
      if (!best || !take) return best;
      for (const q of best.reqs) if (meet(q, true, why, 1) == null) return null;
      let h = best.own; for (const q of best.r.inputs || []) { const g = gatherCost(q.Item, best.acts * q.Quantity, true); if (g) h += g.h + g.hp; }
      did({ [best.sk + "|" + keyOf(best.r)]: 1 }, best.acts); if (best.r.xpPerHr > 0) train({ [best.sk]: best.own * best.r.xpPerHr }, 1);
      return { ...best, h };
    }
    // one made with what's in the bank, even when more of a material can't be got (Stardust): hours for the rest, or null
    const matsOut = (r, acts, take) => { const out = []; for (const i of r.inputs || []) { if (i.food) continue; const g = gatherCost(i.Item, acts * i.Quantity, take); if (!g) return null; out.push({ i, g }); } return out; };
    function makeOne(id, take) {
      let best = null;
      for (const { r, sk } of [...(prodL.get(id) || []).map((r) => ({ r, sk: skill })), ...(prodOthers.get(id) || []).filter((x) => !x.pas).map((x) => ({ r: x.r, sk: x.skill }))]) {
        if (!r.unlocked || !(r.inputs || []).length || !(r.items?.[id] >= 0.99 && r.perHr > 0) || (careful && riskOf(r)) || deadlyNow(r)) continue; // a recipe, not a drop
        const h = GS.firstN(r.dbl, 1) / (r.items[id] * r.perHr), acts = (r.actHr || r.perHr / (r.successRate || 1)) * h, m = matsOut(r, acts, false); if (!m) continue;
        const T = h + m.reduce((a, x) => a + x.g.h + x.g.hp, 0); if (!best || T < best.h) best = { h: T, r, sk, own: h, acts };
      }
      if (!best) return null;
      const { r, sk, own } = best, m = matsOut(r, best.acts, take), x = own * (r.xpPerHr || 0);
      if (take) { did({ [sk + "|" + keyOf(r)]: 1 }, best.acts); if (sk !== skill && x > 0) train({ [sk]: x }, 1); }
      const parts = [{ xs: { [sk]: x } }, ...m.flatMap((y) => y.g.parts || [])];
      return { h: best.h, hp: 0, xp: (sk === skill ? x : 0) + m.reduce((a, y) => a + y.g.xp, 0), how: sk + ": " + r.name, skill: sk, parts,
        mats: m.map(({ i, g }) => ({ id: i.Item, item: itemName(i.Item), qty: Math.ceil(best.acts * i.Quantity - 1e-6), gather: g.how ? { qty: Math.ceil(g.qty), how: g.how } : null })) };
    }
    // what stealing (or fishing...) a piece uses on the way: lockpicks, and the food you eat there. The bank's part is read before it's taken
    const usedUp = (u, n) => (u?.r?.inputs || []).map((i) => { const q = Math.ceil(u.acts * n * i.Quantity - 1e-6), x = q - Math.max(0, Math.min(haveOf(i.Item), q)), w = x > 0 ? unit(i.Item) : null; return { id: i.Item, item: itemName(i.Item), qty: q, food: !!i.food, gather: w ? { qty: Math.ceil(x), how: w.how } : null }; }).filter((m) => m.qty >= 1);
    function gearCost(sp, take) {
      const id = "MelvorBase:" + sp.gear, off = sp.over ? "MelvorBase:" + sp.over : null, swap = () => { if (take && off) pool[off] = (pool[off] || 0) + 1; };
      const res = (o) => ({ net: o.h, gp: 0, goldShort: 0, mats: [], ...o });
      if ((pool[id] || 0) >= 1 - 1e-6) { if (take) pool[id] = Math.max(0, pool[id] - 1); swap(); return res({ h: 0, wear: true }); }
      const ways = [], add = (kind, w, net) => ways.push({ kind, w, net });
      const u = unit(id), n = u ? GS.firstN(u.r?.dbl, 1) : 0, netOf = (g) => Math.max(0, g.h + g.hp - xpWorth(g));
      if (u && !(careful && (u.risk || deadlyNow(u.r || {})))) { const g = gatherCost(id, n, false); add("get", g, netOf(g)); }
      const made = makeOne(id, false); if (made) add("make", made, netOf(made));
      const f = opts.fights?.[id]; if (f && (f.levels || []).every((n) => n.skill === "Slayer" || lvl(n.skill) >= n.level)) add("fight", f, f.h);
      if (!ways.length || ways.every((x) => x.net > 1)) { const w = fromLocked(id, false, sp.DisplayName); if (w) add("open", w, w.net); }
      const best = ways.reduce((a, x) => (!a || x.net < a.net - 1e-9 ? x : a), null); if (!best) return null;
      const { kind, w, net } = best;
      if (kind === "fight") { swap(); return res({ h: f.h, how: f.how, fight: { enemy: f.enemy, dungeon: f.dungeon, first: f.first, style: f.style, stance: f.stance } }); }
      if (!take) return res({ h: w.h + (w.hp || 0), net, mats: w.mats || [], how: w.how });
      const eaten = kind === "get" ? usedUp(u, n) : [];
      const g = kind === "make" ? makeOne(id, true) : kind === "open" ? fromLocked(id, true, sp.DisplayName) : gatherCost(id, n, true); if (!g) return null;
      const by = kind === "open" ? g.sk : kind === "make" ? g.skill : u.skill; swap(); xp += g.xp || 0; got(id, 1, by === "Shop" ? null : by);
      return res({ h: g.h + (g.hp || 0), net, mats: g.mats || eaten, how: g.how, risk: kind === "get" ? u.risk || null : null });
    }
    // what the plan shows of a piece it got
    const gearOut = (x, c) => (x.gear ? { item: "MelvorBase:" + x.gear, how: c.how || null, over: x.overName || undefined, slot: x.slot, fight: c.fight } : {});
    function shopCost(sp, take) {
      if (sp.gear) return gearCost(sp, take);
      const gp = (sp.Costs?.Currencies || []).find((c) => c.Currency === GP)?.Quantity || 0;
      const short1 = Math.max(0, gp - gold);
      if (short1 > 0 && (opts.dress || !(bestGpHr > 0))) return null; // early tools (opts.dress) wait until the gold is there
      if (otherCosts(sp).some((c) => (coins[c.Currency] || 0) < c.Quantity)) return null; // spent on something earlier
      let h = short1 > 0 ? short1 / bestGpHr : 0; const mats = [], back = Math.min(gold, gp);
      gold -= back; // the materials are bought with what the price leaves
      for (const i of sp.Costs?.Items || []) {
        const g = gatherCost(i.Item, i.Quantity, take);
        if (!g) { gold += back; return null; }
        h += g.h + g.hp; mats.push({ id: i.Item, item: itemName(i.Item), qty: i.Quantity, gather: g.how ? { qty: Math.ceil(g.qty), how: g.how } : null });
      }
      gold += back; return { h, gp, goldShort: short1, mats };
    }

    // Agility Marks in the bank aren't free when there aren't enough for every set: what one takes, another has to earn. So a set
    // is judged on all its marks, and (with the marks at hand) on the guild tasks it speeds up too, not only the way to 99
    const markH = (sp) => { const q = clothes.isSet(sp.Id) ? sp.Costs.Items[0]?.Quantity || 0 : 0, b = Math.min(q, pool[clothes.MARK] || 0); return !b || (pool[clothes.MARK] || 0) >= SETS.reduce((a, s) => a + (owned.has(s.Id) ? 0 : s.Costs.Items[0]?.Quantity || 0), 0) ? 0 : b * (unit(clothes.MARK)?.h || 0); };
    // a purchase with the earlier tiers it still needs, in buying order
    const tiersOf = (sp, out = [], d = 0) => { if (!owned.has(sp.Id) && !out.includes(sp) && d < 12) { for (const q of sp.Requirements || []) if (short(q.Type) === "ShopPurchase") { const pre = O.ShopPurchase.find((y) => y.Id === short(q.Data.ShopPurchase)); if (pre) tiersOf(pre, out, d + 1); } out.push(sp); } return out; };
    // what they cost together: the gold you have pays for the first ones
    const chainCost = (chain) => {
      if (chain.length < 2) return shopCost(chain[0], false);
      const g0 = gold; let h = 0;
      try { for (const x of chain) { const c = shopCost(x, false); if (!c) return null; h += c.h; gold = Math.max(0, gold - c.gp); } } finally { gold = g0; }
      return { h };
    };

    // guild state at a level: the skill's tasks rated with the level-L model
    function guildAt(L, mL, c2, own = owned) {
      const comps = { ...components, [cid]: c2 };
      for (const sk of Object.keys(trained)) if (components["MelvorBase:" + sk]) comps["MelvorBase:" + sk] = { ...components["MelvorBase:" + sk], Experience: xpOf(sk) };
      const g = guildModel(O, comps, [mL, ...others], combat, skills, levelOf, XP_TABLE, { only: skill, ignoreMats: true, BON, playtimeMs, extra, owned: own });
      return { rows: g.rows || [], sum: g.summary?.[0] || null };
    }
    const ranksOf = (sum, points) => {
      const R = rankList(skill), total = sum?.total || 0;
      const need = (r) => Math.ceil(r.PointPercentRequired * total - 1e-9);
      return R.filter((r) => points >= need(r)).map((r) => r.Id);
    };

    // what's left for the steps after this one in the whole-game plan
    const actsOut = () => Object.fromEntries(Object.entries(acts).filter(([k, n]) => n > 0 && !k.startsWith(skill + "|")));
    const grewNow = () => (grew > 0 ? grew : undefined);
    const leftNow = () => (opts.bag ? { pool: { ...pool }, coins: { ...coins, [GP]: gold + keep }, produced: { ...produced } } : undefined);
    let guard = 0, clock = 0, t99 = levelOf(xp) >= TARGET ? 0 : null;
    while (guard++ < 600) {
      const L = levelOf(xp);
      const atTarget = L >= TARGET;
      const ev = { level: L, opens: [], buys: [], ranks: [], tasks: [], unlocks: [] };
      // gear an action needs on the toolbelt that isn't there yet: say so where it's first used
      const putOn = (r) => {
        const need = (REQ.get(r?.id) || []).filter((q) => short(q.Type) === "ToolbeltItemEquipped" && !BON.toolbelt?.[skill]?.has(short(q.Data.Item)) && !onBelt.has(q.Data.Item)); if (!need.length) return;
        for (const q of need) onBelt.add(q.Data.Item);
        ev.opens.push({ kind: "wear", items: need.map((q) => itemName(q.Data.Item)), item: itemName(need[0].Data.Item), target: need[0].Data.Item, skill, why: r.name, hours: 0 });
      };
      const flushOpens = () => { for (const o of opens.splice(0)) { t.detour += o.hours; ev.opens.push(o); } };
      let { m, rows, c2 } = buildAt(L);
      setRows(rows);
      const rebuild = () => { ({ m, rows, c2 } = buildAt(L)); setRows(rows); };
      if (closed(skill)) { lastL = L; openSkill(skill, true); flushOpens(); rebuild(); }

      // guild: points so far -> ranks (and their rewards) the route has reached
      let G = guildAt(L, { ...m, rows }, c2);
      lastGuild = G; lastRows = rows; lastL = L;
      const points = () => (G.sum?.earned || 0) + [...routeDone.values()].reduce((a, d) => a + d.points, 0);
      const sayMet = (x, note) => { if (met.has(x.task)) return; met.add(x.task); if (!routeDone.has(x.task) && !preDone.has(x.task)) ev.tasks.push({ task: x.task, what: x.what, points: x.points, mode: "along", hours: 0, how: null, note: note || null, type: x.type, have: null, need: x.type === "Level" ? levelIn(x.what) : x.need ?? null, lvSkill: (x.type === "Level" && /^Reach ([A-Za-z]+) level /.exec(x.what)?.[1]) || undefined }); };
      if (!met) met = new Set(G.sum?.doneIds || []); if (!met0) met0 = [...met];
      for (const x of G.sum?.met || []) sayMet(x, guard === 1 ? "before" : null);
      const checkRanks = () => {
        let any = false;
        for (const id of ranksOf(G.sum, points())) {
          if (ranks.has(id)) continue;
          ranks.add(id); any = true;
          const rw = rankRewards(id);
          for (const g of rw) extra.push(...BON.bonusesOf(g.Rewards?.Bonuses));
          ev.ranks.push({ id, name: O.MasteryGuildRank.find((r) => r.Id === id)?.DisplayName || nice(id), rewards: rw.map((g) => g.DisplayName).filter(Boolean), gives: rankGives(rw, skill) });
        }
        if (any) rebuild();
      };
      const done = (g, how, hours, note, use, wait, mats, waitH, key) => { routeDone.set(g.task, { points: g.points, how }); ev.tasks.push({ task: g.task, what: g.what, points: g.points, mode: how, hours, how: g.how, note: note || null, mats: mats || null, ...(key ? { key } : {}), wait: wait || null, waitH: waitH || 0, risk: (how === "detour" || how === "after" || how === "finish") ? rowOf(g)?.risk || g.risk || null : null, food: how === "detour" || how === "after" ? (rowOf(g)?.picked ? "trap:" + rowOf(g).picked : rowOf(g)?.food?.bonus ? rowOf(g).food.name : null) : null, use: use || null, potion: on && use?.some((u) => u.id === on.p.id) ? { id: on.p.id, name: on.p.name } : null, type: g.type || null, have: g.have ?? null, need: g.need ?? null, rowSkill: g.rowSkill || null }); };
      const open = () => G.rows.filter((g) => !routeDone.has(g.task) && g.hours != null && g.type !== "Level");
      const rowOf = (g) => {
        const r = g.rowSkill === skill ? rows.find((x) => x.id === g.row || keyOf(x) === g.row) : null;
        if (!r || !g.bait) return r;
        // the same hunt with its bait on: one bait a try, and a little quicker
        const f = (r.bait || g.bait).perHr / r.perHr;
        return { ...r, baited: true, perHr: r.perHr * f, actHr: r.actHr * f, xpPerHr: r.xpPerHr * f, gpPerHr: r.gpPerHr * f, inputs: [...(r.inputs || []), { Item: g.bait.item, Quantity: g.bait.tries }] };
      };
      const itemGp = (r) => (r ? r.gpPerHr - (r.perHr || 0) * (r.gold || 0) + keptGp(O, r) : 0); // items only, without stolen coins (guild.js)
      // a goal met by any of many things (nodes in total, journal animals): what's gained on each so far counts
      const known = (g) => Object.fromEntries(g.parts.of.map((x) => [x.row, progress.get("+" + x.row) || 0]));
      const partly = (g, note) => { const w = partsLeft(g.parts, known(g)); if (!w) return; progress.set(g.task, Math.min(1, Math.max(0, 1 - w.hours / g.hours))); if (w.hours <= 1e-9) done(g, "along", 0, note); };
      // every hour on an action moves every task that action counts for (same action, items it drops, GP it makes, or pace)
      const credit = (R, h, by) => {
        // what the gathering did of this skill's own actions moves its tasks too
        if (!by && on) { const p = on.p; undrink(); credit(null, 0); drink(p); }
        if (!by) creditActs(Object.entries(acts).filter(([k, n]) => n > 0 && k.startsWith(skill + "|")).map(([k, n]) => { acts[k] = 0; return [k.slice(skill.length + 1), n]; }), "own");
        if (!(h > 0)) return;
        for (const [it, q] of Object.entries(R?.items || {})) {
          const n = h * (R.perHr || 0) * q; if (R.potionGroup && by === "other") continue; // counted when they were brewed
          got(it, n, skill); if (R.potionGroup && !by && P.isPotion(O, it)) pool[it] = (pool[it] || 0) + n; // yours to drink from here on
        }
        // knowledge or journal XP gained on this row, kept with the progress ("+Iridan")
        const gives = R?.knowledgeHr || (R?.journalPerCatch || 0) * (R?.perHr || 0);
        if (gives > 0) progress.set("+" + R.id, (progress.get("+" + R.id) || 0) + h * gives);
        for (const g of open()) {
          if (g.hours === 0) continue;
          if (g.parts) { if (gives > 0) partly(g, by === "other" ? "gathering" : null); continue; }
          if (g.bait && !R?.baited) continue; // only catches with bait on count: plain training doesn't move it
          if (g.needsBuy && !g.needsBuy.every((id) => owned.has(id))) continue; // its chance comes from a purchase the route hasn't made
          const left = Math.max(1e-9, (g.need ?? 0) - (g.have ?? 0));
          let d = 0;
          const fr = g.rowFrac && R && g.rowSkill === skill ? g.rowFrac[keyOf(R)] ?? g.rowFrac[R.id] : null;
          const pk = g.item && R?.prioOk && R.prio?.[g.item] > 1 ? R.prio[g.item] : 1; // only one fish at a time is your priority: the others come at the normal pace
          if (fr != null) d = (h * fr) / (g.hours * pk); // any of the actions that count, each at its pace relative to the planned one
          else if (g.rowFrac) d = 0;
          else if (g.row && R && g.rowSkill === skill && (g.row === R.id || g.row === keyOf(R))) d = h / (g.hours * (g.prioK || 1)); // only one fish at a time is your priority: the others come at the normal pace
          else if (g.item && R && (R.items || {})[g.item] > 0 && g.need != null) d = (h * R.perHr * R.items[g.item]) / left;
          else if (g.type === "ActionGainItemValue" && g.rowSkill === skill && itemGp(R) > 0 && g.need != null) d = (h * itemGp(R)) / left;
          else if (!g.row && !g.specific) d = h / g.hours; // counts whatever you do in the skill (pace, events, keep chances)
          if (!(d > 0)) continue;
          const p = (progress.get(g.task) || 0) + d;
          progress.set(g.task, p);
          if (p >= 1 - 1e-9) done(g, "along", 0, by === "other" ? "gathering" : null);
        }
      };
      const creditActs = (list, by) => { for (const [k, n] of list) { const r = rows.find((x) => keyOf(x) === k); if (r?.perHr > 0 && n > 0) credit(r, n / r.perHr, by); } };
      // ---- a potion on: every action and every task at its rates (worked out once a round)
      let on = null; const states = new Map();
      const stateOf = (p) => { let s = states.get(p); if (!s) { const rs = withPotion(m, L, p), n0 = extra.length; extra.push(...bonusOf.get(p)); try { s = { rows: rs, G: guildAt(L, { ...m, rows: rs }, c2) }; } finally { extra.length = n0; } states.set(p, s); } return s; };
      const drink = (p) => { const s = stateOf(p); on = { p, rows, G }; rows = s.rows; G = s.G; };
      const undrink = () => { if (on) { rows = on.rows; G = on.G; on = null; } };
      const wearing = (p, fn) => { if (!p) return fn(); drink(p); try { return fn(); } finally { undrink(); } };
      const usable = () => POTIONS.filter((p) => brewable(p) && unit(p.id));
      const missing = (r) => [...new Set((r?.inputs || []).filter((i) => !i.food && !unit(i.Item)).map((i) => whyNoItem(i.Item)))];
      // the quickest action for a task can eat more materials than another one that counts, or need something you can't
      // get: then the quickest other one, materials included. When that takes ages and the quick way only waits for a
      // level, `leave` = why it's left for later
      // how fast another action moves a task, against the one it names (0 = it doesn't count)
      const paceOf = (g, r) => { const r0 = rowOf(g), makes = (x) => (x.items || {})[g.item] * x.perHr; return g.rowFrac ? g.rowFrac[keyOf(r)] ?? g.rowFrac[r.id] : g.type === "ActionGainItemValue" ? itemGp(r) / itemGp(r0) : g.item && makes(r0) > 0 ? makes(r) / makes(r0) : 0; };
      const otherWay = (g) => {
        const q = Math.max(0, 1 - (progress.get(g.task) || 0)), r0 = rowOf(g);
        if (!r0?.inputs?.some((i) => !i.food) || g.bait) return g; // a bait task keeps its animal: the bait is that animal's own
        const e0 = evalRow(r0, r0.xpPerHr * q * g.hours, false), T0 = e0 ? Math.max(e0.hMain + e0.hG, e0.hP) : null;
        const pace = (r) => paceOf(g, r);
        let best = null;
        for (const r of safeRows(rows)) {
          if (!r.unlocked || !(r.xpPerHr > 0) || !(pace(r) > 0)) continue;
          const h = g.hours / pace(r), e = evalRow(r, r.xpPerHr * q * h, false), T = e ? Math.max(e.hMain + e.hG, e.hP) : Infinity;
          if (T < (best ? best.T : Infinity)) best = { T, r, h };
        }
        // the quick way can be done: only another one that is clearly quicker once its materials count beats it
        // an open source of a material can be a rare drop (Jadestone from a chest) when a level opens the real one: left for later too
        if (T0 > WAIT_MAX_H && !(best && best.T < T0 / 10)) {
          const m = T0 > 10 * q * g.hours ? r0.inputs.filter((i) => !i.food && haveOf(i.Item) < 1).map((i) => [i, (prodOthers.get(i.Item) || []).filter((x) => !x.pas && !x.r.unlocked && x.r.level > lvl(x.skill) && x.r.level <= TARGET && x.r.items[i.Item] >= 0.5).sort((a, b) => a.r.level - b.r.level)[0]]).find(([i, x]) => x && unit(i.Item)?.h > 10 / (x.r.perHr * x.r.items[i.Item])) : null;
          if (m) return { ...g, leave: "needs " + itemName(m[0].Item) + " (" + m[1].skill + " " + m[1].r.level + ") (without it: about " + hoursTxt(T0) + ")" };
        }
        if (T0 != null) return best && best.T < T0 * 0.98 ? { ...g, row: keyOf(best.r), hours: best.h, how: best.r.name } : g;
        if (!best) return g;
        const miss = missing(r0), leave = best.T > WAIT_MAX_H && best.T > 10 * q * g.hours && miss.length && !miss.some((w) => w.endsWith(NO_WAY) || / \(dropped by .*\)$/.test(w)) ? "needs " + miss.join(", ") + " (without it: about " + hoursTxt(best.T) + " of " + best.r.name + ")" : null;
        return { ...g, row: keyOf(best.r), hours: best.h, how: best.r.name, leave };
      };
      // a task done on purpose: the part of it still left, with its materials; its XP counts if it's this skill
      const detour = (g, label) => {
        let q = Math.max(0, 1 - (progress.get(g.task) || 0)), r = rowOf(g), before = 0, key = null;
        const gh = [], gu = [];
        // a heist whose silver key should turn up on the way: work until then, the rest goes at the new pace
        const kh = r?.heist?.key ? Math.max(0, (1 - (produced[r.heist.key.item] || 0)) * r.heist.key.hours) : Infinity;
        if (kh < q * g.hours - 1e-6) {
          const e = r.inputs?.length && r.xpPerHr > 0 && kh > 0 ? evalRow(r, r.xpPerHr * kh, true) : { hG: 0, xG: 0, how: [], use: [] }; if (!e) return false;
          putOn(r); key = { item: r.heist.key.item, name: r.heist.key.name, less: r.heist.key.less, hours: kh + e.hG };
          xp += r.xpPerHr * kh + e.xG; t.detour += kh + e.hG; before = kh + e.hG; gh.push(...e.how); gu.push(...e.use); earn(r, kh); credit(r, kh);
          produced[key.item] = Math.max(1, produced[key.item] || 0);
          const p = on?.p; undrink(); rebuild(); G = guildAt(L, { ...m, rows }, c2); lastGuild = G; lastRows = rows; states.clear(); if (p) drink(p);
          g = G.rows.find((x) => x.task === g.task && x.hours != null) || g; r = rowOf(g); q = Math.max(0, 1 - (progress.get(g.task) || 0));
        }
        let h = q * g.hours;
        if (r) {
          putOn(r);
          let gx = r.xpPerHr * h, wait = null, waitH = 0;
          if (r.inputs?.length && gx > 0) { const e = evalRow(r, gx, true); if (!e) return false;
            // mostly waiting for crops or animals: say so (the hours are the wait, not work)
            if (e.hP > 20 && e.hP > 2 * (h + e.hG)) wait = "mostly waiting: " + hoursTxt(e.hP) + " for your plots and animals to make " + grown(e.how) + ", only " + hoursTxt(Math.max(1, h + e.hG)) + " of work, so start those early";
            waitH = Math.max(0, e.hP - h - e.hG); h = Math.max(h + e.hG, e.hP); gx += e.xG; gh.push(...e.how); for (const u of e.use) { const o = gu.find((x) => x.id === u.id); if (!o) { gu.push(u); continue; } for (const k of ["need", "acts", "bank", "gather"]) o[k] = (o[k] || 0) + (u[k] || 0); if (!o.how) { o.how = u.how; o.from = u.from; } } }
          xp += gx; t.detour += h; earn(r, q * g.hours);
          const mats = []; for (const x of gh) { const o = mats.find((y) => y.item === x.item && y.how === x.how); if (o) { o.qty += x.qty; o.h += x.h; if (x.grow) o.grow = (o.grow || 0) + x.grow; o.gp += x.gp || 0; if (x.coins) o.coins = (o.coins || 0) + x.coins; } else mats.push({ item: x.item, how: x.how, qty: x.qty, h: x.h, gp: x.gp || 0, ...(x.coins ? { coins: x.coins } : {}), ...(x.risk ? { risk: x.risk } : {}), plots: !!x.plots, ...(x.potion ? { potion: true, id: x.id, grow: x.grow || 0 } : {}) }); }
          for (const x of mats) x.qty = Math.ceil(x.qty - 1e-6);
          const tell = (verb, list) => { const tot = {}; for (const x of list) tot[x.item] = (tot[x.item] || 0) + x.qty; return list.length ? [verb + " " + Object.entries(tot).map(([it, n]) => n + " " + it).join(", ")] : []; };
          const bought = (x) => /^Shop: /.test(x.how || "");
          done(g, label, h + before, [...tell("gather", mats.filter((x) => !bought(x))), ...tell("buy", mats.filter(bought))].join("; ") || null, gu, wait, mats.length ? mats : null, waitH, key);
          credit(r, q * g.hours);
        } else { t.detour += h; done(g, label === "detour" ? "other" : label, h, g.rowSkill || null); }
        return true;
      };
      // tasks an earlier step of the all-skills plan already did
      for (const g of G.rows) if (preDone.has(g.task) && !routeDone.has(g.task)) routeDone.set(g.task, { points: g.points, how: "earlier" });
      // what the plan's earlier steps gathered with this skill, for others
      if (guard === 1 && opts.preActs?.[skill]) creditActs(Object.entries(opts.preActs[skill]), "other");
      checkRanks();
      for (const g of open()) if (g.hours === 0) done(g, "now", 0);

      // the rest of the game's 100% (collect.js), with the tools of a route that has everything the plan leaves behind
      if (opts.collect) {
        const rowOf2 = (k) => { const [sk, id] = k.split("|"); return (sk === skill ? rows : rowsOf(sk)).find((x) => keyOf(x) === id) || null; };
        return opts.collect({ unit, makeOne, itemName, nice, pool, produced, owned, acts, careful, rowOf: rowOf2, whyNo: (id) => whyNoItem(id), hasRow: (id) => !!(prodL.get(id)?.length || prodOthers.get(id)?.length), enemyName: (e) => { const x = (O.Enemy || []).find((y) => y.Id === short(e)); return x?.DisplayName?.Singular || x?.DisplayName || nice(e); },
          reqMet: (q) => reqMet(q, L, owned), gather: gatherCost, fromLocked: (id, take) => fromLocked(id, take, itemName(id)), ways: (id) => { unit(id); if (!wayMemo.has(id)) { unitMemo.delete(id); unit(id); } return wayMemo.get(id) || []; },
          // gold and coins the plan has left pay first; the rest is time. null = nothing earns that currency
          pay: ({ gp = 0, coins: cu = 0 }, take) => { const g0 = Math.min(gold, gp), c0 = Math.min(coins[SC] || 0, cu); if ((gp > g0 && !(bestGpHr > 0)) || (cu > c0 && !(opts.coinHr > 0))) return null; if (take) { gold -= g0; coins[SC] = (coins[SC] || 0) - c0; } return (gp > g0 ? (gp - g0) / bestGpHr : 0) + (cu > c0 ? (cu - c0) / opts.coinHr : 0); } });
      }
      // 1. upgrades worth buying now (a rejected one is looked at again every 5 levels, or after a purchase / new rank)
      // judged with the materials gathered too, so keeping more of them counts, not just faster actions. A tier that gives
      // nothing by itself still opens the next one: earlier tiers are bought with the one they lead to
      // opts.dress: only which toolbelt gear to put on now, for a skill the whole-game plan has this many hours of ahead
      const xpLeft = Math.max(opts.dress ? 1e5 : 0, XP_TABLE[TARGET] - xp);
      const worth1 = (rs) => { if (passive) return rateOf(rs); let b = 0; for (const r of safeRows(rs)) if (r.unlocked && r.xpPerHr > b) b = Math.max(b, evalRow(r, xpLeft, false)?.eff || 0); return b; };
      const guildLeft = () => { const by = {}; for (const g of open()) if (g.hours > 0 && g.row) by[g.row] = Math.max(by[g.row] || 0, g.hours * (1 - (progress.get(g.task) || 0))); return Object.values(by).reduce((a, x) => a + x, 0); };
      const net1 = new Map(); // what each piece of gear saved when last looked at here: another one only makes that less
      for (let k = 0; k < 8 && xpLeft > 0 && m.rerate; k++) {
        const rNow = worth1(rows); if (!(rNow > 0)) break;
        let pick = null;
        for (const sp of [...shopFor, ...gearNow(L)]) {
          const chain = available(sp, L) ? [sp] : owned.has(sp.Id) || shopBlockers(sp, L).length ? null : tiersOf(sp);
          if (!chain) continue;
          if (pick && pick.net >= (net1.get(sp.Id) ?? Infinity)) continue;
          const rj = rejected.get(sp.Id);
          if (rj && (sp.gear || rj.owned === owned.size) && rj.ranks === ranks.size && L < rj.level + 5) continue;
          const bon = chain.flatMap((x) => givesOf(x));
          const own2 = new Set([...owned, ...chain.map((x) => x.Id)]);
          const rr = bon.length ? new Map(m.rerate([...extra, ...bon], new Set(rows.filter((r) => unlockedNow(r, L, own2)).map(keyOf))).map((y) => [y.id, y])) : null;
          const rB = worth1(rows.map((r) => { const y = rr?.get(keyOf(r)), q = y?.full ? { ...r, ...y, inputs: keyed.has(r.id) ? noPick(y.inputs) : y.inputs, actHr: (y.perHr || 0) / (y.successRate || 1) } : y ? { ...r, xpPerHr: y.xpPerHr } : r; return { ...q, unlocked: unlockedNow(r, L, own2) }; }));
          const cost = chainCost(chain);
          const saved = rB > rNow * 1.0001 ? (opts.dress || xpLeft / rNow + (belt.isWorn(sp.Id) && cost && !cost.h ? guildLeft() : 0)) * (1 - rNow / rB) : 0;
          if (cost) { cost.all = cost.h; cost.h = sp.gear ? cost.net : cost.h + markH(sp); }
          if (!cost || saved - cost.h <= (sp.gear ? Math.max(cost.all ? MIN_GAIN : 0, LUCK * cost.all) : 0)) { rejected.set(sp.Id, { owned: owned.size, ranks: ranks.size, level: L }); continue; }
          if (sp.gear) net1.set(sp.Id, saved - cost.h);
          if (!pick || saved - cost.h > pick.net) pick = { sp, chain, net: saved - cost.h, gain: rB / rNow - 1, saved };
        }
        if (!pick) break;
        let all = true;
        for (const x of pick.chain) {
          const cost = shopCost(x, true); if (!cost) { all = false; break; }
          extra.push(...givesOf(x)); belt.takeOff(O, BON, x.Id, owned, pool); owned.add(x.Id); pay(x, cost); t.upgrades += cost.h;
          const last = x === pick.sp;
          if (x.gear) credit(null, 0); setChanged(x, rejected); setChanged(x, net1);
          ev.buys.push({ id: x.Id, name: x.DisplayName, ...((x.missing && !x.missing.length) || cost.wear ? { wear: true } : {}), ...gearOut(x, cost), gp: cost.gp, goldShort: cost.goldShort, mats: cost.mats, hours: cost.h, gain: last ? pick.gain : 0, saved: last ? pick.saved : 0, unlocks: last ? undefined : pick.sp.DisplayName });
        }
        rebuild(); if (!all) break;
      }
      if (opts.dress) { flushOpens(); return { skill, dress: true, buys: ev.buys, xp, trained: { ...trained }, acts: actsOut(), left: leftNow(), hours: t.upgrades + t.detour }; }

      // 1b. actions that unlock by making enough of something first (e.g. 1,000 potions of the tier below):
      // worth it when the faster action saves more over the rest of the route than the slower making costs
      for (let k = 0; k < 6 && !passive && levelOf(xp) < TARGET; k++) {
        // like with like: what training gives now with its gathering counted, not the best bare XP/hr
        const left = XP_TABLE[TARGET] - xp, rNow = Math.max(0, ...safeRows(rows).filter((r) => r.unlocked && r.xpPerHr > 0).map((r) => evalRow(r, left, false)?.eff || 0));
        if (!(rNow > 0)) break;
        let pick = null;
        for (const r of rows) {
          if (r.unlocked || !(r.xpPerHr > rNow * 1.02) || (r.level != null && r.level > L) || (careful && r.risk)) continue;
          const req = REQ.get(r.id); if (!req) continue;
          let ok = true, cost = 0; const plan = [];
          for (const q of req) {
            const met = reqMet(q, L, owned);
            if (met) continue;
            // "Mining 8 or Strength 8": a few low levels in another skill; or clothes the place asks for
            if (met === false && /^(AnyOf|ToolbeltItemEquipped)$/.test(short(q.Type))) { const h = meet(q, false, r.name, 0); if (h == null) { ok = false; break; } cost += h; plan.push({ q }); continue; }
            if (met === null || short(q.Type) !== "ItemStatistic") { ok = false; break; }
            const it = q.Data.Item, need = q.Data.Value - statVal(q.Data.Statistic, it) - madeBy(q.Data.Statistic, it);
            const P = rows.filter((x) => x.unlocked && (x.items || {})[it] > 0 && x.perHr > 0).sort((a, b) => b.perHr * b.items[it] - a.perHr * a.items[it])[0];
            if (!P) { ok = false; break; }
            const h = need / (P.perHr * P.items[it]);
            const e = evalRow(P, P.xpPerHr * h, false);
            if (!e) { ok = false; break; }
            cost += Math.max(e.hMain + e.hG, e.hP) - (P.xpPerHr * h + e.xG) / rNow;
            plan.push({ P, h, it, need });
          }
          if (!ok || !plan.length) continue;
          const eS = evalRow(r, left, false);
          if (!eS || !(eS.eff > rNow * 1.02)) continue;
          const saved = (left / rNow) * (1 - rNow / eS.eff);
          if (saved - cost > 0 && (!pick || saved - cost > pick.net)) pick = { r, plan, net: saved - cost };
        }
        if (!pick) break;
        for (const p of pick.plan) {
          if (p.q) { meet(p.q, true, pick.r.name, 0); flushOpens(); continue; }
          const gx = p.P.xpPerHr * p.h, e = evalRow(p.P, gx, true);
          const T = Math.max(e.hMain + e.hG, e.hP);
          xp += gx + e.xG; t.detour += T; credit(p.P, p.h); earn(p.P, p.h);
          ev.unlocks.push({ name: pick.r.name, by: p.P.name, qty: Math.ceil(p.need), item: itemName(p.it), hours: T });
        }
        rebuild();
      }

      // 2. the action that gets the next level fastest
      const pickMain = (dXP) => {
        if (skill === "Farming") return grow(rows, dXP, false);
        if (passive) { const r = rateOf(rows); return r > 0 ? { r: { id: "passive", name: skill === "Farming" ? "Best crop in every plot" : "Your animals", xpPerHr: r, gpPerHr: 0, items: {} }, hMain: dXP / r, hG: 0, xG: 0, how: [], eff: r } : null; }
        let best = null;
        for (const r of safeRows(rows)) { if (!r.unlocked || !(r.xpPerHr > 0)) continue; const e = evalRow(r, dXP, false); if (e && (!best || e.eff > best.eff)) best = e; }
        return best;
      };
      let main = atTarget ? null : pickMain(XP_TABLE[L + 1] - xp);
      // with a potion on, when it saves more than the brewing takes
      let tonic = null;
      const drinkMain = (dXP) => {
        const T0 = dXP / main.eff; let best = null;
        for (const p of usable()) {
          const first = brewFirst(p), cost = first.size ? openCost(p) : 0; if (cost == null) continue;
          for (const r of safeRows(withPotion(m, L, p))) {
            if (!r.potion || !r.unlocked || !(r.xpPerHr > main.eff)) continue;
            const e = evalRow(r, dXP, false); if (!e || waitsTooLong(e)) continue;
            const net = dXP / e.eff - brewSaves(e.how, p.id) + (cost * dXP) / (XP_TABLE[TARGET] - xp);
            if (net < 0.97 * (best ? best.net : T0)) best = { net, p, e, first };
          }
        }
        return best;
      };
      if (main && !passive && !atTarget) tonic = drinkMain(XP_TABLE[L + 1] - xp);
      if (!atTarget && !main) return stuckAt(L, stuckWhy(rows, L, passive && skill));
      if (!atTarget && waitsTooLong(main)) return stuckAt(L, waitWhy(main, L));

      // 2b. a locked chest takes a lockpick per try, but its own key (two halves, one of them from the chest itself) opens
      // it for good: worth it when the chest's guild tasks would use up more lockpicks than the halves take to get. After 99
      // a key with its own guild task ("Equip Bank Chest Key") is got either way: first, so its chest takes no lockpicks
      const equipOf = (r) => G.rows.filter((g) => /ItemEquipped$/.test(g.type || "") && g.what === "Equip " + itemName(r.key.item) && !routeDone.has(g.task));
      for (const r of mode === "full" && rows.some((x) => x.key) ? rows.slice() : []) {
        const lp = (r.inputs || []).find((i) => !i.food); if (!r.key || !r.unlocked || !lp || keyed.has(r.id) || !r.key.parts.length || !(r.perHr > 0)) continue;
        const pick = unit(lp.Item), hMax = Math.max(0, ...open().filter((g) => g.row === keyOf(r) && (atTarget || g.type !== "ActionGainItemValue")).map((g) => g.hours * (1 - (progress.get(g.task) || 0))));
        const held = (pool[r.key.item] || 0) > 0, own = held ? [] : r.key.parts.filter((p) => (r.items || {})[p] > 0 && !(pool[p] >= 1)), rest = held ? [] : r.key.parts.filter((p) => !own.includes(p) && !(pool[p] >= 1));
        const tries = Math.max(0, ...own.map((p) => GS.firstN(r.dbl, 1) / (r.perHr * r.items[p]))), others1 = rest.map((p) => unit(p)), one = new Map(rest.map((p, i) => [p, GS.firstN(others1[i]?.r?.dbl, 1)]));
        // the same target can drop the other half while you get the lockpicks from it: no time of its own then
        const pickH = pick && !(pick.gp > 0) ? Math.max(0, tries * r.actHr * lp.Quantity - (pool[lp.Item] || 0)) * pick.h : 0, along = new Set(rest.filter((p) => pickH * (pick?.r?.perHr || 0) * (pick?.r?.items?.[p] || 0) >= GS.firstN(pick?.r?.dbl, 1)));
        const must = atTarget && !held && equipOf(r).length > 0;
        if ((!(hMax > tries) && !must) || (!held && !pick) || others1.some((u) => !u)) continue;
        const saved = pick ? (hMax - tries) * r.actHr * lp.Quantity * (pick.h + pick.hp) : Infinity, cost = others1.reduce((a, u, i) => a + (along.has(rest[i]) ? 0 : (u.h + u.hp) * one.get(rest[i])), 0);
        if (!(saved > cost) && !must) continue;
        if (!atTarget && !held) { // before 99 it has to train nearly as fast as the best action, like any guild task
          const e = tries > 0 ? evalRow(r, r.xpPerHr * tries, false) : null; if (tries > 0 && !e) continue;
          const T = e ? Math.max(e.hMain + e.hG, e.hP) : 0, H = T + cost, per = H > 0 ? Math.min(((e?.eff || 0) * T) / H, (XP_TABLE[TARGET] - xp) / H) : Infinity;
          if (!(per >= 0.6 * main.eff || H * (1 - per / main.eff) <= 0.5)) continue;
        }
        if (tries > 0) {
          const e = evalRow(r, r.xpPerHr * tries, true); if (!e) continue;
          const T = Math.max(e.hMain + e.hG, e.hP);
          xp += r.xpPerHr * tries + e.xG; t.detour += T; credit(r, tries); earn(r, tries);
          for (const p of own) ev.unlocks.push({ name: r.key.name, by: r.name, qty: 1, item: itemName(p), hours: T / own.length, use: e.use, risk: r.risk || null, key: true, id: p, keyItem: r.key.item, gh: (e.hG + e.hP) / own.length });
        }
        for (const p of rest) { if (along.has(p)) { ev.unlocks.push({ name: r.key.name, by: pick.r.name, qty: 1, item: itemName(p), hours: 0, use: [], risk: pick.risk || null, key: true, id: p, keyItem: r.key.item, along: true }); continue; }
          const g = gatherCost(p, one.get(p), true); if (!g) continue; xp += g.xp; t.detour += g.h + g.hp; ev.unlocks.push({ name: r.key.name, by: String(g.how || "").split(": ").slice(1).join(": ") || skill, qty: 1, item: itemName(p), hours: g.h + g.hp, use: [], risk: (g.parts || []).find((x) => x.risk)?.risk || null, key: true, id: p, keyItem: r.key.item }); }
        for (const g of equipOf(r)) done(g, "along", 0); // the key goes on your toolbelt: that's a guild task of its own
        if (!held) pool[r.key.item] = 1; // kept for the steps after this one
        else if (stock[r.key.item] > 0) ev.unlocks.push({ name: r.name + " without lockpicks", by: "your bank", qty: 1, item: r.key.name, hours: 0, use: [], key: true });
        keyed.add(r.id); extra.push(...BON.bonusesOf(r.key.bonuses));
        rebuild(); G = guildAt(L, { ...m, rows }, c2); lastGuild = G; lastRows = rows;
      }

      // 3. before 99: guild tasks that train this skill nearly as fast as the best action (or cost under 30 min)
      if (!atTarget && mode === "full" && !passive) {
        // judged on the whole task, materials included (the bank may cover an hour of it but not all of it);
        // XP past 99 is no help here, so a huge task waits until after 99
        const eff = (g, h) => { const r = rowOf(g); if (!r) return { e: 0, T: h }; if (!r.inputs?.length) return { e: r.xpPerHr, T: h }; const e = evalRow(r, r.xpPerHr * h, false); return e ? { e: e.eff, T: Math.max(e.hMain + e.hG, e.hP), picks: r.key && !keyed.has(r.id) ? e.hG : 0 } : { e: 0, T: h }; };
        const cands = open().filter((g) => g.row && g.hours > 0 && !(g.needsBuy || []).some((id) => !owned.has(id)) && !(careful && (rowOf(g)?.risk || g.risk)) && g.type !== "ActionGainItemValue" && !(g.item && (main.r.items || {})[g.item] > 0) && !(g.row === keyOf(main.r) || g.row === main.r.id))
          .map((g) => { const h = (1 - (progress.get(g.task) || 0)) * g.hours; const x = eff(g, h); return { g, h: x.T, picks: x.picks, e: Math.min(x.e, (XP_TABLE[TARGET] - xp) / x.T) }; })
          .filter((c) => !(c.picks > 1)) // hours of stealing lockpicks for a chest: that task waits until you have its key
          .sort((a, b) => b.e - a.e);
        for (const c of cands) {
          if (routeDone.has(c.g.task)) continue;
          if (levelOf(xp) > L) break; // re-rate the rest at the new level
          const loss = c.h * (1 - c.e / main.eff);
          if (c.e >= 0.6 * main.eff || loss <= 0.5) detour(c.g, "detour");
        }
      }

      // 4. main grind to the next level (skipped if the detours already got you there)
      if (!atTarget && levelOf(xp) === L) {
        if (tonic && (!tonic.first.size || openPotion(tonic.p))) { flushOpens(); if (levelOf(xp) === L) { main = tonic.e; drink(tonic.p); } }
        const dXP = Math.max(1e-6, XP_TABLE[L + 1] - xp);
        if (!passive) {
          // gathering that trains this same skill (smelting the bars) is part of the level: do only as much of the action
          // as is left after it (halving finds it: more of the action always means more of both)
          let q = dXP;
          if (main.xG > 0) for (let lo = 0, hi = dXP, i = 0; i < 30; i++) { q = (lo + hi) / 2; if (q + evalRow(main.r, q, false).xG < dXP) lo = q; else hi = q; }
          main = evalRow(main.r, q, true);
        } else if (skill === "Farming") main = grow(rows, dXP, true);
        if (!main) return stuckAt(L, stuckWhy(rows, L, passive && skill));
        if (waitsTooLong(main)) return stuckAt(L, waitWhy(main, L));
        const T = dXP / main.eff, k = T / Math.max(main.hMain + main.hG, main.hP || 0); seedHours += main.seedH || 0;
        t.main += main.hMain * k; t.gather += main.hG * k; t.wait += T - (main.hMain + main.hG) * k;
        xp += dXP; putOn(main.r);
        credit(main.r, main.hMain * k); earn(main.r, main.hMain * k);
        ev.main = { id: keyOf(main.r), name: main.r.name, xpPerHr: main.r.xpPerHr, eff: main.eff, hours: T, risk: main.r.risk || null, food: main.r.picked ? "trap:" + main.r.picked : main.r.food?.bonus ? main.r.food.name : null, gather: main.how, use: main.use || [], ...(on ? { potion: { id: on.p.id, name: on.p.name } } : {}) };
        undrink();
      }

      // 5. after 99: the rest of the guild, most points per hour first (passive skills run in the background).
      // Guild tasks can need every tier of a recipe, so first unlock what's left: make the items each tier asks for,
      // and buy the shop unlocks.
      if (atTarget && mode === "full" && !passive) {
        // is unlocking this action worth it? needed = some open guild task can't be done without it (or without an action it
        // leads to); saved = hours it takes off the tasks still open; cost = its purchases and the items to make first
        const hoursOf = (g) => g.hours * (1 - (progress.get(g.task) || 0));
        const makes = (q, x) => short(q.Type) === "ItemStatistic" && (x.items || {})[q.Data?.Item] > 0;
        const unlockWorth = (r, todo, seen = new Set()) => {
          seen.add(keyOf(r));
          const own2 = new Set(owned), bon = []; let cost = 0;
          for (const d of todo) {
            if (d.meetH != null) { cost += d.meetH; continue; }
            if (d.sp) { if (own2.has(d.sp.Id)) continue; own2.add(d.sp.Id); bon.push(...BON.bonusesOf(d.sp.Provides?.Bonuses)); cost += shopCost(d.sp, false)?.h || 0; continue; }
            const need = d.q.Data.Value - statVal(d.q.Data.Statistic, d.it) - madeBy(d.q.Data.Statistic, d.it); if (!(need > 1e-6)) continue;
            const h = need / (d.P.perHr * d.P.items[d.it]), e = evalRow(d.P, d.P.xpPerHr * h, false), T = e ? Math.max(e.hMain + e.hG, e.hP) : h;
            // making them also moves open tasks about that same action: that part isn't extra
            const alsoDone = Math.max(0, ...open().filter((g) => g.row === keyOf(d.P) || g.row === d.P.id).map((g) => Math.min(h, hoursOf(g))));
            cost += T * (1 - alsoDone / h);
          }
          const n0 = extra.length; extra.push(...bon);
          const b2 = bon.length ? buildAt(L) : { m, rows };
          extra.length = n0;
          const G2 = guildAt(L, { ...b2.m, rows: b2.rows.map((x) => (!x.unlocked && (keyOf(x) === keyOf(r) || unlockedNow(x, L, own2)) ? { ...x, unlocked: true } : x)) }, c2);
          const was = new Map(G.rows.map((g) => [g.task, g]));
          let needed = false, saved = 0;
          for (const g of G2.rows) {
            if (routeDone.has(g.task) || g.hours == null || g.type === "Level") continue;
            const b = was.get(g.task); if (!b) continue;
            if (b.hours == null) needed = true; else saved += Math.max(0, hoursOf(b) - hoursOf(g));
          }
          // an action it leads to (the next potency asks for items this one makes)
          for (const x of needed ? [] : rows) {
            if (x.unlocked || seen.has(keyOf(x)) || (x.level != null && x.level > L) || !(REQ.get(x.id) || []).some((q) => makes(q, r))) continue;
            const q = REQ.get(x.id).find((y) => makes(y, r));
            const w = unlockWorth(x, [{ q, P: r, it: q.Data.Item }], seen);
            if (w.needed) { needed = true; break; }
            saved += Math.max(0, w.saved - w.cost);
          }
          return { needed, saved, cost };
        };
        for (let pass = 0; pass < 10; pass++) {
          let any = false;
          for (const r of rows) {
            if (r.unlocked || (r.level != null && r.level > L)) continue;
            const req = REQ.get(r.id); if (!req) continue;
            const todo = []; let ok = true;
            for (const q of req) {
              const met = reqMet(q, L, owned); if (met) continue;
              const ty = short(q.Type);
              if (ty === "ShopPurchase") {
                const sp = O.ShopPurchase.find((x) => x.Id === short(q.Data.ShopPurchase));
                if (sp && !shopBlockers(sp, L).length) {
                  const chain = []; const add = (x, d = 0) => { if (owned.has(x.Id) || chain.includes(x) || d > 6) return; for (const rq of x.Requirements || []) if (short(rq.Type) === "ShopPurchase") { const pre = O.ShopPurchase.find((y) => y.Id === short(rq.Data.ShopPurchase)); if (pre) add(pre, d + 1); } chain.push(x); };
                  add(sp); for (const x of chain) todo.push({ sp: x }); continue;
                }
              }
              if (met === false && /^(AnyOf|ToolbeltItemEquipped)$/.test(ty)) { const h = meet(q, false, r.name, 0); if (h == null) { ok = false; break; } todo.push({ q, meetH: h }); continue; }
              if (met === null || ty !== "ItemStatistic") { ok = false; break; }
              const it = q.Data.Item, P = rows.filter((x) => x.unlocked && (x.items || {})[it] > 0 && x.perHr > 0).sort((a, b) => b.perHr * b.items[it] - a.perHr * a.items[it])[0];
              if (!P) { ok = false; break; }
              todo.push({ q, P, it });
            }
            if (!ok || !todo.length) continue;
            if (todo.some((d) => d.sp && !owned.has(d.sp.Id) && !shopCost(d.sp, false))) continue;
            const w = unlockWorth(r, todo);
            if (!w.needed && w.saved <= w.cost) { notWorth.set(keyOf(r), w); continue; }
            notWorth.delete(keyOf(r));
            for (const d of todo) {
              if (d.meetH != null) { if (reqMet(d.q, L, owned) !== true) { meet(d.q, true, r.name, 0); flushOpens(); any = any || reqMet(d.q, L, owned) === true; } continue; }
              if (d.sp) {
                if (owned.has(d.sp.Id)) continue;
                const c = shopCost(d.sp, true); if (!c) continue;
                owned.add(d.sp.Id); extra.push(...BON.bonusesOf(d.sp.Provides?.Bonuses)); pay(d.sp, c); t.upgrades += c.h; any = true;
                ev.buys.push({ id: d.sp.Id, name: d.sp.DisplayName, gp: c.gp, goldShort: c.goldShort, mats: c.mats, hours: c.h, gain: 0, saved: 0, unlocks: r.name });
                continue;
              }
              const need = d.q.Data.Value - statVal(d.q.Data.Statistic, d.it) - madeBy(d.q.Data.Statistic, d.it);
              if (need <= 1e-6) continue; // P2-A and P2-B ask for the same potions: made once
              const h = need / (d.P.perHr * d.P.items[d.it]), e = evalRow(d.P, d.P.xpPerHr * h, true);
              if (!e) { const x = missing(d.P); if (x.length) cantMake.set(r.name, d.P.name + " needs " + x.join(", ")); continue; }
              const T = Math.max(e.hMain + e.hG, e.hP);
              xp += d.P.xpPerHr * h + e.xG; t.detour += T; credit(d.P, h); earn(d.P, h); any = true;
              ev.unlocks.push({ name: r.name, by: d.P.name, qty: Math.ceil(need), item: itemName(d.it), hours: T, use: e.use });
            }
          }
          if (!any) break;
          rebuild(); G = guildAt(L, { ...m, rows }, c2); lastGuild = G; lastRows = rows;
        }
      }
      // 5b. purchases that make the tasks still open quicker (a better chance to cut a tree at once or to skip a step,
      // faster actions): the best saving first, with the earlier tiers it needs. A task that counts on a purchase
      // (needsBuy) can't start without it, so that one is bought whatever it saves
      // a rank reached just now ends this round first, so what it opens (a second slot, better rewards) comes after it in the list
      const ranked = atTarget && mode === "full" && !passive && ev.ranks.length > 0;
      if (atTarget && mode === "full" && !passive && !ranked && m.rerate) {
        // the time a task still takes, with what it uses up (keeping more herbs counts, not only brewing faster)
        const byKey = (rs) => new Map(rs.map((r) => [keyOf(r), r]));
        const hoursOf = (g, at) => { const h = g.hours * (1 - (progress.get(g.task) || 0)), r = g.row && at.get(g.row); if (!r?.inputs?.length || !(r.xpPerHr > 0) || !(h > 0)) return h; const e = evalRow(keyed.has(r.id) ? { ...r, inputs: noPick(r.inputs) } : r, r.xpPerHr * h, false); return e ? Math.max(e.hMain + e.hG, e.hP) : h; };
        const lacks = (g) => (g.needsBuy || []).some((id) => !owned.has(id));
        // What each one saved when last looked at: getting another only makes that less, so the best are looked at first, the rest
        // can wait, and one turned down stays out for this round (a set's other pieces are looked at again: setChanged)
        const no = new Map(), last = new Map();
        for (let k = 0; k < 12; k++) {
          let pick = null; const was = new Map(open().map((g) => [g.task, g])), at0 = byKey(rows), aside = new Set([...was.values()].filter((g) => otherWay(g)?.leave).map((g) => g.task)); // (left for later: nothing to save there)
          const h0 = new Map([...was.values()].map((g) => [g.task, aside.has(g.task) ? 0 : hoursOf(g, at0)])), hoursOpen = [...h0.values()].reduce((a, h) => a + h, 0);
          const lastOf = (sp) => last.get(sp.Id) ?? Infinity;
          for (const sp of [...shopFor, ...gearNow(L)].sort((a, b) => (lastOf(b) === lastOf(a) ? 0 : lastOf(b) - lastOf(a)))) {
            if (pick && (pick.needed ? last.has(sp.Id) : pick.net >= lastOf(sp))) continue;
            if (no.has(sp.Id) || owned.has(sp.Id) || shopBlockers(sp, L).length || !givesOf(sp).length) continue;
            const chain = tiersOf(sp); let cost = 0;
            for (const x of chain) { const c = shopCost(x, false); if (!c) { cost = null; break; } cost += x.gear ? c.net : c.h + markH(x); }
            if (cost == null || (sp.gear && cost > hoursOpen)) continue; const luck = sp.gear ? Math.max(MIN_GAIN, LUCK * (shopCost(sp, false)?.h || 0)) : 0;
            const own2 = new Set([...owned, ...chain.map((x) => x.Id)]), n0 = extra.length;
            extra.push(...chain.flatMap((x) => givesOf(x)));
            const b2 = buildAt(L);
            // the most it could save: every open task as much quicker as the action it helps most
            if (sp.gear) { let best = 1; for (const r of b2.rows) if (best < Infinity && at0.has(keyOf(r))) best = Math.max(best, mostChange(at0.get(keyOf(r)), r)); if (hoursOpen * (1 - 1 / best) <= cost + luck) { extra.length = n0; no.set(sp.Id, 1); continue; } }
            const G2 = guildAt(L, { ...b2.m, rows: b2.rows }, c2, own2); extra.length = n0;
            // tasks on one action finish together (5, 10, 20 of the same thing): only the longest of them saves time
            let needed = false; const by = {}, at2 = byKey(b2.rows);
            for (const g of G2.rows) { const b = was.get(g.task); if (!b || g.hours == null) continue; if (lacks(b) && !lacks({ needsBuy: (b.needsBuy || []).filter((id) => !own2.has(id)) })) needed = true; const key = b.row || b.what, s = aside.has(g.task) ? 0 : h0.get(g.task) - hoursOf(g, at2); if (!(Math.abs(by[key] || 0) >= Math.abs(s))) by[key] = s; }
            const saved = Object.values(by).reduce((a, x) => a + x, 0), net = saved - cost;
            last.set(sp.Id, needed ? Infinity : net); if (!needed && net <= luck) no.set(sp.Id, 1);
            if ((needed || net > luck) && (!pick || (needed && !pick.needed) || (needed === pick.needed && net > pick.net))) pick = { chain, net, needed, saved };
          }
          if (!pick) break;
          let ok = true;
          for (const x of pick.chain) {
            const c = shopCost(x, true); if (!c) { ok = false; break; }
            extra.push(...givesOf(x)); belt.takeOff(O, BON, x.Id, owned, pool); owned.add(x.Id); pay(x, c); t.upgrades += c.h;
            if (x.gear) credit(null, 0); setChanged(x, no); setChanged(x, last);
            ev.buys.push({ id: x.Id, name: x.DisplayName, ...((x.missing && !x.missing.length) || c.wear ? { wear: true } : {}), ...gearOut(x, c), gp: c.gp, goldShort: c.goldShort, mats: c.mats, hours: c.h, gain: 0, saved: Math.max(0, pick.saved), guild: true });
          }
          rebuild(); G = guildAt(L, { ...m, rows }, c2); lastGuild = G; lastRows = rows;
          if (!ok) break;
        }
        // still counting on something you can't buy yet
        for (const g of open()) if (lacks(g)) {
          const sp = O.ShopPurchase.find((x) => x.Id === g.needsBuy.find((id) => !owned.has(id))), miss = [...new Set((sp?.Costs?.Items || []).filter((i) => (pool[i.Item] || 0) < i.Quantity && !unit(i.Item)).map((i) => whyNoItem(i.Item)))], bl = sp ? shopBlockers(sp, L) : [];
          blocked.set(g.task, [g, "needs " + (sp?.DisplayName || "an upgrade") + " from the shop" + (bl.length || miss.length ? ", which needs " + [...bl, ...miss].join(", ") : "")]);
        }
      }
      // after 99: a task that brings the next guild rank ends this round. Its bonuses, and the second utility slot the Veteran
      // rank opens, count for what's left, so the shop, the gear and the order of the tasks are looked at again
      let again99 = ranked;
      const rankUp = () => ranksOf(G.sum, points()).some((id) => !ranks.has(id));
      if (atTarget && mode === "full" && !ranked) {
        if (passive) {
          for (const g of open()) { const h = (1 - (progress.get(g.task) || 0)) * g.hours; t.background += h; done(g, "background", h); }
        } else {
          const left = (g) => Math.max(1e-6, (1 - (progress.get(g.task) || 0)) * g.hours);
          const ways = open().filter((x) => x.row && !blocked.has(x.task)).map((g0) => ({ g0, g: otherWay(g0) })).sort((a, b) => b.g.points / left(b.g) - a.g.points / left(a.g));
          // the potion that finishes a task soonest, brewing included. One whose recipe asks for earlier potions first has to be worth
          // those too, over every task it helps
          // (its own crops can be grown ahead too, so they count as no time here)
          const hoursFor = (g) => { const r = rowOf(g), h = left(g); if (!r || !(r.xpPerHr > 0)) return null; const e = r.inputs?.length ? evalRow(r, r.xpPerHr * h, false) : null; return r.inputs?.length && !e ? null : { r, T: e ? Math.max(e.hMain + e.hG, opts.herbs ? e.hB : e.hP) - (r.potion ? brewSaves(e.how, r.potion.id) : 0) : h }; };
          // other tasks move along on the same action: a potion that sends this one elsewhere would leave them behind
          // without a potion: remembered while one choice is made (nothing is taken or done meanwhile)
          let base = new Map(), rowsOpen = null;
          const plainWay = (g0) => { if (!base.has(g0.task)) { const g = otherWay(g0); base.set(g0.task, { g, a: hoursFor(g) }); } return base.get(g0.task); };
          const sharedRow = (g0) => { const k = plainWay(g0).g.row; rowsOpen = rowsOpen || open().map((x) => [x.task, x.row]); return rowsOpen.some(([t, w]) => t !== g0.task && w === k) ? k : null; };
          const potWay = (g0, k) => { // with the potion on; k = the action to stay on
            const g = G.rows.find((x) => x.task === g0.task && x.hours != null); if (!g) return null;
            if (!k) return otherWay(g);
            if (g.row === k) return g;
            const r = rows.find((x) => keyOf(x) === k), v = r ? paceOf(g, r) : 0; return v > 0 ? { ...g, row: k, hours: g.hours / v, how: r.name } : null;
          };
          const saves = (p, g0) => { const { a } = plainWay(g0); if (!a) return 0; const k = sharedRow(g0); return wearing(p, () => { const g = potWay(g0, k); if (!g || g.leave) return 0; const b = hoursFor(g); return b?.r.potion ? a.T - b.T : 0; }); };
          const worth = new Map();
          const potionFor = (g0) => {
            let best = null; base = new Map(); rowsOpen = null;
            for (const p of g0.row && !g0.bait ? usable() : []) {
              const s = saves(p, g0); if (!(s > (best ? best.s : 0.04 * left(g0)))) continue;
              { // over all the tasks it helps it has to save an hour, and what its recipe asks for first
                if (!worth.has(p)) { const by = {}; for (const g of open()) if (g.row && !g.bait && !blocked.has(g.task)) by[g.row] = Math.max(by[g.row] || 0, saves(p, g)); const c = openCost(p); worth.set(p, c != null && Object.values(by).reduce((a, x) => a + x, 0) > Math.max(1, 1.2 * c)); }
                if (!worth.get(p)) continue;
              }
              best = { s, p };
            }
            if (best && brewFirst(best.p).size) { const ok = openPotion(best.p); flushOpens(); if (!ok) return null; }
            return best?.p || null;
          };
          // the ones left for later get a second look: by then the other tasks may have done most of them
          for (const { g0: g00, g: g1, again } of [...ways.filter((w) => !w.g.leave), ...ways.filter((w) => w.g.leave).map((w) => ({ ...w, again: true }))]) {
            const g0 = G.rows.find((x) => x.task === g00.task) || g00; // (at today's pace: a silver key may have turned up since)
            const g = again || !g1.leave ? otherWay(g0) : g1;
            if (again99) break;
            if (routeDone.has(g.task)) { again99 = rankUp(); continue; }
            const p = g.leave ? null : potionFor(g0);
            const k = p && sharedRow(g0);
            if (p ? wearing(p, () => detour(potWay(g0, k), "after")) : !g.leave && detour(g, "after")) { again99 = rankUp(); continue; }
            let miss = missing(rowOf(g));
            // the shop has it, but the whole task costs more Slayer Coins than the plan has left
            if (!miss.length) { const r = rowOf(g), n = r?.perHr > 0 ? r.actHr * left(g) : 0; miss = (r?.inputs || []).filter((i) => !i.food && unit(i.Item)?.cu > 0 && (n * i.Quantity - haveOf(i.Item)) * unit(i.Item).cu > (coins[SC] || 0)).map((i) => Math.ceil(n * i.Quantity - haveOf(i.Item)).toLocaleString("en-GB") + " " + itemName(i.Item) + ": more Slayer Coins than the plan earns (" + unit(i.Item).cu + " each)"); }
            blocked.set(g.task, [g, g.leave || (miss.length ? "needs " + miss.join(", ") : "materials you can't get yet")]);
          }
          // nodes in total, journal animals: the smallest first, and what one gains counts for the next
          if (again99) blocked.clear();
          for (const g of again99 ? [] : open().filter((x) => x.parts && !blocked.has(x.task)).sort((a, b) => a.hours - b.hours)) {
            const w = partsLeft(g.parts, known(g)); if (!w) continue;
            t.detour += w.hours; done(g, w.hours > 1e-9 ? "finish" : "along", w.hours);
            for (const x of w.rows) progress.set("+" + x.row, Math.max(progress.get("+" + x.row) || 0, x.amt));
          }
          for (const g of again99 ? [] : open()) { if (blocked.has(g.task)) continue; const h = left(g); t.detour += h; done(g, "finish", h); }
        }
      }
      flushOpens(); // skills the gathering needed open
      { const up = levelOf(xp); if (up > L) for (const g of G.rows) if (g.type === "Level" && ownLevel.test(g.what) && levelIn(g.what) <= up) sayMet(g); }
      checkRanks();
      clock = t.main + t.gather + t.wait + t.detour + t.upgrades;
      if (t99 == null && levelOf(xp) >= TARGET) t99 = clock;
      if (!at99 && levelOf(xp) >= TARGET) at99 = { done: [...routeDone.entries()].filter(([, d]) => d.how !== "earlier").map(([k]) => k), progress: Object.fromEntries(progress), trained: { ...trained }, acts: actsOut(), left: leftNow(), met: [...met], grew: grewNow() };
      levels.push({ ...ev, to: levelOf(xp), clock });
      // (a walk that only looked at shop prices so far goes on: whether it buys later decides which walk counts)
      if ((atTarget && !again99) || ((mode === "fast" || (stop99 && (bought || !eyed))) && levelOf(xp) >= TARGET)) break;
    }

    // merge levels into segments: a new segment when the action changes or something is bought / ranked up
    const segs = [];
    const addTook = (g, t) => { for (const [id, q] of Object.entries(t || {})) g.took[id] = (g.took[id] || 0) + q; };
    const addBuy = (g, L) => { for (const x of L || []) { const o = g.buy.find((y) => y.item === x.item); if (o) o.qty += x.qty; else g.buy.push({ ...x }); } };
    const addUse = (s, list) => { for (const u of list || []) { const k = u.id; const o = s.use[k] = s.use[k] || { id: u.id, item: u.item, need: 0, acts: 0, keep: u.keep || 0, bank: 0, gather: 0, how: u.how, from: u.from }; o.need += u.need; o.acts += u.acts || 0; o.bank += u.bank; o.gather += u.gather; if (!o.how && u.how) { o.how = u.how; o.from = u.from; } } };
    for (const lv of levels) {
      const s = segs[segs.length - 1];
      const same = s && lv.main && s.actionId === lv.main.id && !lv.buys.length && !lv.ranks.length && !lv.unlocks.length && !lv.opens.length && !lv.tasks.some((x) => x.mode !== "along");
      if (same) {
        if (lv.main.food && !s.foods.includes(lv.main.food)) s.foods.push(lv.main.food); // better sushi opens on the way
        if (lv.main.potion && !s.potions.some((x) => x.id === lv.main.potion.id)) s.potions.push(lv.main.potion);
        s.to = lv.to; s.hours += lv.main.hours; s.effMin = Math.min(s.effMin, lv.main.eff); s.effMax = Math.max(s.effMax, lv.main.eff);
        for (const g of lv.main.gather) { const k = g.item + "|" + g.how; s.gather[k] = s.gather[k] || { id: g.id, item: g.item, how: g.how, qty: 0, h: 0, plots: g.plots, risk: g.risk, gp: 0, xs: {}, took: {}, buy: [] }; addTook(s.gather[k], g.took); addBuy(s.gather[k], g.buy); s.gather[k].qty += g.qty; s.gather[k].h += g.h; if (g.ahead) s.gather[k].ahead = true; if (g.grow) s.gather[k].grow = (s.gather[k].grow || 0) + g.grow; s.gather[k].gp += g.gp || 0; for (const [a, v] of Object.entries(g.xs || {})) s.gather[k].xs[a] = (s.gather[k].xs[a] || 0) + v; }
        s.tasks.push(...lv.tasks.map((x) => ({ ...x, level: lv.level }))); s.clock = lv.clock; addUse(s, lv.main.use);
        continue;
      }
      const n = { from: lv.level, to: lv.to, actionId: lv.main?.id || null, action: lv.main?.name || null, risk: lv.main?.risk || null, foods: lv.main?.food ? [lv.main.food] : [], potions: lv.main?.potion ? [lv.main.potion] : [], xpPerHr: lv.main?.xpPerHr || 0,
        effMin: lv.main?.eff || 0, effMax: lv.main?.eff || 0, hours: lv.main?.hours || 0, gather: {}, opens: lv.opens, buys: lv.buys, ranks: lv.ranks, unlocks: lv.unlocks, clock: lv.clock, tasks: lv.tasks.map((x) => ({ ...x, level: lv.level })) };
      for (const g of lv.main?.gather || []) { const k = g.item + "|" + g.how; n.gather[k] = { id: g.id, item: g.item, how: g.how, qty: g.qty, h: g.h, plots: g.plots, risk: g.risk, gp: g.gp || 0, xs: { ...(g.xs || {}) }, took: { ...(g.took || {}) }, ...(g.potion ? { potion: true, grow: g.grow || 0 } : {}), ...(g.ahead ? { ahead: true } : {}), buy: (g.buy || []).map((x) => ({ ...x })) }; }
      n.use = {}; addUse(n, lv.main?.use);
      segs.push(n);
    }
    for (const s of segs) { s.use = Object.values(s.use || {}); s.gather = Object.values(s.gather).map((g) => ({ ...g, qty: Math.ceil(g.qty) })); s.detourHours = s.tasks.reduce((a, x) => a + (x.hours || 0), 0); s.buyHours = s.buys.reduce((a, b) => a + b.hours, 0); }

    // what the route can't do: tasks still not possible at 99
    const own = new RegExp("^Reach " + skill + " level");
    const lockWhy = (why) => { const k = [...cantMake.keys()].find((n) => why.startsWith("locked: " + n + " needs ")); return k ? why + " (" + cantMake.get(k) + ")" : why; };
    const outside = (lastGuild?.rows || []).filter((g) => !routeDone.has(g.task) && (g.hours == null || g.type === "Level"))
      .map((g) => ({ task: g.task, what: g.what, need: g.need, have: g.have, type: g.type, points: g.points, why: g.type === "Level" ? (own.test(g.what) ? "past level " + TARGET : "needs another skill's level") : lockWhy(g.why || "not possible yet") }))
      .concat([...blocked.values()].filter(([g]) => !routeDone.has(g.task)).map(([g, why]) => ({ task: g.task, what: g.what, need: g.need, have: g.have, type: g.type, points: g.points, why })));
    const finalPoints = (lastGuild?.sum?.earned || 0) + [...routeDone.values()].reduce((a, d) => a + d.points, 0);
    const R = rankList(skill), total = lastGuild?.sum?.total || 0;
    const finalRank = [...R].reverse().find((r) => finalPoints >= Math.ceil(r.PointPercentRequired * total - 1e-9));
    const startRank = [...R].reverse().find((r) => BON.ranks.has(r.Id));
    const hours = t.main + t.gather + t.wait + t.detour + t.upgrades;
    return {
      skill, level: levelOf(xp0), xp: xp0, xpEnd: xp, at99, met0, acts: actsOut(), target: TARGET, passive, seedHours: seedHours || undefined, hours, goldEarned, goldEnd: gold, hoursTo99: t99, endLevel: levelOf(xp), breakdown: t,
      segments: segs, grew: grewNow(), left: leftNow(), ...(passive ? { ate: Object.fromEntries(Object.entries(bank0).filter(([id, n]) => n > (pool[id] || 0) + 1e-6).map(([id, n]) => [id, n - (pool[id] || 0)])) } : {}), pace: passive ? levels.map((l) => [l.to, l.clock]) : undefined, startPoints: G0points(skill), finalPoints, totalPoints: total,
      startRank: startRank?.DisplayName || null, finalRank: finalRank?.DisplayName || null, maxRank: R[R.length - 1]?.DisplayName || null,
      outside, outsidePoints: outside.reduce((a, o) => a + o.points, 0),
      stillLocked: lastRows.filter((r) => !r.unlocked).map((r) => ({ name: r.name, level: r.level, needs: (REQ.get(r.id) || []).filter((q) => !reqMet(q, lastL, owned)).map((q) => { const D = q.Data || {}, ty = short(q.Type);
        const sp = ty === "ShopPurchase" ? O.ShopPurchase.find((x) => x.Id === short(D.ShopPurchase)) : null, bl = sp ? shopBlockers(sp, lastL) : [];
        const nw = notWorth.get(keyOf(r));
        if (nw && ty !== "Level") return "left locked: unlocking it takes about " + hoursTxt(nw.cost) + " and saves " + hoursTxt(nw.saved);
        return ty === "Level" ? short(D.Component?.Entity) + " " + D.Level : ty === "ShopPurchase" ? (sp?.DisplayName || nice(D.ShopPurchase)) + " from the shop" + (bl.length ? " (needs " + bl.join(", ") + ")" : "") : ty === "ItemStatistic" ? D.Value.toLocaleString("en-GB") + " " + itemName(D.Item) : ty === "ToolbeltItemEquipped" ? itemName(D.Item) + " on your toolbelt" : ty === "AstrologyMajorNodeUnlocked" ? starNodeText(D.MajorNode) : /^(AgilityCourse|AstrologyEvent)Statistic$/.test(ty) ? doText(q).replace(/^seeing /, "see ") : statReq(O, q, statVal, components)?.text || nice(ty); }) })),
      buys: segs.flatMap((s) => s.buys.map((b) => ({ ...b, level: s.from }))),
    };
  }
  const G0 = {};
  const G0points = (skill) => G0[skill] ?? null;
  if (opts.points0) Object.assign(G0, opts.points0);
  else if (!stop99) try { const g = guildModel(O, components, current, combat, skills, levelOf, XP_TABLE, { only, ignoreMats: true, BON, playtimeMs }); for (const s of g.summary || []) G0[s.skill] = s.earned; } catch (e) { /* shown per route */ }

  // Buying a material skips the training that gathering it gives, which can keep better materials locked: a route that
  // shops is walked once more without, and the better one is kept
  const bestRoute = (skill, mode) => {
    if (opts.collect) return route(skill, mode);
    if (opts.dress) { buying = false; try { return route(skill, mode); } finally { buying = true; } }
    if (!shopOk) { buying = false; try { return route(skill, mode); } finally { buying = true; } }
    const walk = (shop) => { buying = shop; bought = eyed = false; try { return route(skill, mode); } finally { buying = true; } };
    if (opts.walk === "noshop") return walk(false);
    // opts.noShop(): the second walk, when the caller has another thread making it meanwhile
    const r = walk(true); if (!bought) return r; // the walk without shopping would be the same one
    const r2 = (mode !== "fast" && opts.noShop && opts.noShop()) || walk(false);
    if (!stop99 || !r || r.error || !r2 || r2.error || r.hoursTo99 !== r2.hoursTo99) return better(r, r2, opts.to99First);
    // a tie at 99: what comes after decides, so both are walked to the end after all
    stop99 = false; try { return better(walk(true), walk(false), opts.to99First); } finally { stop99 = true; }
  };

  const out = {};
  for (const skill of Object.keys(B)) {
    if (only && skill !== only) continue;
    try { const r = bestRoute(skill); if (r && !r.error && !opts.noFast) { const f = route(skill, "fast"); r.fastHours = f?.hours ?? null; r.fastBuys = f?.buys?.length ?? 0; } if (r) out[skill] = r; }
    catch (e) { out[skill] = { skill, error: String(e && e.stack || e).slice(0, 400) }; }
  }
  return {
    routes: out, gold: gold0, bestGpHr,
    note: "Each route goes level by level from your save to " + TARGET + ". An upgrade is bought when it saves more time than it takes to afford. Materials come from your bank first, then from gathering (that time counts too). Guild tasks are done along the way when they can be, otherwise as a short detour.",
  };
}

// the biggest change (as a ratio) in any number of a row, the ones of its items and materials included
function mostChange(a, b) {
  let k = 1;
  for (const x in b) {
    const p = a?.[x], q = b[x]; if (p === q) continue;
    if (typeof q === "number") k = Math.max(k, p > 0 && q > 0 ? Math.max(p / q, q / p) : Math.abs((p || 0) - q) < 1e-12 ? 1 : Infinity);
    else if (q && typeof q === "object") k = Math.max(k, mostChange(p, q));
  }
  return k;
}
// the better of two walks of the same skill
function better(a, b, to99First) {
  if (!b || b.error) return a; if (!a || a.error) return b;
  if (to99First && a.hoursTo99 !== b.hoursTo99) return a.hoursTo99 < b.hoursTo99 ? a : b;
  return a.finalPoints !== b.finalPoints ? (a.finalPoints > b.finalPoints ? a : b) : a.hours <= b.hours ? a : b;
}

module.exports = { routePlan, builders, TARGET, droppedBy, shopItems };
