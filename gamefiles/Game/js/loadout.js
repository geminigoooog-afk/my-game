/* =====================================================================
 * loadout.js  -  機体ごとの追加武装(ミサイル)を自由に選ぶためのロジック
 *
 *  考え方:
 *   - 搭載できる数は機体ごとの上限 plane.ml = [IR最大, レーダー弾最大, 合計最大] (既存のペイロード上限)
 *   - 上限が1以上のスロットなら、RP改修(mod)の解放を待たず、その機体の世代に合ったミサイルから自由に選べる
 *   - 選べるミサイル = 「その機体の世代 >= そのミサイルを最初に使う機体の世代」 (最も古い使用世代 minGen)
 *   - 種類は IR(赤外線) と レーダー(SARH/ARH) の各1種類ずつ(戦闘システムが同時に扱う種類数に合わせる)
 *   - 保存形式: saveState.loadouts[機体ID] = { ir, radar, irType, radarType } (旧形式 {ir, radar} と互換)
 *
 *  THREE非依存(Nodeでテスト可能)。 window.GameExt.loadout
 * ===================================================================== */
(function (global) {
  'use strict';
  const NS = global.GameExt = global.GameExt || {};
  let ctx = null;          // { MSL_LIB, mkMsl, planes }
  let minGenMap = null;

  function configure(c) {
    ctx = c; minGenMap = new Map();
    for (const p of c.planes) {
      for (const spec of [p.irDefault, p.irMod, p.radarMslDefault, p.radarMslMod]) {
        if (!spec || !spec.msl) continue;
        const cur = minGenMap.get(spec.msl);
        if (cur === undefined || p.gen < cur) minGenMap.set(spec.msl, p.gen);
      }
    }
  }
  const ready = () => !!ctx;
  function minGen(name) { return minGenMap && minGenMap.has(name) ? minGenMap.get(name) : Infinity; }
  const kindOf = (t) => (t === 'IR' ? 'IR' : 'RADAR');

  function caps(plane) {
    const c = plane.ml || [0, 0, 0];
    return { maxIr: c[0] | 0, maxRad: c[1] | 0, maxTot: c[2] | 0 };
  }

  /** その機体に搭載可能なミサイルの一覧 kind: 'IR' | 'RADAR' (性能の低い順) */
  function catalog(plane, kind) {
    if (!ctx) return [];
    const c = caps(plane); if ((kind === 'IR' ? c.maxIr : c.maxRad) <= 0) return [];
    const out = [];
    for (const name of Object.keys(ctx.MSL_LIB)) {
      const m = ctx.MSL_LIB[name]; if (kindOf(m.t) !== kind) continue;
      const mg = minGen(name); if (!(plane.gen >= mg)) continue;
      out.push({ name, t: m.t, g: m.g, range: m.r, irccm: m.c, rear: !!m.rear, minGen: mg });
    }
    out.sort((a, b) => a.minGen - b.minGen || a.range - b.range || a.name.localeCompare(b.name));
    return out;
  }

  /** 既定のミサイル名(機体固有の標準装備 → 無ければ世代に合った最新) */
  function defaultType(plane, kind) {
    const list = catalog(plane, kind); if (!list.length) return null;
    const own = kind === 'IR' ? (plane.irDefault || plane.irMod) : (plane.radarMslDefault || plane.radarMslMod);
    if (own && own.msl && list.some((e) => e.name === own.msl)) return own.msl;
    return list[list.length - 1].name;
  }

  function validType(plane, kind, name) { return !!name && catalog(plane, kind).some((e) => e.name === name); }

  /** 保存データ + 機体 → 実際に使うミサイル仕様 (自由選択) */
  function resolveSpecs(plane, saved) {
    if (!ctx) return null;
    const c = caps(plane); const s = saved || {};
    const irType = c.maxIr > 0 ? (validType(plane, 'IR', s.irType) ? s.irType : defaultType(plane, 'IR')) : null;
    const radarType = c.maxRad > 0 ? (validType(plane, 'RADAR', s.radarType) ? s.radarType : defaultType(plane, 'RADAR')) : null;
    const mk = (n) => { try { const r = n ? ctx.mkMsl(n) : null; return r ? r.spec : null; } catch (e) { return null; } };
    return { irType, radarType, irSpec: mk(irType), radarMslSpec: mk(radarType),
      radarKind: radarType ? (plane.radarKind || (plane.gen >= 6 ? 'TWS' : 'SRC')) : null };
  }

  /** 搭載数を上限内に収める。edited: 直前に変更した側('ir'|'rad')を優先して残す */
  function clampCounts(plane, ir, rad, edited) {
    const c = caps(plane);
    ir = Math.max(0, Math.min(c.maxIr, ir | 0)); rad = Math.max(0, Math.min(c.maxRad, rad | 0));
    let over = ir + rad - c.maxTot;
    if (over > 0) {
      const dropFirst = edited === 'ir' ? 'rad' : 'ir';
      const cut = (which) => { if (which === 'ir') { const d = Math.min(ir, over); ir -= d; over -= d; } else { const d = Math.min(rad, over); rad -= d; over -= d; } };
      cut(dropFirst); if (over > 0) cut(dropFirst === 'ir' ? 'rad' : 'ir');
    }
    return { ir, rad, caps: c };
  }

  /** 弾数を使い切るまで積む: 既定の搭載数(最大)。IR優先で埋める */
  function maxFill(plane) {
    const c = caps(plane); const rad = Math.min(c.maxRad, c.maxTot); const ir = Math.min(c.maxIr, c.maxTot - rad);
    return { ir, rad };
  }

  function summary(plane, saved) {
    const r = resolveSpecs(plane, saved); const c = caps(plane);
    return { caps: c, irType: r && r.irType, radarType: r && r.radarType, canIr: c.maxIr > 0, canRad: c.maxRad > 0 };
  }

  NS.loadout = { configure, ready, minGen, caps, catalog, defaultType, validType, resolveSpecs, clampCounts, maxFill, summary };
  if (typeof module !== 'undefined' && module.exports) module.exports = NS.loadout;
})(typeof window !== 'undefined' ? window : globalThis);
