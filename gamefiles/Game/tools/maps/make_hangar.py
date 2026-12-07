#!/usr/bin/env python3
"""
格納庫専用マップ maps/hangar.glb を生成する。

  python make_hangar.py <出力先 hangar.glb>

座標: +Y 上, 原点=ターンテーブル中心(床面 y=0), 奥行き(長手)=Z, 幅=X。単位メートル。
機体はターンテーブルの上(原点)に置かれ、カメラは機体の周囲を回る想定。
材質ごとに1つのメッシュへまとめ(描画呼び出しを少なく)、法線付き(滑らかな円柱・フラットな箱)。
"""
import sys, math, json, struct

class Mesh:
    def __init__(self): self.P = []; self.N = []; self.I = []
    def _quad(self, a, b, c, d, n):
        i = len(self.P); self.P += [a, b, c, d]; self.N += [n] * 4; self.I += [i, i+1, i+2, i, i+2, i+3]
    def box(self, cx, cy, cz, sx, sy, sz):
        x0, x1, y0, y1, z0, z1 = cx-sx/2, cx+sx/2, cy-sy/2, cy+sy/2, cz-sz/2, cz+sz/2
        self._quad([x0, y0, z1], [x1, y0, z1], [x1, y1, z1], [x0, y1, z1], [0, 0, 1])     # +z
        self._quad([x1, y0, z0], [x0, y0, z0], [x0, y1, z0], [x1, y1, z0], [0, 0, -1])    # -z
        self._quad([x1, y0, z1], [x1, y0, z0], [x1, y1, z0], [x1, y1, z1], [1, 0, 0])     # +x
        self._quad([x0, y0, z0], [x0, y0, z1], [x0, y1, z1], [x0, y1, z0], [-1, 0, 0])    # -x
        self._quad([x0, y1, z1], [x1, y1, z1], [x1, y1, z0], [x0, y1, z0], [0, 1, 0])     # +y
        self._quad([x0, y0, z0], [x1, y0, z0], [x1, y0, z1], [x0, y0, z1], [0, -1, 0])    # -y
    def cylinder(self, cx, y0, cz, r, h, seg=32, caps=True):
        for k in range(seg):
            a0, a1 = 2*math.pi*k/seg, 2*math.pi*(k+1)/seg
            p0 = [cx + r*math.cos(a0), cz + r*math.sin(a0)]; p1 = [cx + r*math.cos(a1), cz + r*math.sin(a1)]
            i = len(self.P)
            self.P += [[p0[0], y0, p0[1]], [p1[0], y0, p1[1]], [p1[0], y0+h, p1[1]], [p0[0], y0+h, p0[1]]]
            self.N += [[math.cos(a0), 0, math.sin(a0)], [math.cos(a1), 0, math.sin(a1)], [math.cos(a1), 0, math.sin(a1)], [math.cos(a0), 0, math.sin(a0)]]
            # 外向き(法線が外側)になる巻き順
            self.I += [i, i+3, i+2, i, i+2, i+1]
            if caps:
                j = len(self.P); self.P += [[cx, y0+h, cz], [p0[0], y0+h, p0[1]], [p1[0], y0+h, p1[1]]]; self.N += [[0, 1, 0]] * 3
                self.I += [j, j+2, j+1]
    def ring(self, cx, y0, cz, r_out, r_in, h, seg=48):
        for k in range(seg):
            a0, a1 = 2*math.pi*k/seg, 2*math.pi*(k+1)/seg
            c0, s0, c1, s1 = math.cos(a0), math.sin(a0), math.cos(a1), math.sin(a1)
            i = len(self.P)
            self.P += [[cx+r_in*c0, y0+h, cz+r_in*s0], [cx+r_out*c0, y0+h, cz+r_out*s0], [cx+r_out*c1, y0+h, cz+r_out*s1], [cx+r_in*c1, y0+h, cz+r_in*s1]]
            self.N += [[0, 1, 0]] * 4; self.I += [i, i+2, i+1, i, i+3, i+2]

MATS = {   # name: (baseColor RGBA, metallic, roughness, emissive RGB or None)
    'Concrete':  ([0.40, 0.41, 0.43, 1], 0.0, 0.92, None),
    'FloorPaint': ([0.17, 0.19, 0.22, 1], 0.0, 0.85, None),
    'SafetyYellow': ([0.95, 0.76, 0.08, 1], 0.0, 0.7, None),
    'WallUpper': ([0.62, 0.64, 0.66, 1], 0.0, 0.9, None),
    'WallLower': ([0.20, 0.27, 0.36, 1], 0.0, 0.85, None),
    'Steel':     ([0.30, 0.32, 0.35, 1], 0.2, 0.6, None),
    'RoofDark':  ([0.14, 0.15, 0.17, 1], 0.0, 0.9, None),
    'LightPanel': ([1, 1, 1, 1], 0.0, 0.5, [2.4, 2.4, 2.25]),
    'RimGlow':   ([1, 0.55, 0.1, 1], 0.0, 0.5, [1.6, 0.7, 0.1]),
    'DoorSky':   ([0.55, 0.75, 0.95, 1], 0.0, 1.0, [0.9, 1.25, 1.6]),
    'CrateWood': ([0.45, 0.32, 0.18, 1], 0.0, 0.9, None),
    'ToolRed':   ([0.72, 0.10, 0.08, 1], 0.1, 0.55, None),
    'DrumBlue':  ([0.10, 0.28, 0.62, 1], 0.2, 0.5, None),
    'DrumGreen': ([0.14, 0.38, 0.20, 1], 0.2, 0.5, None),
}

def build():
    M = {k: Mesh() for k in MATS}
    L, W, H = 96.0, 70.0, 26.0          # 長さ(Z) 幅(X) 高さ(Y)
    # 床
    M['Concrete'].box(0, -0.25, 0, W, 0.5, L)
    # 床のラインと枠
    for x in (-W/2 + 3, W/2 - 3): M['SafetyYellow'].box(x, 0.015, 0, 0.35, 0.03, L - 6)
    for z in (-L/2 + 3, L/2 - 3): M['SafetyYellow'].box(0, 0.015, z, W - 6, 0.03, 0.35)
    for k in range(-4, 5): M['FloorPaint'].box(0, 0.012, k*10.0, W, 0.024, 0.18)       # 目地
    for k in range(-3, 4): M['FloorPaint'].box(k*10.0, 0.012, 0, 0.18, 0.024, L)
    # ターンテーブル(中心)
    M['Steel'].cylinder(0, 0.0, 0, 15.0, 0.30, 64)
    M['RimGlow'].ring(0, 0.30, 0, 15.6, 14.9, 0.02, 96)
    M['FloorPaint'].ring(0, 0.30, 0, 14.4, 13.8, 0.01, 96)
    # 壁(下=濃色 / 上=明色)
    wall_t = 1.0
    for sx in (-1, 1):
        M['WallLower'].box(sx*(W/2 + wall_t/2), 4.0, 0, wall_t, 8.0, L + 2)
        M['WallUpper'].box(sx*(W/2 + wall_t/2), 8.0 + (H - 8.0)/2, 0, wall_t, H - 8.0, L + 2)
    M['WallLower'].box(0, 4.0, -L/2 - wall_t/2, W + 2, 8.0, wall_t)
    M['WallUpper'].box(0, 8.0 + (H - 8.0)/2, -L/2 - wall_t/2, W + 2, H - 8.0, wall_t)
    # 正面(+Z)の大扉: 開口 44x17 の外側に空
    door_w, door_h = 44.0, 17.0
    for sx in (-1, 1):
        M['WallUpper'].box(sx*((W + 2)/2 - (W + 2 - door_w)/4), H/2, L/2 + wall_t/2, (W + 2 - door_w)/2, H, wall_t)
    M['WallUpper'].box(0, door_h + (H - door_h)/2, L/2 + wall_t/2, door_w, H - door_h, wall_t)
    M['Steel'].box(-door_w/2 - 0.4, door_h/2, L/2 + wall_t/2, 0.8, door_h, 1.4); M['Steel'].box(door_w/2 + 0.4, door_h/2, L/2 + wall_t/2, 0.8, door_h, 1.4)
    M['DoorSky'].box(0, door_h/2 + 1.5, L/2 + 14, 150, 60, 0.2)                          # 扉の外に広がる空(発光)
    M['Concrete'].box(0, -0.25, L/2 + 15, 90, 0.5, 30)                                   # 扉の外のエプロン
    # 屋根と梁
    M['RoofDark'].box(0, H + 0.4, 0, W + 4, 0.8, L + 4)
    for k in range(-5, 6):
        z = k * 8.0
        M['Steel'].box(0, H - 1.0, z, W, 0.7, 0.9)                                       # 横梁
        M['Steel'].box(0, H - 3.4, z, 0.7, 4.8, 0.7)                                     # 吊り柱
        for sx in (-1, 1): M['Steel'].box(sx*W/4, H - 2.2, z, 0.5, 2.6, 0.5)
    for sx in (-1, 1):
        for k in range(-5, 6): M['Steel'].box(sx*(W/2 - 0.6), H/2, k*8.0, 1.2, H, 1.2)  # 壁際の柱
    # 照明パネル
    for ix in (-2, -1, 0, 1, 2):
        for iz in (-4, -2, 0, 2, 4):
            M['LightPanel'].box(ix*12.0, H - 2.0, iz*8.0 + 4.0, 7.0, 0.18, 1.4)
    # 備品(壁際)
    for k, z in enumerate((-36, -30, -24, -18)):
        M['CrateWood'].box(-W/2 + 3.0, 1.2, z, 3.2, 2.4, 3.2); 
    for k, z in enumerate((20, 24, 28)):
        M['ToolRed'].box(W/2 - 3.0, 1.0, z, 2.2, 2.0, 1.2); M['Steel'].box(W/2 - 3.0, 2.1, z, 2.3, 0.2, 1.3)
    for k in range(6):
        (M['DrumBlue'] if k % 2 == 0 else M['DrumGreen']).cylinder(-W/2 + 3.0 + (k % 3)*1.3, 0.0, 22 + (k // 3)*1.3, 0.55, 1.5, 20)
    M['Steel'].box(W/2 - 4.0, 0.9, -34, 4.0, 1.8, 2.2)                                     # 牽引車の車体
    M['Steel'].box(W/2 - 4.0, 2.2, -34.6, 2.0, 1.0, 1.4)
    for dz in (-35.2, -32.8):
        for dx in (-1.9, 1.9): M['RoofDark'].cylinder(W/2 - 4.0 + dx, 0.0, dz, 0.55, 0.5, 16)
    return M

def write(path, M):
    mats = []; meshes = []; nodes = []; accessors = []; views = []; data = bytearray()
    def add_view(raw, target):
        while len(data) % 4: data.append(0)
        views.append({'buffer': 0, 'byteOffset': len(data), 'byteLength': len(raw), 'target': target}); data.extend(raw); return len(views) - 1
    for name, m in M.items():
        if not m.P: continue
        base, met, rough, emis = MATS[name]
        mat = {'name': name, 'pbrMetallicRoughness': {'baseColorFactor': base, 'metallicFactor': met, 'roughnessFactor': rough}}
        if emis: mat['emissiveFactor'] = [min(1.0, v) for v in emis]
        mats.append(mat)
        fl = [c for p in m.P for c in p]; nf = [c for p in m.N for c in p]
        mn = [min(p[k] for p in m.P) for k in range(3)]; mx = [max(p[k] for p in m.P) for k in range(3)]
        accessors.append({'bufferView': add_view(struct.pack('<%df' % len(fl), *fl), 34962), 'componentType': 5126, 'count': len(m.P), 'type': 'VEC3', 'min': mn, 'max': mx})
        accessors.append({'bufferView': add_view(struct.pack('<%df' % len(nf), *nf), 34962), 'componentType': 5126, 'count': len(m.N), 'type': 'VEC3'})
        if len(m.P) < 65536: raw = struct.pack('<%dH' % len(m.I), *m.I); ct = 5123
        else: raw = struct.pack('<%dI' % len(m.I), *m.I); ct = 5125
        accessors.append({'bufferView': add_view(raw, 34963), 'componentType': ct, 'count': len(m.I), 'type': 'SCALAR', 'min': [min(m.I)], 'max': [max(m.I)]})
        a = len(accessors) - 3
        meshes.append({'primitives': [{'attributes': {'POSITION': a, 'NORMAL': a + 1}, 'indices': a + 2, 'material': len(mats) - 1, 'mode': 4}]})
        nodes.append({'name': 'Hangar_' + name, 'mesh': len(meshes) - 1})
    nodes.append({'name': 'Hangar_Turntable_Center', 'translation': [0, 0.3, 0], 'extras': {'role': 'display_pivot', 'hidden': True}})
    while len(data) % 4: data.append(0)
    j = {'asset': {'version': '2.0', 'generator': 'make_hangar.py'}, 'scene': 0, 'scenes': [{'nodes': list(range(len(nodes))),
         'extras': {'mapFile': 'hangar.glb', 'role': 'hangar', 'units': 'meters', 'size': {'x': 70, 'y': 26, 'z': 96}}}],
         'nodes': nodes, 'meshes': meshes, 'materials': mats, 'accessors': accessors, 'bufferViews': views, 'buffers': [{'byteLength': len(data)}]}
    js = json.dumps(j, separators=(',', ':')).encode()
    while len(js) % 4: js += b' '
    with open(path, 'wb') as f:
        f.write(struct.pack('<4sII', b'glTF', 2, 12 + 8 + len(js) + 8 + len(data)))
        f.write(struct.pack('<II', len(js), 0x4E4F534A)); f.write(js)
        f.write(struct.pack('<II', len(data), 0x004E4942)); f.write(bytes(data))
    return {'materials': len(mats), 'tris': sum(len(m.I) for m in M.values()) // 3, 'bytes': 12 + 8 + len(js) + 8 + len(data)}

if __name__ == '__main__':
    print(write(sys.argv[1], build()))
