/* =====================================================================
 * js/model-loader.js  —  SKY THUNDER 外部機体モデル(GLB)ローダー
 *
 *  index.html から GameExt.models.* として呼ばれる:
 *    init()                 models/models.json を読み込む
 *    prefetch(ids)          指定機体のGLB/当たり判定JSONを先読み
 *    whenReady(ids)         先読み完了で解決する Promise (失敗しても resolve)
 *    attach(target, id)     createPlaneMesh() が作った Group を GLB モデルに差し替える
 *    collisionData(id)      当たり判定JSON(生データ)  ※collision-system.js が参照
 *
 *  GLB規約 (bomber_attacker_models): +Z=機首 / +Y=上 / +X=左翼 / 実寸(m)
 *  ゲーム内では最大寸法 11m に正規化し、原点をバウンディングボックス中心に置く
 *  (当たり判定JSONと同じ座標系)。機体ごとの拡大(spec.meshScale)は
 *  ゲーム側が mesh.scale で掛ける。
 *
 *  読み込み失敗・ファイル欠落時は何もせず、従来の手続き生成モデルのまま動く。
 * ===================================================================== */
(function () {
  'use strict';
  const G = (window.GameExt = window.GameExt || {});

  const state = {
    cfg: null,            // models.json
    initP: null,          // init() の Promise
    entries: {},          // id -> { glb, collision }
    glb: {},              // id -> { promise, status:'loading'|'ready'|'failed', proto }
    col: {},              // id -> { promise, data }
    pending: {},          // id -> [target, ...]   GLB到着待ちの attach
    warned: false,
  };

  function warn(msg, e) {
    if (state.warned && !e) return;
    state.warned = true;
    console.warn('[GameExt.models] ' + msg, e || '');
  }

  function url(file) {
    const base = (state.cfg && state.cfg.baseDir) || 'models/';
    return base + file;
  }

  // ---------------------------------------------------------------- init
  function init() {
    if (state.initP) return state.initP;
    state.initP = fetch('models/models.json', { cache: 'no-cache' })
      .then((r) => { if (!r.ok) throw new Error('HTTP ' + r.status); return r.json(); })
      .then((cfg) => { state.cfg = cfg; state.entries = cfg.models || {}; return cfg; })
      .catch((e) => {
        state.entries = {};
        warn('models/models.json を読めません。手続き生成モデルのまま動作します。' +
          ' (file:// で開いている場合は serve.bat / serve.sh でローカルサーバー経由にしてください)', e);
        return null;
      });
    return state.initP;
  }

  // ---------------------------------------------------------------- collision JSON
  function loadCollision(id) {
    if (state.col[id]) return state.col[id].promise;
    const ent = state.entries[id];
    const rec = (state.col[id] = { data: null, promise: null });
    if (!ent || !ent.collision) { rec.promise = Promise.resolve(null); return rec.promise; }
    rec.promise = fetch(url(ent.collision))
      .then((r) => { if (!r.ok) throw new Error('HTTP ' + r.status); return r.json(); })
      .then((j) => { rec.data = j; return j; })
      .catch((e) => { warn('当たり判定JSONを読めません: ' + ent.collision, e); return null; });
    return rec.promise;
  }

  // ---------------------------------------------------------------- GLB
  function fixMaterials(root) {
    const T = window.THREE;
    root.traverse((o) => {
      if (!o.isMesh) return;
      o.frustumCulled = false;   // logarithmicDepthBuffer + 大型機での取りこぼし防止
      const mats = Array.isArray(o.material) ? o.material : [o.material];
      for (const m of mats) {
        if (!m) continue;
        // 本ゲームのレンダラーは outputEncoding 未設定(リニア出力)。
        // sRGBのまま渡すと暗くなるので、テクスチャはリニア扱いに揃える。
        for (const k of ['map', 'emissiveMap']) {
          if (m[k]) { m[k].encoding = T.LinearEncoding; m[k].needsUpdate = true; }
        }
        // 環境マップが無いので金属感の強い材質は暗く沈む → 上限を設ける
        if (m.isMeshStandardMaterial && m.metalness > 0.25) m.metalness = 0.25;
        m.needsUpdate = true;
      }
    });
  }

  function loadGlb(id) {
    if (state.glb[id]) return state.glb[id].promise;
    const ent = state.entries[id];
    const rec = (state.glb[id] = { status: 'loading', proto: null, promise: null });
    if (!ent || !ent.glb || !window.THREE || !window.THREE.GLTFLoader) {
      rec.status = 'failed'; rec.promise = Promise.resolve(null); return rec.promise;
    }
    rec.promise = new Promise((resolve) => {
      new window.THREE.GLTFLoader().load(
        url(ent.glb),
        (gltf) => {
          try {
            rec.proto = buildProto(gltf.scene, (state.cfg && state.cfg.modelSize) || 11);
            rec.status = 'ready';
            flushPending(id);
          } catch (e) { rec.status = 'failed'; warn('GLB処理に失敗: ' + ent.glb, e); }
          resolve(rec.proto);
        },
        undefined,
        (e) => { rec.status = 'failed'; warn('GLBを読めません: ' + ent.glb, e); resolve(null); }
      );
    });
    return rec.promise;
  }

  // 正規化済みの「原型」を作る: 最大寸法 size(m)、原点=バウンディングボックス中心
  function buildProto(scene, size) {
    const T = window.THREE;
    fixMaterials(scene);
    scene.updateMatrixWorld(true);
    const box = new T.Box3().setFromObject(scene);
    const dim = box.getSize(new T.Vector3());
    const ctr = box.getCenter(new T.Vector3());
    const k = size / Math.max(dim.x, dim.y, dim.z, 1e-6);
    const holder = new T.Group();
    holder.name = 'ExtModel';
    scene.scale.multiplyScalar(k);
    scene.position.copy(ctr).multiplyScalar(-k);
    holder.add(scene);
    holder.updateMatrixWorld(true);
    return { holder, k };
  }

  // ---------------------------------------------------------------- 差し替え
  function isLeft(n) { return /_L$/.test(n); }
  function isRight(n) { return /_R$/.test(n); }

  function instantiate(proto) {
    const T = window.THREE;
    const inst = proto.holder.clone(true);
    const root = inst.children[0];                 // GLTFのシーン(正規化スケール付き)
    const wingL = new T.Group(), wingR = new T.Group(), tailG = new T.Group();
    wingL.name = 'wingL'; wingR.name = 'wingR'; tailG.name = 'tail';
    const props = [], nozzles = [];

    // 名前で部位に振り分け(翼・エンジンナセル・プロペラ・翼面マーキングは翼ごと、尾翼類は tail)
    // GLB最上位ノード('01_Ki-48'等)の子だけを移動対象にする
    const top = root.children.length === 1 && root.children[0].children.length ? root.children[0] : root;
    for (const o of top.children.slice()) {
      const n = o.name || '';
      if (/^Propeller/.test(n)) props.push(o);
      if (/^Nozzle/.test(n)) nozzles.push(o);
      if (/^(Wing|Nacelle|Propeller|Decal_Wing|TipTank|GearPod)/.test(n)) {
        if (isLeft(n)) wingL.add(o); else if (isRight(n)) wingR.add(o);
      } else if (/^(Htail|Fin)/.test(n)) {
        tailG.add(o);
      }
    }
    top.add(wingL, wingR, tailG);
    return { inst, top, wingL, wingR, tailG, props, nozzles };
  }

  // ノズル後端に炎メッシュ(ゲーム側が scale.y を増減する)を作る
  function makeBurners(parts, proto) {
    const T = window.THREE;
    const list = [];
    for (const nz of parts.nozzles) {
      const b = new T.Box3().setFromObject(nz);
      if (b.isEmpty()) continue;
      // 世界座標 → 機体ローカル(inst は原点・無回転なので同値)
      const c = b.getCenter(new T.Vector3()), s = b.getSize(new T.Vector3());
      const r = Math.max(0.12, Math.min(s.x, s.y) * 0.42);
      const geo = new T.ConeGeometry(r, r * 5.5, 10, 1, true);
      geo.translate(0, r * 2.75, 0);                    // 底面が原点、先端が +Y
      const mat = new T.MeshBasicMaterial({
        color: 0xffa040, transparent: true, opacity: 0.8,
        blending: T.AdditiveBlending, depthWrite: false, side: T.DoubleSide,
      });
      const m = new T.Mesh(geo, mat);
      m.rotation.x = -Math.PI / 2;                      // +Y → -Z(機体後方)
      m.position.set(c.x, c.y, b.min.z);
      m.frustumCulled = false;
      parts.inst.add(m);
      list.push(m);
    }
    return list;
  }

  function applyModel(target, id) {
    const rec = state.glb[id];
    if (!rec || rec.status !== 'ready' || !target) return;
    if (target.userData.__extModelId === id && target.userData.__extModelObj) return;   // 二重適用防止
    const T = window.THREE;

    // 手続き生成の子(attach時点のスナップショット)を撤去 → 後から付くギア等は残る
    const old = target.userData.__procChildren || [];
    for (const c of old) target.remove(c);
    if (target.userData.__extModelObj) target.remove(target.userData.__extModelObj);

    const parts = instantiate(rec.proto);
    parts.inst.updateMatrixWorld(true);                // 親に付ける前に実行 → ノズル位置は機体ローカル値
    const burners = makeBurners(parts, rec.proto);
    target.add(parts.inst);
    target.userData.__extModelId = id;
    target.userData.__extModelObj = parts.inst;

    const ud = target.userData;
    ud.wingL = parts.wingL; ud.wingR = parts.wingR; ud.tail = parts.tailG;

    // プロペラ: ゲーム側は userData.propeller.rotation.z を加算するだけ → 全プロペラへ反映するプロキシ
    if (parts.props.length) {
      const props = parts.props;
      ud.propeller = { rotation: {
        get z() { return props[0].rotation.z; },
        set z(v) { for (const p of props) p.rotation.z = v; },
      } };
    } else {
      delete ud.propeller;
    }
    if (burners.length) ud.burners = burners; else delete ud.burners;
    ud.extModel = true;
  }

  function flushPending(id) {
    const list = state.pending[id];
    if (!list) return;
    delete state.pending[id];
    for (const t of list) { try { applyModel(t, id); } catch (e) { warn('モデル適用に失敗: ' + id, e); } }
  }

  // ---------------------------------------------------------------- 公開API
  function attach(target, id) {
    if (!target || !id) return;
    try {
      // この時点の子 = 手続き生成パーツ。GLB適用時に撤去する
      target.userData.__procChildren = target.children.slice();
      target.userData.__extModelObj = null;
      target.userData.__extModelId = null;
      const go = () => {
        if (!state.entries[id]) return;
        const rec = state.glb[id];
        if (rec && rec.status === 'ready') { applyModel(target, id); return; }
        if (rec && rec.status === 'failed') return;
        (state.pending[id] = state.pending[id] || []).push(target);
        loadGlb(id); loadCollision(id);
      };
      if (state.cfg) go(); else init().then(go);
    } catch (e) { warn('attach失敗: ' + id, e); }
  }

  function prefetch(ids) {
    return whenReady(ids);
  }

  function whenReady(ids) {
    const list = Array.from(new Set((ids || []).filter(Boolean)));
    const all = init().then(() => Promise.all(list.map((id) => Promise.all([loadGlb(id), loadCollision(id)]))));
    const timeout = new Promise((res) => setTimeout(res, 20000));   // 回線不良でも出撃を止めない
    return Promise.race([all, timeout]).then(() => undefined, () => undefined);
  }

  function collisionData(id) {
    const r = state.col[id];
    return r ? r.data : null;
  }

  function hasModel(id) { return !!state.entries[id]; }

  G.models = { init, attach, prefetch, whenReady, collisionData, hasModel, _state: state };
})();
