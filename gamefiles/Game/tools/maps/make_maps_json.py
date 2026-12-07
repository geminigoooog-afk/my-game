#!/usr/bin/env python3
"""修正済みGLB群から maps/maps.json を生成する。  python make_maps_json.py <maps フォルダ>"""
import sys, os, json, shutil
sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
from glbio import GLB
from terrain import *
from analyze import wbounds

SRC = '/home/claude/out/'
MAPS = [  # id, 元ファイル, 配置名, 表示名, 環境(空色, 海色)
    ('pacific',  'map_sky_thunder_v1.glb',            'map_pacific_v1.glb',      '太平洋 (Pacific)',          {'sky': '#7cb9e8'}, None),
    ('arctic',   'map_sky_thunder_v1__1_.glb',        'map_arctic_v1.glb',       '北極圏 (Arctic)',           {'sky': '#bcd6e8'}, '#a9cbe0'),
    ('jungle',   'map_jungle1960_v1.glb',             'map_jungle1960_v1.glb',   'ジャングル 1960',           {'sky': '#7fb7c9'}, '#3d8c8c'),
    ('central_asia', 'map_central_asia_1950_v1.glb',  'map_central_asia_1950_v1.glb', '中央アジア 1950 (山岳)', {'sky': '#9fbfd8'}, None),
    ('aurelia',  'map_AureliaCoast_v1.glb',           'map_AureliaCoast_v1.glb', 'アウレリア海岸 (都市)',     {'sky': '#7cb9e8'}, None),
    ('desert',   'map_sky_thunder_desert_1990_v1.glb', 'map_sky_thunder_desert_1990_v1.glb', '砂漠 1990',      {'sky': '#d5c59a'}, None),
]
def main(outdir):
    os.makedirs(outdir, exist_ok=True); entries = []
    for mid, src, dst, name, env, ocean in MAPS:
        shutil.copy(SRC + src, os.path.join(outdir, dst))
        g = GLB(SRC + src); hf = HeightField(g, 0)
        half = min(hf.xmax - hf.xmin, hf.zmax - hf.zmin) / 2
        rw = {}
        for nm in ('Runway_A', 'Runway_B'):
            if nm in g.byname:
                a, b = wbounds(g, g.byname[nm]); rw[nm[-1]] = ((a[0]+b[0])/2, (a[2]+b[2])/2)
        rot = 0
        if 'A' in rw and 'B' in rw:       # チームAがゲームの青軍(+Z側)に来るように回す
            ax, az = rw['A']; bx, bz = rw['B']
            if abs(bx - ax) > abs(bz - az): rot = 90 if ax < bx else -90       # X軸配置: A(−X)→+Z
            else: rot = 180 if az < bz else 0                                   # Z軸配置: A(−Z)→+Z
        e = {'id': mid, 'name': name, 'file': dst, 'role': 'battle', 'enabled': True, 'weight': 1,
             'rotationY': rot, 'arenaRadius': int(min(32000, half - 500)), 'seaLevel': 0,
             'environment': env, 'lod': {'near': max(6000, 2 * hf.ts), 'mid': max(16000, 5 * hf.ts)}, 'objectRange': 14000,
             'useMapWater': False}
        if ocean: e['oceanTint'] = ocean
        entries.append(e)
        print(f'{mid:14s} extent=±{half:.0f} tile={hf.ts:.0f} rotationY={rot:4d} arena={e["arenaRadius"]} runways={ {k:(round(v[0]),round(v[1])) for k,v in rw.items()} }')
    entries.append({'id': 'hangar', 'name': '格納庫', 'file': 'hangar.glb', 'role': 'hangar', 'enabled': True})
    shutil.copy('/home/claude/Game/maps/hangar.glb', os.path.join(outdir, 'hangar.glb')) if os.path.abspath(outdir) != os.path.abspath('/home/claude/Game/maps') else None
    meta = {'version': 1, '_comment': 'マップ一覧。battle のうち「このメタデータにあり、GLBも存在する」ものから出撃ごとにランダム選択。1つも無ければ既存の汎用(手続き生成)マップ。'
            'rotationY は度。チームAの滑走路側が+Z(青軍)に来るよう自動算出済み。', 'dir': 'maps/', 'maps': entries}
    json.dump(meta, open(os.path.join(outdir, 'maps.json'), 'w'), ensure_ascii=False, indent=1)
if __name__ == '__main__': main(sys.argv[1])
