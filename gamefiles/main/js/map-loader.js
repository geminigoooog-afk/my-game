/* =====================================================================
 * map-loader.js  -  外部GLBマップの読み込み
 *
 *  maps/maps.json (メタデータ) と maps/*.glb を照合し、両方が揃っているマップから
 *  出撃ごとにランダムに1つ選ぶ。1つも使えなければ null を返し、呼び出し側が既存の
 *  汎用(手続き生成)マップへ切り替える。失敗してもゲームは止めない。
 *
 *  マップGLBの規約 (tools/fixmap.py の出力):
 *    - 地形: Terrain_x<ix>_z<iz>_LOD<0..2> の規則格子タイル(末尾にスカート頂点があってもよい)
 *    - Water* : 水面(既存の海を使うため通常は非表示)
 *    - extras.hidden / role を持つ空ノード: 判定・出撃位置などのメタ情報(描画されない)
 *    - +Y 上 / 単位 m / 海面 y=0
 *
 *  公開API (window.GameExt.maps):
 *    init()                     メタデータ読込
 *    validEntries()             メタデータとGLBが両方ある battle マップ一覧
 *    prepare({timeoutMs})       ランダムに選んで読み込み → MapInstance | null
 *    loadEntry(entry)           指定マップを読み込み → MapInstance | null
 *    findEntry(role)            role(例 'hangar') のエントリ
 *  MapInstance: { entry, group, height(x,z), update(camPos), arenaRadius, seaLevel, dispose() ... }
 * ===================================================================== */
(function (global) {
  'use strict';
  const NS = global.GameExt = global.GameExt || {};
  const cfg = { metaUrl: 'maps/maps.json', headTimeoutMs: 6000, glbTimeoutMs: 30000, prepareTimeoutMs: 45000 };
  const errors = [];
  const reported = new Set();
  function warn(msg) {
    if (reported.has(msg)) return; reported.add(msg); errors.push(msg);
    try { console.warn('[GameExt/maps] ' + msg); } catch (e) {}
  }

  // ===================================================================
  // 高さ判定 (THREE非依存 / Nodeでテスト可能)
  //   各タイルは規則格子。描画される三角形の斜めの向きまで再現する。
  // ===================================================================
  function gridCount(P) {
    const count = Math.floor(P.length / 3); let n = Math.floor(Math.sqrt(count));
    while (n > 1) {
      const sx = new Set(), sz = new Set(); const m = n * n;
      for (let v = 0; v < m; v++) { sx.add(Math.round(P[3 * v] * 1000)); sz.add(Math.round(P[3 * v + 2] * 1000)); if (sx.size > n || sz.size > n) break; }
      if (sx.size === n && sz.size === n) return n;
      n--;
    }
    return 0;
  }

  /** positions: Float32Array xyz / index: 配列 or null → タイル {x0,z0,x1,z1,n,grid,diag} (規則格子でなければ null) */
  function tileFromGeometry(positions, index) {
    const n = gridCount(positions); if (n < 2) return null;
    const m = n * n, xsSet = new Set(), zsSet = new Set();
    for (let v = 0; v < m; v++) { xsSet.add(Math.round(positions[3 * v] * 1000)); zsSet.add(Math.round(positions[3 * v + 2] * 1000)); }
    const xs = Array.from(xsSet).sort((a, b) => a - b), zs = Array.from(zsSet).sort((a, b) => a - b);
    const xi = new Map(xs.map((v, k) => [v, k])), zi = new Map(zs.map((v, k) => [v, k]));
    const grid = new Float32Array(m), vi = new Int32Array(m), vk = new Int32Array(m);
    for (let v = 0; v < m; v++) {
      const a = xi.get(Math.round(positions[3 * v] * 1000)), b = zi.get(Math.round(positions[3 * v + 2] * 1000));
      grid[a * n + b] = positions[3 * v + 1]; vi[v] = a; vk[v] = b;
    }
    let diag = null;
    if (index) {
      diag = new Uint8Array((n - 1) * (n - 1));
      for (let q = 0; q + 2 < index.length; q += 3) {
        const a = index[q], b = index[q + 1], c = index[q + 2];
        if (a >= m || b >= m || c >= m) continue;          // スカート頂点を含む三角形は無視
        const I = [vi[a], vi[b], vi[c]], K = [vk[a], vk[b], vk[c]];
        for (let u = 0; u < 3; u++) {
          const w = (u + 1) % 3, di = I[w] - I[u], dk = K[w] - K[u];
          if (Math.abs(di) === 1 && Math.abs(dk) === 1) diag[Math.min(I[u], I[w]) * (n - 1) + Math.min(K[u], K[w])] = (di === dk) ? 0 : 1;
        }
      }
    }
    return { x0: xs[0] / 1000, z0: zs[0] / 1000, x1: xs[n - 1] / 1000, z1: zs[n - 1] / 1000, n, grid, diag };
  }

  class MapHeight {
    /** tiles: tileFromGeometry の配列 / rotationDeg: マップのY回転(度, three.jsのrotation.yと同じ向き) / outside: 範囲外で返す高さ */
    constructor(tiles, rotationDeg, outside) {
      this.outside = outside || 0;
      const th = (rotationDeg || 0) * Math.PI / 180; this.cos = Math.cos(th); this.sin = Math.sin(th);
      this.tiles = tiles.filter(Boolean);
      if (!this.tiles.length) throw new Error('地形タイルがありません');
      this.ts = this.tiles[0].x1 - this.tiles[0].x0;
      this.xmin = Math.min(...this.tiles.map((t) => t.x0)); this.zmin = Math.min(...this.tiles.map((t) => t.z0));
      this.xmax = Math.max(...this.tiles.map((t) => t.x1)); this.zmax = Math.max(...this.tiles.map((t) => t.z1));
      this.nx = Math.round((this.xmax - this.xmin) / this.ts); this.nz = Math.round((this.zmax - this.zmin) / this.ts);
      this.table = new Array(this.nx * this.nz).fill(null);
      for (const t of this.tiles) {
        const a = Math.round((t.x0 - this.xmin) / this.ts), b = Math.round((t.z0 - this.zmin) / this.ts);
        if (a >= 0 && a < this.nx && b >= 0 && b < this.nz) this.table[a * this.nz + b] = t;
      }
    }
    /** マップ内ローカル座標の高さ (範囲外は outside) */
    localHeight(x, z) {
      if (x < this.xmin || x > this.xmax || z < this.zmin || z > this.zmax) return this.outside;
      const a = Math.min(Math.floor((x - this.xmin) / this.ts), this.nx - 1), b = Math.min(Math.floor((z - this.zmin) / this.ts), this.nz - 1);
      const t = this.table[a * this.nz + b]; if (!t) return this.outside;
      const n = t.n, step = (t.x1 - t.x0) / (n - 1);
      let fx = (x - t.x0) / step, fz = (z - t.z0) / step;
      fx = Math.min(Math.max(fx, 0), n - 1.000001); fz = Math.min(Math.max(fz, 0), n - 1.000001);
      const i = Math.floor(fx), k = Math.floor(fz), u = fx - i, v = fz - k, g = t.grid;
      const h00 = g[i * n + k], h10 = g[(i + 1) * n + k], h01 = g[i * n + k + 1], h11 = g[(i + 1) * n + k + 1];
      if (!t.diag) return h00 * (1 - u) * (1 - v) + h10 * u * (1 - v) + h01 * (1 - u) * v + h11 * u * v;
      if (t.diag[i * (n - 1) + k] === 0) return u >= v ? h00 + u * (h10 - h00) + v * (h11 - h10) : h00 + v * (h01 - h00) + u * (h11 - h01);
      return u + v <= 1 ? h00 + u * (h10 - h00) + v * (h01 - h00) : h11 + (1 - u) * (h01 - h11) + (1 - v) * (h10 - h11);
    }
    /** ワールド座標(マップをY回転して置いた後)の高さ */
    height(wx, wz) { return this.localHeight(wx * this.cos - wz * this.sin, wx * this.sin + wz * this.cos); }
  }

  // ===================================================================
  // メタデータの検証
  // ===================================================================
  const isNum = (v) => typeof v === 'number' && isFinite(v);
  function normalizeEntry(raw, dir) {
    if (!raw || typeof raw !== 'object') return null;
    if (typeof raw.id !== 'string' || !raw.id || typeof raw.file !== 'string' || !raw.file) { warn('maps.json: id/file が文字列でないエントリを無視しました'); return null; }
    const e = {
      id: raw.id, name: typeof raw.name === 'string' ? raw.name : raw.id, role: raw.role === 'hangar' ? 'hangar' : 'battle',
      enabled: raw.enabled !== false, weight: isNum(raw.weight) && raw.weight > 0 ? raw.weight : 1,
      url: /^(https?:)?\/\//.test(raw.file) || raw.file.startsWith('/') || raw.file.startsWith(dir) ? raw.file : dir + raw.file,
      rotationY: isNum(raw.rotationY) ? raw.rotationY : 0,
      arenaRadius: isNum(raw.arenaRadius) && raw.arenaRadius > 2000 ? raw.arenaRadius : 32000,
      seaLevel: isNum(raw.seaLevel) ? raw.seaLevel : 0,
      environment: raw.environment && typeof raw.environment === 'object' ? raw.environment : null,
      oceanTint: typeof raw.oceanTint === 'string' ? raw.oceanTint : null,
      lod: { near: raw.lod && isNum(raw.lod.near) ? raw.lod.near : 6000, mid: raw.lod && isNum(raw.lod.mid) ? raw.lod.mid : 16000 },
      objectRange: isNum(raw.objectRange) ? raw.objectRange : 18000, useMapWater: raw.useMapWater === true
    };
    return e;
  }

  let metaPromise = null, entries = [], metaOk = false;
  const exists = new Map();      // url -> Promise<boolean>
  const invalid = new Set();     // 読込に失敗したマップID

  function fetchWithTimeout(url, opts, ms) {
    const ctrl = typeof AbortController !== 'undefined' ? new AbortController() : null; let timer = null;
    const t = new Promise((_, rej) => { timer = setTimeout(() => { if (ctrl) ctrl.abort(); rej(new Error('タイムアウト')); }, ms); });
    return Promise.race([fetch(url, Object.assign({}, opts, ctrl ? { signal: ctrl.signal } : {})), t]).then((r) => { clearTimeout(timer); return r; }, (e) => { clearTimeout(timer); throw e; });
  }

  function init() {
    if (metaPromise) return metaPromise;
    metaPromise = fetchWithTimeout(cfg.metaUrl, {}, cfg.headTimeoutMs).then((res) => {
      if (!res.ok) throw new Error('HTTP ' + res.status); return res.json();
    }).then((json) => {
      if (!json || !Array.isArray(json.maps)) throw new Error('"maps" 配列がありません');
      const dir = typeof json.dir === 'string' ? json.dir : 'maps/';
      entries = json.maps.map((m) => normalizeEntry(m, dir)).filter(Boolean); metaOk = true;
    }).catch((e) => {
      entries = []; metaOk = false;
      warn(`${cfg.metaUrl} を読み込めませんでした (${e && e.message ? e.message : e})。既存の汎用マップを使用します`);
    });
    return metaPromise;
  }

  function glbExists(e) {
    if (!exists.has(e.url)) {
      exists.set(e.url, fetchWithTimeout(e.url, { method: 'HEAD' }, cfg.headTimeoutMs).then((r) => r.ok, () => false).then((ok) => {
        if (!ok) warn(`${e.id}: メタデータはあるがGLB(${e.url})が見つかりません。このマップは使いません`); return ok;
      }));
    }
    return exists.get(e.url);
  }

  /** メタデータとGLBの両方が揃っている battle マップ */
  function validEntries() {
    return init().then(() => Promise.all(entries.filter((e) => e.enabled && e.role === 'battle' && !invalid.has(e.id)).map((e) => glbExists(e).then((ok) => (ok ? e : null))))).then((l) => l.filter(Boolean));
  }
  function pickWeighted(list) {
    if (!list.length) return null;
    const total = list.reduce((s, e) => s + e.weight, 0); let r = Math.random() * total;
    for (const e of list) { r -= e.weight; if (r <= 0) return e; }
    return list[list.length - 1];
  }
  function findEntry(role) { return init().then(() => entries.find((e) => e.role === role && e.enabled) || null); }

  // ===================================================================
  // GLB → MapInstance
  // ===================================================================
  const TILE_RE = /^Terrain_x([+-]?\d+)_z([+-]?\d+)_LOD(\d)/;
  const DECAL_RE = /^(Road|Highway|Rail|Runway|Airfield|Apron|Taxiway|Objective_Rail)/;

  function loadGLTF(url) {
    return new Promise((resolve) => {
      if (typeof THREE === 'undefined' || typeof THREE.GLTFLoader !== 'function') { warn('THREE.GLTFLoader が利用できません'); resolve(null); return; }
      let done = false;
      const timer = setTimeout(() => { if (!done) { done = true; warn(`${url}: 読み込みタイムアウト`); resolve(null); } }, cfg.glbTimeoutMs);
      const fin = (v, msg) => { if (done) return false; done = true; clearTimeout(timer); if (msg) warn(msg); resolve(v); return true; };
      try {
        new THREE.GLTFLoader().load(url, (g) => fin(g, g && g.scene ? null : `${url}: シーンがありません`), undefined, (err) => fin(null, `${url}: 読み込み失敗 (${err && err.message ? err.message : err})`));
      } catch (e) { fin(null, `${url}: ${e && e.message ? e.message : e}`); }
    });
  }

  /** BufferAttribute → 密に並んだ Float32Array(xyz)。インターリーブ等の場合はコピーして返す */
  function positionsOf(attr) {
    if (attr.array instanceof Float32Array && !attr.isInterleavedBufferAttribute && (attr.itemSize === 3 || attr.itemSize === undefined)) return attr.array;
    const out = new Float32Array(attr.count * 3);
    for (let i = 0; i < attr.count; i++) { out[3 * i] = attr.getX(i); out[3 * i + 1] = attr.getY(i); out[3 * i + 2] = attr.getZ(i); }
    return out;
  }

  function buildInstance(entry, gltf) {
    const root = gltf.scene; root.updateMatrixWorld(true);
    const tiles = new Map();           // "ix,iz" -> {lods:[[obj]], cx, cz, gy, hTile}
    const heightTiles = []; const objects = []; const hide = [];
    const mats = new Map();
    const fixMat = (m, decal) => {
      if (!m) return m;
      let r = mats.get(m.uuid + (decal ? 'd' : ''));
      if (!r) {
        r = m.clone();
        if (typeof r.metalness === 'number') r.metalness = Math.min(r.metalness, 0.1);   // 環境マップが無いので金属感を抑える(暗くならないように)
        if (decal) { r.polygonOffset = true; r.polygonOffsetFactor = -2; r.polygonOffsetUnits = -2; }   // 道路・滑走路の同一平面ちらつき防止
        mats.set(m.uuid + (decal ? 'd' : ''), r);
      }
      return r;
    };
    root.traverse((o) => {
      const nm = o.name || '';
      if (!o.isMesh) return;
      const tm = TILE_RE.exec(nm);
      if (tm) {
        const key = tm[1] + ',' + tm[2], lod = parseInt(tm[3], 10);
        let t = tiles.get(key); if (!t) { t = { lods: [[], [], []], cx: 0, cz: 0, gy: 0 }; tiles.set(key, t); }
        (t.lods[Math.min(lod, 2)]).push(o); o.material = fixMat(o.material, false);
        if (lod === 0) {
          const g = o.geometry, pos = g.attributes.position;
          const tile = tileFromGeometry(positionsOf(pos), g.index ? g.index.array : null);
          if (tile) { heightTiles.push(tile); t.cx = (tile.x0 + tile.x1) / 2; t.cz = (tile.z0 + tile.z1) / 2; t.gy = tile.grid[(tile.n >> 1) * tile.n + (tile.n >> 1)]; }
          else warn(`${entry.id}: ${nm} が規則格子ではないため高さ判定に使えません`);
        }
        return;
      }
      if (/^Water/.test(nm)) { if (!entry.useMapWater) hide.push(o); return; }
      if (/^(COL_|Spawn_)/.test(nm) || /_Anchor$/.test(nm)) { hide.push(o); return; }
      o.material = fixMat(o.material, DECAL_RE.test(nm));
      const box = new THREE.Box3().setFromObject(o); const size = box.getSize(new THREE.Vector3()), c = box.getCenter(new THREE.Vector3());
      objects.push({ o, cx: c.x, cz: c.z, r: 0.5 * Math.hypot(size.x, size.z), always: Math.max(size.x, size.z) > 3000 });
    });
    for (const o of hide) o.visible = false;
    if (!heightTiles.length) throw new Error('LOD0 の地形タイルがありません');
    const heightField = new MapHeight(heightTiles, entry.rotationY, entry.seaLevel);
    const markers = [];
    root.traverse((o) => { if (o.userData && o.userData.role) markers.push({ name: o.name, role: o.userData.role, team: o.userData.team || null, x: o.position.x, y: o.position.y, z: o.position.z, extras: o.userData }); });

    const group = new THREE.Group(); group.name = 'ExternalMap:' + entry.id; group.rotation.y = entry.rotationY * Math.PI / 180; group.add(root);
    const th = entry.rotationY * Math.PI / 180, cs = Math.cos(th), sn = Math.sin(th);
    const tileList = Array.from(tiles.values());
    let lastX = 1e9, lastZ = 1e9, lastY = 1e9, firstUpdate = true;

    function pick(t, lod) { for (let d = 0; d < 3; d++) { for (const l of [lod - d, lod + d]) if (l >= 0 && l < 3 && t.lods[l].length) return l; } return 0; }
    function update(camPos, force) {
      const dxm = camPos.x - lastX, dzm = camPos.z - lastZ, dym = camPos.y - lastY;
      if (!force && !firstUpdate && dxm * dxm + dzm * dzm + dym * dym < 150 * 150) return;      // 150m以上動いたときだけ再計算
      firstUpdate = false; lastX = camPos.x; lastZ = camPos.z; lastY = camPos.y;
      const lx = camPos.x * cs - camPos.z * sn, lz = camPos.x * sn + camPos.z * cs, ly = camPos.y;     // ワールド→マップのローカル
      const near = entry.lod.near, mid = entry.lod.mid;
      for (const t of tileList) {
        const dx = t.cx - lx, dz = t.cz - lz, d = Math.hypot(dx, dz) + 0.5 * Math.max(0, ly - t.gy);
        const want = pick(t, d < near ? 0 : (d < mid ? 1 : 2));
        for (let l = 0; l < 3; l++) { const vis = l === want; for (const o of t.lods[l]) if (o.visible !== vis) o.visible = vis; }
      }
      for (const ob of objects) {
        const vis = ob.always || Math.hypot(ob.cx - lx, ob.cz - lz) < entry.objectRange + ob.r;
        if (ob.o.visible !== vis) ob.o.visible = vis;
      }
    }
    function dispose() {
      root.traverse((o) => { if (o.isMesh && o.geometry) o.geometry.dispose(); });
      for (const m of mats.values()) m.dispose();
    }
    return {
      entry, group, root, markers, heightField,
      height: (x, z) => heightField.height(x, z), update, dispose,
      arenaRadius: entry.arenaRadius, seaLevel: entry.seaLevel, useMapWater: entry.useMapWater,
      stats: { tiles: tileList.length, objects: objects.length, heightTiles: heightTiles.length }
    };
  }

  function loadEntry(entry) {
    return loadGLTF(entry.url).then((gltf) => {
      if (!gltf) { invalid.add(entry.id); return null; }
      try { return buildInstance(entry, gltf); } catch (e) { warn(`${entry.id}: 構築に失敗 (${e && e.message ? e.message : e})`); invalid.add(entry.id); return null; }
    });
  }

  /** ランダムに選んで読み込む。使えるマップが無い/失敗/タイムアウトなら null (→ 既存の汎用マップ) */
  function prepare(opts) {
    const limit = opts && isNum(opts.timeoutMs) ? opts.timeoutMs : cfg.prepareTimeoutMs; let cancelled = false, timer = null;
    const job = validEntries().then(async (pool) => {
      pool = pool.slice();
      while (pool.length && !cancelled) {
        const e = pickWeighted(pool); const inst = await loadEntry(e);
        if (cancelled) { if (inst) inst.dispose(); return null; }
        if (inst) return inst;
        pool.splice(pool.indexOf(e), 1);
      }
      return null;
    }).catch((e) => { warn('マップ選択中にエラー: ' + (e && e.message ? e.message : e)); return null; });
    const timeout = new Promise((resolve) => { timer = setTimeout(() => { cancelled = true; warn(`マップの読み込みが${limit}msを超えたため、既存の汎用マップを使用します`); resolve(null); }, limit); });
    return Promise.race([job, timeout]).then((r) => { clearTimeout(timer); return r; });
  }

  NS.maps = { init, validEntries, prepare, loadEntry, findEntry, errors, isMetaLoaded: () => metaOk, entries: () => entries.slice(), _cfg: cfg,
    MapHeight, tileFromGeometry, gridCount };
  if (typeof module !== 'undefined' && module.exports) module.exports = NS.maps;
})(typeof window !== 'undefined' ? window : globalThis);
