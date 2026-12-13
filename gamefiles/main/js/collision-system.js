/* =====================================================================
 * js/collision-system.js  —  SKY THUNDER 外部当たり判定 (models/*.json)
 *
 *  index.html から GameExt.collision.* として呼ばれる:
 *    segmentHit(ac, a, b)   弾の線分 a→b が機体に当たるか
 *                           null=この機体の判定データ無し(従来の球判定へ) / true / false
 *                           true のとき GameExt.collision.lastHit に着弾位置 {x,y,z,part}
 *    bodyOverlap(a, b)      機体同士の接触  null=データ無し / true / false
 *    partAt(ac, worldPos)   着弾位置の部位 {module, damageMultiplier, id} または null
 *    enableDebug(scene) / debugUpdate(aircrafts)   ?colDebug=1 で判定を可視化
 *
 *  JSON座標系: +Z=機首 / +Y=上 / +X=左翼 / 原点=モデル中心 / 最大寸法11m基準。
 *  実機の大きさは ac.mesh.scale (spec.meshScale) 倍して扱う。
 *  margin.player / margin.ai は「被弾側がプレイヤー/AIのときの判定の太らせ量(m)」。
 * ===================================================================== */
(function () {
  'use strict';
  const G = (window.GameExt = window.GameExt || {});
  const T = window.THREE;

  const defs = {};                    // id -> 前処理済み定義 | false(データ無し)
  const lastHit = { x: 0, y: 0, z: 0, part: '' };
  let debugOn = false, debugScene = null;

  const DEG = Math.PI / 180;
  const _q = new T.Quaternion(), _p = new T.Vector3(), _a = new T.Vector3(), _b = new T.Vector3();

  // ------------------------------------------------------------ 定義の前処理
  function axisVec(ax) {
    return ax === 'x' ? new T.Vector3(1, 0, 0) : ax === 'y' ? new T.Vector3(0, 1, 0) : new T.Vector3(0, 0, 1);
  }

  function getDef(id) {
    if (id in defs) return defs[id] || null;
    const raw = G.models && G.models.collisionData ? G.models.collisionData(id) : null;
    if (!raw || !Array.isArray(raw.colliders) || !raw.colliders.length) {
      // まだ読み込み中かもしれないので false を固定せず、毎回問い合わせる(軽い)
      return null;
    }
    const m = raw.margin || {};
    const def = {
      name: raw.name || id,
      mPlayer: m.player != null ? m.player : 1.5,
      mAi: m.ai != null ? m.ai : 3.2,
      mBody: m.body != null ? m.body : 1.5,
      cols: [], radius: 0,
    };
    for (const c of raw.colliders) {
      const pos = new T.Vector3().fromArray(c.position || [0, 0, 0]);
      const rot = c.rotation || [0, 0, 0];
      const q = new T.Quaternion().setFromEuler(new T.Euler(rot[0] * DEG, rot[1] * DEG, rot[2] * DEG));
      const s = c.size || {};
      const col = {
        id: c.id, type: c.type, module: c.module || c.id, mult: c.damageMultiplier != null ? c.damageMultiplier : 1,
        priority: c.priority != null ? c.priority : 1, pos, q, qi: q.clone().invert(), r: 0, half: 0, hx: 0, hy: 0, hz: 0,
        axis: axisVec(s.axis || 'z'),
        // 接触判定用: コライダー局所の線分(端点)と半径に近似
        capA: new T.Vector3(), capB: new T.Vector3(), capR: 0,
      };
      let ext;
      if (c.type === 'sphere') {
        col.r = s.radius || 0.5; ext = col.r;
        col.capR = col.r;
      } else if (c.type === 'capsule') {
        col.r = s.radius || 0.5;
        col.half = Math.max(0, (s.length || 2 * col.r) / 2 - col.r);   // length は両端込みの全長
        ext = col.half + col.r;
        col.capA.copy(col.axis).multiplyScalar(-col.half); col.capB.copy(col.axis).multiplyScalar(col.half);
        col.capR = col.r;
      } else {   // box
        col.hx = (s.x || 1) / 2; col.hy = (s.y || 1) / 2; col.hz = (s.z || 1) / 2;
        ext = Math.hypot(col.hx, col.hy, col.hz);
        // 最長軸に沿ったカプセルで近似 (翼=横長)
        const h = [col.hx, col.hy, col.hz], ai = h.indexOf(Math.max(h[0], h[1], h[2]));
        const others = h.filter((_, i) => i !== ai);
        col.capR = Math.max(others[0], others[1]) * 0.8;
        const v = [0, 0, 0]; v[ai] = Math.max(0, h[ai] - col.capR);
        col.capA.set(-v[0], -v[1], -v[2]); col.capB.set(v[0], v[1], v[2]);
      }
      // 接触用端点を機体ローカルへ(コライダーの回転・位置を反映)
      col.wA = col.capA.clone().applyQuaternion(q).add(pos);
      col.wB = col.capB.clone().applyQuaternion(q).add(pos);
      def.radius = Math.max(def.radius, pos.length() + ext);
      def.cols.push(col);
    }
    defs[id] = def;
    return def;
  }

  // ------------------------------------------------------------ 幾何ヘルパ
  function clamp01(v) { return v < 0 ? 0 : v > 1 ? 1 : v; }

  // 線分 p1-q1 と p2-q2 の最近接 (Ericson)。s,t と距離² を返す
  const _d1 = new T.Vector3(), _d2 = new T.Vector3(), _r = new T.Vector3();
  const seg = { s: 0, t: 0, d2: 0 };
  function segSeg(p1, q1, p2, q2) {
    _d1.subVectors(q1, p1); _d2.subVectors(q2, p2); _r.subVectors(p1, p2);
    const a = _d1.dot(_d1), e = _d2.dot(_d2), f = _d2.dot(_r);
    let s, t;
    if (a <= 1e-9 && e <= 1e-9) { s = t = 0; }
    else if (a <= 1e-9) { s = 0; t = clamp01(f / e); }
    else {
      const c = _d1.dot(_r);
      if (e <= 1e-9) { t = 0; s = clamp01(-c / a); }
      else {
        const b = _d1.dot(_d2), den = a * e - b * b;
        s = den > 1e-9 ? clamp01((b * f - c * e) / den) : 0;
        t = (b * s + f) / e;
        if (t < 0) { t = 0; s = clamp01(-c / a); }
        else if (t > 1) { t = 1; s = clamp01((b - c) / a); }
      }
    }
    _a.copy(_d1).multiplyScalar(s).add(p1);
    _b.copy(_d2).multiplyScalar(t).add(p2);
    seg.s = s; seg.t = t; seg.d2 = _a.distanceToSquared(_b);
    return seg;
  }

  // 点→線分の距離²
  function ptSegD2(p, a, b) {
    _d1.subVectors(b, a);
    const l2 = _d1.lengthSq();
    const t = l2 > 1e-12 ? clamp01(_r.subVectors(p, a).dot(_d1) / l2) : 0;
    return _r.copy(_d1).multiplyScalar(t).add(a).distanceToSquared(p);
  }

  // コライダー(スケール s、太らせ量 m)に対する線分 a→b(機体ローカル座標)の最初の交差 t(0..1)。無ければ -1
  const _la = new T.Vector3(), _lb = new T.Vector3(), _ax0 = new T.Vector3(), _ax1 = new T.Vector3(), _pc = new T.Vector3();
  function hitT(col, s, m, a, b) {
    _pc.copy(col.pos).multiplyScalar(s);
    _la.subVectors(a, _pc).applyQuaternion(col.qi);
    _lb.subVectors(b, _pc).applyQuaternion(col.qi);
    if (col.type === 'box') {
      const hx = col.hx * s + m, hy = col.hy * s + m, hz = col.hz * s + m;
      let t0 = 0, t1 = 1;
      const A = [_la.x, _la.y, _la.z], B = [_lb.x, _lb.y, _lb.z], H = [hx, hy, hz];
      for (let i = 0; i < 3; i++) {
        const d = B[i] - A[i];
        if (Math.abs(d) < 1e-9) { if (A[i] < -H[i] || A[i] > H[i]) return -1; continue; }
        let u = (-H[i] - A[i]) / d, v = (H[i] - A[i]) / d;
        if (u > v) { const w = u; u = v; v = w; }
        if (u > t0) t0 = u; if (v < t1) t1 = v;
        if (t0 > t1) return -1;
      }
      return t0;
    }
    const R = col.r * s + m;
    if (col.type === 'sphere') { _ax0.set(0, 0, 0); _ax1.set(0, 0, 0); }
    else {
      const h = col.half * s;
      _ax0.copy(col.axis).multiplyScalar(-h); _ax1.copy(col.axis).multiplyScalar(h);
    }
    // 近接距離テスト → 入口 t は二分探索(カプセル=軸線分からの距離 ≤ R)
    const r = segSeg(_la, _lb, _ax0, _ax1);
    if (r.d2 > R * R) return -1;
    if (ptSegD2(_la, _ax0, _ax1) <= R * R) return 0;      // 始点が既に内側
    let lo = 0, hi = r.s;                                  // hi は内側
    for (let i = 0; i < 14; i++) {
      const mid = (lo + hi) / 2;
      _p.copy(_lb).sub(_la).multiplyScalar(mid).add(_la);
      if (ptSegD2(_p, _ax0, _ax1) <= R * R) hi = mid; else lo = mid;
    }
    return hi;
  }

  // 局所点 p(コライダー座標・スケール s)から表面までの符号付き距離(負=内側)
  const _pl = new T.Vector3(), _c0 = new T.Vector3(), _c1 = new T.Vector3();
  function signedDist(col, s, pLocal) {
    _pl.copy(pLocal).sub(_pc.copy(col.pos).multiplyScalar(s)).applyQuaternion(col.qi);
    if (col.type === 'sphere') return _pl.length() - col.r * s;
    if (col.type === 'capsule') {
      const h = col.half * s;
      _c0.copy(col.axis).multiplyScalar(-h); _c1.copy(col.axis).multiplyScalar(h);
      return Math.sqrt(ptSegD2(_pl, _c0, _c1)) - col.r * s;
    }
    const qx = Math.abs(_pl.x) - col.hx * s, qy = Math.abs(_pl.y) - col.hy * s, qz = Math.abs(_pl.z) - col.hz * s;
    const out = Math.hypot(Math.max(qx, 0), Math.max(qy, 0), Math.max(qz, 0));
    return out + Math.min(Math.max(qx, qy, qz), 0);
  }

  // ------------------------------------------------------------ 座標変換
  const _iq = new T.Quaternion(), _wa = new T.Vector3(), _wb = new T.Vector3();
  function scaleOf(ac) {
    const s = ac.mesh && ac.mesh.scale ? ac.mesh.scale.x : 1;
    return s > 0 ? s : 1;
  }
  function toLocal(ac, w, out) {
    return out.copy(w).sub(ac.pos).applyQuaternion(_iq.copy(ac.quat).invert());
  }
  function idOf(ac) { return ac && ac.spec ? ac.spec.id : null; }

  // ------------------------------------------------------------ 公開関数
  function segmentHit(ac, a, b) {
    const def = getDef(idOf(ac));
    if (!def) return null;
    const s = scaleOf(ac), m = ac.isPlayer ? def.mPlayer : def.mAi;
    // 大まかな範囲で足切り
    const R = def.radius * s + m;
    if (ptSegD2(ac.pos, a, b) > R * R) return false;
    toLocal(ac, a, _wa); toLocal(ac, b, _wb);
    const la = _wa.clone(), lb = _wb.clone();
    let best = 2, bestId = '';
    for (const col of def.cols) {
      const t = hitT(col, s, m, la, lb);
      if (t >= 0 && t < best) { best = t; bestId = col.id; }
    }
    if (best > 1) return false;
    lastHit.x = a.x + (b.x - a.x) * best; lastHit.y = a.y + (b.y - a.y) * best; lastHit.z = a.z + (b.z - a.z) * best;
    lastHit.part = bestId;
    return true;
  }

  const _qa = new T.Quaternion();
  const capA = new T.Vector3(), capB = new T.Vector3(), capC = new T.Vector3(), capD = new T.Vector3();
  function bodyOverlap(A, B) {
    const da = getDef(idOf(A)), db = getDef(idOf(B));
    if (!da || !db) return null;
    const sa = scaleOf(A), sb = scaleOf(B);
    const reach = da.radius * sa + db.radius * sb;
    if (A.pos.distanceToSquared(B.pos) > reach * reach) return false;
    const margin = Math.max(da.mBody, db.mBody) * 0.5;
    _qa.copy(B.quat);
    for (const ca of da.cols) {
      capA.copy(ca.wA).multiplyScalar(sa).applyQuaternion(A.quat).add(A.pos);
      capB.copy(ca.wB).multiplyScalar(sa).applyQuaternion(A.quat).add(A.pos);
      for (const cb of db.cols) {
        capC.copy(cb.wA).multiplyScalar(sb).applyQuaternion(_qa).add(B.pos);
        capD.copy(cb.wB).multiplyScalar(sb).applyQuaternion(_qa).add(B.pos);
        const lim = ca.capR * sa + cb.capR * sb + margin;
        if (segSeg(capA, capB, capC, capD).d2 <= lim * lim) return true;
      }
    }
    return false;
  }

  const _pw = new T.Vector3();
  function partAt(ac, worldPos) {
    const def = getDef(idOf(ac));
    if (!def || !worldPos) return null;
    const s = scaleOf(ac);
    toLocal(ac, worldPos, _pw);
    let inside = null, nearest = null, nd = Infinity;
    for (const col of def.cols) {
      const d = signedDist(col, s, _pw);
      if (d <= 0) {
        if (!inside || col.priority > inside.priority) inside = col;     // 内側同士は priority の高い部位
      } else if (d < nd) { nd = d; nearest = col; }
    }
    const hit = inside || nearest;
    return hit ? { module: hit.module, damageMultiplier: hit.mult, id: hit.id } : null;
  }

  // ------------------------------------------------------------ デバッグ表示 (?colDebug=1)
  const dbgColor = { fuselage: 0x3fa9f5, engine: 0xff7043, controls: 0xffeb3b, fuelTank: 0xab47bc, wingL: 0x66bb6a, wingR: 0x66bb6a, hTail: 0xef5350, vTail: 0xef5350 };
  function buildDebug(def, s) {
    const g = new T.Group();
    g.name = '__colDebug';
    for (const col of def.cols) {
      const mat = new T.MeshBasicMaterial({ color: dbgColor[col.module] || 0xffffff, wireframe: true, transparent: true, opacity: 0.7, depthTest: false });
      let geo;
      if (col.type === 'sphere') geo = new T.SphereGeometry(col.r, 12, 8);
      else if (col.type === 'capsule') {
        geo = new T.CylinderGeometry(col.r, col.r, col.half * 2 + col.r * 2, 12, 1);
        // CylinderGeometry は Y 軸 → 軸方向へ向ける
        if (col.axis.z) geo.rotateX(Math.PI / 2); else if (col.axis.x) geo.rotateZ(Math.PI / 2);
      } else geo = new T.BoxGeometry(col.hx * 2, col.hy * 2, col.hz * 2);
      const mesh = new T.Mesh(geo, mat);
      mesh.position.copy(col.pos); mesh.quaternion.copy(col.q); mesh.renderOrder = 999;
      g.add(mesh);
    }
    return g;
  }
  function enableDebug(scene) { debugOn = true; debugScene = scene; }
  function debugUpdate(list) {
    if (!debugOn || !list) return;
    for (const ac of list) {
      if (!ac || !ac.mesh) continue;
      const def = getDef(idOf(ac));
      let g = ac.mesh.userData.__colDbg;
      if (def && !g) { g = buildDebug(def, 1); ac.mesh.userData.__colDbg = g; ac.mesh.add(g); }
      if (g) g.visible = !!ac.alive;
    }
  }

  G.collision = { segmentHit, bodyOverlap, partAt, enableDebug, debugUpdate, lastHit, getDef };
})();
