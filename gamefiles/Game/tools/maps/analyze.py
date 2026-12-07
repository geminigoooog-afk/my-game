import sys, os, re, math, json, collections, glob
sys.path.insert(0, '/home/claude/maptools')
from glbio import GLB
from terrain import *

GROUND_KEYS = ('Hangar', 'ControlTower', 'FuelTank', 'Factory', 'Building', 'Objective', 'Vegetation', 'Pine', 'Shrub', 'AA_', 'PortCrane', 'Port_', 'Silo', 'Rail', 'Tower', 'Park', 'Bridge_Pier')
def is_ground_obj(nm): return any(nm.startswith(k) or k in nm for k in GROUND_KEYS) and not nm.startswith('COL')

def wbounds(g, ni):
    mn, mx = g.bounds(ni); t, q, s = node_trs(g.nodes[ni]); pts = []
    for x in (mn[0], mx[0]):
        for y in (mn[1], mx[1]):
            for z in (mn[2], mx[2]):
                v = qrot(q, [x*s[0], y*s[1], z*s[2]]); pts.append([v[0]+t[0], v[1]+t[1], v[2]+t[2]])
    return [min(p[k] for p in pts) for k in range(3)], [max(p[k] for p in pts) for k in range(3)]

def analyze(path):
    g = GLB(path); R = {'file': os.path.basename(path), 'size_MB': round(g.size/1e6, 2)}
    j = g.j; mesh_nodes = [i for i, n in enumerate(g.nodes) if 'mesh' in n]
    R['nodes'] = len(g.nodes); R['mesh_nodes'] = len(mesh_nodes); R['tris'] = sum(g.tri_count(i) for i in mesh_nodes)
    attrs = collections.Counter(a for m in g.meshes for a in m['primitives'][0]['attributes']); R['attrs'] = dict(attrs)
    d = terrain_nodes(g); R['lods'] = {l: len(v) for l, v in d.items()}
    tnodes = set(i for l in d for i, _, _ in d[l])
    R['terrain_tris_LOD0'] = sum(g.tri_count(i) for i, _, _ in d[0])
    hf = HeightField(g, 0); R['terrain_extent'] = [hf.xmin, hf.xmax, hf.zmin, hf.zmax]
    # 高さ統計
    ys = [v for t in hf.tiles.values() for row in t[5] for v in row]
    R['h_min'] = round(min(ys), 1); R['h_max'] = round(max(ys), 1); R['h_mean'] = round(sum(ys)/len(ys), 1)
    R['land_frac'] = round(sum(1 for y in ys if y > 0.5)/len(ys), 3)
    # 水面
    wn = [i for i in mesh_nodes if g.nodes[i].get('name', '').startswith('Water')]
    wy = None
    if wn:
        a, b = wbounds(g, wn[0]); wy = b[1]; R['water'] = {'y': round(wy, 3), 'x': [a[0], b[0]], 'z': [a[2], b[2]]}
    else: R['water'] = None
    base = wy if wy is not None else 0.0
    R['coplanar_frac'] = round(sum(1 for y in ys if abs(y - base) < 0.05)/len(ys), 4)
    # MapBounds / airfields
    for nm in ('MapBounds',):
        if nm in g.byname:
            n = g.nodes[g.byname[nm]]; R['mapbounds'] = n.get('extras') or (wbounds(g, g.byname[nm]) if 'mesh' in n else None)
    # 全オブジェクトの外接
    objs = [i for i in mesh_nodes if i not in tnodes]
    ox = [];oz = []
    for i in objs:
        nm = g.nodes[i].get('name', '')
        if nm.startswith('Water') or nm.startswith('MapBounds') or nm.startswith('COL_MapBounds'): continue
        a, b = wbounds(g, i); ox += [(a[0]+b[0])/2]; oz += [(a[2]+b[2])/2]
    R['obj_centres_x'] = [round(min(ox)), round(max(ox))]; R['obj_centres_z'] = [round(min(oz)), round(max(oz))]
    outside = 0; tot = 0
    for i in objs:
        nm = g.nodes[i].get('name', '')
        if nm.startswith(('Water', 'MapBounds', 'COL_MapBounds')): continue
        a, b = wbounds(g, i); cx = (a[0]+b[0])/2; cz = (a[2]+b[2])/2; tot += 1
        if hf.h(cx, cz) is None: outside += 1
    R['objs_over_void'] = [outside, tot]
    # 向き: 巻き順(法線のY成分)
    up = down = 0
    for i, _, _ in d[0][:40]:
        P = g.positions(i); I = g.indices(i)
        for k in range(0, len(I), 3):
            a, b, c = P[I[k]], P[I[k+1]], P[I[k+2]]
            ux, uy, uz = b[0]-a[0], b[1]-a[1], b[2]-a[2]; vx, vy, vz = c[0]-a[0], c[1]-a[1], c[2]-a[2]
            ny = uz*vx - ux*vz
            if ny > 1e-9: up += 1
            elif ny < -1e-9: down += 1
    R['winding_up_down'] = [up, down]
    # LOD の縁の乖離: 各タイルの LODk 縁(折れ線) と LOD0 縁(折れ線) の最大差。スカートの深さも測る
    dev = {1: 0.0, 2: 0.0}; skirt_min = None
    sample = d[0][::max(1, len(d[0])//60)]
    for lod in (1, 2):
        lk = {(ix, iz): ni for ni, ix, iz in d[lod]}
        for ni, ix, iz in sample:
            P0, _ = grid_part(g.positions(ni)); P1f = g.positions(lk[(ix, iz)]); P1, n1 = grid_part(P1f)
            xs = [p[0] for p in P0]; zs = [p[2] for p in P0]
            for axis, v in (('z', min(zs)), ('z', max(zs)), ('x', min(xs)), ('x', max(xs))):
                dev[lod] = max(dev[lod], poly_dev(edge_poly(P0, axis, v), edge_poly(P1, axis, v)))
            if len(P1f) > n1*n1:     # スカート頂点あり: 縁の頂点との高さ差の最小値
                extra = P1f[n1*n1:]; top = {(round(p[0], 2), round(p[2], 2)): p[1] for p in P1}
                dd = min(top[(round(p[0], 2), round(p[2], 2))] - p[1] for p in extra if (round(p[0], 2), round(p[2], 2)) in top)
                skirt_min = dd if skirt_min is None else min(skirt_min, dd)
    R['lod_edge_dev'] = {k: round(v, 1) for k, v in dev.items()}
    R['skirt_depth_min'] = None if skirt_min is None else round(skirt_min, 1)
    # 同LOD0内の解像度差(隣接タイルの頂点数違い)
    vc = collections.Counter(t[4] for t in hf.tiles.values()); R['lod0_res_variants'] = dict(vc)
    # 地上オブジェクトと地形の差
    floats = []; buried = []; checked = 0
    for i in objs:
        nm = g.nodes[i].get('name', '')
        if not is_ground_obj(nm) or any(k in nm for k in ('TowerGlass', 'Canopy')): continue   # 本体に付く部品は対象外
        a, b = wbounds(g, i); cx = (a[0]+b[0])/2; cz = (a[2]+b[2])/2; gh = hf.h(cx, cz)
        if gh is None: continue
        checked += 1; diff = a[1] - gh
        if diff > 2.0: floats.append((nm, round(diff, 1)))
        elif diff < -3.0 and (b[1]-a[1]) < 30000: buried.append((nm, round(diff, 1)))
    R['ground_obj_checked'] = checked; R['floating'] = [len(floats), floats[:4]]; R['buried'] = [len(buried), buried[:4]]
    # 飛行場
    af = {}
    for nm in ('Runway_A', 'Runway_B'):
        if nm in g.byname:
            i = g.byname[nm]; a, b = wbounds(g, i); cx = (a[0]+b[0])/2; cz = (a[2]+b[2])/2
            xs = [a[0] + (b[0]-a[0])*u/10 for u in range(11)]; zs = [a[2] + (b[2]-a[2])*u/10 for u in range(11)]
            hh = [hf.h(x, z) for x in xs for z in zs]; hh = [v for v in hh if v is not None]
            af[nm] = {'surf_y': round(b[1], 1), 'centre': [round(cx), round(cz)], 'terrain_over_runway': (round(max(hh)-b[1], 1) if hh else 'no terrain')}
    R['runway'] = af
    # マテリアル / COL の可視性
    col = [i for i in mesh_nodes if g.nodes[i].get('name', '').startswith('COL')]
    hidden = sum(1 for i in col if (g.nodes[i].get('extras') or {}).get('hidden'))
    R['COL_nodes'] = [len(col), hidden]
    sp = [(g.nodes[i].get('name'), g.nodes[i].get('translation') or None) for i in range(len(g.nodes)) if g.nodes[i].get('name', '').startswith('Spawn_Team')]
    R['spawns'] = sp[:3]
    return R

if __name__ == '__main__':
    out = {}
    for p in sys.argv[1:]:
        r = analyze(p); out[os.path.basename(p)] = r
        print('=' * 90); 
        for k, v in r.items(): print(f'  {k:20s} {v}')
    json.dump(out, open('/tmp/analysis_before.json', 'w'), indent=1, default=str)
