// What the game's 100% still asks for once every skill is 99 and the guilds are done: each item you never had, one kill of
// every enemy and a pet per skill (completion.js). It starts from what the plan leaves behind (master.js) and uses the route
// planner's own prices (routes.js `opts.collect`), so your bank, gold and shop count as they do in every other step.
const { short } = require("./models");
const { foundItems, killedFoes, petsOf, counted } = require("./completion");
const { firstN } = require("./gearskills");
// the same reasons said of an item an enemy drops
const FROM = { "hits too hard for the gear the plan ends with": "from enemies that hit too hard, even with the best gear you can make", "has a ward, which the app can't work out yet": "from enemies with a ward, which the app can't work out yet", "not in any place yet": "from enemies that aren't in the game yet" };
const GP = "MelvorBase:GoldPieces", full = (id) => (String(id).startsWith("MelvorBase:") ? id : "MelvorBase:" + id);

// hours until every one of a set of random drops turned up at least once, at these rates an hour
function untilAll(rates) {
  const L = rates.filter((r) => r > 0); if (!L.length) return 0; if (L.length === 1) return 1 / L[0];
  const low = Math.min(...L); let h = 0, t = 0, dt = 0.02 / Math.max(...L), was = 1;
  for (let i = 0; i < 4000 && was > 1e-5; i++) { t += dt; const miss = 1 - L.reduce((a, r) => a * (1 - Math.exp(-r * t)), 1); h += dt * (was + miss) / 2; was = miss; dt = Math.min(dt * 1.03, 0.05 / low); }
  return h;
}
// what the plan brings along before this phase. n: how many of an item it gets by its own count
function plannedItems({ O, end, produced, pool, acts, rowsBy, hunt, shopGot, setItems, missing }) {
  const have = new Set(), many = {}, sure = new Set();
  const add = (id, n, per) => { if (!(n > 0)) return; many[id] = (many[id] || 0) + n; if (per >= 0.99) sure.add(id); };
  for (const [id, n] of Object.entries(produced || {})) if (!id.includes("|")) add(id, n, 0);
  for (const [k, n] of Object.entries(acts || {})) { const r = rowsBy.get(k); for (const [id, q] of Object.entries(r?.items || {})) add(id, n * q, q); }
  for (const r of rowsBy.values()) for (const [id, q] of Object.entries(r.items || {})) if (q >= 0.99 && many[id] >= 0.999) sure.add(id);
  for (const id of missing) {
    if ((pool[id] || 0) >= 0.999) { have.add(id); continue; }
    if (sure.has(id) ? many[id] >= 0.999 : many[id] > 0 && Math.exp(-many[id]) < 0.1) have.add(id);
  }
  // drops of the enemies the plan fights
  const miss = {}; for (const [e, n] of Object.entries(hunt?.kills || {})) for (const [id, p] of Object.entries(hunt.dropP?.[e] || {})) miss[id] = (miss[id] ?? 1) * Math.pow(1 - Math.min(0.999999, p), n);
  for (const [id, p] of Object.entries(miss)) if (p < 0.1) have.add(id);
  for (const id of shopGot || []) { const g = /^gear:([A-Za-z0-9_]+)/.exec(id); if (g) have.add(full(g[1])); }
  for (const sp of setItems || []) if (shopGot?.has(sp.Id)) for (const p of sp.pieces || []) have.add(full(p.id));
  for (const sp of O.ShopPurchase || []) if (shopGot?.has(sp.Id)) for (const i of sp.Provides?.Items || []) have.add(i.Item);
  for (const id of hunt?.worn || []) have.add(full(id));
  return new Set([...have].filter((id) => missing.has(id)));
}

// K: the route planner's tools at the end of the plan (routes.js). Returns the steps in order, quickest first, and what's left out
function collect(K, { O, components, hunt, planned, quests, bestGpHr, coinHr, petXp, petHr }) {
  const items = new Map(counted(O.Item).map((x) => ["MelvorBase:" + x.Id, x])), had = foundItems(components), killed = killedFoes(components);
  const want = new Set([...items.keys()].filter((id) => !had.has(id) && !planned.has(id)));
  const upgrades = new Map(); for (const u of O.ItemUpgrade || []) { if (!upgrades.has(u.UpgradedItem)) upgrades.set(u.UpgradedItem, []); upgrades.get(u.UpgradedItem).push(u); }
  const sold = new Map(); for (const sp of O.ShopPurchase || []) for (const i of sp.Provides?.Items || []) { if (!sold.has(i.Item)) sold.set(i.Item, []); sold.get(i.Item).push(sp); }
  const inside = new Map(); for (const it of O.Item || []) { const T = it.Capabilities?.["MelvorBase:Openable"]?.DropTable; if (!T?.length) continue; const all = T.reduce((a, x) => a + (x.Weight || 1), 0); for (const x of T) { if (!inside.has(x.Item)) inside.set(x.Item, []); inside.get(x.Item).push({ id: "MelvorBase:" + it.Id, p: (x.Weight || 1) / all }); } }
  const rewards = new Map(); for (const q of O.Quest || []) for (const i of q.Rewards?.Items || []) rewards.set(i.Item, q);
  const rows = hunt?.rows || [], doneQ = new Set(quests || []), coll = new Set((O.HuntingAnimalSpecies || []).flatMap((x) => (x.ExtraProducts?.Items || x.ExtraProducts || []).map((i) => i.Item || i)).filter(Boolean));
  // permits an area asks for: its clears first (a dungeon's own time), then the price
  const permits = new Map(), dungeon = (id) => rows.find((r) => r.dungeon === short(id));
  const permitH = (id, depth = 0) => {
    if (K.owned.has(id) || hunt?.permits?.includes(id)) return 0; if (permits.has(id)) return permits.get(id); if (depth > 4) return Infinity;
    const sp = (O.ShopPurchase || []).find((x) => x.Id === id); let h = sp ? 0 : Infinity;
    for (const q of sp?.Requirements || []) { const ty = short(q.Type), D = q.Data || {};
      if (ty === "ShopPurchase") h += permitH(short(D.ShopPurchase), depth + 1);
      else if (ty === "DungeonStatistic") { const d = dungeon(D.Dungeon); h += d ? D.Value * d.h : Infinity; }
      else if (ty !== "SlayerMasterStatistic" && K.reqMet(q) !== true) h = Infinity; }
    for (const c of sp?.Costs?.Currencies || []) h += c.Currency === GP ? c.Quantity / (bestGpHr || 1e9) : coinHr > 0 ? c.Quantity / coinHr : Infinity;
    permits.set(id, h); return h;
  };
  const shut = (r) => { for (const p of r.permits || []) if (!(permitH(p) < Infinity)) return "needs the " + K.nice(p) + ", which the plan can't get to"; const q = (r.quests || []).find((x) => !doneQ.has(x)); if (q) return "opens with a quest that isn't in the game yet"; const c = (r.clears || []).find((x) => { const d = dungeon(x.dungeon); return !d || d === r; }); if (c) return `needs ${c.name} cleared first, which the plan can't do`; const w = (r.wears || []).find((x) => want.has(x) && !got.has(x)); if (w) return "needs the " + K.itemName(w); return null; };
  const got = new Set(), out = { make: new Map(), upgrade: [], buy: [], quest: [], open: [] }, hours = {};
  const land = (id) => { if (!want.has(id) || got.has(id)) return false; got.add(id); return true; };
  // whatever the making of something made on the way counts as found too (the bars for the helmet)
  const sweep = (before) => { for (const [k, n] of Object.entries(K.acts)) { const d = n - (before[k] || 0); if (!(d > 0.5)) continue; const r = K.rowOf(k); for (const [id, q] of Object.entries(r?.items || {})) if (q >= 0.99 && land(id)) via.set(id, k); } };
  const via = new Map();

  for (const [id, q] of rewards) if (want.has(id) && doneQ.has(q.Id)) { land(id); out.quest.push(id); }

  // ---- one sure way to get an item: made, bought, upgraded or opened. null = none
  const upCost = (u, take) => {
    if ((u.Requirements || []).some((q) => K.reqMet(q) !== true)) return null;
    let h = 0; const mats = []; for (const i of u.Costs?.Items || []) { const g = K.gather(i.Item, i.Quantity, take); if (!g) return null; h += g.h + g.hp; if (take) note("upgrade", g.parts); mats.push({ id: i.Item, qty: i.Quantity }); }
    let gp = 0; for (const c of u.Costs?.Currencies || []) { if (c.Currency === GP) gp += c.Quantity; else return null; }
    h += K.pay({ gp }, take); return { h, gp, mats };
  };
  const buyCost = (sp, take) => {
    if (sp.DisplayRequirements?.length || (sp.Requirements || []).some((q) => short(q.Type) !== "SlayerMasterStatistic" && !(short(q.Type) === "QuestComplete" && doneQ.has(short(q.Data?.Quest))) && !(short(q.Type) === "DungeonStatistic" && dungeon(q.Data?.Dungeon)) && K.reqMet(q) !== true)) return null;
    let h = 0, gp = 0, coins = 0; const mats = [];
    for (const q of sp.Requirements || []) if (short(q.Type) === "DungeonStatistic" && K.reqMet(q) !== true) h += q.Data.Value * dungeon(q.Data.Dungeon).h;
    for (const c of sp.Costs?.Currencies || []) { if (c.Currency === GP) gp += c.Quantity; else if (/SlayerCoins$/.test(c.Currency)) coins += c.Quantity; else return null; }
    for (const i of sp.Costs?.Items || []) { const g = K.gather(i.Item, i.Quantity, take); if (!g) return null; h += g.h + g.hp; if (take) note("buy", g.parts); mats.push({ id: i.Item, qty: i.Quantity }); }
    const p = K.pay({ gp, coins }, take); if (p == null) return null; return { h: h + p, gp, coins, mats };
  };
  const sure = (id) => {
    let best = null; const put = (w) => { if (w && w.h < Infinity && (!best || w.h < best.h)) best = w; };
    const m = K.makeOne(id, false); if (m) put({ kind: "make", h: m.h, skill: m.skill });
    const u = K.unit(id); if (u?.r && (u.r.items?.[id] || 0) >= 0.99 || (u && !u.r && u.skill !== "Combat")) { const g = K.gather(id, u.r ? firstN(u.r.dbl, 1) : 1, false); if (g) put({ kind: "take", h: g.h + g.hp, skill: u.skill, how: u.how }); }
    for (const x of upgrades.get(id) || []) { const c = upCost(x, false); if (c) put({ kind: "upgrade", h: c.h, u: x }); }
    for (const x of sold.get(id) || []) { const c = buyCost(x, false); if (c) put({ kind: "buy", h: c.h, sp: x }); }
    if (!best) { const w = K.fromLocked(id, false); if (w) put({ kind: "open", h: w.h, skill: w.sk }); }
    return best;
  };
  // the time that goes into materials, per way of getting them, so a step can say where to go
  const matsBy = new Map(), note = (key, parts) => { if (!matsBy.has(key)) matsBy.set(key, new Map()); const M = matsBy.get(key); for (const p of parts || []) if (p.id && p.how && p.h + (p.hp || 0) > 0) { const k = p.id + "|" + p.how, o = M.get(k) || { id: p.id, name: K.itemName(p.id), how: p.how, qty: 0, h: 0 }; if (p.risk) o.risk = p.risk; o.qty += p.qty; o.h += p.h + (p.hp || 0); M.set(k, o); } };
  const getsOf = (key) => { const L = [...(matsBy.get(key)?.values() || [])].filter((x) => x.h > 0.1).sort((a, b) => b.h - a.h); return L.length ? L.slice(0, 12).map((x) => ({ ...x, qty: Math.ceil(x.qty) })) : undefined; };
  const take = (id, w) => {
    const before = { ...K.acts }; let r = null, skill = w.skill;
    if (w.kind === "make") { r = K.makeOne(id, true); note("make:" + skill, r?.parts); } else if (w.kind === "take") { r = K.gather(id, 1, true); if (r) r = { h: r.h + r.hp, gp: (r.parts || []).reduce((a, p) => a + (p.gp || 0), 0) }; } else if (w.kind === "upgrade") r = upCost(w.u, true); else if (w.kind === "buy") r = buyCost(w.sp, true); else r = K.fromLocked(id, true);
    if (!r) return false;
    const qty = w.kind === "upgrade" ? w.u.QuantityPerUpgrade || 1 : w.kind === "buy" ? (w.sp.Provides.Items.find((i) => i.Item === id)?.Quantity || 1) : 1;
    K.pool[id] = (K.pool[id] || 0) + qty; land(id); hours[id] = r.h;
    if (w.kind === "upgrade") out.upgrade.push({ id, h: r.h, gp: r.gp, mats: r.mats });
    else if (w.kind === "buy") { for (const i of w.sp.Provides.Items) if (i.Item !== id) { land(i.Item); K.pool[i.Item] = (K.pool[i.Item] || 0) + i.Quantity; } out.buy.push({ id, h: r.h, gp: r.gp, coins: r.coins, mats: r.mats }); }
    else if (skill === "Shop") out.buy.push({ id, h: r.h, gp: r.gp || 0, mats: [] });
    else { if (!out.make.has(skill)) out.make.set(skill, []); out.make.get(skill).push({ id, h: r.h }); }
    sweep(before); return true;
  };
  const MAX_H = 1000; // one item that takes longer than this is left out, with its time
  const tooLong = new Map();
  // ---- drops: every place an item can come from, with how many an hour. Things from the same place come together
  const sources = (id) => {
    const o = [];
    for (const w of K.ways(id)) if (w.r && !(w.risk && K.careful) && w.h + w.hp > 0) o.push({ key: "a:" + w.skill + "|" + w.r.name, kind: "drop", skill: w.skill, row: w.r, risk: w.risk, rate: 1 / (w.h + w.hp) });
    for (const r of rows) if (r.p[id] > 0 && !shut(r)) o.push({ key: "f:" + (r.enemy || r.dungeon) + "|" + r.area, kind: r.dungeon ? "clear" : "fight", foe: r, rate: r.p[id] / r.h });
    for (const c of inside.get(id) || []) { const left = Math.floor(K.pool[c.id] || 0); if (left * c.p >= 2.3) { o.push({ key: "o:" + c.id, kind: "open", box: c.id, rate: 1e6 }); continue; } for (const w of K.ways(c.id)) if (w.r && !(w.risk && K.careful)) o.push({ key: "a:" + w.skill + "|" + w.r.name, kind: "drop", skill: w.skill, row: w.r, risk: w.risk, box: c.id, rate: c.p / (w.h + w.hp) }); for (const r of rows) if (r.p[c.id] > 0 && !shut(r)) o.push({ key: "f:" + (r.enemy || r.dungeon) + "|" + r.area, kind: r.dungeon ? "clear" : "fight", foe: r, box: c.id, rate: (c.p * r.p[c.id]) / r.h }); }
    const by = new Map(); for (const s of o) if (!by.has(s.key) || by.get(s.key).rate < s.rate) by.set(s.key, s); return [...by.values()];
  };
  const groups = new Map(); // key -> {src, items: Map(id -> rate), h}
  const dropRound = () => {
    const todo = [...want].filter((id) => !got.has(id)).map((id) => ({ id, S: sources(id) })).filter((x) => x.S.length).map((x) => ({ ...x, best: Math.max(...x.S.map((s) => s.rate)) })).sort((a, b) => a.best - b.best);
    let any = false;
    for (const x of todo) {
      if (1 / x.best > MAX_H) { tooLong.set(x.id, { h: 1 / x.best, s: x.S.find((s) => s.rate === x.best) }); continue; }
      let pick = null;
      for (const s of x.S) { const g = groups.get(s.key), h = g ? untilAll([...g.items.values(), s.rate]) - g.h : 1 / s.rate; if (!pick || h < pick.h) pick = { s, h }; }
      const s = pick.s, g = groups.get(s.key) || { src: s, items: new Map(), h: 0 }; g.items.set(x.id, s.rate); g.h = untilAll([...g.items.values()]); groups.set(s.key, g);
      land(x.id); K.pool[x.id] = (K.pool[x.id] || 0) + 1; any = true;
    }
    return any;
  };
  for (let round = 0; round < 5; round++) {
    let any = false;
    for (let pass = 0; pass < 12; pass++) {
      const list = []; for (const id of want) if (!got.has(id)) { const w = sure(id); if (!w) continue; if (w.h > MAX_H) { tooLong.set(id, { h: w.h, w }); continue; } const S = w.h > 0.5 ? sources(id) : []; if (S.some((s) => 1 / s.rate < w.h)) continue; list.push({ id, w }); }
      if (!list.length) break;
      let n = 0; for (const { id, w } of list.sort((a, b) => a.w.h - b.w.h)) if (got.has(id) || take(id, w)) n++;
      if (!n) break; any = true;
    }
    if (dropRound()) any = true;
    if (!any) break;
  }
  // ---- one kill of every enemy: the ones the drops (or a dungeon cleared for them) already bring are left out
  const alive = new Set(counted(O.Enemy).filter((e) => !killed.has("MelvorBase:" + e.Id) && !((hunt?.kills?.[e.Id] || 0) >= 0.999)).map((e) => e.Id)), foes0 = alive.size;
  for (const g of groups.values()) for (const e of g.src.foe?.foes || []) alive.delete(e);
  const kills = [], opened = [];
  for (const e of [...alive]) {
    if (!alive.has(e)) continue;
    const L = rows.filter((r) => r.foes.includes(e) && !shut(r)); if (!L.length) continue;
    const r = L.sort((a, b) => a.h / a.foes.filter((x) => alive.has(x)).length - b.h / b.foes.filter((x) => alive.has(x)).length)[0];
    kills.push({ r, names: r.foes.filter((x) => alive.has(x)) }); for (const x of r.foes) alive.delete(x);
  }
  const used = new Set([...[...groups.values()].flatMap((g) => g.src.foe?.permits || []), ...kills.flatMap((k) => k.r.permits || [])]);
  const before = (p) => ((O.ShopPurchase || []).find((x) => x.Id === p)?.Requirements || []).filter((q) => short(q.Type) === "ShopPurchase").map((q) => short(q.Data.ShopPurchase));
  for (const p of used) for (const q of before(p)) used.add(q); // the permits a permit asks for
  for (const p of [...used].sort((a, b) => permitH(b) - permitH(a))) if (permitH(p) > 0) { const sp = (O.ShopPurchase || []).find((x) => x.Id === p), q = sp?.Requirements || [], c = sp?.Costs?.Currencies || []; opened.push({ name: K.nice(p), h: permitH(p) - before(p).reduce((a, x) => a + permitH(x), 0), gp: c.filter((x) => x.Currency === GP).reduce((a, x) => a + x.Quantity, 0), coins: c.filter((x) => x.Currency !== GP).reduce((a, x) => a + x.Quantity, 0), clears: q.filter((x) => short(x.Type) === "DungeonStatistic").map((x) => ({ name: dungeon(x.Data.Dungeon)?.name || K.nice(short(x.Data.Dungeon)), n: x.Data.Value })), tasks: q.filter((x) => short(x.Type) === "SlayerMasterStatistic").map((x) => ({ name: K.nice(short(x.Data.Master || x.Data.SlayerMaster || "")), n: x.Data.Value })) }); }
  // kills a place asks for before it opens
  const paid = new Set(), once = (k, h) => (paid.has(k) ? 0 : (paid.add(k), h));
  const firsts = (r) => (r.clears || []).reduce((a, c) => a + once("d:" + c.dungeon, c.n * (dungeon(c.dungeon)?.h || 0)), 0) + (r.first || []).reduce((a, q) => { const x = rows.find((y) => y.enemy === q.enemy); return a + once(q.enemy + "|" + q.n, x && !((hunt.kills?.[q.enemy] || 0) >= q.n) ? q.n * x.h : 0); }, 0);

  const steps = [], sum = (L) => L.reduce((a, x) => a + x.h, 0), small = (L) => L.map((x) => ({ id: x.id || x, name: K.itemName(x.id || x), ...(x.h >= 1 ? { h: x.h } : {}) }));
  if (out.quest.length) steps.push({ kind: "quest", title: "Finish the quests", hours: 0, items: small(out.quest) });
  if (out.buy.length) steps.push({ kind: "buy", title: `Buy ${out.buy.length} item${out.buy.length > 1 ? "s" : ""} in the shop`, hours: sum(out.buy), gp: out.buy.reduce((a, x) => a + x.gp, 0), coins: out.buy.reduce((a, x) => a + (x.coins || 0), 0), mats: total(out.buy), gets: getsOf("buy"), items: small(out.buy.sort((a, b) => a.h - b.h)) });
  if (out.upgrade.length) steps.push({ kind: "upgrade", title: `Upgrade ${out.upgrade.length} item${out.upgrade.length > 1 ? "s" : ""} in your bank`, hours: sum(out.upgrade), gp: out.upgrade.reduce((a, x) => a + x.gp, 0), mats: total(out.upgrade), gets: getsOf("upgrade"), items: small(out.upgrade.sort((a, b) => a.h - b.h)) });
  for (const [skill, L] of [...out.make].sort((a, b) => sum(a[1]) - sum(b[1]))) steps.push({ kind: "make", skill, hours: sum(L), gets: getsOf("make:" + skill), items: small([...L.sort((a, b) => a.h - b.h), ...[...via].filter(([, k]) => k.split("|")[0] === skill).map(([id]) => ({ id, h: 0 }))]) });
  for (const [id, k] of via) { const sk = k.split("|")[0]; if (!out.make.has(sk)) { const s = steps.find((x) => x.kind === "make" && x.skill === sk) || (steps.push({ kind: "make", skill: sk, hours: 0, items: [] }), steps[steps.length - 1]); s.items.push(...small([id])); } }
  const dropsIn = (g) => [...g.items].sort((a, b) => b[1] - a[1]).map(([id, rate]) => ({ id, name: K.itemName(id), h: 1 / rate })), rank = (s) => (s.kind === "drop" || s.kind === "fight" || s.kind === "clear" ? 1 : 0);
  for (const g of [...groups.values()].sort((a, b) => a.h - b.h)) {
    const s = g.src, r = s.foe; if (s.kind === "open") { steps.push({ kind: "open", box: s.box, boxName: K.itemName(s.box), hours: 0, items: small([...g.items.keys()]) }); continue; }
    if (!r) steps.push({ kind: "drop", skill: s.skill, action: s.row.name, actionId: s.row.id, food: s.row.food?.name, risk: s.risk || undefined, hours: g.h, items: dropsIn(g) });
  }
  // every fight in one place is one step: where to go, then each enemy with how many and what for
  const fights = new Map(), at = (r) => { if (!fights.has(r.area)) { const o = { kind: r.dungeon ? "clear" : "fight", area: r.area, dungeon: r.dungeon, dark: r.dark, hours: 0, items: [], foes: [] }; fights.set(r.area, o); } return fights.get(r.area); };
  const join = (r, h, n, L, extra) => { const o = at(r); o.hours += h; o.items.push(...L); for (const k of ["quests", "levels", "first"]) if (r[k]) o[k] = [...(o[k] || []), ...r[k].filter((x) => !(o[k] || []).some((y) => JSON.stringify(y) === JSON.stringify(x)))]; o.foes.push({ enemy: r.enemy, name: r.name, n, hours: h, style: r.style, stance: r.stance, weapon: r.weapon, ...(r.lamp ? { lamp: { ...r.lamp, n: Math.ceil(r.lamp.n * n) } } : {}), items: L, ...extra }); };
  for (const g of groups.values()) { const r = g.src.foe; if (r) join(r, g.h + firsts(r), Math.max(1, Math.round(g.h / r.h)), dropsIn(g)); }
  for (const k of kills) join(k.r, k.r.h + firsts(k.r), 1, [], k.r.dungeon ? { names: k.names.map(K.enemyName) } : {});
  for (const o of fights.values()) o.foes.sort((a, b) => a.hours - b.hours);
  steps.push(...fights.values()); steps.sort((a, b) => rank(a) - rank(b) || (rank(a) === 1 ? a.hours - b.hours : 0));
  for (const p of opened) steps.unshift({ kind: "permit", title: "Get the " + p.name, hours: p.h, gp: p.gp, coins: p.coins, clears: p.clears, tasks: p.tasks, items: [] });
  // pets: chance per XP, so the hours are averages, less what the plan's own XP is likely to bring already
  const petRows = petsOf(O, components).filter((p) => !p.found).map((p) => { const T = (O.Pet || []).find((x) => "MelvorBase:" + x.Id === p.id), F = T?.Trigger?.Data?.ScaleFactor, hr = petHr?.[p.skill] || 0; const left = F > 0 ? F * Math.exp(-(petXp?.[p.skill] || 0) / F) : null; return { id: p.id, name: T?.DisplayName || K.nice(p.id), skill: p.skill, chance: F > 0 ? 1 - Math.exp(-(petXp?.[p.skill] || 0) / F) : 0, h: left != null && hr > 0 ? left / hr : null }; }).sort((a, b) => (a.h ?? 1e9) - (b.h ?? 1e9));
  // ---- what can't be planned, with the reason
  const why = new Map(), no = (t, id) => { if (!why.has(t)) why.set(t, []); why.get(t).push(id); };
  for (const id of want) if (!got.has(id)) {
    const T = tooLong.get(id), foe = Object.entries(hunt?.dropAll || {}).filter(([, L]) => L.includes(id)).map(([e]) => hunt.why?.[e] || (rows.filter((r) => "d:" + r.dungeon === e || r.enemy === e).map(shut).find(Boolean))).find(Boolean);
    if (T) no(`takes over ${MAX_H.toLocaleString("en-GB")} hours`, id);
    else if (rewards.has(id)) no("a reward of a quest that isn't in the game yet", id);
    else if (foe) no(FROM[foe] || (foe.startsWith("needs ") ? "from places that need " + foe.slice(6).replace(/^the /, "the ") : "from an enemy that " + foe), id);
    else if (coll.has(id)) no("a find from rare animals, which is pure luck", id);
    else if ((upgrades.get(id) || []).length) no("made by upgrading one of the items above", id);
    else if ((sold.get(id) || []).length) no("the shop doesn't sell it yet", id);
    else { const x = K.whyNo(id); no(/no way to make it/.test(x) && !K.hasRow(id) ? "no way to get it in the game's data yet" : "needs a material the plan can't get", id); }
  }
  const foeWhy = new Map(); for (const e of alive) { const r = rows.find((x) => x.foes.includes(e)), t0 = hunt?.why?.[e] || (r && shut(r)) || "can't be planned yet", t = { "not in any place yet": "not in the game yet", "hits too hard for the gear the plan ends with": "hits too hard, even with the best gear you can make" }[t0] || t0; if (!foeWhy.has(t)) foeWhy.set(t, []); foeWhy.get(t).push({ id: e, name: K.enemyName(e) }); }
  const hrs = steps.reduce((a, s) => a + (s.hours || 0), 0), petH = petRows.reduce((a, p) => a + (p.h || 0), 0);
  return { steps, pets: petRows, hours: hrs, petHours: petH, items: { left: want.size + planned.size, planned: planned.size, here: got.size }, foes: { left: foes0, here: foes0 - alive.size },
    out: [...why].map(([w, L]) => ({ why: w, items: small(L) })).sort((a, b) => b.items.length - a.items.length), foesOut: [...foeWhy].map(([w, L]) => ({ why: w, foes: L })).sort((a, b) => b.foes.length - a.foes.length) };
}
function total(L) { const m = {}; for (const x of L) for (const i of x.mats || []) m[i.id] = (m[i.id] || 0) + i.qty; return Object.entries(m).map(([id, qty]) => ({ id, qty })); }
module.exports = { collect, plannedItems, untilAll };
