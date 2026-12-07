/* =====================================================================
 * hangar.js  -  格納庫ロビー (War Thunder風)
 *
 *  - 格納庫専用マップ(maps/hangar.glb)の3Dシーンに、搭乗員スロットの機体をターンテーブル上に表示
 *    (ドラッグで回転 / ホイールでズーム / 放置で自動回転)
 *  - 左: 搭乗員スロット(3枠) + 機体の変更   右: 機体情報 + 追加武装(ペイロード)エディタ
 *  - 下: 出撃ボタン   試合後: リザルト画面 → 格納庫へ戻る
 *  - 失敗(GLB無し等)しても、簡易の床で表示を続ける。モジュール自体が初期化に失敗した場合は
 *    available=false となり、ゲームは従来のメニューで動作する。
 *
 *  ホスト(index.html)が window.GameExt.host に提供するもの:
 *    getSave() save() planes() getPlane(id) nations gen mkMsl MSL_LIB clampLoadout getEffectiveConfig
 *    createPlaneMesh(team, spec, hasAnyMsl)  openTree()  requestSortie()
 * ===================================================================== */
(function (global) {
  'use strict';
  const NS = global.GameExt = global.GameExt || {};

  // ------------------------------------------------------------------
  // 純粋なヘルパ (Nodeでテスト可能)
  // ------------------------------------------------------------------
  /** 翼下のミサイル配置: count本を左右交互に翼幅の内側から外側へ。座標は機体中心基準の比率 */
  function layoutPylons(count, span) {
    const out = []; const n = Math.max(0, Math.min(count | 0, 16));
    for (let i = 0; i < n; i++) {
      const pair = Math.floor(i / 2), side = (i % 2 === 0) ? 1 : -1;
      const x = side * Math.min(0.46 * span, (0.13 + 0.075 * pair) * span);
      out.push({ x, level: pair % 2 });     // level: 内側/外側で高さを少し変えて重なりを避ける
    }
    return out;
  }
  function fmtMissile(m) {
    if (!m) return '-';
    const kind = m.t === 'IR' ? '赤外線' : (m.t === 'SARH' ? 'SARH(セミアクティブ)' : 'ARH(アクティブ)');
    return `${m.g}G / ${kind} / 射程 ${(m.range / 1000).toFixed(m.range % 1000 ? 1 : 0)}km` + (m.t === 'IR' ? ` / IRCCM ${Math.round(m.irccm * 100)}%` : '') + (m.rear ? ' / 後方限定' : '');
  }
  function payloadBar(ir, rad, maxTot) {
    const tot = Math.max(1, maxTot); const used = ir + rad;
    return { irPct: 100 * ir / tot, radPct: 100 * rad / tot, used, maxTot, full: used >= maxTot };
  }
  function fmtTime(sec) { sec = Math.max(0, Math.round(sec)); return `${Math.floor(sec / 60)}:${String(sec % 60).padStart(2, '0')}`; }
  const esc = (s) => String(s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));

  // ------------------------------------------------------------------
  const CSS = `
  #hangarUI, #resultUI { position: fixed; inset: 0; font-family: 'Segoe UI','Meiryo',sans-serif; color: #dbe9ff; user-select: none; }
  #hangarUI { z-index: 20; pointer-events: none; display: none; }
  #resultUI { z-index: 40; display: none; align-items: center; justify-content: center; background: rgba(4,8,14,.78); backdrop-filter: blur(4px); }
  .hg-panel { pointer-events: auto; background: rgba(12,20,32,.86); border: 1px solid rgba(100,175,255,.32); border-radius: 6px; box-shadow: 0 6px 28px rgba(0,0,0,.45); }
  .hg-top { position: absolute; left: 0; right: 0; top: 0; height: 52px; display: flex; align-items: center; gap: 16px; padding: 0 18px; border-radius: 0; border-width: 0 0 1px 0; }
  .hg-title { font-size: 20px; font-weight: 700; letter-spacing: 3px; color: #8fd0ff; } .hg-title small { font-size: 11px; color: #7e94ad; letter-spacing: 1px; margin-left: 8px; }
  .hg-rp { font-family: Consolas,monospace; color: #ffd166; font-size: 16px; margin-left: auto; }
  .hg-btn { background: rgba(35,70,110,.8); color: #dbe9ff; border: 1px solid rgba(110,180,255,.5); border-radius: 4px; padding: 7px 14px; font-size: 13px; cursor: pointer; font-family: inherit; }
  .hg-btn:hover { background: rgba(55,105,160,.9); } .hg-btn:disabled { opacity: .45; cursor: default; }
  .hg-btn.small { padding: 3px 9px; font-size: 12px; }
  .hg-left { position: absolute; left: 14px; top: 66px; width: 300px; padding: 12px; }
  .hg-right { position: absolute; right: 14px; top: 66px; bottom: 112px; width: 372px; padding: 12px 14px; overflow-y: auto; }
  .hg-h { font-size: 12px; letter-spacing: 2px; color: #7fb4e6; border-bottom: 1px solid rgba(100,175,255,.25); padding-bottom: 5px; margin: 0 0 9px; }
  .hg-slot { display: flex; gap: 9px; align-items: center; padding: 8px 9px; margin-bottom: 7px; border: 1px solid rgba(100,175,255,.22); border-radius: 4px; cursor: pointer; background: rgba(20,34,52,.7); }
  .hg-slot:hover { border-color: rgba(140,205,255,.7); } .hg-slot.active { border-color: #ffb347; background: rgba(70,48,18,.65); box-shadow: 0 0 10px rgba(255,179,71,.25); }
  .hg-slot .no { width: 24px; height: 24px; border-radius: 50%; background: #1d3b5c; display: flex; align-items: center; justify-content: center; font-weight: 700; font-size: 13px; flex: none; }
  .hg-slot.active .no { background: #ffb347; color: #2a1a00; } .hg-slot .nm { font-size: 13.5px; font-weight: 600; } .hg-slot .sb { font-size: 11px; color: #8aa2bb; margin-top: 1px; }
  .hg-sel { width: 100%; background: #0e1a2a; color: #dbe9ff; border: 1px solid rgba(110,180,255,.4); border-radius: 4px; padding: 6px; font-size: 13px; font-family: inherit; }
  .hg-note { font-size: 11px; color: #8197ae; margin-top: 6px; line-height: 1.5; }
  .hg-name { font-size: 18px; font-weight: 700; } .hg-role { font-size: 12px; color: #8aa2bb; margin: 2px 0 10px; }
  .hg-stat { display: grid; grid-template-columns: 78px 1fr 62px; gap: 8px; align-items: center; font-size: 12px; margin: 4px 0; }
  .hg-bar { height: 7px; background: #13202f; border-radius: 4px; overflow: hidden; } .hg-bar > i { display: block; height: 100%; background: linear-gradient(90deg,#3d8bd9,#7fd0ff); }
  .hg-val { text-align: right; font-family: Consolas,monospace; color: #cfe5ff; }
  .hg-sec { margin-top: 14px; }
  .hg-pl { height: 12px; background: #13202f; border-radius: 6px; overflow: hidden; display: flex; margin: 4px 0 8px; border: 1px solid rgba(100,175,255,.2); }
  .hg-pl i { display: block; height: 100%; } .hg-pl .ir { background: #e8892b; } .hg-pl .rd { background: #4a90e2; }
  .hg-row { margin: 9px 0 3px; font-size: 12.5px; display: flex; justify-content: space-between; align-items: center; }
  .hg-row b { color: #ffd9a0; } .hg-row.rd b { color: #a6ccff; }
  .hg-cnt { display: flex; align-items: center; gap: 6px; margin-top: 6px; } .hg-cnt .n { min-width: 26px; text-align: center; font-family: Consolas,monospace; font-size: 16px; }
  .hg-info { font-size: 11px; color: #8aa2bb; margin-top: 4px; line-height: 1.45; }
  .hg-bottom { position: absolute; left: 0; right: 386px; bottom: 16px; display: flex; flex-direction: column; align-items: center; gap: 7px; pointer-events: none; }
  .hg-sortie { pointer-events: auto; min-width: 300px; padding: 15px 38px; font-size: 22px; font-weight: 800; letter-spacing: 4px; color: #1a1000; background: linear-gradient(180deg,#ffcf6b,#f2a02a); border: 1px solid #ffe3a3; border-radius: 6px; cursor: pointer; font-family: inherit; box-shadow: 0 4px 22px rgba(242,160,42,.45); }
  .hg-sortie:hover { filter: brightness(1.1); } .hg-sortie:disabled { filter: grayscale(.7) brightness(.7); cursor: default; }
  .hg-sub { pointer-events: none; font-size: 12px; color: #a9c2dd; text-shadow: 0 1px 4px #000; text-align: center; }
  .hg-hint { position: absolute; left: 14px; bottom: 16px; font-size: 11px; color: #7d93aa; text-shadow: 0 1px 3px #000; pointer-events: none; }
  .hg-res { width: min(720px, 94vw); padding: 26px 30px; text-align: center; }
  .hg-res h1 { margin: 0; font-size: 38px; letter-spacing: 6px; } .hg-res h1.win { color: #7dffb0; } .hg-res h1.lose { color: #ff8a80; }
  .hg-res .sub { color: #8aa2bb; font-size: 13px; margin: 4px 0 18px; }
  .hg-grid { display: grid; grid-template-columns: repeat(4, 1fr); gap: 10px; margin: 10px 0; } .hg-cell { background: rgba(20,34,52,.8); border: 1px solid rgba(100,175,255,.2); border-radius: 4px; padding: 10px 4px; }
  .hg-cell b { display: block; font-size: 22px; font-family: Consolas,monospace; color: #fff; } .hg-cell span { font-size: 11px; color: #8aa2bb; }
  .hg-rpbox { margin: 14px 0; padding: 10px; background: rgba(60,48,12,.55); border: 1px solid rgba(255,209,102,.35); border-radius: 4px; color: #ffd166; font-size: 14px; }
  .hg-busyspin { display: inline-block; width: 12px; height: 12px; border: 2px solid rgba(26,16,0,.35); border-top-color: #1a1000; border-radius: 50%; animation: hgspin .8s linear infinite; margin-right: 8px; vertical-align: -1px; }
  @keyframes hgspin { to { transform: rotate(360deg); } }
  #hangarReturnBtn { position: absolute; left: 18px; top: 14px; z-index: 5; }
  @media (max-width: 1100px) { .hg-right { width: 320px; } .hg-bottom { right: 334px; } .hg-left { width: 250px; } }
  `;

  // ------------------------------------------------------------------
  const S = {
    host: null, ok: false, active: false, busy: null,
    scene: null, camera: null, plane: null, missiles: null, stands: null, hangarRoot: null, planeId: null, planeBox: null,
    yaw: 0.9, pitch: 0.2, zoom: 1, baseDist: 24, lastInput: 0, drag: null, targetY: 3,
    ui: null, resUI: null, onResultClose: null, mapCount: null, canvas: null
  };

  function T() { return global.THREE; }

  function buildScene() {
    const THREE = T(); const sc = new THREE.Scene();
    sc.background = new THREE.Color(0x10151c); sc.fog = new THREE.FogExp2(0x151b24, 0.0045);
    sc.add(new THREE.HemisphereLight(0xc4d8ff, 0x1b222b, 0.62));
    const key = new THREE.SpotLight(0xfff3dd, 1.35, 140, 0.62, 0.55, 1.0); key.position.set(24, 26, 20); key.target.position.set(0, 3, 0); sc.add(key, key.target);
    const rim = new THREE.PointLight(0xffa860, 0.8, 90); rim.position.set(8, 8, -26); sc.add(rim);
    const fill = new THREE.PointLight(0x6aa8ff, 0.55, 90); fill.position.set(-22, 9, 10); sc.add(fill);
    const cam = new THREE.PerspectiveCamera(38, innerWidth / innerHeight, 0.1, 400);
    S.scene = sc; S.camera = cam;
    // 簡易の床(格納庫GLBが無い時の保険。GLBが読めたら隠す)
    const fb = new THREE.Group(); fb.name = 'HangarFallback';
    const floor = new THREE.Mesh(new THREE.CircleGeometry(60, 48), new THREE.MeshStandardMaterial({ color: 0x2a313b, roughness: 0.9 })); floor.rotation.x = -Math.PI / 2; fb.add(floor);
    const grid = new THREE.GridHelper(80, 16, 0x3b4a5c, 0x232c38); grid.position.y = 0.01; fb.add(grid);
    const tt = new THREE.Mesh(new THREE.CylinderGeometry(15, 15, 0.3, 48), new THREE.MeshStandardMaterial({ color: 0x3a4350, roughness: 0.6, metalness: 0.2 })); tt.position.y = 0.15; fb.add(tt);
    sc.add(fb); S.fallback = fb;
  }

  function loadHangarMap() {
    const THREE = T(); if (!THREE || typeof THREE.GLTFLoader !== 'function') return Promise.resolve(false);
    const find = NS.maps && NS.maps.findEntry ? NS.maps.findEntry('hangar') : Promise.resolve(null);
    return find.catch(() => null).then((e) => {
      const url = e ? e.url : 'maps/hangar.glb';
      return new Promise((resolve) => {
        let done = false; const timer = setTimeout(() => { if (!done) { done = true; resolve(false); } }, 20000);
        try {
          new THREE.GLTFLoader().load(url, (g) => {
            if (done) return; done = true; clearTimeout(timer);
            try { S.hangarRoot = g.scene; S.scene.add(g.scene); if (S.fallback) S.fallback.visible = false; resolve(true); } catch (err) { resolve(false); }
          }, undefined, () => { if (!done) { done = true; clearTimeout(timer); resolve(false); } });
        } catch (err) { if (!done) { done = true; clearTimeout(timer); resolve(false); } }
      });
    });
  }

  // ------------------------------------------------------------------
  // 機体の3D表示
  // ------------------------------------------------------------------
  function disposeGroup(g) {
    if (!g) return; S.scene.remove(g);
    g.traverse((o) => { if (o.isMesh && o.userData && o.userData.hgOwned && o.geometry) o.geometry.dispose(); });
  }

  function currentPlaneId() { const sv = S.host.getSave(); return sv.deck[sv.activeSlot]; }

  function showPlane(id) {
    const THREE = T(); const H = S.host;
    disposeGroup(S.plane); disposeGroup(S.missiles); disposeGroup(S.stands); S.plane = S.missiles = S.stands = null; S.planeBox = null;
    S.planeId = id; const spec = H.getPlane(id);
    let grp; try { grp = H.createPlaneMesh('blue', spec, true); } catch (e) { grp = new THREE.Group(); }
    grp.name = 'HangarAircraft'; grp.rotation.set(0, 0.0, 0); S.scene.add(grp); S.plane = grp;
    placePlane();                                         // 手続き生成モデルで仮配置
    if (NS.models && NS.models.attach) {
      NS.models.attach(grp, id);                          // 外部GLBがあれば差し替え(非同期)
      NS.models.load(id).then(() => { if (S.plane === grp) setTimeout(() => { if (S.plane === grp) placePlane(); }, 0); }).catch(() => {});
    }
  }

  /** 機体の大きさに合わせて高さ・カメラ距離を決め、スタンドとミサイルを作り直す */
  function placePlane() {
    const THREE = T(); const grp = S.plane; if (!grp) return;
    grp.position.set(0, 0, 0); grp.updateMatrixWorld(true);
    const box = new THREE.Box3().setFromObject(grp); if (box.isEmpty()) return;
    const size = box.getSize(new THREE.Vector3()); const standH = 1.9, floorY = 0.3;
    grp.position.y = floorY + standH - box.min.y; grp.updateMatrixWorld(true);
    const b2 = new THREE.Box3().setFromObject(grp); S.planeBox = b2;
    const ctr = b2.getCenter(new THREE.Vector3());
    S.targetY = ctr.y; S.baseDist = Math.max(size.x, size.z, size.y * 1.6) * 1.75 + 6;
    // スタンド(胴体下の2本の支柱)
    disposeGroup(S.stands); const st = new THREE.Group(); st.name = 'HangarStands';
    const mat = new THREE.MeshStandardMaterial({ color: 0x4b5563, roughness: 0.6, metalness: 0.35 });
    for (const zz of [ctr.z + size.z * 0.18, ctr.z - size.z * 0.22]) {
      const h = b2.min.y - floorY; const m = new THREE.Mesh(new THREE.BoxGeometry(0.5, Math.max(0.2, h), 0.5), mat); m.userData.hgOwned = true;
      m.position.set(0, floorY + Math.max(0.2, h) / 2, zz); st.add(m);
      const base = new THREE.Mesh(new THREE.BoxGeometry(2.2, 0.15, 1.0), mat); base.userData.hgOwned = true; base.position.set(0, floorY + 0.075, zz); st.add(base);
    }
    S.scene.add(st); S.stands = st; rebuildMissiles();
  }

  function rebuildMissiles() {
    const THREE = T(); disposeGroup(S.missiles); S.missiles = null;
    const H = S.host; if (!S.planeBox || !S.plane) return;
    const sv = H.getSave(); const id = S.planeId; const plane = H.getPlane(id);
    const cfg = H.getEffectiveConfig(plane); const ir = cfg.irCount | 0, rad = cfg.radarCount | 0;
    if (ir + rad <= 0) return;
    const size = S.planeBox.getSize(new THREE.Vector3()), ctr = S.planeBox.getCenter(new THREE.Vector3());
    const L = size.z, span = size.x; const g = new THREE.Group(); g.name = 'HangarMissiles';
    const list = []; for (let i = 0; i < rad; i++) list.push('R'); for (let i = 0; i < ir; i++) list.push('I');
    // 重い(レーダー)弾を内側に
    const slots = layoutPylons(list.length, span);
    const bodyI = new THREE.MeshStandardMaterial({ color: 0xd7dce2, roughness: 0.5, metalness: 0.3 }), tipI = new THREE.MeshStandardMaterial({ color: 0xe0782a, roughness: 0.5 });
    const bodyR = new THREE.MeshStandardMaterial({ color: 0xeceff3, roughness: 0.5, metalness: 0.3 }), bandR = new THREE.MeshStandardMaterial({ color: 0x2d6cdf, roughness: 0.5 });
    list.forEach((kind, i) => {
      const s = slots[i]; const len = L * (kind === 'R' ? 0.24 : 0.18), r = Math.max(0.09, L * (kind === 'R' ? 0.0125 : 0.009));
      const m = new THREE.Group();
      const body = new THREE.Mesh(new THREE.CylinderGeometry(r, r, len * 0.82, 14), kind === 'R' ? bodyR : bodyI);
      const nose = new THREE.Mesh(new THREE.ConeGeometry(r, len * 0.2, 14), kind === 'R' ? bodyR : tipI); nose.position.y = len * 0.51;
      for (const o of [body, nose]) o.userData.hgOwned = true; m.add(body, nose);
      if (kind === 'R') { const band = new THREE.Mesh(new THREE.CylinderGeometry(r * 1.02, r * 1.02, len * 0.06, 14), bandR); band.userData.hgOwned = true; band.position.y = len * 0.2; m.add(band); }
      for (const a of [0, Math.PI / 2]) { const fin = new THREE.Mesh(new THREE.BoxGeometry(r * 4.2, len * 0.14, r * 0.25), kind === 'R' ? bodyR : bodyI); fin.userData.hgOwned = true; fin.position.y = -len * 0.4; fin.rotation.y = a; m.add(fin); }
      m.rotation.x = Math.PI / 2;                      // 円柱の軸(Y)を機首方向(+Z)へ
      m.position.set(ctr.x + s.x, S.planeBox.min.y + size.y * (0.2 + 0.05 * s.level) - 0.05, ctr.z - L * 0.03);
      g.add(m);
    });
    S.scene.add(g); S.missiles = g;
  }

  // ------------------------------------------------------------------
  // UI
  // ------------------------------------------------------------------
  function el(html) { const d = document.createElement('div'); d.innerHTML = html.trim(); return d.firstChild; }

  function buildUI() {
    const st = document.createElement('style'); st.textContent = CSS; document.head.appendChild(st);
    const ui = el(`<div id="hangarUI">
      <div class="hg-panel hg-top"><div class="hg-title">格納庫<small>HANGAR</small></div>
        <div class="hg-rp" id="hgRp"></div>
        <button class="hg-btn" id="hgTreeBtn">開発ツリー / RP改修 / 設定</button></div>
      <div class="hg-panel hg-left"><div class="hg-h">搭乗員スロット / CREW (3)</div><div id="hgSlots"></div>
        <div class="hg-h" style="margin-top:14px">配備機体の変更</div><select class="hg-sel" id="hgPlaneSel"></select>
        <div class="hg-note">未研究の機体は「開発ツリー」でRPを使って研究すると、ここで選べるようになります。</div></div>
      <div class="hg-panel hg-right" id="hgRight"></div>
      <div class="hg-bottom"><button class="hg-sortie" id="hgSortie">出撃 SORTIE</button><div class="hg-sub" id="hgSub"></div></div>
      <div class="hg-hint">ドラッグ: 機体を回転 / ホイール: ズーム</div></div>`);
    document.body.appendChild(ui); S.ui = ui;
    const res = el(`<div id="resultUI"><div class="hg-panel hg-res" id="hgRes"></div></div>`); document.body.appendChild(res); S.resUI = res;
    ui.querySelector('#hgTreeBtn').onclick = () => { if (S.host.openTree) S.host.openTree(); };
    ui.querySelector('#hgSortie').onclick = () => { if (S.busy) return; try { S.host.requestSortie(); } catch (e) { setBusy(null); } };
    ui.querySelector('#hgPlaneSel').onchange = (e) => {
      const sv = S.host.getSave(); const id = e.target.value; if (!id) return;
      sv.deck[sv.activeSlot] = id; S.host.save(); refresh();
    };
    // メニュー(開発ツリー)から格納庫へ戻るボタンを追加
    const card = document.querySelector('#menuOverlay .menuCard');
    if (card && !document.getElementById('hangarReturnBtn')) {
      const b = document.createElement('button'); b.id = 'hangarReturnBtn'; b.className = 'hg-btn'; b.textContent = '◀ 格納庫へ戻る'; b.style.display = 'none';
      b.onclick = () => { if (S.host.closeTree) S.host.closeTree(); }; card.style.position = card.style.position || 'relative'; card.appendChild(b);
    }
    // 3Dビューの操作(ドラッグ回転・ホイールズーム)。UIパネル上の操作は無視
    const cv = S.canvas;
    window.addEventListener('pointerdown', (e) => { if (!S.active || e.target !== cv || e.button !== 0) return; S.drag = { x: e.clientX, y: e.clientY }; S.lastInput = performance.now(); });
    window.addEventListener('pointermove', (e) => {
      if (!S.drag) return; S.yaw -= (e.clientX - S.drag.x) * 0.0065; S.pitch = Math.max(-0.1, Math.min(0.85, S.pitch + (e.clientY - S.drag.y) * 0.004));
      S.drag.x = e.clientX; S.drag.y = e.clientY; S.lastInput = performance.now();
    });
    window.addEventListener('pointerup', () => { S.drag = null; });
    window.addEventListener('wheel', (e) => { if (!S.active || e.target !== cv) return; S.zoom = Math.max(0.55, Math.min(2.2, S.zoom * (e.deltaY > 0 ? 1.08 : 0.92))); S.lastInput = performance.now(); }, { passive: true });
  }

  function planeLine(p) { const H = S.host; const nat = H.nations[p.nation]; return `${nat ? nat.name : ''} 第${p.gen}世代 (${p.year})`; }

  function renderSlots() {
    const H = S.host, sv = H.getSave(); const box = S.ui.querySelector('#hgSlots'); box.innerHTML = '';
    for (let i = 0; i < 3; i++) {
      const p = H.getPlane(sv.deck[i]); const d = el(`<div class="hg-slot ${i === sv.activeSlot ? 'active' : ''}"><div class="no">${i + 1}</div><div><div class="nm">${esc(p.name)}</div><div class="sb">${esc(planeLine(p))}</div></div></div>`);
      d.onclick = () => { sv.activeSlot = i; H.save(); refresh(); }; box.appendChild(d);
    }
    const sel = S.ui.querySelector('#hgPlaneSel'); sel.innerHTML = '';
    const groups = {}; const owned = new Set(sv.unlocked || []); owned.add(sv.deck[sv.activeSlot]);
    H.planes().filter((p) => owned.has(p.id)).sort((a, b) => a.gen - b.gen).forEach((p) => { (groups[p.nation] = groups[p.nation] || []).push(p); });
    for (const nk of Object.keys(H.nations)) {
      if (!groups[nk]) continue; const og = document.createElement('optgroup'); og.label = H.nations[nk].name;
      for (const p of groups[nk]) { const o = document.createElement('option'); o.value = p.id; o.textContent = `第${p.gen}世代  ${p.name}`; if (p.id === sv.deck[sv.activeSlot]) o.selected = true; og.appendChild(o); }
      sel.appendChild(og);
    }
  }

  function statRow(label, val, max, text) { return `<div class="hg-stat"><span>${label}</span><div class="hg-bar"><i style="width:${Math.min(100, 100 * val / max)}%"></i></div><span class="hg-val">${text}</span></div>`; }

  function renderRight() {
    const H = S.host, sv = H.getSave(), L = NS.loadout; const p = H.getPlane(sv.deck[sv.activeSlot]); const box = S.ui.querySelector('#hgRight');
    const cfg = H.getEffectiveConfig(p); const caps = L && L.ready() ? L.caps(p) : { maxIr: 0, maxRad: 0, maxTot: 0 };
    const kmh = (v) => Math.round(v * 3.6);
    let html = `<div class="hg-name">${esc(p.name)}</div><div class="hg-role">${esc(planeLine(p))}</div>
      ${statRow('最高速度', p.maxSpeed, 330, kmh(p.maxSpeed) + ' km/h')}${statRow('旋回', p.turnRate, 2.2, p.turnRate.toFixed(2))}${statRow('耐久 HP', p.hp, 240, p.hp)}
      ${statRow('機関砲', p.damage * p.fireRate, 160, esc(p.gunLabel))}
      <div class="hg-info">弾数 ${p.ammoMax}発 / 連射 ${p.fireRate}/s / 初速 ${p.bulletSpeed} m/s</div>
      <div class="hg-sec"><div class="hg-h">追加武装 / PAYLOAD</div>`;
    if (caps.maxTot <= 0) {
      html += `<div class="hg-info">この機体はミサイルを搭載できません(機関砲のみ)。</div>`;
    } else {
      const pb = payloadBar(cfg.irCount, cfg.radarCount, caps.maxTot);
      html += `<div class="hg-row"><span>ペイロード使用量</span><b style="color:${pb.full ? '#ffb347' : '#cfe5ff'}">${pb.used} / ${caps.maxTot} 発</b></div>
        <div class="hg-pl"><i class="ir" style="width:${pb.irPct}%"></i><i class="rd" style="width:${pb.radPct}%"></i></div>`;
      const spec = L.resolveSpecs(p, sv.loadouts[p.id]);
      if (caps.maxIr > 0) html += missileBlock('ir', '赤外線(IR)ミサイル', caps.maxIr, cfg.irCount, L.catalog(p, 'IR'), spec.irType);
      if (caps.maxRad > 0) html += missileBlock('rad', 'レーダー誘導ミサイル', caps.maxRad, cfg.radarCount, L.catalog(p, 'RADAR'), spec.radarType);
      html += `<div style="display:flex;gap:6px;margin-top:12px"><button class="hg-btn small" id="hgMax">最大搭載</button><button class="hg-btn small" id="hgNone">全て降ろす</button><button class="hg-btn small" id="hgReset">標準に戻す</button></div>`;
      html += `<div class="hg-note">搭載数は機体ごとの上限内で自由に決められます。種類は機体の世代で使えるものから選べます。</div>`;
    }
    html += `<div class="hg-info" style="margin-top:8px">チャフ/フレア: ${cfg.cmCount > 0 ? cfg.cmCount + '発' : 'なし'}</div></div>`;
    box.innerHTML = html;
    if (caps.maxTot > 0) bindPayload(p, caps);
  }

  function missileBlock(key, label, max, count, cat, selected) {
    const cur = cat.find((e) => e.name === selected) || cat[0]; const cls = key === 'rad' ? 'rd' : '';
    const opts = cat.map((e) => `<option value="${esc(e.name)}" ${e.name === (cur && cur.name) ? 'selected' : ''}>${esc(e.name)}  (${e.t} ${e.g}G ${e.range / 1000}km)</option>`).join('');
    return `<div class="hg-row ${cls}"><span>${label}</span><b>最大 ${max}</b></div>
      <select class="hg-sel" data-sel="${key}">${opts}</select>
      <div class="hg-cnt"><button class="hg-btn small" data-dec="${key}">−</button><span class="n" id="hgN_${key}">${count}</span><button class="hg-btn small" data-inc="${key}">＋</button></div>
      <div class="hg-info">${esc(fmtMissile(cur))}</div>`;
  }

  function bindPayload(p, caps) {
    const H = S.host, sv = H.getSave(), L = NS.loadout; const box = S.ui.querySelector('#hgRight');
    const state = () => {
      const cfg = H.getEffectiveConfig(p); const r = L.resolveSpecs(p, sv.loadouts[p.id]);
      return { ir: cfg.irCount, rad: cfg.radarCount, irType: r.irType, radarType: r.radarType };
    };
    const commit = (ir, rad, edited, types) => {
      const cur = state(); const c = L.clampCounts(p, ir, rad, edited);
      sv.loadouts[p.id] = { ir: c.ir, radar: c.rad, irType: (types && types.irType) || cur.irType || undefined, radarType: (types && types.radarType) || cur.radarType || undefined };
      H.save(); renderRight(); rebuildMissiles(); updateSub();
    };
    box.querySelectorAll('[data-inc]').forEach((b) => b.onclick = () => { const s = state(); b.dataset.inc === 'ir' ? commit(s.ir + 1, s.rad, 'ir') : commit(s.ir, s.rad + 1, 'rad'); });
    box.querySelectorAll('[data-dec]').forEach((b) => b.onclick = () => { const s = state(); b.dataset.dec === 'ir' ? commit(s.ir - 1, s.rad, 'ir') : commit(s.ir, s.rad - 1, 'rad'); });
    box.querySelectorAll('[data-sel]').forEach((sel) => sel.onchange = () => {
      const s = state(); const types = { irType: s.irType, radarType: s.radarType };
      if (sel.dataset.sel === 'ir') types.irType = sel.value; else types.radarType = sel.value;
      commit(s.ir, s.rad, null, types);
    });
    const on = (id, fn) => { const b = box.querySelector('#' + id); if (b) b.onclick = fn; };
    on('hgMax', () => { const f = L.maxFill(p); commit(f.ir, f.rad, null); });
    on('hgNone', () => commit(0, 0, null));
    on('hgReset', () => { delete sv.loadouts[p.id]; H.save(); renderRight(); rebuildMissiles(); updateSub(); });
  }

  function updateSub() {
    const H = S.host, sv = H.getSave(), L = NS.loadout; const p = H.getPlane(sv.deck[sv.activeSlot]); const cfg = H.getEffectiveConfig(p);
    const r = L && L.ready() ? L.resolveSpecs(p, sv.loadouts[p.id]) : null; const parts = [];
    if (cfg.irCount > 0 && r && r.irType) parts.push(`IR ${r.irType} ×${cfg.irCount}`);
    if (cfg.radarCount > 0 && r && r.radarType) parts.push(`レーダー ${r.radarType} ×${cfg.radarCount}`);
    const maps = S.mapCount == null ? '' : (S.mapCount > 0 ? `マップ: 出撃ごとにランダム(${S.mapCount}種)` : 'マップ: 標準');
    const sub = S.ui.querySelector('#hgSub'); sub.textContent = [`搭載: ${parts.length ? parts.join(' / ') : '機関砲のみ'}`, maps].filter(Boolean).join('   |   ');
  }

  function refresh() {
    if (!S.ok) return;
    const sv = S.host.getSave();
    S.ui.querySelector('#hgRp').textContent = `RP  ${sv.rp}`;
    renderSlots(); renderRight(); updateSub();
    const id = currentPlaneId(); if (id !== S.planeId) showPlane(id); else rebuildMissiles();
  }

  function setBusy(text) {
    S.busy = text || null; const b = S.ui && S.ui.querySelector('#hgSortie'); if (!b) return;
    if (S.busy) { b.disabled = true; b.innerHTML = `<span class="hg-busyspin"></span>${esc(S.busy)}`; } else { b.disabled = false; b.textContent = '出撃 SORTIE'; }
  }

  // ------------------------------------------------------------------
  // 公開API
  // ------------------------------------------------------------------
  function show() {
    if (!S.ok) return false; S.active = true; S.ui.style.display = 'block'; setBusy(null);
    S.yaw = 0.9; S.zoom = 1; S.lastInput = performance.now(); refresh();
    if (NS.maps && NS.maps.validEntries) NS.maps.validEntries().then((l) => { S.mapCount = l.length; if (S.active) updateSub(); }).catch(() => {});
    return true;
  }
  function hide() { S.active = false; if (S.ui) S.ui.style.display = 'none'; }

  function render(dt) {
    const THREE = T(); if (!S.ok) return false;
    const now = performance.now(); if (!S.drag && now - S.lastInput > 3500) S.yaw += dt * 0.18;       // 放置で自動回転
    const d = S.baseDist * S.zoom, cp = Math.cos(S.pitch), sp = Math.sin(S.pitch);
    S.camera.aspect = innerWidth / innerHeight; S.camera.updateProjectionMatrix();
    // 右パネル分だけ機体を画面左寄りに見せる
    S.camera.position.set(Math.sin(S.yaw) * cp * d, S.targetY + sp * d, Math.cos(S.yaw) * cp * d);
    S.camera.lookAt(0, S.targetY, 0); S.camera.translateX(d * 0.07);
    S.renderer.render(S.scene, S.camera); return true;
  }

  function showResults(sum, onClose) {
    if (!S.ok) return false; S.onResultClose = onClose || null; S.active = false; S.ui.style.display = 'none';
    const acc = sum.shots > 0 ? Math.round(100 * sum.hits / sum.shots) : 0;
    const cell = (v, l) => `<div class="hg-cell"><b>${v}</b><span>${l}</span></div>`;
    const box = S.resUI.querySelector('#hgRes');
    box.innerHTML = `<h1 class="${sum.victory ? 'win' : 'lose'}">${sum.victory ? 'VICTORY' : 'DEFEAT'}</h1>
      <div class="sub">${sum.victory ? '勝利' : '敗北'} — ${esc(sum.mapName || '標準マップ')} — 戦闘時間 ${fmtTime(sum.durationSec)} — 使用機体 ${esc(sum.planeName || '')}</div>
      <div class="hg-grid">${cell(sum.kills, '撃墜')}${cell(sum.deaths, '被撃墜')}${cell(sum.score, 'スコア')}${cell(Math.round(sum.damage), '与ダメージ')}</div>
      <div class="hg-grid">${cell(sum.shots, '機関砲 発射')}${cell(sum.hits, '命中弾')}${cell(acc + '%', '命中率')}${cell(sum.mslFired + ' / ' + sum.mslHits, 'ミサイル 発射/命中')}</div>
      <div class="hg-rpbox">獲得 RP: <b>+${sum.rpEarned}</b>${sum.bonusRp ? `（内 ${sum.victory ? '勝利' : '参加'}報酬 +${sum.bonusRp}）` : ''} &nbsp;/&nbsp; 所持 RP: <b>${sum.totalRp}</b></div>
      <button class="hg-btn" id="hgResClose" style="font-size:16px;padding:11px 36px">格納庫へ戻る</button>`;
    S.resUI.style.display = 'flex';
    box.querySelector('#hgResClose').onclick = () => { S.resUI.style.display = 'none'; const cb = S.onResultClose; S.onResultClose = null; if (cb) cb(); };
    return true;
  }

  function init(host, renderer) {
    try {
      if (!T() || !host || !renderer) return Promise.resolve(false);
      S.host = host; S.renderer = renderer; S.canvas = renderer.domElement;
      buildScene(); buildUI(); S.ok = true;
      return loadHangarMap().then((ok) => { if (!ok) console.warn('[GameExt/hangar] hangar.glb を読み込めませんでした。簡易の床で表示します'); return true; });
    } catch (e) {
      try { console.warn('[GameExt/hangar] 初期化に失敗: ' + (e && e.message ? e.message : e)); } catch (x) {}
      S.ok = false; return Promise.resolve(false);
    }
  }

  NS.hangar = { init, show, hide, render, refresh, setBusy, showResults,
    get available() { return S.ok; }, get active() { return S.active; },
    openTreeReturn(visible) { const b = document.getElementById('hangarReturnBtn'); if (b) b.style.display = visible ? 'block' : 'none'; },
    _helpers: { layoutPylons, fmtMissile, payloadBar, fmtTime } };
  if (typeof module !== 'undefined' && module.exports) module.exports = NS.hangar;
})(typeof window !== 'undefined' ? window : globalThis);
