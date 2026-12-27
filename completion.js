// The game's own 100% (IL CompletionComponent.ComputTotalProgressPercent): the plain average of six shares. Skill levels
// (of 99 each), items found, Mastery Guild points, pets, enemies killed and quests claimed. Things marked
// IgnoreCompletion don't count.
const { petFound } = require("./mechanics");
const { stats } = require("./models");
const CAP = 99;
const full = (id) => (String(id).startsWith("MelvorBase:") ? id : "MelvorBase:" + id);
const counted = (list) => (list || []).filter((x) => !x.IgnoreCompletion);
// one of the game's "how many times" lists, over every component that keeps it: id -> count
function statOf(components, name) {
  const out = {};
  for (const c of Object.values(components)) { const s = c && typeof c === "object" && c.Statistics ? stats(c)["MelvorBase:" + name] : null; if (s && typeof s === "object") for (const [k, v] of Object.entries(s)) if (v > 0) out[k] = (out[k] || 0) + v; }
  return out;
}
const foundItems = (components) => new Set(Object.keys(statOf(components, "BankItemFound")).map(full));
const killedFoes = (components) => new Set(Object.keys(statOf(components, "CombatEnemyKilled")).map(full));
// one pet per skill in the save: [{id, skill, found}]
function petsOf(O, components) {
  const out = [];
  for (const [id, c] of Object.entries(components)) for (const [p, v] of Object.entries((c && typeof c === "object" && c.Pets) || {})) if (p.startsWith("MelvorBase:")) out.push({ id: p, skill: id.replace(/^MelvorBase:/, ""), found: petFound(v) });
  return out;
}
function completion({ O, components, levelOf, guild, quests }) {
  const skills = Object.entries(components).filter(([, v]) => v && typeof v.Experience === "number").map(([k, v]) => ({ name: k.replace(/^MelvorBase:/, ""), level: Math.min(CAP, levelOf(v.Experience)) }));
  const found = foundItems(components), killed = killedFoes(components), pets = petsOf(O, components), live = Object.entries(quests || {}).filter(([id]) => { const q = (O.Quest || []).find((x) => x.Id === id); return q && !q.IgnoreCompletion; });
  const items = counted(O.Item), foes = counted(O.Enemy), G = (guild || []).reduce((a, g) => [a[0] + (g.earned || 0), a[1] + (g.total || 0)], [0, 0]);
  const left = { items: items.filter((x) => !found.has("MelvorBase:" + x.Id)).map((x) => "MelvorBase:" + x.Id), enemies: foes.filter((x) => !killed.has("MelvorBase:" + x.Id)).map((x) => x.Id), pets: pets.filter((p) => !p.found), quests: live.filter(([, q]) => q.state !== 3).map(([id]) => id), skills: skills.filter((s) => s.level < CAP).map((s) => s.name) };
  const part = (key, have, need) => ({ key, have, need, share: need > 0 ? have / need : 0 });
  const parts = [part("skills", skills.reduce((a, s) => a + s.level, 0), skills.length * CAP), part("guild", G[0], G[1]), part("items", items.length - left.items.length, items.length),
    part("enemies", foes.length - left.enemies.length, foes.length), part("quests", live.length - left.quests.length, live.length), part("pets", pets.length - left.pets.length, pets.length)];
  return { share: parts.reduce((a, p) => a + p.share, 0) / parts.length, parts, left };
}
module.exports = { completion, foundItems, killedFoes, petsOf, counted, statOf };
