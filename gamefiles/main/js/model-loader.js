/* =====================================================================
 * js/model-loader.js  -  外部機体モデル(GLB)ローダー  (SKY THUNDER)
 *
 *  models/models.json で「機体ID → GLB / 当たり判定JSON」を管理する。
 *    {
 *      "defaults": { "modelDir":"models/", "collisionDir":"collision/",
 *                    "rotationY":0, "fit":{"mode":"maxDimension","size":11,"recenter":true} },
 *      "models": {
 *        "b52": { "model":"18_B-52D.glb", "collision":"18_B-52D.json" },
 *        "f15c": "37_F-15C.glb"                 // 文字列だけでも可(判定JSONは同名.jsonを自動探索)
 *      }
 *    }
 *    項目: model / collision(null=判定なし) / rotationY(度) / fit / offset[x,y,z] / visualParts
 *    未記載IDは models/<id>.glb と collision/<id>.json を規約パスで探す。
 *
 *  公開API (index.html / collision-system.js と連携):
 *    init(opts)  prefetch(ids)  whenReady(ids, timeoutMs) -> {ready,failed,timedOut}
 *    attach(target, id)  status(id)  isManifestLoaded()  report()  errors  _entries
 *
 *  GLB規約: +Z=機首 / +Y=上 / +X=左翼。最大寸法11mに正規化し原点=バウンディングボックス中心。
 *  失敗(404/破損/空/無応答/GLTFLoader無し)は従来の手続き生成モデルのまま継続する。
 *
 *  GLBのノード名から自動で: 左翼/右翼(Wing,Nacelle,Propeller,TipTank,GearPod,Decal_Wing…_L/_R)
 *  と尾翼(Htail,Fin)をグループ化し userData.wingL/wingR/tail に登録(翼もげ演出)、
 *  Propeller* を回転(userData.propeller)、Nozzle* の後端に炎(userData.burners)を付ける。
 *  models.json の "visualParts":{"wingL":"ノード名",...} で明示指定も可能。
 * ===================================================================== */
(function (global) {
  'use strict';
  const NS = global.GameExt = global.GameExt || {};

  const MANIFEST_URL = 'models/models.json';
  const DEFAULTS = { modelDir: 'models/', collisionDir: 'collision/', rotationY: 0,
    fit: { mode: 'maxDimension', size: 11.0, recenter: true } };

  const entries = new Map();          // id -> 正規化済みエントリ
  const recs = new Map();             // id -> { state, proto, promise, collision:Promise }
  const pending = new Map();          // id -> [{ target, tok }]
  const errors = [];
  let defaults = JSON.parse(JSON.stringify(DEFAULTS));
  let manifestLoaded = false, initP = null;
  const opts = { glbTimeoutMs: 20000 };

  function warn(msg) {
    errors.push(msg);
    try { console.warn('[GameExt/models] ' + msg); } catch (e) {}
  }

  // ------------------------------------------------------------ マニフェスト
  function normEntry(v) {
    if (typeof v === 'string') return { model: v };
    if (v && typeof v === 'object') {
      const e = Object.assign({}, v);
      if (!e.model && e.glb) e.model = e.glb;        // 旧形式(glb)も受け付ける
      return e;
    }
    return null;
  }

  function init(o) {
    if (o && typeof o === 'object') Object.assign(opts, o);
    if (initP) return initP;
    initP = (typeof fetch !== 'function' ? Promise.reject(new Error('fetch が使えません')) : fetch(MANIFEST_URL, { cache: 'no-cache' }))
      .then((r) => { if (!r.ok) throw new Error('HTTP ' + r.status); return r.json(); })
      .then((j) => {
        if (!j || typeof j !== 'object' || typeof j.models !== 'object') throw new Error('models が見つかりません');
        defaults = Object.assign({}, DEFAULTS, j.defaults || {});
        defaults.fit = Object.assign({}, DEFAULTS.fit, (j.defaults && j.defaults.fit) || {});
        for (const id of Object.keys(j.models)) { const e = normEntry(j.models[id]); if (e && e.model) entries.set(id, e); }
        manifestLoaded = true;
        return true;
      })
      .catch((e) => {
        warn(MANIFEST_URL + ' を使用できません (' + (e && e.message ? e.message : e) +
          ')。規約パス(models/<id>.glb)で試行し、失敗した機体は従来モデルのままです。' +
          ' file:// で開いている場合は serve.bat / python -m http.server 経由で開いてください');
        return false;
      });
    return initP;
  }

  function resolve(id) {
    const e = entries.get(id) || {};
    const model = e.model || (id + '.glb');
    const stem = model.replace(/\.[^.]+$/, '');
    const collision = ('collision' in e) ? e.collision : (e.model ? stem + '.json' : id + '.json');
    return {
      glbUrl: (e.modelDir || defaults.modelDir) + model,
      colUrl: collision ? ((e.collisionDir || defaults.collisionDir) + collision) : null,
      rotationY: e.rotationY != null ? e.rotationY : defaults.rotationY,
      fit: Object.assign({}, defaults.fit, e.fit || {}),
      offset: e.offset || null,
      visualParts: e.visualParts || null,
    };
  }

  // ------------------------------------------------------------ 読み込み
  function fixMaterials(root) {
    const T = global.THREE;
    if (!root || typeof root.traverse !== 'function') return;
    root.traverse((o) => {
      if (!o.isMesh) return;
      o.frustumCulled = false;
      const mats = Array.isArray(o.material) ? o.material : [o.material];
      for (const m of mats) {
        if (!m) continue;
        // レンダラーは outputEncoding 未設定(リニア出力) → テクスチャをリニア扱いに揃えて暗化を防ぐ
        if (T && T.LinearEncoding !== undefined) {
          for (const k of ['map', 'emissiveMap']) if (m[k]) { m[k].encoding = T.LinearEncoding; m[k].needsUpdate = true; }
        }
        // 環境マップが無いので強い金属感は暗く沈む → 上限を設ける
        if (m.isMeshStandardMaterial && m.metalness > 0.25) m.metalness = 0.25;
        m.needsUpdate = true;
      }
    });
  }

  function hasMesh(root) {
    let n = 0;
    if (root && typeof root.traverse === 'function') root.traverse((o) => { if (o.isMesh) n++; });
    return n > 0;
  }

  function startLoad(id) {
    let rec = recs.get(id);
    if (rec) return rec;
    rec = { state: 'loading', proto: null, glb: null, collision: null };
    recs.set(id, rec);
    const info = resolve(id);

    // 当たり判定JSON(モデルとは独立に並行読込。失敗しても表示には影響しない)
    rec.collision = (global.GameExt && global.GameExt.collision && global.GameExt.collision.load)
      ? Promise.resolve(global.GameExt.collision.load(id, info.colUrl)).catch(() => false)
      : Promise.resolve(false);

    rec.glb = new Promise((resolve) => {
      const T = global.THREE;
      let done = false, timer = null;
      const finish = () => { if (timer) clearTimeout(timer); resolve(rec.state); };
      if (!T || !T.GLTFLoader) {
        rec.state = 'failed'; warn(id + ': GLTFLoader がありません。外部モデルを使わず従来モデルで続行します');
        return finish();
      }
      timer = setTimeout(() => {
        if (done) return;
        rec.state = 'failed'; warn(id + ': ' + info.glbUrl + ' の読込がタイムアウトしました(後から届けば差し替えます)');
        finish();
      }, opts.glbTimeoutMs);
      try {
        new T.GLTFLoader().load(info.glbUrl, (gltf) => {
          done = true;
          try {
            if (!gltf || !gltf.scene || !hasMesh(gltf.scene)) throw new Error('メッシュがありません');
            fixMaterials(gltf.scene);
            rec.proto = gltf.scene; rec.state = 'ready';
            flush(id);
          } catch (e) { rec.state = 'failed'; warn(id + ': ' + info.glbUrl + ' を使用できません (' + (e && e.message ? e.message : e) + ')'); }
          finish();
        }, undefined, (e) => {
          done = true; rec.state = 'failed';
          warn(id + ': ' + info.glbUrl + ' を読めません (' + (e && e.message ? e.message : e) + ')');
          finish();
        });
      } catch (e) { done = true; rec.state = 'failed'; warn(id + ': ' + (e && e.message ? e.message : e)); finish(); }
    });
    return rec;
  }

  // ------------------------------------------------------------ 取り付け
  function fitModel(m, info) {
    const T = global.THREE;
    m.rotation.y = (info.rotationY || 0) * Math.PI / 180;
    m.scale.setScalar(1); m.position.copy(new T.Vector3(0, 0, 0));
    m.updateMatrixWorld(true);
    const f = info.fit || {};
    if (f.mode === 'scale') m.scale.setScalar(f.scale || 1);
    else {
      const sz = new T.Box3().setFromObject(m).getSize(new T.Vector3());
      const mx = Math.max(sz.x, sz.y, sz.z);
      if (mx > 1e-6) m.scale.setScalar((f.size || 11) / mx);
    }
    m.updateMatrixWorld(true);
    if (f.recenter !== false) {
      const c = new T.Box3().setFromObject(m).getCenter(new T.Vector3());
      m.position.copy(c).negate();
    }
    if (info.offset) m.position.copy(new T.Vector3(m.position.x + info.offset[0], m.position.y + info.offset[1], m.position.z + info.offset[2]));
    m.updateMatrixWorld(true);
  }

  const isL = (n) => /_L$/.test(n), isR = (n) => /_R$/.test(n);

  // 翼/尾翼のグループ化・プロペラ・炎 (GLBのノード名ベース。失敗しても表示は続行)
  function setupParts(m, target, info) {
    const T = global.THREE;
    if (!T || !T.Group || typeof m.traverse !== 'function') return;
    const byName = {};
    m.traverse((o) => { if (o.name) byName[o.name] = o; });
    const ud = target.userData;
    const vp = info.visualParts || {};
    const groupOf = (nodes, name) => {
      nodes = nodes.filter((o) => o && o.parent);
      if (!nodes.length) return null;
      const g = new T.Group(); g.name = name;
      const parent = nodes[0].parent;
      parent.add(g);
      for (const o of nodes) { if (o.parent === parent) g.add(o); }
      return g;
    };
    const all = Object.keys(byName).map((k) => byName[k]);
    const sel = (re, side) => all.filter((o) => re.test(o.name) && (side === 'L' ? isL(o.name) : isR(o.name)));
    const WING = /^(Wing|Nacelle|Propeller|Decal_Wing|TipTank|GearPod)/;
    const wl = vp.wingL ? [byName[vp.wingL]] : sel(WING, 'L');
    const wr = vp.wingR ? [byName[vp.wingR]] : sel(WING, 'R');
    const tl = vp.tail ? [byName[vp.tail]] : all.filter((o) => /^(Htail|Fin)/.test(o.name));
    const props = all.filter((o) => /^Propeller/.test(o.name));
    const nozzles = all.filter((o) => /^Nozzle/.test(o.name));

    // 炎は分類前(=GLB生寸法のローカル座標)で位置を決める。mはまだ恒等変換
    const burners = [];
    if (T.ConeGeometry && T.MeshBasicMaterial && T.Mesh) {
      for (const nz of nozzles) {
        const b = new T.Box3().setFromObject(nz);
        if (b.isEmpty()) continue;
        const c = b.getCenter(new T.Vector3()), s = b.getSize(new T.Vector3());
        const r = Math.max(0.02, Math.min(s.x, s.y) * 0.42);
        const geo = new T.ConeGeometry(r, r * 5.5, 10, 1, true);
        geo.translate(0, r * 2.75, 0);
        const mat = new T.MeshBasicMaterial({ color: 0xffa040, transparent: true, opacity: 0.8,
          blending: T.AdditiveBlending, depthWrite: false, side: T.DoubleSide });
        const f = new T.Mesh(geo, mat);
        f.rotation.x = -Math.PI / 2; f.position.set(c.x, c.y, b.min.z); f.frustumCulled = false;
        burners.push(f);
      }
    }
    const gl = groupOf(wl, 'wingL'), gr = groupOf(wr, 'wingR'), gt = groupOf(tl, 'tail');
    if (gl) ud.wingL = gl;
    if (gr) ud.wingR = gr;
    if (gt) ud.tail = gt;
    if (props.length) {
      ud.propeller = { rotation: {
        get z() { return props[0].rotation.z; },
        set z(v) { for (const p of props) p.rotation.z = v; },
      } };
    } else delete ud.propeller;
    if (burners.length) { for (const f of burners) m.add(f); ud.burners = burners; } else delete ud.burners;
  }

  function swap(target, id, tok) {
    const rec = recs.get(id);
    if (!rec || !rec.proto) return;
    if (target.userData.__glbTok !== tok) return;          // 機種変更などで古くなった要求
    if (!target.parent) return;                            // 破棄済みの機体には何もしない
    const info = resolve(id);
    const m = rec.proto.clone(true);
    fitModel(m, info);
    try { setupParts(m, target, info); } catch (e) { warn(id + ': 部位の自動設定に失敗 (' + (e && e.message ? e.message : e) + ')'); }
    for (const c of (target.userData.__procChildren || [])) target.remove(c);   // 手続き生成パーツを撤去
    target.add(m);
    target.userData.glbModel = m;
  }

  function flush(id) {
    const list = pending.get(id);
    if (!list) return;
    pending.delete(id);
    for (const p of list) { try { swap(p.target, id, p.tok); } catch (e) { warn(id + ': 差し替えに失敗 (' + (e && e.message ? e.message : e) + ')'); } }
  }

  function attach(target, id) {
    if (!target || !id) return;
    try {
      const ud = target.userData = target.userData || {};
      if (ud.glbModel) { target.remove(ud.glbModel); ud.glbModel = null; }   // 再適用(機種変更)
      const tok = {};
      ud.__glbTok = tok;
      ud.__procChildren = target.children.slice();         // この時点の子=手続き生成パーツ(後付けのギア等は残す)
      const go = () => {
        const rec = startLoad(id);
        if (rec.state === 'ready') { swap(target, id, tok); return; }
        (pending.get(id) || pending.set(id, []).get(id)).push({ target, tok });
      };
      if (manifestLoaded || initP) { (initP || Promise.resolve()).then(go); } else init().then(go);
    } catch (e) { warn(id + ': attach 失敗 (' + (e && e.message ? e.message : e) + ')'); }
  }

  // ------------------------------------------------------------ 状態・待機
  function status(id) { const r = recs.get(id); return r ? r.state : 'idle'; }

  function prefetch(ids) {
    return init().then(() => Promise.all((ids || []).filter(Boolean).map((id) => { const r = startLoad(id); return Promise.all([r.glb, r.collision]); })));
  }

  function whenReady(ids, timeoutMs) {
    const list = Array.from(new Set((ids || []).filter(Boolean)));
    const T = (timeoutMs == null) ? 8000 : timeoutMs;
    let timedOut = false, timer = null;
    const work = init().then(() => Promise.all(list.map((id) => { const r = startLoad(id); return Promise.all([r.glb, r.collision]); })));
    const limit = new Promise((res) => { timer = setTimeout(() => { timedOut = true; res(); }, T); });
    return Promise.race([work, limit]).catch(() => {}).then(() => {
      clearTimeout(timer);
      const out = { ready: [], failed: [], pending: [], timedOut };
      for (const id of list) { const s = status(id); (s === 'ready' ? out.ready : s === 'failed' ? out.failed : out.pending).push(id); }
      return out;
    });
  }

  function report() {
    const rows = {};
    recs.forEach((r, id) => { rows[id] = { glb: r.state, collision: (global.GameExt.collision && global.GameExt.collision.status(id) || {}).state || '-' }; });
    try { console.table(rows); } catch (e) {}
    return { manifestLoaded, entries: entries.size, models: rows, errors: errors.slice() };
  }

  NS.models = { init, attach, prefetch, whenReady, status, report, errors, isManifestLoaded: () => manifestLoaded, _entries: entries };
  if (typeof module !== 'undefined' && module.exports) module.exports = NS.models;
})(typeof window !== 'undefined' ? window : globalThis);
