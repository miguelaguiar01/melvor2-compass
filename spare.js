// What you can sell: things in the bank that nothing ahead of you needs. master.js follows the bank through the whole plan
// (`low`: the least the plan ever leaves of an item), and this takes off what the plan doesn't count:
//  - quests (their hand-ins) and what the items you haven't found yet are made of;
//  - the shop upgrades still listed on the Upgrades page;
//  - one of every piece of gear, and all food, potions, bones, compost, bait, traps and things you can open;
//  - items the game itself says to keep (keepIt in models.js).
const { realPrice, keepIt } = require("./models");
const short = (id) => String(id || "").replace(/^MelvorBase:/, "");
const HOLD = ["Food", "Bury", "Compost", "FishingBait", "HuntingTrap", "Openable"], ONE = ["Equipment", "Weapon", "Toolbelt"];

// what making one of each item asks for, down to its raw materials: item -> how many
const MADE = new WeakMap();
function madeOf(O) {
  if (MADE.has(O)) return MADE.get(O);
  const m = new Map(), add = (id, items, per) => { if (id && items?.length) m.set(id, [...(m.get(id) || []), items.map((i) => ({ id: i.Item, n: i.Quantity / Math.max(1, per || 1) }))]); };
  for (const k of ["ArtisanRecipe", "CookingRecipe", "HerbloreRecipe"]) for (const r of O[k] || []) add(r.Product?.Item, r.Ingredients?.Items, r.Product?.Quantity);
  for (const u of O.ItemUpgrade || []) add(u.UpgradedItem, u.Costs?.Items, u.QuantityPerUpgrade);
  MADE.set(O, m); return m;
}
function spare({ O, low, bank, stock, quests = {}, missing = [], upgrades = [], flowers = [] }) {
  const need = {}, want = (id, n) => { need[id] = (need[id] || 0) + n; }, made = madeOf(O);
  const parts = (id, n, d, on) => { if (d > 5 || on.has(id)) return; for (const way of made.get(id) || []) for (const i of way) { want(i.id, i.n * n); parts(i.id, i.n * n, d + 1, new Set(on).add(id)); } };
  for (const id of missing) parts(id, 1, 0, new Set());
  for (const q of O.Quest || []) if (quests[q.Id] && quests[q.Id].state !== 3) for (const s of q.Steps || []) for (const t of s.TasksInOrder || []) for (const c of t.Costs?.Items || []) want(c.Item, c.Quantity);
  for (const u of upgrades) for (const x of u.mats || []) if (x.id) want(String(x.id).startsWith("MelvorBase:") ? x.id : "MelvorBase:" + x.id, x.qty || x.need || 0);
  const rows = [];
  for (const it of O.Item || []) {
    const id = "MelvorBase:" + it.Id, l = low?.[id], gp = realPrice(O, id); if (!l || !(gp > 0) || keepIt(O, id) || /Potion[PS][0-9][A-Z]$/.test(id) || /^MelvorBase:Blessed/.test(id) || flowers.includes(it.Id)) continue;
    const cap = Object.keys(it.Capabilities || {}).map(short); if (cap.some((c) => HOLD.includes(c)) || (it.BankTags || []).some((t) => short(t.BankTag) === "Ranching" && t.IsIngredient)) continue;
    // `l` = [what the plan started from, the least it leaves]: what it uses comes off the bank as it is now
    const n = Math.floor(Math.min(bank[id] || 0, l[1], (stock[id] || 0) - (l[0] - l[1])) - Math.ceil((need[id] || 0) - 1e-9) - (cap.some((c) => ONE.includes(c)) ? 1 : 0) + 1e-6);
    if (n > 0) rows.push({ id, name: n === 1 ? it.DisplayName?.Singular : it.DisplayName?.Plural || it.DisplayName?.Singular, qty: n, have: bank[id], gp, total: n * gp });
  }
  rows.sort((a, b) => b.total - a.total);
  return { rows, total: rows.reduce((a, r) => a + r.total, 0) };
}
module.exports = { spare };
