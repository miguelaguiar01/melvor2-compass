// Minimal .NET metadata reader + IL dumper (read-only). usage: node tools/il-dump.js <dll> <TypeName> [MethodName]
const fs = require("fs");
const [, , file, typeName, methName] = process.argv;
const b = fs.readFileSync(file);
const pe = b.readUInt32LE(0x3c);
const nsec = b.readUInt16LE(pe + 6), optSize = b.readUInt16LE(pe + 20);
const opt = pe + 24, magic = b.readUInt16LE(opt);
const ddir = opt + (magic === 0x20b ? 112 : 96);
const secs = [];
for (let i = 0; i < nsec; i++) { const o = opt + optSize + i * 40; secs.push({ va: b.readUInt32LE(o + 12), vs: b.readUInt32LE(o + 8), raw: b.readUInt32LE(o + 20) }); }
const rva = (r) => { for (const s of secs) if (r >= s.va && r < s.va + Math.max(s.vs, 1)) return r - s.va + s.raw; throw new Error("rva " + r); };
const cli = rva(b.readUInt32LE(ddir + 14 * 8));
const md = rva(b.readUInt32LE(cli + 8));
const vlen = b.readUInt32LE(md + 12);
let q = md + 16 + vlen + 2;
const nstreams = b.readUInt16LE(q); q += 2;
const streams = {};
for (let i = 0; i < nstreams; i++) {
  const off = b.readUInt32LE(q), size = b.readUInt32LE(q + 4); q += 8;
  let e = q; while (b[e]) e++; const name = b.toString("latin1", q, e); q = (e + 4) & ~3;
  streams[name] = { off: md + off, size };
}
const T = streams["#~"].off;
const heapSizes = b[T + 6];
const valid = b.readBigUInt64LE(T + 8);
let p = T + 24;
const rows = [];
for (let i = 0; i < 64; i++) if ((valid >> BigInt(i)) & 1n) { rows[i] = b.readUInt32LE(p); p += 4; } else rows[i] = 0;
const sIdx = heapSizes & 1 ? 4 : 2, gIdx = heapSizes & 2 ? 4 : 2, bIdx = heapSizes & 4 ? 4 : 2;
const idx = (t) => (rows[t] < 65536 ? 2 : 4);
const coded = (tables, bits) => (Math.max(...tables.map((t) => rows[t] || 0)) < (1 << (16 - bits)) ? 2 : 4);
const TypeDefOrRef = coded([2, 1, 27], 2), ResolutionScope = coded([0, 26, 35, 1], 2), MemberRefParent = coded([2, 1, 26, 6, 27], 3);
const HasConstant = coded([4, 8, 23], 2), HasCustomAttribute = coded([6, 4, 1, 2, 8, 9, 10, 0, 14, 23, 20, 17, 26, 27, 32, 35, 38, 39, 40, 42, 44, 43], 5);
const CustomAttributeType = coded([6, 10], 3);
// row sizes for tables 0..10 (enough to reach MethodDef=6, Field=4, TypeDef=2, MemberRef=10)
const sizes = {
  0: 2 + sIdx + gIdx * 3, 1: ResolutionScope + sIdx * 2, 2: 4 + sIdx * 2 + TypeDefOrRef + idx(4) + idx(6), 3: idx(4),
  4: 2 + sIdx + bIdx, 5: idx(6), 6: 4 + 2 + 2 + sIdx + bIdx + idx(8), 7: idx(8), 8: 2 + 2 + sIdx, 9: idx(2) + TypeDefOrRef, 10: MemberRefParent + sIdx + bIdx,
};
const start = {}; let o = p;

const HasFieldMarshal=coded([4,8],1), HasDeclSecurity=coded([2,6,32],2), HasSemantics=coded([20,23],1), MethodDefOrRef=coded([6,10],1), MemberForwarded=coded([4,6],1), Implementation=coded([38,35,39],2), TypeOrMethodDef=coded([2,6],1);
Object.assign(sizes,{11:2+HasConstant+bIdx,12:HasCustomAttribute+CustomAttributeType+bIdx,13:HasFieldMarshal+bIdx,14:2+HasDeclSecurity+bIdx,15:6+idx(2),16:4+idx(4),17:bIdx,18:idx(2)+idx(20),19:idx(20),20:2+sIdx+TypeDefOrRef,21:idx(2)+idx(23),22:idx(23),23:2+sIdx+bIdx,24:2+idx(6)+HasSemantics,25:idx(2)+MethodDefOrRef*2,26:sIdx,27:bIdx,28:2+MemberForwarded+sIdx+idx(26),29:4+idx(4),30:8,31:4,32:16+bIdx+sIdx*2,33:4,34:12,35:12+bIdx*2+sIdx*2,36:4+idx(35),37:12+idx(35),38:4+sIdx+bIdx,39:8+sIdx*2+Implementation,40:8+sIdx+Implementation,41:idx(2)*2,42:4+TypeOrMethodDef+sIdx,43:MethodDefOrRef+bIdx});
for (let i = 0; i <= 43; i++) { start[i] = o; o += (rows[i] || 0) * (sizes[i] || 0); }
globalThis.__msName=(i)=>{const r=start[43]+(i-1)*sizes[43]; const c=rd(r,MethodDefOrRef); const tag=c&1, ix=c>>1; return "<spec>"+(tag?memberRefName(ix):mdFull(ix));};
const rd = (pos, n) => (n === 2 ? b.readUInt16LE(pos) : b.readUInt32LE(pos));
const str = (i) => { const s = streams["#Strings"].off + i; let e = s; while (b[e]) e++; return b.toString("utf8", s, e); };
function typeRow(i) { const r = start[2] + (i - 1) * sizes[2]; let x = r + 4; const name = str(rd(x, sIdx)); x += sIdx; const ns = str(rd(x, sIdx)); x += sIdx + TypeDefOrRef; const fl = rd(x, idx(4)); x += idx(4); const ml = rd(x, idx(6)); return { name, ns, ml, fl }; }
function methodRow(i) { const r = start[6] + (i - 1) * sizes[6]; return { rva: b.readUInt32LE(r), name: str(rd(r + 8, sIdx)) }; }

function typeRefName(i){ const r=start[1]+(i-1)*sizes[1]; return str(rd(r+ResolutionScope,sIdx)); }
let nestMap=null; function encl(i){ if(!nestMap){nestMap={}; for(let k=1;k<=(rows[41]||0);k++){const r=start[41]+(k-1)*sizes[41]; nestMap[rd(r,idx(2))]=rd(r+idx(2),idx(2));}} return nestMap[i]; }
function tdName(i){ const t=typeRow(i); const e=encl(i); return (e? tdName(e)+"/" : "")+t.name; }
function decU(p){ const x=b[p]; if((x&0x80)===0) return [x,1]; if((x&0xc0)===0x80) return [((x&0x3f)<<8)|b[p+1],2]; return [((x&0x1f)<<24)|(b[p+1]<<16)|(b[p+2]<<8)|b[p+3],4]; }
function tdorName(c){ const tag=c&3, ix=c>>2; if(tag===0) return tdName(ix); if(tag===1) return typeRefName(ix); return "spec"+ix; }
function typeSpecName(i){ const r=start[27]+(i-1)*sizes[27]; const bi=rd(r,bIdx); let p=streams["#Blob"].off+bi; const [len,l]=decU(p); p+=l; if(b[p]===0x15){ p+=2; const [c]=decU(p); return tdorName(c)+"<>"; } return "typespec"; }
function parentName(c){ const tag=c&7, ix=c>>3; if(tag===0) return tdName(ix); if(tag===1) return typeRefName(ix); if(tag===4) return typeSpecName(ix); if(tag===3) return "m"+ix; return "?"; }
let ownM=null, ownF=null; function owners(){ ownM=[];ownF=[]; for(let t=1;t<=rows[2];t++){ const a=typeRow(t), nx=t<rows[2]?typeRow(t+1):{ml:rows[6]+1,fl:rows[4]+1}; for(let m=a.ml;m<nx.ml;m++) ownM[m]=t; for(let f=a.fl;f<nx.fl;f++) ownF[f]=t; } }
function mdFull(i){ if(!ownM) owners(); return tdName(ownM[i])+"::"+methodRow(i).name; }
function fdFull(i){ if(!ownF) owners(); return tdName(ownF[i])+"::"+fieldName(i); }
function memberRefName(i) { const r = start[10] + (i - 1) * sizes[10]; return parentName(rd(r,MemberRefParent))+"::"+str(rd(r + MemberRefParent, sIdx)); }
function _old_memberRefName(i) { const r = start[10] + (i - 1) * sizes[10]; return str(rd(r + MemberRefParent, sIdx)); }
function fieldName(i) { const r = start[4] + (i - 1) * sizes[4]; return str(rd(r + 2, sIdx)); }
// opcodes: name, operand size ('i8','i32','i64','r4','r8','tok','br1','br4','sw')
const OP = { 0x00: "nop", 0x02: "ldarg.0", 0x03: "ldarg.1", 0x04: "ldarg.2", 0x05: "ldarg.3", 0x06: "ldloc.0", 0x07: "ldloc.1", 0x08: "ldloc.2", 0x09: "ldloc.3", 0x0a: "stloc.0", 0x0b: "stloc.1", 0x0c: "stloc.2", 0x0d: "stloc.3",
  0x0e: ["ldarg.s", 1], 0x10: ["starg.s", 1], 0x11: ["ldloc.s", 1], 0x12: ["ldloca.s", 1], 0x13: ["stloc.s", 1], 0x14: "ldnull", 0x15: "ldc.i4.m1", 0x16: "ldc.i4.0", 0x17: "ldc.i4.1", 0x18: "ldc.i4.2", 0x19: "ldc.i4.3", 0x1a: "ldc.i4.4", 0x1b: "ldc.i4.5", 0x1c: "ldc.i4.6", 0x1d: "ldc.i4.7", 0x1e: "ldc.i4.8",
  0x1f: ["ldc.i4.s", "i8"], 0x20: ["ldc.i4", "i32"], 0x21: ["ldc.i8", "i64"], 0x22: ["ldc.r4", "r4"], 0x23: ["ldc.r8", "r8"], 0x25: "dup", 0x26: "pop", 0x28: ["call", "tok"], 0x2a: "ret",
  0x2b: ["br.s", "br1"], 0x2c: ["brfalse.s", "br1"], 0x2d: ["brtrue.s", "br1"], 0x2e: ["beq.s", "br1"], 0x2f: ["bge.s", "br1"], 0x30: ["bgt.s", "br1"], 0x31: ["ble.s", "br1"], 0x32: ["blt.s", "br1"], 0x33: ["bne.un.s", "br1"], 0x34: ["bge.un.s", "br1"], 0x35: ["bgt.un.s", "br1"], 0x36: ["ble.un.s", "br1"], 0x37: ["blt.un.s", "br1"],
  0x38: ["br", "br4"], 0x39: ["brfalse", "br4"], 0x3a: ["brtrue", "br4"], 0x3b: ["beq", "br4"], 0x3c: ["bge", "br4"], 0x3d: ["bgt", "br4"], 0x3e: ["ble", "br4"], 0x3f: ["blt", "br4"], 0x40: ["bne.un", "br4"], 0x41: ["bge.un", "br4"], 0x42: ["bgt.un", "br4"], 0x43: ["ble.un", "br4"], 0x44: ["blt.un", "br4"], 0x45: ["switch", "sw"],
  0x46: "ldind.i1", 0x4a: "ldind.i4", 0x4c: "ldind.i8", 0x4e: "ldind.r4", 0x4f: "ldind.r8", 0x50: "ldind.ref", 0x54: "stind.i4", 0x58: "add", 0x59: "sub", 0x5a: "mul", 0x5b: "div", 0x5c: "div.un", 0x5d: "rem", 0x5f: "and", 0x60: "or", 0x61: "xor", 0x62: "shl", 0x63: "shr", 0x65: "neg", 0x66: "not",
  0x67: "conv.i1", 0x68: "conv.i2", 0x69: "conv.i4", 0x6a: "conv.i8", 0x6b: "conv.r4", 0x6c: "conv.r8", 0x6e: "conv.u8", 0x6f: ["callvirt", "tok"], 0x73: ["newobj", "tok"], 0x74: ["castclass", "tok"], 0x75: ["isinst", "tok"], 0x76: "conv.r.un", 0x79: ["unbox", "tok"], 0x7a: "throw",
  0x7b: ["ldfld", "tok"], 0x7c: ["ldflda", "tok"], 0x7d: ["stfld", "tok"], 0x7e: ["ldsfld", "tok"], 0x7f: ["ldsflda", "tok"], 0x80: ["stsfld", "tok"], 0x8c: ["box", "tok"], 0x8d: ["newarr", "tok"], 0x8e: "ldlen", 0x8f: ["ldelema", "tok"],
  0x94: "ldelem.i4", 0x96: "ldelem.i8", 0x98: "ldelem.r4", 0x99: "ldelem.r8", 0x9a: "ldelem.ref", 0x9e: "stelem.i4", 0xa0: "stelem.r4", 0xa1: "stelem.r8", 0xa2: "stelem.ref", 0xa3: ["ldelem", "tok"], 0xa4: ["stelem", "tok"], 0xa5: ["unbox.any", "tok"],
  0xb7: "conv.ovf.i4", 0xd0: ["ldtoken", "tok"], 0xd1: "conv.u2", 0xd2: "conv.u1", 0xd3: "conv.i", 0xdc: "endfinally", 0xdd: ["leave", "br4"], 0xde: ["leave.s", "br1"], 0x72: ["ldstr", "tok"], 0x6d: "conv.u4", 0x56: "stind.r4", 0x57:"stind.r8", 0x71:["ldobj","tok"], 0x81:["stobj","tok"], 0x0f:["ldarga.s",1], 0x47:"ldind.u1",0x48:"ldind.i2",0x49:"ldind.u2",0x4b:"ldind.u4",0x4d:"ldind.i",0x51:"stind.ref",0x52:"stind.i1",0x53:"stind.i2",0x55:"stind.i8",0x5e:"rem.un",0x64:"shr.un",0x90:"ldelem.i1",0x91:"ldelem.u1",0x92:"ldelem.i2",0x93:"ldelem.u2",0x95:"ldelem.u4",0x97:"ldelem.i",0x9b:"stelem.i",0x9c:"stelem.i1",0x9d:"stelem.i2",0x9f:"stelem.i8",0xb3:"conv.ovf.i1",0xb5:"conv.ovf.i2",0xb9:"conv.ovf.i8",0xd4:"conv.ovf.i",0xd5:"conv.ovf.u",0xe0:"conv.u",0x11:["ldloc.s",1],0x2c:["brfalse.s","br1"],
};
const OP2 = { 0x01: "ceq", 0x02: "cgt", 0x03: "cgt.un", 0x04: "clt", 0x05: "clt.un", 0x09: ["ldarg", 2], 0x0c: ["ldloc", 2], 0x0e: ["stloc", 2], 0x15: ["initobj", "tok"], 0x16: ["constrained.", "tok"], 0x1c: ["sizeof", "tok"], 0x06: ["ldftn", "tok"], 0x07:["ldftn?","tok"], 0x0a:["starg",2], 0x0d:["ldloca",2], 0x0a:["starg",2], 0x14:"tail.", 0x13:"volatile.", 0x1e:"readonly.", 0x1a:"rethrow", 0x07:["ldvirtftn","tok"] };
function tokName(t) {
  const tab = t >>> 24, i = t & 0xffffff;
  try {
    if (tab === 0x0a) return memberRefName(i);
    if (tab === 0x06) return mdFull(i);
    if (tab === 0x04) return "field:" + fdFull(i);
    if (tab === 0x02) return "type:" + tdName(i); if (tab===0x01) return "type:"+typeRefName(i); if(tab===0x1b) return "type:"+typeSpecName(i);
    if (tab === 0x2b) return globalThis.__msName(i);
    if (tab === 0x70) { const h = streams["#US"].off + i; const l = b[h]; return JSON.stringify(b.toString("utf16le", h + 1, h + l)); }
  } catch {}
  return "0x" + t.toString(16);
}
function dump(m) {
  if (!m.rva) { console.log("  (no body)"); return; }
  let x = rva(m.rva), code, len;
  if ((b[x] & 3) === 2) { len = b[x] >> 2; code = x + 1; } else { len = b.readUInt32LE(x + 4); code = x + (b[x + 1] >> 4) * 4; }
  let k = code; const end = code + len;
  while (k < end) {
    const at = k - code; let op = b[k++], d;
    if (op === 0xfe) d = OP2[b[k++]]; else d = OP[op];
    if (!d) { console.log(`  ${at}: ?? 0x${op.toString(16)}`); continue; }
    const [nm, ty] = Array.isArray(d) ? d : [d, null];
    let arg = "";
    if (ty === 1) { arg = b[k]; k += 1; } else if (ty === 2) { arg = b.readUInt16LE(k); k += 2; }
    else if (ty === "i8") { arg = b.readInt8(k); k += 1; } else if (ty === "i32") { arg = b.readInt32LE(k); k += 4; } else if (ty === "i64") { arg = b.readBigInt64LE(k); k += 8; }
    else if (ty === "r4") { arg = b.readFloatLE(k); k += 4; } else if (ty === "r8") { arg = b.readDoubleLE(k); k += 8; }
    else if (ty === "tok") { arg = tokName(b.readUInt32LE(k)); k += 4; }
    else if (ty === "br1") { arg = "-> " + (k + 1 + b.readInt8(k) - code); k += 1; } else if (ty === "br4") { arg = "-> " + (k + 4 + b.readInt32LE(k) - code); k += 4; }
    else if (ty === "sw") { const n = b.readUInt32LE(k); k += 4 + 4 * n; arg = n + " cases"; }
    console.log(`  ${at}: ${nm} ${arg}`);
  }
}
const tre=new RegExp("^("+typeName+")$"), mre=methName?new RegExp("^("+methName+")$"):null;
for (let i = 1; i <= rows[2]; i++) { const t = typeRow(i); const full=tdName(i); if(!tre.test(t.name)&&!tre.test(full)) continue;
  const next = i < rows[2] ? typeRow(i + 1).ml : rows[6] + 1;
  console.log("type", t.ns + "." + full, "fields:", Array.from({ length: (i < rows[2] ? typeRow(i + 1).fl : rows[4] + 1) - t.fl }, (_, j) => fieldName(t.fl + j)).join(", "));
  for (let m = t.ml; m < next; m++) { const mr = methodRow(m); if (mre && !mre.test(mr.name)) continue; console.log("method", mr.name); dump(mr); } }
