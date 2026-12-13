#!/usr/bin/env python3
"""
regrade_airfields.py - 整地済みマップGLB(fixmap.py出力)の飛行場を作り直す

  python regrade_airfields.py <in.glb> <out.glb> [--dry] [--lift 0.3] [--cut 10] [--raise 5]

ルール
  * 山がちな地形  : 周囲より低く「盛り下げ(切り土)」た台にする。台より高い地形は急な切り立ち(壁)で削る
  * 平地          : 周囲より高く「盛り上げ(盛り土)」た台にする。台より低い地形は緩い法面で盛る
  * 滑走路(と舗装面)は、整地した地形より LIFT(既定0.3m) だけ高く置く(z-fighting回避)
  * 海・海岸には作らない: 台と周囲の地形が海面+SEA_CLEAR以下なら中止(エラー終了)。台は常に海面+SEA_CLEAR以上
  * 台の周囲の地上物・道路・線路・判定ノード・LOD・法線も整合させる

fixmap.py が作った「台の周囲の滑らかなブレンド(smoothstep)」を逆算して元の地形を復元し、
周囲の起伏の判定に使う(台の内側の元地形は失われているので使わない)。
"""
import sys, os, math, re, json, collections
sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
from fixmap import *

# ---- パラメータ ----
LIFT = 0.30            # 滑走路面(と舗装面の最低面) − 台の地形 [m]
MOUNTAIN_RELIEF = 280  # 周囲(台の外1.6〜4km)の起伏(p90-p10)がこれ以上なら山がち [m]
NEAR_RELIEF = 150      # または台のすぐ近傍(~1km)の起伏(復元値のp90-p10)がこれ以上なら山がち [m]
CUT_MIN, CUT_MAX = 10.0, 40.0     # 山: 旧台の高さからの掘り下げ量の範囲 [m]
RAISE = 5.0                        # 平地: 周囲(p75)からの盛り上げ量 [m]
RAISE_MAX = 30.0                   # 平地: 旧台からの最大盛り上げ [m]
SC = 2.5               # 切り土の壁の勾配 (rise/run)。急にして周囲の山をあまり削らない
SF = 0.10              # 平地の盛り土の法面勾配
SF_MTN = 0.5           # 山で低い側を盛る場合の法面勾配
SEA_CLEAR = 10.0       # 台の高さの下限 = 海面 + この値 [m]
SEA_MIN = 300.0        # 台(+余白)の端から海までの最小距離。これ未満なら中止 [m]
SURFACE_PREFIX = ('Runway_', 'Airfield_')   # 「地面に置く舗装面」(最低面を LIFT 上げる)
EXCLUDE_SURF = ('Runway_Start', 'Runway_End', 'Runway_Markings')


def pct(a, q):
    a = sorted(a); return a[min(len(a) - 1, max(0, int(q * (len(a) - 1))))]


def dist_rect(x, z, r):
    return math.hypot(max(r[0] - x, 0, x - r[1]), max(r[2] - z, 0, z - r[3]))


class Regrader(Fixer):
    def __init__(self, src, lift=LIFT, cut=CUT_MIN, raise_=RAISE):
        super().__init__(src, True)
        self.lift = lift; self.cut_min = cut; self.raise_ = raise_

    # ---------- 解析 ----------
    def analyse(self):
        hf = self.build_hf(); self.hf0 = hf; wy = self.water_level(); self.wy = wy
        sp = max((t[2] - t[0]) / (t[4] - 1) for t in hf.tiles.values()); self.sp = sp
        groups = self.find_airfields(); self.groups = groups; pads = []
        for side, gr in groups.items():
            x0, x1, z0, z1 = gr['rect']; cx, cz = (x0 + x1) / 2, (z0 + z1) / 2
            m_old = max(150.0, sp); B = max(600.0, 2.5 * sp)               # fixmap.py が使った台の余白とブレンド幅
            old = [x0 - m_old, x1 + m_old, z0 - m_old, z1 + m_old]
            L_old = hf.h(cx, cz)
            # 周囲(ブレンド帯の外): 起伏の判定用。陸のみ
            ring = []; near = []; sea_d = 1e9; R = 9000.0; st = max(125.0, sp / 2)
            for a in range(int(-(R + (x1 - x0) / 2) / st), int((R + (x1 - x0) / 2) / st) + 1):
                for b in range(int(-(R + (z1 - z0) / 2) / st), int((R + (z1 - z0) / 2) / st) + 1):
                    x = cx + a * st; z = cz + b * st; d = dist_rect(x, z, old)
                    if d > R: continue
                    y = hf.h(x, z)
                    if y is None: continue
                    if y <= wy + 0.5: sea_d = min(sea_d, d); continue
                    if B + 400 <= d <= B + 3000: ring.append(y)
                    if 0.1 * B <= d <= 0.6 * B:       # ブレンド帯を逆算して元の標高を復元(w<=0.97の所だけ)
                        w = 1 - smoothstep(d / B)
                        if w <= 0.97: near.append((y - w * L_old) / (1 - w))
            relief = pct(ring, .9) - pct(ring, .1) if ring else 0.0
            near_relief = (pct(near, .9) - pct(near, .1)) if near else 0.0
            mountain = relief >= MOUNTAIN_RELIEF or near_relief >= NEAR_RELIEF
            if mountain:
                tgt = (pct(near, .10) - 3.0) if near else L_old - self.cut_min
                L = min(max(tgt, L_old - CUT_MAX), L_old - self.cut_min); mode = 'cut'
            else:
                base = max(L_old, pct(near, .75)) if near else L_old
                L = min(max(base + self.raise_, L_old + self.raise_), L_old + RAISE_MAX); mode = 'fill'
            # 海に作らない
            problems = []
            if L < wy + SEA_CLEAR: L = wy + SEA_CLEAR
            if L_old is None or L_old <= wy + 2.0: problems.append('旧台が海面近く')
            if sea_d < SEA_MIN: problems.append(f'海まで{sea_d:.0f}m(<{SEA_MIN:.0f})')
            # 滑走路の舗装面(最低面)
            tops = []
            for i in gr['members']:
                n = self.g.nodes[i]; nm = n.get('name', '')
                if 'mesh' in n and nm.startswith(SURFACE_PREFIX) and not nm.startswith(EXCLUDE_SURF):
                    a, b = wbounds(self.g, i)
                    if (b[0] - a[0]) * (b[2] - a[2]) > 1e4 and (b[1] - a[1]) < 15: tops.append(b[1])
            surf_top = min(tops) if tops else gr['rw_top']
            pads.append({'side': side, 'fp': [x0, x1, z0, z1], 'old': old, 'B': B, 'L_old': L_old, 'L': L, 'mode': mode, 'relief': relief, 'near_relief': near_relief,
                         'near': (pct(near, .10), pct(near, .75)) if near else None, 'sea_d': sea_d, 'problems': problems,
                         'surf_top': surf_top, 'dy': (L + self.lift) - surf_top})
        self.pads = pads
        for p in pads:
            print(f"   飛行場{p['side']}: {'山がち→切り土(盛り下げ)' if p['mode'] == 'cut' else '平地→盛り土(盛り上げ)'}  周囲の起伏{p['relief']:.0f}m/近傍{p['near_relief']:.0f}m  "
                  f"台 {p['L_old']:.1f}→{p['L']:.1f}m ({p['L'] - p['L_old']:+.1f})  復元した近傍(p10,p75)={tuple(round(v) for v in p['near']) if p['near'] else None}  "
                  f"海まで{'(周囲に海なし)' if p['sea_d'] > 1e8 else f'{p['sea_d']:.0f}m'}  滑走路面=台+{self.lift}  {'⚠ ' + ','.join(p['problems']) if p['problems'] else 'OK'}")
        return pads

    # ---------- 地形の整地 ----------
    def grade_terrain(self):
        wy = self.wy; pads = self.pads
        def f(x, z, y, tile_sp):
            for p in pads:
                r = p['fp']; m = max(150.0, tile_sp); rr = [r[0] - m, r[1] + m, r[2] - m, r[3] + m]
                d = dist_rect(x, z, rr); L = p['L']
                if d > 6000: continue
                sf = SF if p['mode'] == 'fill' else SF_MTN
                y = min(max(y, L - sf * d), L + SC * d)         # d=0 なら y=L (台の上は完全に平ら)
            return y
        changed = 0; self.changed_tiles = set()
        for key, t in self.tiles.items():
            P = t['P']; Pg, n = grid_part(P); ng = n * n
            xs = sorted(set(round(p[0], 3) for p in Pg)); tile_sp = (xs[-1] - xs[0]) / (n - 1)
            top = {}
            for idx in range(ng):
                p = P[idx]; y0 = p[1]; y1 = f(p[0], p[2], y0, tile_sp); top[(round(p[0], 2), round(p[2], 2))] = y1 - y0
                if y1 != y0: p[1] = y1; changed += 1; self.changed_tiles.add(key)
            for idx in range(ng, len(P)):                     # スカート頂点は真上の縁頂点と同じだけ動かす
                p = P[idx]; dl = top.get((round(p[0], 2), round(p[2], 2)), 0.0)
                if dl: p[1] += dl
        self.say(f'飛行場{len(pads)}か所を整地: 地形頂点{changed}個を変更(LOD全段・{len(self.changed_tiles)}タイル)')

    def recompute_normals_and_write(self):
        hf = self.build_hf(); self.hf1 = hf; wr = 0
        def H(x, z): return hf.h(min(max(x, hf.xmin), hf.xmax - 1e-6), min(max(z, hf.zmin), hf.zmax - 1e-6))
        for key in self.changed_tiles:
            t = self.tiles[key]; P = t['P']; Pg, n = grid_part(P); ng = n * n
            xs = [p[0] for p in Pg]; sp = (max(xs) - min(xs)) / (n - 1); N = []; topn = {}
            for idx in range(ng):
                p = P[idx]; hx = H(p[0] + sp, p[2]) - H(p[0] - sp, p[2]); hz = H(p[0], p[2] + sp) - H(p[0], p[2] - sp)
                nx, ny, nz = -hx / (2 * sp), 1.0, -hz / (2 * sp); l = math.sqrt(nx * nx + ny * ny + nz * nz); v = [nx / l, ny / l, nz / l]; N.append(v)
                topn[(round(p[0], 2), round(p[2], 2))] = v
            for idx in range(ng, len(P)): N.append(list(topn.get((round(P[idx][0], 2), round(P[idx][2], 2)), [0, 1, 0])))
            mi = self.mesh_of(t['ni']); self.set_positions(mi, P); self.set_normals(mi, N); wr += 1
        self.say(f'変更したタイル{wr}個の頂点と法線を書き戻し')

    # ---------- 飛行場の構成物 ----------
    def move_airfield_members(self):
        g = self.g
        for p in self.pads:
            gr = self.groups[p['side']]; x0, x1, z0, z1 = p['fp']; cap = [x0 - 300, x1 + 300, z0 - 300, z1 + 300]
            ids = set(gr['members'])
            for i, n in enumerate(g.nodes):         # 判定ノード等(空ノード)が台の範囲にあれば一緒に動かす
                if 'mesh' in n or 'translation' not in n: continue
                role = (n.get('extras') or {}).get('role'); tx, _, tz = n['translation']
                if role in ('collision', 'runway_marker', 'air_spawn', 'objective_anchor') and cap[0] <= tx <= cap[1] and cap[2] <= tz <= cap[3]:
                    nm = n.get('name', '')
                    if role == 'objective_anchor' or nm.startswith('COL_Objective'): continue
                    ids.add(i)
            gr['all'] = sorted(ids); L = p['L']
            for i in gr['all']:
                self.move(i, p['dy'])
                n = g.nodes[i]; nm = n.get('name', '')
                if 'mesh' in n and nm.startswith(('Hangar', 'ControlTower', 'FuelTank', 'Tower')):
                    a, _ = wbounds(g, i); d2 = L - a[1]                       # 建物の底面を台の地形の高さに
                    if abs(d2) > 0.05: self.move(i, d2)
        self.say('滑走路・舗装面・格納庫・管制塔・燃料タンク・判定ノード・マーカーを新しい台の高さへ移動 (' + ', '.join(f"{p['side']}: {p['dy']:+.2f}m" for p in self.pads) + ')')

    # ---------- 道路・線路を新しい地形へ ----------
    def follow_linear(self):
        g = self.g; h0, h1 = self.hf0, self.hf1; done = 0; maxd = 0.0
        zone = [[p['fp'][0] - 6000, p['fp'][1] + 6000, p['fp'][2] - 6000, p['fp'][3] + 6000] for p in self.pads]
        for i, n in enumerate(g.nodes):
            if 'mesh' not in n or i in self.tnodes: continue
            nm = n.get('name', '')
            if not nm.startswith(self.ROAD_PREFIX) or any(k in nm for k in ('Station', 'Depot', 'Bridge')): continue
            a, b = wbounds(g, i)
            if not any(a[0] < r[1] and b[0] > r[0] and a[2] < r[3] and b[2] > r[2] for r in zone): continue
            P = g.positions(i); mv = 0
            for q in P:
                x, z = q[0], q[2]
                if not (h0.xmin <= x <= h0.xmax and h0.zmin <= z <= h0.zmax): continue
                d = h1.h(x, z) - h0.h(x, z)
                if abs(d) > 1e-3: q[1] += d; mv += 1; maxd = max(maxd, abs(d))
            if mv: self.set_positions(n['mesh'], P); done += 1
        if done: self.say(f'道路・線路{done}本を新しい地形に追従(最大{maxd:.1f}m)')

    def follow_objects(self):
        """整地で地形の高さが変わった場所にある地上物だけを、その差分だけ動かす(元から多少ずれている物には触らない)"""
        g = self.g; h0, h1 = self.hf0, self.hf1; airfield = set(i for gr in self.groups.values() for i in gr['all']); moved = []
        for i, n in enumerate(g.nodes):
            if 'mesh' not in n or i in self.tnodes or i in airfield: continue
            nm = n.get('name', '')
            if nm.startswith(('Water', 'MapBounds', 'Terrain')) or nm.startswith(self.ROAD_PREFIX): continue
            a, b = wbounds(g, i)
            if (b[0] - a[0]) > 1500 or (b[2] - a[2]) > 1500: continue
            cx = (a[0] + b[0]) / 2; cz = (a[2] + b[2]) / 2
            if not (h0.xmin <= cx <= h0.xmax and h0.zmin <= cz <= h0.zmax): continue
            d = h1.h(cx, cz) - h0.h(cx, cz)
            if abs(d) > 0.05: self.move(i, d); moved.append((nm, round(d, 1)))
        self.say(f'整地で地形が変わった場所の地上物{len(moved)}個をその差分だけ移動' + (f' (例: {moved[:3]})' if moved else ''))

    # ---------- 検査 ----------
    def verify(self):
        hf = self.build_hf(); wy = self.wy; g = self.g; ok = True; rows = []
        for p in self.pads:
            x0, x1, z0, z1 = p['fp']; L = p['L']; gr = self.groups[p['side']]
            dev = 0.0; mn = 1e9
            for a in range(21):
                for b in range(41):
                    h = hf.h(x0 + (x1 - x0) * a / 20, z0 + (z1 - z0) * b / 40)
                    dev = max(dev, abs(h - L)); mn = min(mn, h)
            rb = wbounds(g, gr['runway']); rg = []
            for a in range(2):
                for b in range(41):
                    rg.append(rb[1][1] - hf.h(rb[0][0] + (rb[1][0] - rb[0][0]) * a, rb[0][2] + (rb[1][2] - rb[0][2]) * b / 40))
            # 台の周囲(余白+切り土の壁の範囲)に海がないか
            sea = 0; mm = max(150.0, self.sp) + SEA_MIN; zr = [x0 - mm, x1 + mm, z0 - mm, z1 + mm]
            for a in range(41):
                for b in range(41):
                    h = hf.h(zr[0] + (zr[1] - zr[0]) * a / 40, zr[2] + (zr[3] - zr[2]) * b / 40)
                    if h is not None and h <= wy + 1.0: sea += 1
            exp = self.lift + (gr['rw_top'] - p['surf_top']); good = dev < 0.01 and min(rg) >= self.lift * 0.9 and abs(max(rg) - exp) < 0.05 and abs(min(rg) - exp) < 0.05 and sea == 0 and mn > wy + SEA_CLEAR - 0.01
            ok &= good
            rows.append(f"   検査 飛行場{p['side']}: 台の平坦度±{dev:.3f}m / 滑走路面−地形 {min(rg):.2f}〜{max(rg):.2f}m(設計上{exp:.2f}) / 台の最低標高{mn:.1f}m(海面{wy:.1f}) / 台+余白+{SEA_MIN:.0f}m内の海セル{sea}  -> {'OK' if good else 'NG'}")
        for r in rows: print(r)
        return ok


def run(src, out, dry=False, **kw):
    print('>>', os.path.basename(src))
    R = Regrader(src, **kw); R.log = []; pads = R.analyse()
    if any(p['problems'] and ('旧台が海面近く' in p['problems'] or any('海まで' in q for q in p['problems'])) for p in pads):
        print('   !! 海に近すぎる飛行場があります。中止します (台の位置を陸側へ動かしてください)'); return None
    if dry: return R
    R.grade_terrain(); R.recompute_normals_and_write(); R.move_airfield_members()
    R.hf1 = R.build_hf(); R.follow_objects(); R.follow_linear()
    ok = R.verify()
    hf = R.build_hf()
    # 以前の整地ログは残し、今回の内容を追記
    meta_old = {}
    try: meta_old = dict(R.j['scenes'][0].get('extras', {}))
    except Exception: pass
    fixes = list(meta_old.get('fixes', [])) + ['[regrade_airfields.py] ' + m for m in R.log]
    meta = dict(meta_old); meta.update({'fixes': fixes, 'regraded': True, 'airfields': [
        {'team': p['side'], 'mode': p['mode'], 'padHeight': round(p['L'], 2), 'runwayTop': round(p['L'] + R.lift, 2)} for p in pads]})
    R.finalize(out, meta)
    return R if ok else None


if __name__ == '__main__':
    args = [a for a in sys.argv[1:] if not a.startswith('--')]
    def opt(k, d):
        return float(sys.argv[sys.argv.index(k) + 1]) if k in sys.argv else d
    r = run(args[0], args[1] if len(args) > 1 else None, dry='--dry' in sys.argv, lift=opt('--lift', LIFT), cut=opt('--cut', CUT_MIN), raise_=opt('--raise', RAISE))
    sys.exit(0 if r else 1)
