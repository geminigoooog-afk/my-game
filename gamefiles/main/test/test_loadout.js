// node test/test_loadout.js — index.html の実データ(MSL_LIB / 機体表 / ML_CAP)を読み取って loadout.js を検証
const fs = require('fs'), path = require('path');
const L = require('../js/loadout.js');
let pass = 0, fail = 0; const ok = (c, m) => { if (c) pass++; else { fail++; console.log('  FAIL:', m); } };
const html = fs.readFileSync(path.join(__dirname, '../index.html'), 'utf8').replace(/\r/g, '');

// --- 実データの抽出 ---
const libSrc = html.match(/const MSL_LIB = (\{[\s\S]*?\n  \});/)[1]; const MSL_LIB = eval('(' + libSrc + ')');
const capSrc = html.match(/const ML_CAP = (\{[\s\S]*?\n  \});/)[1]; const ML_CAP = eval('(' + capSrc + ')');
const mkMsl = (code) => { if (!code) return null; const [n, rp] = code.split('@'), m = MSL_LIB[n]; const o = { msl: n, irccm: m.c, g: m.g, range: m.r }; if (rp) o.rpCost = +rp; return { spec: o, isMod: !!rp }; };
const planes = html.split('\n').filter((l) => /^\s*\{n:'\w+',id:'\w+',g:\d+/.test(l)).map((l) => {
  const id = l.match(/id:'(\w+)'/)[1], gen = +l.match(/,g:(\d+)/)[1], irM = l.match(/\bir:'([^']*)'/), radM = l.match(/\brad:'([^']*)'/);
  const ir = irM ? mkMsl(irM[1]) : null, rad = radM ? mkMsl(radM[1]) : null; const p = { id, gen, ml: ML_CAP[id] || [0, 0, 0] };
  if (ir) { if (ir.isMod) p.irMod = ir.spec; else p.irDefault = ir.spec; } if (rad) { if (rad.isMod) p.radarMslMod = rad.spec; else p.radarMslDefault = rad.spec; }
  return p; });
ok(planes.length === 62, 'parsed 62 planes from index.html: ' + planes.length);
ok(Object.keys(MSL_LIB).length > 40, 'MSL_LIB parsed: ' + Object.keys(MSL_LIB).length);
L.configure({ MSL_LIB, mkMsl, planes });

// --- 全機体の整合性 ---
let withIr = 0, withRad = 0, bad = [];
for (const p of planes) {
  const c = L.caps(p);
  const irc = L.catalog(p, 'IR'), radc = L.catalog(p, 'RADAR');
  if (c.maxIr > 0) { withIr++; if (!irc.length) bad.push(p.id + ' has IR cap but empty IR catalog'); }
  if (c.maxRad > 0) { withRad++; if (!radc.length) bad.push(p.id + ' has radar cap but empty radar catalog'); }
  if (c.maxIr === 0 && irc.length) bad.push(p.id + ' IR catalog nonempty without cap');
  const r = L.resolveSpecs(p, null);
  if (c.maxIr > 0 && !(r.irSpec && r.irSpec.msl)) bad.push(p.id + ' no default IR');
  if (c.maxRad > 0 && !(r.radarMslSpec && r.radarMslSpec.msl)) bad.push(p.id + ' no default radar');
  // 標準装備は選択肢に含まれる
  for (const own of [p.irDefault, p.irMod]) if (own && c.maxIr > 0 && !irc.some((e) => e.name === own.msl)) bad.push(p.id + ' own IR ' + own.msl + ' not selectable');
  for (const own of [p.radarMslDefault, p.radarMslMod]) if (own && c.maxRad > 0 && !radc.some((e) => e.name === own.msl)) bad.push(p.id + ' own radar ' + own.msl + ' not selectable');
}
ok(bad.length === 0, 'catalog consistency across all planes ' + JSON.stringify(bad.slice(0, 4)));
console.log(`  planes with IR slot: ${withIr}, with radar slot: ${withRad}`);

// --- 時代制限: 古い機体に新しいミサイルは載らない ---
const by = Object.fromEntries(planes.map((p) => [p.id, p]));
ok(!L.catalog(by.f4, 'IR').some((e) => e.name === 'AIM-9X'), 'F-4 cannot mount AIM-9X (era limit)');
ok(L.catalog(by.f15ex, 'IR').some((e) => e.name === 'AIM-9X'), 'F-15EX can mount AIM-9X');
ok(!L.catalog(by.f4, 'RADAR').some((e) => e.t === 'ARH' && e.name.startsWith('AIM-120')), 'F-4 cannot mount AIM-120');
ok(L.catalog(by.f15ex, 'RADAR').some((e) => e.name === 'AIM-120C-7') && !L.catalog(by.f15ex, 'RADAR').some((e) => e.name === 'AIM-120D'), 'F-15EX (gen8) can mount AIM-120C-7 but not AIM-120D (first used by gen9)');
ok(L.catalog(by.f22, 'RADAR').some((e) => e.name === 'AIM-120D'), 'F-22 (gen9) can mount AIM-120D');
ok(L.catalog(by.ki10, 'IR').length === 0 && L.catalog(by.ki10, 'RADAR').length === 0, 'WWII plane (no payload): empty catalog');
// --- 自由選択: 機体固有以外も選べる / 不正値は既定に戻る ---
const f15 = by.f15c; const own = L.defaultType(f15, 'IR');
const other = L.catalog(f15, 'IR').find((e) => e.name !== own);
ok(!!other, 'F-15C has more than one selectable IR missile'); 
let r = L.resolveSpecs(f15, { irType: other.name });
ok(r.irType === other.name && r.irSpec.msl === other.name, 'chosen IR type is used: ' + other.name);
r = L.resolveSpecs(f15, { irType: 'AIM-9X-NOT-REAL', radarType: 'R-3S' });
ok(r.irType === own && r.radarType === L.defaultType(f15, 'RADAR'), 'invalid / wrong-kind types fall back to defaults');
ok(L.resolveSpecs(by.f86, {}).radarMslSpec === null, 'no radar slot => radarMslSpec null');
ok(L.resolveSpecs(by.f15c, {}).radarKind === 'TWS', 'radar kind by generation');
// --- 搭載数の制限 (ペイロード) ---
for (const p of planes) {
  const c = L.caps(p), f = L.maxFill(p), k = L.clampCounts(p, 99, 99);
  if (f.ir + f.rad > c.maxTot || f.ir > c.maxIr || f.rad > c.maxRad) bad.push(p.id + ' maxFill exceeds caps');
  if (k.ir + k.rad > c.maxTot || k.ir > c.maxIr || k.rad > c.maxRad) bad.push(p.id + ' clamp exceeds caps');
}
ok(bad.length === 0, 'maxFill/clamp respect per-slot and total payload caps ' + JSON.stringify(bad.slice(0, 3)));
let k = L.clampCounts(by.f15c, 4, 8, 'rad');   // 上限 [4,8,8]: radを優先して残す
ok(k.rad === 8 && k.ir === 0, 'F-15C 4+8>8: editing radar keeps radar=8, ir=0 -> ' + JSON.stringify([k.ir, k.rad]));
k = L.clampCounts(by.f15c, 4, 8, 'ir'); ok(k.ir === 4 && k.rad === 4, 'editing ir keeps ir=4, rad=4 -> ' + JSON.stringify([k.ir, k.rad]));
ok(JSON.stringify(L.clampCounts(by.f15c, -3, -1)) === JSON.stringify({ ir: 0, rad: 0, caps: { maxIr: 4, maxRad: 8, maxTot: 8 } }), 'negative counts => 0');
ok(L.clampCounts(by.ki10, 5, 5).ir === 0, 'no payload => 0');
console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
