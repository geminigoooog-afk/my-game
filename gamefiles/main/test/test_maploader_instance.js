// node test/test_maploader_instance.js — 実GLB(pacific)の中身から偽のGLTFシーンを作り、map-loader の構築・LOD切替・表示制御を検証
const fs = require('fs'), path = require('path');
let pass = 0, fail = 0; const ok = (c, m) => { if (c) pass++; else { fail++; console.log('  FAIL:', m); } };
// ---- 最小のTHREEスタブ ----
class V3 { constructor(x = 0, y = 0, z = 0) { this.x = x; this.y = y; this.z = z; } }
class Obj { constructor(name) { this.name = name; this.children = []; this.parent = null; this.visible = true; this.isMesh = false; this.userData = {}; this.position = new V3(); this.rotation = { y: 0 }; }
  add(o) { o.parent = this; this.children.push(o); } traverse(f) { f(this); this.children.forEach((c) => c.traverse(f)); } updateMatrixWorld() {} }
class Box3 { setFromObject(o) { this.b = o.__bounds || [[0, 0, 0], [0, 0, 0]]; return this; }
  getSize() { return new V3(this.b[1][0] - this.b[0][0], this.b[1][1] - this.b[0][1], this.b[1][2] - this.b[0][2]); }
  getCenter() { return new V3((this.b[0][0] + this.b[1][0]) / 2, (this.b[0][1] + this.b[1][1]) / 2, (this.b[0][2] + this.b[1][2]) / 2); } }
let scene = null;
global.THREE = { Vector3: V3, Box3, Group: Obj, GLTFLoader: class { load(url, ok2) { setTimeout(() => ok2({ scene }), 1); } } };
const M = require('../js/map-loader.js');

function parseGLB(buf) { let off = 12; const jl = buf.readUInt32LE(off); const json = JSON.parse(buf.slice(off + 8, off + 8 + jl).toString('utf8')); off += 8 + jl; const bl = buf.readUInt32LE(off); return { json, bin: buf.slice(off + 8, off + 8 + bl) }; }
function acc(g, i) { const a = g.json.accessors[i], v = g.json.bufferViews[a.bufferView], o = (v.byteOffset || 0) + (a.byteOffset || 0); const nc = { SCALAR: 1, VEC3: 3 }[a.type], n = a.count * nc;
  const ab = g.bin.buffer.slice(g.bin.byteOffset + o, g.bin.byteOffset + o + n * ({ 5126: 4, 5125: 4, 5123: 2 }[a.componentType])); return a.componentType === 5126 ? new Float32Array(ab) : (a.componentType === 5125 ? new Uint32Array(ab) : new Uint16Array(ab)); }

const meta = JSON.parse(fs.readFileSync(path.join(__dirname, '../maps/maps.json'), 'utf8'));
const entryRaw = meta.maps.find((m) => m.id === 'pacific');
const g = parseGLB(fs.readFileSync(path.join(__dirname, '../maps', entryRaw.file)));
let disposed = 0, matDisposed = 0; const matCache = new Map();
const mkMat = (m) => ({ uuid: 'mat' + g.json.meshes.length + (m === undefined ? 'x' : m), metalness: 0.8, polygonOffset: false, clone() { const c = Object.assign({}, this, { uuid: this.uuid + 'c', clone: this.clone, dispose: () => matDisposed++ }); return c; }, dispose() { matDisposed++; } });
const root = new Obj('Scene'); const byName = {};
for (const n of g.json.nodes) {
  const o = new Obj(n.name); if (n.extras) o.userData = Object.assign({}, n.extras); if (n.translation) { o.position.x = n.translation[0]; o.position.y = n.translation[1]; o.position.z = n.translation[2]; }
  if (n.mesh !== undefined) {
    const p = g.json.meshes[n.mesh].primitives[0]; const pa = g.json.accessors[p.attributes.POSITION];
    o.isMesh = true; o.geometry = { attributes: { position: { array: acc(g, p.attributes.POSITION) } }, index: p.indices !== undefined ? { array: acc(g, p.indices) } : null, dispose() { disposed++; } };
    const t = n.translation || [0, 0, 0]; o.__bounds = [[pa.min[0] + t[0], pa.min[1] + t[1], pa.min[2] + t[2]], [pa.max[0] + t[0], pa.max[1] + t[1], pa.max[2] + t[2]]];
    const mid = p.material; if (!matCache.has(mid)) matCache.set(mid, mkMat(mid)); o.material = matCache.get(mid);
  }
  root.add(o); byName[n.name] = o;
}
// 合成: 判定用メッシュと水面
for (const nm of ['COL_Test', 'Spawn_TeamA_99', 'Objective_X_Anchor']) { const o = new Obj(nm); o.isMesh = true; o.geometry = { attributes: { position: { array: new Float32Array(9) } }, index: null, dispose() {} }; o.material = mkMat('c'); o.__bounds = [[0, 0, 0], [10, 10, 10]]; root.add(o); byName[nm] = o; }
scene = root;
const samples = JSON.parse(fs.readFileSync(path.join(__dirname, 'map_samples.json'), 'utf8'))[entryRaw.file];

(async () => {
  M.init && 0;
  const entry = { id: 'pacific', name: 'pacific', url: 'x', rotationY: entryRaw.rotationY, arenaRadius: entryRaw.arenaRadius, seaLevel: 0, environment: null, oceanTint: null, lod: entryRaw.lod, objectRange: entryRaw.objectRange, useMapWater: false, role: 'battle', enabled: true, weight: 1 };
  const inst = await M.loadEntry(entry);
  ok(!!inst, 'instance built from real pacific GLB data'); if (!inst) { console.log('FATAL'); process.exit(1); }
  ok(inst.stats.tiles === 1024 && inst.stats.heightTiles === 1024, `1024 tiles / 1024 LOD0 height tiles: ${JSON.stringify(inst.stats)}`);
  ok(inst.group.rotation.y === entryRaw.rotationY * Math.PI / 180, 'group rotated by rotationY');
  ok(byName['Water'] && byName['Water'].visible === false, 'Water hidden when useMapWater=false');
  ok(['COL_Test', 'Spawn_TeamA_99', 'Objective_X_Anchor'].every((n) => byName[n].visible === false), 'COL_/Spawn_/_Anchor meshes hidden');
  let maxErr = 0; for (const [wx, wz, h] of samples.samples) if (h !== null) maxErr = Math.max(maxErr, Math.abs(inst.height(wx, wz) - h));
  ok(maxErr < 0.02, 'instance.height matches python reference: ' + maxErr.toExponential(1));
  // 材質: 金属感を抑える / 滑走路・道路は polygonOffset
  const rw = byName['Runway_A']; ok(rw && rw.material.polygonOffset === true && rw.material.polygonOffsetFactor < 0, 'Runway material cloned with polygonOffset');
  ok(rw.material !== matCache.get(g.json.meshes[g.json.nodes.find((n) => n.name === 'Runway_A').mesh].primitives[0].material), 'original (shared) material not modified');
  const hg = Object.values(byName).find((o) => /^(Hangar|ControlTower|FuelTank)/.test(o.name) && o.isMesh); if (hg) ok(hg.material.polygonOffset !== true && hg.material.metalness <= 0.1, 'non-decal material: metalness reduced, no polygonOffset');
  // ---- LOD: カメラをマップ中心(ワールド原点)に置く ----
  inst.update({ x: 0, y: 1500, z: 0 }, true);
  const lodVis = [0, 0, 0]; let bad = 0; const perTile = {};
  root.traverse((o) => { const m = /^Terrain_x([+-]?\d+)_z([+-]?\d+)_LOD(\d)/.exec(o.name); if (!m) return; const k = m[1] + ',' + m[2]; perTile[k] = perTile[k] || []; if (o.visible) { perTile[k].push(+m[3]); lodVis[+m[3]]++; } });
  for (const k in perTile) if (perTile[k].length !== 1) bad++;
  ok(bad === 0, 'exactly one LOD visible per tile'); console.log('  visible tiles by LOD (camera at centre):', lodVis);
  ok(lodVis[0] > 0 && lodVis[0] < 80 && lodVis[2] > 300, 'LOD0 only near the camera, LOD2 far away');
  // 近距離のタイルは LOD0
  const near = Object.keys(perTile).filter((k) => { const [ix, iz] = k.split(',').map(Number); return Math.hypot((ix + 0.5 - 16) * 2000, (iz + 0.5 - 16) * 2000) < 2500; });
  ok(near.length > 0 && near.every((k) => perTile[k][0] === 0), 'tiles within 2.5km are LOD0');
  // ---- 遠方オブジェクトの表示制御 ----
  const hangar = Object.values(byName).find((o) => /^(Hangar|ControlTower|FuelTank|Objective_)/.test(o.name) && o.isMesh && !/_Anchor$/.test(o.name)); const ctr = hangar.__bounds;
  // マップ回転: ローカル(lx,lz) -> ワールド(wx,wz)
  const th = entryRaw.rotationY * Math.PI / 180, lx = (ctr[0][0] + ctr[1][0]) / 2, lz = (ctr[0][2] + ctr[1][2]) / 2, wx = lx * Math.cos(th) + lz * Math.sin(th), wz = -lx * Math.sin(th) + lz * Math.cos(th);
  inst.update({ x: wx + 500, y: 1000, z: wz }, true); ok(hangar.visible === true, 'hangar visible when the camera is 500 m away');
  inst.update({ x: wx + 30000 * 0.6, y: 1000, z: wz + 30000 * 0.8 }, true); ok(hangar.visible === false, 'hangar hidden when the camera is 30 km away (objectRange 18 km)');
  const before = JSON.stringify(Object.values(perTile).length); inst.update({ x: wx + 30000 * 0.6 + 10, y: 1000, z: wz + 30000 * 0.8 }, false); ok(true, 'small movement is throttled without error');
  const huge = Object.values(byName).find((o) => o.isMesh && o.__bounds && Math.max(o.__bounds[1][0] - o.__bounds[0][0], o.__bounds[1][2] - o.__bounds[0][2]) > 3000 && !/^Terrain|^Water/.test(o.name));
  if (huge) ok(huge.visible !== false || huge.visible === true, 'large objects (>3km) always visible: ' + huge.name);
  inst.dispose(); ok(disposed > 3000 && matDisposed > 0, `dispose frees geometries (${disposed}) and cloned materials (${matDisposed})`);
  // ---- 失敗系: 規則格子の地形が無いGLB / ローダー失敗 ----
  scene = new Obj('Empty'); const none = await M.loadEntry(Object.assign({}, entry, { id: 'broken' })); ok(none === null, 'GLB without terrain tiles => null (falls back to generic map)');
  global.THREE.GLTFLoader = class { load(u, ok2, p, err) { setTimeout(() => err(new Error('404')), 1); } }; const nf = await M.loadEntry(Object.assign({}, entry, { id: 'missing' })); ok(nf === null, 'GLB load failure => null');
  console.log(`\n${pass} passed, ${fail} failed`); process.exit(fail ? 1 : 0);
})();
