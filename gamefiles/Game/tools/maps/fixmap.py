"""
fixmap.py - マップGLB 共通修正パイプライン

  python fixmap.py <in.glb> <out.glb> [--no-normals]

修正内容(すべて自動判定。該当しなければ何もしない):
  1. 地形タイルの座標ずれ補正(地形の中心が原点と異なる場合に平行移動)
  2. 三角形の向き(巻き順)の修正: 裏向きの地形 / 裏返った閉じた物体
  3. 海面と同一平面になる海底を海面より下げる(z-fighting防止)
  4. 飛行場: 地形を整地して平らな台にし、滑走路・格納庫等を台の高さへ移動
  5. 地上物(施設・建物・木)を地形の高さに合わせる
  6. 判定用マーカー(COL_*/Spawn_*/Anchor/MapBounds等)を、見えない空ノード+extras に変換
  7. 地形タイルの縁にスカートを追加(LOD切替・解像度差による隙間を隠す)
  8. 地形に滑らかな法線を追加(任意)
  9. 未使用データの除去、バッファ再構築、構造検証、scene.extras へのメタデータ書き込み
"""
import sys, os, re, math, json, struct, copy, collections, hashlib
sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
from glbio import GLB
from terrain import *
from analyze import wbounds

AIRFIELD_BASES = ('Airfield', 'Runway', 'Hangar', 'ControlTower', 'FuelTank', 'FuelTanks', 'Tower', 'Apron', 'Taxiway', 'COL')
GROUND_KEYS = ('Hangar', 'ControlTower', 'FuelTank', 'Factory', 'Building', 'Objective', 'Vegetation', 'Pine', 'Shrub',
               'AA_', 'PortCrane', 'Port_', 'Silo', 'TowerGlass', 'Park', 'Bridge_Pier', 'Target')
SKIP_SNAP = ('Bridge_+', 'Bridge_-', 'Bridge_0', 'Road', 'Rail', 'Highway', 'River', 'Water', 'Runway', 'Airfield', 'MapBounds', 'COL', 'Spawn', 'Terrain')

def smoothstep(t):
    t = min(max(t, 0.0), 1.0); return t*t*(3-2*t)

class Fixer:
    def __init__(self, src, normals=True):
        self.g = GLB(src); g = self.g; g.bin = bytearray(g.bin)
        self.j = g.j; self.log = []; self.want_normals = normals
        self.tiles = {}   # (lod, ix, iz) -> {'ni','P','I'}
        for lod, L in terrain_nodes(g).items():
            for ni, ix, iz in L: self.tiles[(lod, ix, iz)] = {'ni': ni, 'P': world_pos(g, ni), 'I': g.indices(ni)}
        self.tnodes = set(t['ni'] for t in self.tiles.values())
        self.hf = None; renamed = 0
        for (lod, ix, iz), t in self.tiles.items():
            want = f'Terrain_x{ix}_z{iz}_LOD{lod}'
            if not TILE_RE.match(g.nodes[t['ni']].get('name', '')): g.nodes[t['ni']]['name'] = want; renamed += 1
        if renamed: self.say(f'地形タイル{renamed}個の名前を規約 Terrain_x<ix>_z<iz>_LOD<n> に統一') if hasattr(self, 'log') else None
    def say(self, m): self.log.append(m); print('   ', m)

    # ---------- 低レベル: データ追加 ----------
    def _view(self, raw, target):
        b = self.g.bin
        while len(b) % 4: b.append(0)
        self.j['bufferViews'].append({'buffer': 0, 'byteOffset': len(b), 'byteLength': len(raw), **({'target': target} if target else {})}); b.extend(raw)
        return len(self.j['bufferViews']) - 1
    def _acc(self, raw, ctype, count, typ, target, mn=None, mx=None):
        key = (ctype, count, typ, hashlib.md5(raw).digest())          # 同一内容のデータは1つを共有(タイル間で同じ index 配列など)
        cache = self.__dict__.setdefault('_acc_cache', {})
        if key in cache: return cache[key]
        a = {'bufferView': self._view(raw, target), 'componentType': ctype, 'count': count, 'type': typ}
        if mn is not None: a['min'] = mn; a['max'] = mx
        self.j['accessors'].append(a); cache[key] = len(self.j['accessors']) - 1; return cache[key]
    def set_positions(self, mi, P):
        flat = [c for p in P for c in p]
        mn = [min(p[k] for p in P) for k in range(3)]; mx = [max(p[k] for p in P) for k in range(3)]
        self.j['meshes'][mi]['primitives'][0]['attributes']['POSITION'] = self._acc(struct.pack('<%df' % len(flat), *flat), 5126, len(P), 'VEC3', 34962, mn, mx)
    def set_normals(self, mi, N):
        flat = [c for p in N for c in p]
        self.j['meshes'][mi]['primitives'][0]['attributes']['NORMAL'] = self._acc(struct.pack('<%df' % len(flat), *flat), 5126, len(N), 'VEC3', 34962)
    def set_indices(self, mi, I):
        if max(I) < 65536: raw = struct.pack('<%dH' % len(I), *I); ct = 5123
        else: raw = struct.pack('<%dI' % len(I), *I); ct = 5125
        self.j['meshes'][mi]['primitives'][0]['indices'] = self._acc(raw, ct, len(I), 'SCALAR', 34963, [min(I)], [max(I)])
    def mesh_of(self, ni): return self.g.nodes[ni]['mesh']

    # ---------- 1. 座標ずれ ----------
    def step_shift(self):
        hf = HeightField(self.g, 0, {(ix, iz): t['P'] for (lod, ix, iz), t in self.tiles.items() if lod == 0})
        cx = (hf.xmin + hf.xmax) / 2; cz = (hf.zmin + hf.zmax) / 2
        # 地形の中心が、オブジェクトや水面の中心(≈原点)から地形サイズの1/4以上ずれていれば補正
        size = max(hf.xmax - hf.xmin, hf.zmax - hf.zmin)
        if abs(cx) > size * 0.2 or abs(cz) > size * 0.2:
            dx, dz = -round(cx), -round(cz)
            for t in self.tiles.values():
                for p in t['P']: p[0] += dx; p[2] += dz
            self.say(f'地形中心({cx:.0f},{cz:.0f})が原点からずれていたため、全タイルを({dx:+d},{dz:+d})m平行移動')
            self.shift = (dx, dz)
        else: self.shift = None
    def build_hf(self):
        self.hf = HeightField(self.g, 0, {(ix, iz): t['P'] for (lod, ix, iz), t in self.tiles.items() if lod == 0},
                              {(ix, iz): t['I'] for (lod, ix, iz), t in self.tiles.items() if lod == 0}); return self.hf

    # ---------- 2. 巻き順 ----------
    @staticmethod
    def signed_volume(P, I):
        v = 0.0
        for k in range(0, len(I), 3):
            a, b, c = P[I[k]], P[I[k+1]], P[I[k+2]]
            v += (a[0]*(b[1]*c[2]-b[2]*c[1]) - a[1]*(b[0]*c[2]-b[2]*c[0]) + a[2]*(b[0]*c[1]-b[1]*c[0])) / 6
        return v
    @staticmethod
    def up_ratio(P, I):
        up = dn = 0
        for k in range(0, len(I), 3):
            a, b, c = P[I[k]], P[I[k+1]], P[I[k+2]]
            ny = (b[2]-a[2])*(c[0]-a[0]) - (b[0]-a[0])*(c[2]-a[2])
            if ny > 1e-9: up += 1
            elif ny < -1e-9: dn += 1
        return up, dn
    def step_winding(self):
        up = dn = 0
        for key in list(self.tiles)[::max(1, len(self.tiles)//60)]:
            if key[0] != 0: continue
            u, d = self.up_ratio(self.tiles[key]['P'], self.tiles[key]['I']); up += u; dn += d
        self.flip_terrain = dn > up
        if self.flip_terrain:
            for t in self.tiles.values():
                I = t['I']
                for k in range(0, len(I), 3): I[k+1], I[k+2] = I[k+2], I[k+1]
            self.say(f'地形の三角形が全て裏向き(上向き{up}/下向き{dn})だったため、全タイルの巻き順を反転')
        # 閉じた物体
        fixed = []; seen = set()
        for ni, n in enumerate(self.g.nodes):
            if 'mesh' not in n or ni in self.tnodes: continue
            mi = n['mesh']
            if mi in seen: continue
            seen.add(mi); nm = n.get('name', '')
            P = self.g.positions(ni); I = self.g.indices(ni)
            if nm.startswith('Water') or nm.startswith('River'):
                u, d = self.up_ratio(P, I)
                if d > u:
                    for k in range(0, len(I), 3): I[k+1], I[k+2] = I[k+2], I[k+1]
                    self.set_indices(mi, I); fixed.append(nm)
                continue
            if len(I) < 12: continue
            if self.signed_volume(P, I) < 0:
                for k in range(0, len(I), 3): I[k+1], I[k+2] = I[k+2], I[k+1]
                self.set_indices(mi, I); fixed.append(nm)
        self.flipped_objects = len(fixed)
        if fixed: self.say(f'裏返っていた物体メッシュ{len(fixed)}個の巻き順を反転 (例: {fixed[:3]})')

    # ---------- 3&4. 整地・海底 ----------
    def water_level(self):
        for i, n in enumerate(self.g.nodes):
            if 'mesh' in n and n.get('name', '').startswith('Water'):
                return wbounds(self.g, i)[1][1]
        return 0.0
    def find_airfields(self):
        g = self.g; groups = {}
        mesh_nodes = [i for i, n in enumerate(g.nodes) if 'mesh' in n and i not in self.tnodes]
        for side in ('A', 'B'):
            rw = [i for i in mesh_nodes if g.nodes[i].get('name') == f'Runway_{side}']
            if not rw: continue
            rb = wbounds(g, rw[0]); cap = [rb[0][0] - 300, rb[1][0] + 300, rb[0][2] - 300, rb[1][2] + 300]
            members = []
            for i in mesh_nodes:
                nm = g.nodes[i].get('name', '')
                if nm.startswith(('Water', 'MapBounds', 'COL_MapBounds', 'Terrain')): continue
                toks = nm.split('_'); base_ok = toks[0] in AIRFIELD_BASES
                m = re.search(r'(^|_)%s(_\d+)?$' % side, nm)
                a, b = wbounds(g, i); cx = (a[0]+b[0])/2; cz = (a[2]+b[2])/2
                in_cap = cap[0] <= cx <= cap[1] and cap[2] <= cz <= cap[3] and (b[0]-a[0]) < 6000 and (b[2]-a[2]) < 6000
                if nm.startswith('Spawn'): base_ok = False
                if (base_ok and m) or in_cap: members.append(i)
            # 空ノード(メッシュ無し)のうち Airfield_X / Runway_*_X も一緒に動かす
            for i, n in enumerate(g.nodes):
                nm = n.get('name', '')
                if 'mesh' in n: continue
                if re.match(r'(Airfield|Runway_Start|Runway_End)_%s$' % side, nm): members.append(i)
                elif nm.startswith('Spawn_Team') and 'translation' in n:
                    tx, _, tz = n['translation']
                    if cap[0] <= tx <= cap[1] and cap[2] <= tz <= cap[3]: members.append(i)
            xs = []; zs = []; ys = []
            for i in members:
                if 'mesh' in g.nodes[i]:
                    a, b = wbounds(g, i); xs += [a[0], b[0]]; zs += [a[2], b[2]]
            groups[side] = {'runway': rw[0], 'members': sorted(set(members)), 'rect': [min(xs), max(xs), min(zs), max(zs)], 'rw_top': rb[1][1]}
        return groups
    def step_pads_and_sea(self, sea_drop=True):
        g = self.g; hf = self.build_hf(); wy = self.water_level(); self.wy = wy
        spacing = max((t[2]-t[0])/(t[4]-1) for t in hf.tiles.values())
        groups = self.find_airfields(); pads = []; self.groups = groups
        for side, gr in groups.items():
            m = max(150.0, spacing); x0, x1, z0, z1 = gr['rect']; rect = [x0-m, x1+m, z0-m, z1+m]
            hs = []
            nx = max(2, int((rect[1]-rect[0]) / 50)); nz = max(2, int((rect[3]-rect[2]) / 50))
            for a in range(nx+1):
                for b in range(nz+1):
                    v = hf.h(rect[0] + (rect[1]-rect[0])*a/nx, rect[2] + (rect[3]-rect[2])*b/nz)
                    if v is not None: hs.append(v)
            if not hs: continue
            hs.sort(); L = max(hs[len(hs)//2], wy + 3.0)
            pads.append({'side': side, 'rect': rect, 'L': L, 'B': max(600.0, 2.5 * spacing)})
            gr['L'] = L; gr['dy'] = (L + 1.2) - gr['rw_top']
            self.say(f'飛行場{side}: 地形の中央値{hs[len(hs)//2]:.1f}m(台の高さ{L:.1f}m, 旧滑走路面{gr["rw_top"]:.1f}m)、台の範囲{rect[1]-rect[0]:.0f}x{rect[3]-rect[2]:.0f}m')
        self.pads = pads
        def hfun(x, z, y):
            for p in pads:
                r = p['rect']; dx = max(r[0]-x, 0, x-r[1]); dz = max(r[2]-z, 0, z-r[3]); d = math.hypot(dx, dz)
                w = 1 - smoothstep(d / p['B'])
                if w > 0: y = y*(1-w) + p['L']*w
            if sea_drop:
                u = y - wy      # 海面+2m未満の地形を滑らかに最大20m下げる(海面と同一平面にならないように。単調増加)
                if u < 2.0: y = y - 20.0*(1.0 - smoothstep(max(u, 0.0) / 2.0))
            return y
        n = 0
        for t in self.tiles.values():
            for p in t['P']:
                y0 = p[1]; p[1] = hfun(p[0], p[2], y0); n += (p[1] != y0)
        self.say(f'地形頂点{n}個を整地/海底下げで調整' + (f' (海面{wy:.2f}m+2m未満の頂点を最大20m下げ)' if sea_drop else ''))
        for side, gr in groups.items():
            if 'dy' in gr:
                for i in gr['members']:
                    self.move(i, gr['dy'])
                    nm = self.g.nodes[i].get('name', '')
                    if 'mesh' in self.g.nodes[i] and nm.startswith(('Hangar', 'ControlTower', 'FuelTank', 'Tower')):
                        a, _ = wbounds(self.g, i); d2 = gr['L'] - a[1]       # 台(整地済み)の高さに接地
                        if abs(d2) > 0.5: self.move(i, d2)
    def move(self, ni, dy):
        n = self.g.nodes[ni]; t = n.get('translation', [0.0, 0.0, 0.0]); n['translation'] = [t[0], t[1] + dy, t[2]]

    # ---------- 5. 地上物 ----------
    FOLLOW = ('TowerGlass', 'Canopy')
    def step_snap(self):
        g = self.g; hf = self.build_hf(); airfield = set(i for gr in self.groups.values() for i in gr['members'])
        prim = []; foll = []
        for i, n in enumerate(g.nodes):
            if 'mesh' not in n or i in self.tnodes or i in airfield: continue
            nm = n.get('name', '')
            if nm.startswith(SKIP_SNAP) or not any(k in nm for k in GROUND_KEYS): continue
            a, b = wbounds(g, i)
            if (b[0]-a[0]) > 4000 or (b[2]-a[2]) > 4000: continue
            (foll if any(k in nm for k in self.FOLLOW) else prim).append((i, a, b))
        moved = 0; maxmv = 0; skipped = 0; dys = {}
        for i, a, b in prim:
            gh = hf.h((a[0]+b[0])/2, (a[2]+b[2])/2)
            if gh is None: skipped += 1; continue
            dy = gh - a[1]
            nm = g.nodes[i].get('name', '')
            if abs(dy) <= 1.0 or ('Bridge' in nm and 'Pier' not in nm and dy < 0): continue     # 橋は河床より上にあるのが正しい(浮いていてよい。埋まっている時だけ持ち上げる)
            dys[i] = dy; self.move(i, dy); moved += 1; maxmv = max(maxmv, abs(dy))
        for i, a, b in foll:      # 追従物: 重なっている本体と同じだけ動かす。本体が無ければ単独で接地
            cx = (a[0]+b[0])/2; cz = (a[2]+b[2])/2; dy = None
            for j, pa, pb in prim:
                if pa[0]-5 <= cx <= pb[0]+5 and pa[2]-5 <= cz <= pb[2]+5 and j in dys: dy = dys[j]; break
            if dy is None:
                if any(pa[0]-5 <= cx <= pb[0]+5 and pa[2]-5 <= cz <= pb[2]+5 for j, pa, pb in prim): continue   # 本体は動かさなかった→一緒に据え置き
                gh = hf.h(cx, cz)
                if gh is None: continue
                dy = gh - a[1]
                if abs(dy) <= 1.0: continue
            self.move(i, dy); moved += 1; maxmv = max(maxmv, abs(dy))
        self.say(f'地上物{moved}個を地形の高さへ移動(最大{maxmv:.1f}m)' + (f'、地形の外のためスキップ{skipped}' if skipped else ''))
        self.snapped = moved

    # ---------- 木を起こす ----------
    VEG_RE = re.compile(r'^(Vegetation|Pine|Shrub|Palm|Tree)')
    @staticmethod
    def _radii_at_ends(P):
        zs = [p[2] for p in P]; z0, z1 = min(zs), max(zs); cx = (min(p[0] for p in P) + max(p[0] for p in P)) / 2; cy = (min(p[1] for p in P) + max(p[1] for p in P)) / 2
        r = lambda z: max([math.hypot(p[0]-cx, p[1]-cy) for p in P if abs(p[2]-z) < 0.05] or [0])
        return r(z0), r(z1), z0, z1, cx, cy
    @staticmethod
    def _axis_rev(P):
        cx = [(min(p[k] for p in P) + max(p[k] for p in P)) / 2 for k in range(3)]; best = None
        for a in range(3):
            o = [k for k in range(3) if k != a]
            rs = set(round(math.hypot(p[o[0]]-cx[o[0]], p[o[1]]-cx[o[1]]), 1) for p in P)
            if best is None or len(rs) < best[1]: best = (a, len(rs))
        return 'xyz'[best[0]]
    def step_trees(self):
        """Z軸方向に横倒しで作られている木(円柱・円錐)を、Y軸が上になるように90度回して起こす"""
        g = self.g; veg = [i for i, n in enumerate(g.nodes) if 'mesh' in n and i not in self.tnodes and self.VEG_RE.match(n.get('name', ''))]
        use = collections.Counter(g.nodes[i]['mesh'] for i in veg); lying = {}
        for i in veg:
            if use[g.nodes[i]['mesh']] > 1: continue
            P = g.positions(i); ext = [max(p[k] for p in P) - min(p[k] for p in P) for k in range(3)]
            if abs(ext[0]-ext[1]) <= 0.15*max(ext[0], ext[1]) and ext[2] >= 1.1*max(ext[0], ext[1]) and self._axis_rev(P) == 'z': lying[i] = P
        n_rot = 0; centres = {}
        for i, P in lying.items():          # 各パーツを「自分の中心」で、Z軸→Y軸(上)に90度回す。円錐は頂点が上になる向きに
            r0, r1, z0, z1, cx, cy = self._radii_at_ends(P); cz = (z0 + z1) / 2
            s = -1 if r0 < r1 else 1       # 頂点(細い端)がzmaxなら+1、zminなら-1
            Q = [[cx + (p[0]-cx), cy + s*(p[2]-cz), cz - s*(p[1]-cy)] for p in P]
            self.set_positions(g.nodes[i]['mesh'], Q); n_rot += 1
            centres[i] = (cx, cz)
        # 幹と樹冠のペア: 樹冠の水平位置(x,z)を幹に合わせる(元データでは円錐メッシュの原点が底面側にあり、z方向に45mずれていた)
        pairs = 0
        for i in lying:
            m = re.match(r'^(.*?)Canopy_(\w+)$', g.nodes[i]['name'])
            if not m: continue
            t = g.byname.get(f'{m.group(1)}Trunk_{m.group(2)}')
            if t is None or t not in centres: continue
            dx, dz = centres[t][0] - centres[i][0], centres[t][1] - centres[i][1]
            if abs(dx) > 1e-6 or abs(dz) > 1e-6:
                Q = [[p[0] + dx, p[1], p[2] + dz] for p in g.positions(i)]; self.set_positions(g.nodes[i]['mesh'], Q); pairs += 1
        if n_rot: self.say(f'横倒し(Z軸向き)だった木のメッシュ{n_rot}個を、各パーツの中心で90度回して直立させた(円錐は頂点が上)' + (f'。幹と樹冠{pairs}組の水平位置を揃えた' if pairs else ''))

    # ---------- 道路・線路を地形に沿わせる ----------
    ROAD_PREFIX = ('Road', 'Highway', 'Rail_Corridor', 'RailSegment', 'Rail_Line', 'Objective_Rail')
    def step_roads(self, offset=0.8):
        g = self.g; hf = self.build_hf(); done = 0; tris = 0
        for i, n in enumerate(list(g.nodes)):
            if 'mesh' not in n or i in self.tnodes: continue
            nm = n.get('name', '')
            if not nm.startswith(self.ROAD_PREFIX) or any(k in nm for k in ('Station', 'Depot', 'Bridge')): continue
            a, b = wbounds(g, i); dx, dz, th = b[0]-a[0], b[2]-a[2], b[1]-a[1]
            long_, wide = max(dx, dz), max(min(dx, dz), 1e-6)
            if long_ < 8*wide or th > 30 or n.get('rotation') or n.get('scale'): continue
            axis = 'x' if dx >= dz else 'z'; step = max(40.0, long_/1500); N = max(1, int(math.ceil(long_/step))); th = max(th, 2.0)
            V = []
            for k in range(N+1):
                for c in (0.0, 0.5, 1.0):
                    x = a[0] + dx*(k/N if axis == 'x' else c); z = a[2] + dz*(k/N if axis == 'z' else c)
                    h = hf.h(min(max(x, hf.xmin), hf.xmax-1e-6), min(max(z, hf.zmin), hf.zmax-1e-6))
                    V.append([x, (a[1] if h is None else h) + offset, z])
            idx = lambda k, c: k*3 + c; I = []
            def quad(p, q, r, s_, up):       # 上向きの法線になる向きで三角形2枚
                t = [(p, q, r), (q, s_, r)] if up else [(p, r, q), (q, r, s_)]
                for tr in t: I.extend(tr)
            # 上面: 法線の向きを最初の1枚で確認
            def ny(p, q, r): 
                A, B, C = V[p], V[q], V[r]; return (B[2]-A[2])*(C[0]-A[0]) - (B[0]-A[0])*(C[2]-A[2])
            for k in range(N):
                for c in (0, 1):
                    p, q, r, s_ = idx(k, c), idx(k, c+1), idx(k+1, c), idx(k+1, c+1)
                    up = ny(p, q, r) > 0
                    quad(p, q, r, s_, up)
            # 側面(縁を厚み分だけ下げて固める): 外向きに
            for c, outv in ((0, (0, -1) if axis == 'x' else (-1, 0)), (2, (0, 1) if axis == 'x' else (1, 0))):
                base = len(V); 
                for k in range(N+1): V.append([V[idx(k, c)][0], V[idx(k, c)][1] - th, V[idx(k, c)][2]])
                for k in range(N):
                    p, q, lo_p, lo_q = idx(k, c), idx(k+1, c), base+k, base+k+1
                    A, B = V[p], V[q]; u = [B[j]-A[j] for j in range(3)]; w = [0, -th, 0]
                    cr = [u[1]*w[2]-u[2]*w[1], u[2]*w[0]-u[0]*w[2], u[0]*w[1]-u[1]*w[0]]
                    flip = (cr[0]*outv[0] + cr[2]*outv[1]) < 0
                    for tr in ((p, q, lo_q), (p, lo_q, lo_p)): I.extend((tr[0], tr[2], tr[1]) if flip else tr)
            # 新しいメッシュに差し替え(元メッシュが他と共有でも影響しない)
            old = g.meshes[n['mesh']]['primitives'][0]; prim = {'attributes': {}, 'mode': 4}
            if 'material' in old: prim['material'] = old['material']
            self.j['meshes'].append({'primitives': [prim]}); mi = len(self.j['meshes']) - 1
            n['mesh'] = mi; n.pop('translation', None); n.pop('rotation', None); n.pop('scale', None)
            self.set_positions(mi, V); self.set_indices(mi, I); done += 1; tris += len(I)//3
        if done: self.say(f'道路・線路{done}本を地形の起伏に沿った帯状メッシュに作り直した(地形+{offset}m、計{tris}三角形)')

    # ---------- 6. マーカー変換 ----------
    def step_markers(self):
        g = self.g; conv = collections.Counter()
        for i, n in enumerate(g.nodes):
            if 'mesh' not in n or i in self.tnodes: continue
            nm = n.get('name', ''); role = None
            if nm.startswith('COL_') or re.fullmatch(r'COL(_\d+)?', nm): role = 'collision'
            elif nm.startswith('Spawn_Team'): role = 'air_spawn'
            elif nm.endswith('_Anchor'): role = 'objective_anchor'
            elif re.match(r'Runway_(Start|End)_', nm): role = 'runway_marker'
            elif nm == 'MapBounds': role = 'bounds'
            if role is None: continue
            a, b = wbounds(g, i); c = [(a[k]+b[k])/2 for k in range(3)]; sz = [b[k]-a[k] for k in range(3)]
            ex = dict(n.get('extras') or {}); ex.update({'role': role, 'hidden': True})
            if role == 'collision': ex['collision'] = True; ex['collider'] = {'type': 'box', 'size': [round(v, 3) for v in sz]}
            if role == 'bounds': ex['min'] = [round(v, 1) for v in a]; ex['max'] = [round(v, 1) for v in b]
            m = re.match(r'Spawn_Team([AB])', nm)
            if m: ex['team'] = m.group(1)
            n.pop('mesh'); n.pop('scale', None); n.pop('rotation', None); n['translation'] = [round(v, 3) for v in c]; n['extras'] = ex; conv[role] += 1
        # 既存の空ノードにも hidden/role を補う
        if conv: self.say('見える状態だった判定用メッシュを非表示の空ノード(extras付き)へ変換: ' + ', '.join(f'{k}={v}' for k, v in conv.items()))
        self.markers = dict(conv)

    # ---------- 7&8. スカート・法線 ----------
    @staticmethod
    def edge_poly(P, axis, val, tol=1e-3):
        k = 0 if axis == 'z' else 2   # axis='z' → zが一定の縁(xに沿う)
        pts = [(p[k], p[1]) for p in P if abs(p[2 if axis == 'z' else 0] - val) < tol]
        pts.sort(); return pts
    @staticmethod
    def poly_dev(A, B):
        def interp(poly, t):
            if t <= poly[0][0]: return poly[0][1]
            for i in range(len(poly)-1):
                if poly[i][0] <= t <= poly[i+1][0]:
                    u = (t - poly[i][0]) / max(poly[i+1][0] - poly[i][0], 1e-9); return poly[i][1]*(1-u) + poly[i+1][1]*u
            return poly[-1][1]
        d = 0.0
        for t, y in A: d = max(d, abs(interp(B, t) - y))
        for t, y in B: d = max(d, abs(interp(A, t) - y))
        return d
    def measure_gaps(self):
        dev = {1: 0.0, 2: 0.0, 'n': 0.0}
        keys0 = [k for k in self.tiles if k[0] == 0]
        for (lod, ix, iz) in keys0[::max(1, len(keys0)//150)]:
            P0 = self.tiles[(0, ix, iz)]['P']; xs = [p[0] for p in P0]; zs = [p[2] for p in P0]
            for L in (1, 2):
                k = (L, ix, iz)
                if k not in self.tiles: continue
                P1 = self.tiles[k]['P']
                for axis, v in (('z', min(zs)), ('z', max(zs)), ('x', min(xs)), ('x', max(xs))):
                    dev[L] = max(dev[L], self.poly_dev(self.edge_poly(P0, axis, v), self.edge_poly(P1, axis, v)))
        # LOD0 同士で解像度が違う隣接
        for (lod, ix, iz) in keys0:
            for (jx, jz, axA, vA, axB, vB) in ((ix+1, iz, 'x', 'max', 'x', 'min'), (ix, iz+1, 'z', 'max', 'z', 'min')):
                if (0, jx, jz) not in self.tiles: continue
                PA = self.tiles[(0, ix, iz)]['P']; PB = self.tiles[(0, jx, jz)]['P']
                if len(PA) == len(PB): continue
                ca = (max if vA == 'max' else min)((p[0] if axA == 'x' else p[2]) for p in PA)
                cb = (max if vB == 'max' else min)((p[0] if axB == 'x' else p[2]) for p in PB)
                dev['n'] = max(dev['n'], self.poly_dev(self.edge_poly(PA, axA, ca), self.edge_poly(PB, axB, cb)))
        return dev
    def step_skirts_and_normals(self):
        dev = self.measure_gaps(); mx = max(dev.values()); depth = min(2000.0, max(30.0, 1.3 * (dev[1] + dev[2] + dev['n']) + 8))
        self.gap_dev = {str(k): round(v, 1) for k, v in dev.items()}; self.skirt_depth = depth
        hf = self.build_hf(); add_tris = 0
        for key, t in self.tiles.items():
            P = t['P']; I = t['I']; N = None
            n0 = len(P); xs = [p[0] for p in P]; zs = [p[2] for p in P]; x0, x1, z0, z1 = min(xs), max(xs), min(zs), max(zs)
            if self.want_normals:
                sp = (x1 - x0) / (int(round(math.sqrt(n0))) - 1)
                def H(x, z): return hf.h(min(max(x, hf.xmin), hf.xmax - 1e-6), min(max(z, hf.zmin), hf.zmax - 1e-6))
                N = []
                for p in P:
                    hx = H(p[0]+sp, p[2]) - H(p[0]-sp, p[2]); hz = H(p[0], p[2]+sp) - H(p[0], p[2]-sp)
                    nx, ny, nz = -hx/(2*sp), 1.0, -hz/(2*sp); l = math.sqrt(nx*nx+ny*ny+nz*nz); N.append([nx/l, ny/l, nz/l])
            newP = list(P); newN = list(N) if N is not None else None; newI = list(I)
            for axis, val, out in (('z', z0, (0, 0, -1)), ('z', z1, (0, 0, 1)), ('x', x0, (-1, 0, 0)), ('x', x1, (1, 0, 0))):
                tol = 1e-3
                ev = sorted([(p[0] if axis == 'z' else p[2], idx) for idx, p in enumerate(P) if abs(p[2 if axis == 'z' else 0] - val) < tol])
                low = {}
                for _, idx in ev:
                    low[idx] = len(newP); newP.append([P[idx][0], P[idx][1] - depth, P[idx][2]])
                    if newN is not None: newN.append(list(N[idx]))
                for (_, ia), (_, ib) in zip(ev[:-1], ev[1:]):
                    a, b = P[ia], P[ib]; u = [b[k]-a[k] for k in range(3)]; v = [0, -depth, 0]
                    cr = [u[1]*v[2]-u[2]*v[1], u[2]*v[0]-u[0]*v[2], u[0]*v[1]-u[1]*v[0]]
                    flip = (cr[0]*out[0] + cr[1]*out[1] + cr[2]*out[2]) < 0
                    q = [ia, ib, low[ib], low[ia]]
                    tris = [(q[0], q[1], q[2]), (q[0], q[2], q[3])]
                    for tr in tris: newI.extend((tr[0], tr[2], tr[1]) if flip else tr); add_tris += 1
            t['P2'] = newP; t['N2'] = newN; t['I2'] = newI
        self.say(f'地形タイルの縁にスカート(深さ{depth:.0f}m)を追加(+{add_tris}三角形)。測定した最大の縁のずれ: LOD1={dev[1]:.1f}m LOD2={dev[2]:.1f}m 解像度差={dev["n"]:.1f}m' + (' + 滑らかな法線' if self.want_normals else ''))
        for t in self.tiles.values():
            mi = self.mesh_of(t['ni']); self.set_positions(mi, t['P2']); self.set_indices(mi, t['I2'])
            if t['N2'] is not None: self.set_normals(mi, t['N2'])

    # ---------- 水面 ----------
    def step_water_full(self):
        g = self.g; hf = self.hf
        for i, n in enumerate(g.nodes):
            if 'mesh' in n and n.get('name', '').startswith('Water'):
                a, b = wbounds(g, i)
                cov = (b[0]-a[0]) * (b[2]-a[2]); full = (hf.xmax-hf.xmin) * (hf.zmax-hf.zmin)
                if cov < 0.95 * full:
                    y = b[1]; P = [[hf.xmin, y, hf.zmin], [hf.xmax, y, hf.zmin], [hf.xmax, y, hf.zmax], [hf.xmin, y, hf.zmax]]
                    mi = n['mesh']; self.set_positions(mi, P); self.set_indices(mi, [0, 3, 2, 0, 2, 1])
                    n.pop('translation', None); n.pop('scale', None); n.pop('rotation', None)
                    self.say(f'水面が地形の{cov/full:.0%}しか覆っていなかったため、地形全体({hf.xmax-hf.xmin:.0f}x{hf.zmax-hf.zmin:.0f}m)を覆う1枚に置き換え')
                    self.water_replaced = True; return
        self.water_replaced = False

    # ---------- 9. 仕上げ ----------
    def finalize(self, out, meta=None):
        j = self.j
        if meta:
            sc = j['scenes'][0]; ex = sc.setdefault('extras', {}); ex.update(meta)
        # 到達可能な mesh / material / accessor / bufferView だけを残して再構築
        used_meshes = sorted(set(n['mesh'] for n in j['nodes'] if 'mesh' in n)); mmap = {o: k for k, o in enumerate(used_meshes)}
        mats = []; matmap = {}
        newmeshes = []
        for o in used_meshes:
            m = copy.deepcopy(j['meshes'][o])
            for p in m['primitives']:
                if 'material' in p:
                    if p['material'] not in matmap: matmap[p['material']] = len(mats); mats.append(j['materials'][p['material']])
                    p['material'] = matmap[p['material']]
            newmeshes.append(m)
        for n in j['nodes']:
            if 'mesh' in n: n['mesh'] = mmap[n['mesh']]
        accmap = {}; accs = []
        def A(ai):
            if ai not in accmap: accmap[ai] = len(accs); accs.append(copy.deepcopy(j['accessors'][ai]))
            return accmap[ai]
        for m in newmeshes:
            for p in m['primitives']:
                for k in list(p['attributes']): p['attributes'][k] = A(p['attributes'][k])
                if 'indices' in p: p['indices'] = A(p['indices'])
        newbin = bytearray(); bvmap = {}; bvs = []
        def BV(bi):
            if bi not in bvmap:
                v = j['bufferViews'][bi]; off = v.get('byteOffset', 0)
                while len(newbin) % 4: newbin.append(0)
                nv = {k: val for k, val in v.items() if k != 'byteOffset'}; nv['byteOffset'] = len(newbin); nv['buffer'] = 0
                newbin.extend(self.g.bin[off:off + v['byteLength']]); bvmap[bi] = len(bvs); bvs.append(nv)
            return bvmap[bi]
        for a in accs:
            if 'bufferView' in a: a['bufferView'] = BV(a['bufferView'])
        for im in j.get('images', []):
            if 'bufferView' in im: im['bufferView'] = BV(im['bufferView'])
        j['meshes'] = newmeshes; j['accessors'] = accs; j['bufferViews'] = bvs
        if mats or 'materials' in j: j['materials'] = mats
        while len(newbin) % 4: newbin.append(0)
        j['buffers'] = [{'byteLength': len(newbin)}]
        js = json.dumps(j, separators=(',', ':')).encode()
        while len(js) % 4: js += b' '
        with open(out, 'wb') as f:
            f.write(struct.pack('<4sII', b'glTF', 2, 12 + 8 + len(js) + 8 + len(newbin)))
            f.write(struct.pack('<II', len(js), 0x4E4F534A)); f.write(js)
            f.write(struct.pack('<II', len(newbin), 0x004E4942)); f.write(bytes(newbin))

def run(src, out, normals=True):
    print('>>', os.path.basename(src))
    F = Fixer(src, normals)
    F.step_shift(); F.step_winding(); F.step_trees(); F.step_pads_and_sea(); F.build_hf(); F.step_snap(); F.step_roads(); F.step_markers()
    F.build_hf(); F.step_water_full(); F.step_skirts_and_normals()
    hf = F.build_hf()
    meta = {'mapFile': os.path.basename(out), 'fixedBy': 'fixmap.py', 'units': 'meters', 'axes': '+Y up; sea level y=%.2f' % F.wy,
            'terrainExtent': [hf.xmin, hf.xmax, hf.zmin, hf.zmax], 'fixes': F.log}
    F.finalize(out, meta)
    return F

if __name__ == '__main__':
    args = [a for a in sys.argv[1:] if not a.startswith('--')]
    run(args[0], args[1], normals='--no-normals' not in sys.argv)
