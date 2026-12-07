// node test/test_maps.js  — map-loader.js の高さ判定(MapHeight)を、Python(tools/terrain.py)の正解値と比較
const fs = require('fs'), path = require('path');
const M = require('../js/map-loader.js');
let pass = 0, fail = 0; const ok = (c, m) => { if (c) pass++; else { fail++; console.log('  FAIL:', m); } };
const samples = JSON.parse(fs.readFileSync(path.join(__dirname, 'map_samples.json'), 'utf8'));

function parseGLB(buf) {
  let off = 12; const jl = buf.readUInt32LE(off); const json = JSON.parse(buf.slice(off + 8, off + 8 + jl).toString('utf8'));
  off += 8 + jl; const bl = buf.readUInt32LE(off); const bin = buf.slice(off + 8, off + 8 + bl);
  return { json, bin };
}
function acc(g, i) {
  const a = g.json.accessors[i], v = g.json.bufferViews[a.bufferView], o = (v.byteOffset || 0) + (a.byteOffset || 0);
  const nc = { SCALAR: 1, VEC3: 3 }[a.type], n = a.count * nc;
  const ab = g.bin.buffer.slice(g.bin.byteOffset + o, g.bin.byteOffset + o + n * ({ 5126: 4, 5125: 4, 5123: 2 }[a.componentType]));
  return a.componentType === 5126 ? new Float32Array(ab) : (a.componentType === 5125 ? new Uint32Array(ab) : new Uint16Array(ab));
}
let totalChecked = 0;
for (const [file, s] of Object.entries(samples)) {
  const g = parseGLB(fs.readFileSync(path.join(__dirname, '../maps', file)));
  const tiles = [];
  for (const n of g.json.nodes) {
    if (!/^Terrain_x[+-]?\d+_z[+-]?\d+_LOD0/.test(n.name || '')) continue;
    const p = g.json.meshes[n.mesh].primitives[0];
    tiles.push(M.tileFromGeometry(acc(g, p.attributes.POSITION), p.indices !== undefined ? acc(g, p.indices) : null));
  }
  ok(tiles.length > 0 && tiles.every(Boolean), `${file}: LOD0 tiles parsed (${tiles.length})`);
  const mh = new M.MapHeight(tiles, s.rotationY, s.seaLevel);
  let maxErr = 0, inside = 0, outsideOk = 0, outsideN = 0;
  for (const [wx, wz, h] of s.samples) {
    const v = mh.height(wx, wz);
    if (h === null) { outsideN++; if (v === s.seaLevel) outsideOk++; }
    else { inside++; maxErr = Math.max(maxErr, Math.abs(v - h)); }
  }
  totalChecked += s.samples.length;
  ok(maxErr < 0.02, `${file}: max error vs python = ${maxErr.toExponential(2)} m over ${inside} inside points`);
  ok(outsideN === outsideOk, `${file}: outside-map points return seaLevel (${outsideOk}/${outsideN})`);
}
// 異常系: 規則格子でないジオメトリ / 空
ok(M.tileFromGeometry(new Float32Array([0, 0, 0, 1, 0, 0, 0, 0, 1]), null) === null, 'non-grid geometry => null');
let threw = false; try { new M.MapHeight([], 0, 0); } catch (e) { threw = true; } ok(threw, 'empty tile list throws (caught by loader)');
// 回転の向き: rotationY=90 のとき ローカル(-x)側は +z(ワールド) 側
const flat = (h) => { const P = [], I = []; const n = 3; for (let i = 0; i < n; i++) for (let k = 0; k < n; k++) P.push(i * 100 - 100, h(i, k), k * 100 - 100); for (let i = 0; i < n - 1; i++) for (let k = 0; k < n - 1; k++) { const a = i * n + k; I.push(a, a + 1, a + n + 1, a, a + n + 1, a + n); } return M.tileFromGeometry(new Float32Array(P), I); };
const t = flat((i, k) => (i === 0 ? 50 : 0));   // x=-100 側(i=0)だけ高い
const m90 = new M.MapHeight([t], 90, 0);
ok(Math.abs(m90.height(0, 100) - 50) < 1e-6 && Math.abs(m90.height(0, -100)) < 1e-6, 'rotationY=90: local -X side appears at world +Z');
const m180 = new M.MapHeight([t], 180, 0);
ok(Math.abs(m180.height(100, 0) - 50) < 1e-6, 'rotationY=180: local -X side appears at world +X');
console.log(`\n${pass} passed, ${fail} failed (${totalChecked} height samples compared)`);
process.exit(fail ? 1 : 0);
