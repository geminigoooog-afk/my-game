import re, math, collections, struct
from glbio import GLB

def node_trs(n):
    return n.get('translation', [0, 0, 0]), n.get('rotation', [0, 0, 0, 1]), n.get('scale', [1, 1, 1])
def qrot(q, v):
    x, y, z, w = q; vx, vy, vz = v
    ix = w*vx + y*vz - z*vy; iy = w*vy + z*vx - x*vz; iz = w*vz + x*vy - y*vx; iw = -x*vx - y*vy - z*vz
    return [ix*w + iw*-x + iy*-z - iz*-y, iy*w + iw*-y + iz*-x - ix*-z, iz*w + iw*-z + ix*-y - iy*-x]
def world_pos(g, ni):
    t, q, s = node_trs(g.nodes[ni]); out = []
    for p in g.positions(ni):
        v = qrot(q, [p[0]*s[0], p[1]*s[1], p[2]*s[2]]); out.append([v[0]+t[0], v[1]+t[1], v[2]+t[2]])
    return out

TILE_RE = re.compile(r'^Terrain_x([+-]?[0-9]+)_z([+-]?[0-9]+)_LOD([0-9])')
def terrain_nodes(g):
    """返り値: {lod: [(node_index, ix, iz)]} 名前規約 Terrain_xNN_zNN_LODk を想定。無ければ geometry の三角形数/配置で推定"""
    d = collections.defaultdict(list)
    for i, n in enumerate(g.nodes):
        m = TILE_RE.match(n.get('name', ''))
        if m: d[int(m.group(3))].append((i, int(m.group(1)), int(m.group(2))))
    if d: return d
    # フォールバック: 名前が geometry_N のみ(ジャングル) → 3個1組(LOD0,1,2)でタイル(z方向が速い)
    geo = [i for i, n in enumerate(g.nodes) if n.get('name', '').startswith('geometry_') and 'mesh' in n]
    if geo and len(geo) % 3 == 0:
        k = int(round(math.sqrt(len(geo) // 3)))
        for t in range(len(geo) // 3):
            for lod in range(3):
                d[lod].append((geo[3*t + lod], t // k, t % k))
    return d

class HeightField:
    """LOD0 タイル群から高さを返す。各タイルは規則格子(√N×√N頂点)。
    インデックスがあれば三角形の斜めの向きまで再現した「描画される面そのもの」の高さを返す(無ければ双線形)。"""
    def __init__(self, g, lod=0, tilesP=None, tilesI=None):
        self.tiles = {}; self.g = g
        items = [((ix, iz), None, None, ni) for ni, ix, iz in terrain_nodes(g)[lod]] if tilesP is None else [(k, v, (tilesI or {}).get(k), None) for k, v in tilesP.items()]
        for (ix, iz), Pgiven, Igiven, ni in items:
            P = world_pos(g, ni) if Pgiven is None else Pgiven
            I = (g.indices(ni) if ni is not None else Igiven)
            n = int(math.isqrt(len(P)))
            while n > 1 and not (len(set(round(p[0], 3) for p in P[:n*n])) == n and len(set(round(p[2], 3) for p in P[:n*n])) == n): n -= 1
            P = P[:n*n]   # スカート頂点(末尾に追加)を除いた規則格子部分だけを使う
            xs = sorted(set(round(p[0], 3) for p in P)); zs = sorted(set(round(p[2], 3) for p in P))
            grid = [[0.0]*n for _ in range(n)]
            xi = {v: k for k, v in enumerate(xs)}; zi = {v: k for k, v in enumerate(zs)}
            vk = []
            for p in P:
                a, b = xi[round(p[0], 3)], zi[round(p[2], 3)]; grid[a][b] = p[1]; vk.append((a, b))
            diag = None
            if I is not None:
                diag = [[0]*(n-1) for _ in range(n-1)]
                for q in range(0, len(I), 3):
                    a, b, c = I[q], I[q+1], I[q+2]
                    if a >= len(vk) or b >= len(vk) or c >= len(vk): continue
                    tri = (vk[a], vk[b], vk[c])
                    for u in range(3):
                        (i0, k0), (i1, k1) = tri[u], tri[(u+1) % 3]
                        if abs(i1-i0) == 1 and abs(k1-k0) == 1:
                            ci, ck = min(i0, i1), min(k0, k1)
                            diag[ci][ck] = 0 if (i1-i0) == (k1-k0) else 1     # 0: 00-11 の対角 / 1: 10-01 の対角
            self.tiles[(ix, iz)] = (xs[0], zs[0], xs[-1], zs[-1], n, grid, diag)
        t0 = next(iter(self.tiles.values())); self.ts = t0[2] - t0[0]
        self.by_origin = {(round(t[0]), round(t[1])): t for t in self.tiles.values()}
        self.xmin = min(t[0] for t in self.tiles.values()); self.zmin = min(t[1] for t in self.tiles.values())
        self.xmax = max(t[2] for t in self.tiles.values()); self.zmax = max(t[3] for t in self.tiles.values())
    def h(self, x, z):
        if not (self.xmin <= x <= self.xmax and self.zmin <= z <= self.zmax): return None
        kx = min(math.floor((x - self.xmin) / self.ts), int(round((self.xmax - self.xmin) / self.ts)) - 1)
        kz = min(math.floor((z - self.zmin) / self.ts), int(round((self.zmax - self.zmin) / self.ts)) - 1)
        t = self.by_origin.get((round(self.xmin + kx*self.ts), round(self.zmin + kz*self.ts)))
        if t is None: return None
        x0, z0, x1, z1, n, grid, diag = t; step = (x1 - x0) / (n - 1)
        fx = min(max((x - x0) / step, 0), n - 1.000001); fz = min(max((z - z0) / step, 0), n - 1.000001)
        i = int(fx); k = int(fz); u = fx - i; v = fz - k
        h00, h10, h01, h11 = grid[i][k], grid[i+1][k], grid[i][k+1], grid[i+1][k+1]
        if diag is None:
            return h00*(1-u)*(1-v) + h10*u*(1-v) + h01*(1-u)*v + h11*u*v
        if diag[i][k] == 0:
            return (h00 + u*(h10-h00) + v*(h11-h10)) if u >= v else (h00 + v*(h01-h00) + u*(h11-h01))
        return (h00 + u*(h10-h00) + v*(h01-h00)) if u + v <= 1 else (h11 + (1-u)*(h01-h11) + (1-v)*(h10-h11))

def edge_poly(P, axis, val, tol=1e-3):
    """axis='z': zが一定の縁(xに沿った折れ線) / axis='x': xが一定の縁(zに沿った折れ線)。P は規則格子部分のみ"""
    k = 0 if axis == 'z' else 2
    pts = [(p[k], p[1]) for p in P if abs(p[2 if axis == 'z' else 0] - val) < tol]
    pts.sort(); return pts

def poly_dev(A, B):
    def interp(poly, t):
        if t <= poly[0][0]: return poly[0][1]
        for i in range(len(poly) - 1):
            if poly[i][0] <= t <= poly[i+1][0]:
                u = (t - poly[i][0]) / max(poly[i+1][0] - poly[i][0], 1e-9); return poly[i][1]*(1-u) + poly[i+1][1]*u
        return poly[-1][1]
    d = 0.0
    for t, y in A: d = max(d, abs(interp(B, t) - y))
    for t, y in B: d = max(d, abs(interp(A, t) - y))
    return d

def grid_part(P):
    """スカート頂点を除いた規則格子部分"""
    n = int(math.isqrt(len(P)))
    while n > 1 and not (len(set(round(p[0], 3) for p in P[:n*n])) == n and len(set(round(p[2], 3) for p in P[:n*n])) == n): n -= 1
    return P[:n*n], n
