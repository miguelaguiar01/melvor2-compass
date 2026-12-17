// Read-only decoder for Melvor Idle 2 saves (.sav files or the in-game "save string").
// Never writes to the game's files.
const fs = require("fs");
const zlib = require("zlib");

// The game writes a Brotli stream without its final end marker, so decode in streaming mode
// and keep everything produced before the "unexpected end of file" error.
function brotliLenient(buf) {
  return new Promise((resolve, reject) => {
    // a real save unpacks to ~2 MB: stop at 256 MB so a broken or hostile file can't fill the memory
    const d = zlib.createBrotliDecompress({ maxOutputLength: 256 << 20 });
    const chunks = [];
    d.on("data", (c) => chunks.push(c));
    d.on("error", (e) => (chunks.length ? resolve(Buffer.concat(chunks)) : reject(e)));
    d.on("end", () => resolve(Buffer.concat(chunks)));
    d.end(buf);
  });
}

async function loadRaw(path) {
  let buf = fs.readFileSync(path);
  if (/^[A-Za-z0-9+/=\s]+$/.test(buf.subarray(0, 200).toString("latin1"))) {
    buf = Buffer.from(buf.toString("latin1").trim(), "base64"); // exported save string
  }
  return brotliLenient(buf);
}

class Reader {
  constructor(b, p = 0, end = b.length) { this.b = b; this.p = p; this.end = end; }
  i32() { const v = this.b.readInt32LE(this.p); this.p += 4; return v; }
  v7() { let r = 0, s = 0, x; do { x = this.b[this.p++]; r |= (x & 127) << s; s += 7; } while (x & 128 && s < 35); return r >>> 0; }
  str() { const l = this.v7(); if (this.p + l > this.end) throw new Error("str overflow"); const s = this.b.toString("utf8", this.p, this.p + l); this.p += l; return s; }
}

const KEY_RE = /^[A-Za-z_][A-Za-z0-9_:.\- ]*$/;

// A record is: int32 fieldCount, then fieldCount x (string key, int32 size, payload).
function tryRecord(b, start, end, depth) {
  if (end - start < 4) return null;
  const r = new Reader(b, start, end);
  const n = r.i32();
  if (n < 0 || n > 100000 || (n === 0 && end - start !== 4)) return null;
  const out = {};
  try {
    for (let i = 0; i < n; i++) {
      const key = r.str();
      if (!key || key.length > 200 || !KEY_RE.test(key) || key === "__proto__") return null;
      const size = r.i32();
      if (size < 0 || r.p + size > end) return null;
      out[key] = decodeValue(b, r.p, r.p + size, depth + 1);
      r.p += size;
    }
  } catch { return null; }
  if (r.p === end) return out;
  // some records carry a short trailer (e.g. a version byte)
  if (n > 0 && end - r.p <= 4) { out._trailer = b.subarray(r.p, end).toString("hex"); return out; }
  return null;
}

// Item/currency statistics: int32 count, then count x (float64 value, string id).
function tryValueIdMap(b, start, end) {
  if (end - start < 13) return null;
  const r = new Reader(b, start, end);
  const n = r.i32();
  if (n <= 0 || n > 100000) return null;
  const out = {};
  try {
    for (let i = 0; i < n; i++) {
      if (r.p + 8 > end) return null;
      const v = b.readDoubleLE(r.p); r.p += 8;
      const id = r.str();
      if (!/^[A-Z][A-Za-z]*:[A-Za-z0-9_]+$/.test(id)) return null;
      out[id] = v;
    }
  } catch { return null; }
  return r.p === end ? out : null;
}

// Header strings: save name, current skill + icon, current action + icon.
function headerInfo(b, end) {
  const strs = [];
  for (let p = 0; p < end; p++) {
    const l = b[p];
    if (l >= 2 && l < 128 && p + 1 + l <= end) {
      const s = b.toString("latin1", p + 1, p + 1 + l);
      if (/^[\x20-\x7e]+$/.test(s)) { strs.push(s); p += l; }
    }
  }
  const i = strs.findIndex((s) => s.startsWith("res://"));
  return i > 0 ? { skill: strs[i - 1], action: strs[i + 1] && !strs[i + 1].startsWith("res://") ? strs[i + 1] : null } : {};
}

// Several records written back to back (e.g. Statistics = value stats + item stats + currency stats).
function recordLength(b, start, end) {
  const r = new Reader(b, start, end);
  const n = r.i32();
  if (n < 0 || n > 100000) return -1;
  for (let i = 0; i < n; i++) {
    const key = r.str();
    if (!key || !KEY_RE.test(key)) return -1;
    const size = r.i32();
    if (size < 0 || r.p + size > end) return -1;
    r.p += size;
  }
  return r.p - start;
}

function tryRecordSeq(b, start, end, depth) {
  const parts = [];
  let p = start;
  try {
    while (p < end) {
      const len = recordLength(b, p, end);
      if (len <= 0) return null;
      const rec = tryRecord(b, p, p + len, depth);
      if (!rec) return null;
      parts.push(rec);
      p += len;
    }
  } catch { return null; }
  return parts.length > 1 ? parts : null;
}

// Lists of "MelvorBase:Id" entries followed by small fixed-size values (bank, mastery, tasks...).
function tryIdList(b, start, end) {
  const r = new Reader(b, start, end);
  if (end - start < 4) return null;
  const n = r.i32();
  if (n <= 0 || n > 100000) return null;
  const out = [];
  try {
    for (let i = 0; i < n; i++) {
      const id = r.str();
      if (!/^[A-Za-z]+:[A-Za-z0-9_]+$/.test(id)) return null;
      // value runs until the next id string or the end
      let q = r.p;
      const next = i + 1 < n ? findNextId(b, q, end) : end;
      if (next < 0) return null;
      out.push({ id, raw: b.subarray(q, next) });
      r.p = next;
    }
  } catch { return null; }
  return r.p === end ? out.map(({ id, raw }) => ({ id, ...rawNums(raw) })) : null;
}

function findNextId(b, from, end) {
  for (let q = from; q < Math.min(end, from + 64); q++) {
    const l = b[q];
    if (l >= 6 && l < 100 && q + 1 + l <= end) {
      const s = b.toString("latin1", q + 1, q + 1 + l);
      if (/^[A-Z][A-Za-z]+:[A-Za-z0-9_]+$/.test(s)) return q;
    }
  }
  return -1;
}

function rawNums(raw) {
  const o = { hex: raw.toString("hex") };
  if (raw.length >= 4) o.i32 = raw.readInt32LE(0);
  if (raw.length >= 8) o.f64 = raw.readDoubleLE(0);
  return o;
}

// Each byte range is decoded once per save (`seen`): a record that fails on its last bytes is retried as a list of
// records, and without this every level of nesting doubled the work (a crafted save of a few hundred bytes could hang
// the app). Past 64 levels a value stays raw: real saves nest under 10.
let seen = new Map();
function decodeValue(b, start, end, depth) {
  const k = start * 4294967296 + end;
  if (seen.has(k)) return seen.get(k);
  const v = depth > 64 ? { _raw: b.subarray(start, end).toString("hex") } : decodeValue1(b, start, end, depth);
  seen.set(k, v);
  return v;
}
function decodeValue1(b, start, end, depth) {
  const len = end - start;
  const rec = len >= 4 ? tryRecord(b, start, end, depth) : null;
  if (rec) return rec;
  if (len === 1) return b[start];
  if (len === 4) return b.readInt32LE(start);
  if (len === 8) { const d = b.readDoubleLE(start); return Number.isFinite(d) && Math.abs(d) < 1e15 && (d === 0 || Math.abs(d) > 1e-6) ? d : Number(b.readBigInt64LE(start)); }
  // length-prefixed string?
  try { const r = new Reader(b, start, end); const s = r.str(); if (r.p === end && /^[\x20-\x7e]*$/.test(s)) return s; } catch {}
  const vm = tryValueIdMap(b, start, end);
  if (vm) return vm;
  const seq = tryRecordSeq(b, start, end, depth);
  if (seq) return { _seq: seq };
  const ids = tryIdList(b, start, end);
  if (ids) return ids;
  return { _raw: b.subarray(start, end).toString("hex") };
}

// Equipment and toolbelts: the worn slots, then every loadout you've switched away from (EquipmentComponent.WriteTo).
// The worn ones are returned like a save without loadouts; the others go to `_stored`: {loadout: {slot: …}}.
function wornFirst(comp) {
  for (const key of ["Equipment", "Toolbelt"]) {
    const s = comp?.[key]?._seq; if (!s || s.length !== 2) continue;
    comp[key] = { ...s[0], _stored: s[1] };
  }
  return comp;
}

// who the save is: the character's name and the save slot's name, right after the format version and the save's
// guid (int32, 16 bytes, then two 7-bit-length strings). The name is also the quests' Player name.
function whoOf(b) {
  const ok = (x) => typeof x === "string" && x.length >= 1 && x.length <= 40 && !/[\u0000-\u001f]/.test(x);
  try { const r = new Reader(b, 20, Math.min(b.length, 400)); const name = r.str(), slot = r.str(); return { name: ok(name) ? name : null, slot: ok(slot) ? slot : null }; }
  catch { return { name: null, slot: null }; }
}

async function parseSave(path) {
  const b = await loadRaw(path);
  const start = b.indexOf(Buffer.from("MelvorBase:")) - 1 - 4;
  if (start < 0) throw new Error("not a Melvor Idle 2 save (no components found)");
  const r = new Reader(b, start);
  const count = r.i32();
  if (count <= 0 || count > 10000) throw new Error("save looks damaged (" + count + " components)");
  const comps = {};
  seen = new Map();
  for (let i = 0; i < count; i++) {
    const name = r.str();
    const size = r.i32();
    // a save read while the game was writing it ends early: say so (the caller retries) instead of returning it with
    // its last parts missing, which would quietly drop skills from the plan
    if (size < 0 || r.p + size > b.length) throw new Error("save was cut short at " + name + " (the game was still writing it)");
    comps[name] = wornFirst(decodeValue(b, r.p, r.p + size, 0));
    r.p += size;
  }
  seen = new Map();
  return { header: headerInfo(b, start), who: whoOf(b), version: b.readInt32LE(0), components: comps }; // version: the save format (this decoder knows 33 and 34)
}

module.exports = { parseSave, loadRaw, wornFirst };

if (require.main === module) {
  const [, , inPath, outPath] = process.argv;
  parseSave(inPath).then((s) => {
    const json = JSON.stringify(s, (k, v) => (typeof v === "bigint" ? v.toString() : v), 1);
    if (outPath) fs.writeFileSync(outPath, json); else process.stdout.write(json);
  });
}
