import sys, struct, json, math
from glbio import GLB
def validate(path):
    errs = []; g = GLB(path); j = g.j; b = g.bin
    if j['buffers'][0]['byteLength'] != len(b): errs.append(f"buffer length {j['buffers'][0]['byteLength']} != BIN {len(b)}")
    for k, v in enumerate(j['bufferViews']):
        if v.get('byteOffset', 0) + v['byteLength'] > len(b): errs.append(f'bufferView {k} out of range')
        if v.get('byteOffset', 0) % 4: errs.append(f'bufferView {k} unaligned')
    SZ = {5126: 4, 5125: 4, 5123: 2, 5121: 1}; NC = {'SCALAR': 1, 'VEC2': 2, 'VEC3': 3, 'VEC4': 4}
    for k, a in enumerate(j['accessors']):
        if 'bufferView' not in a: continue
        v = j['bufferViews'][a['bufferView']]; need = a.get('byteOffset', 0) + a['count'] * NC[a['type']] * SZ[a['componentType']]
        if need > v['byteLength']: errs.append(f'accessor {k} exceeds bufferView')
    nm = len(j['meshes']); nmat = len(j.get('materials', []))
    for i, n in enumerate(j['nodes']):
        if 'mesh' in n and not (0 <= n['mesh'] < nm): errs.append(f'node {i} bad mesh')
    bad_idx = bad_nan = bad_norm = bad_minmax = 0; tri = 0
    for mi, m in enumerate(j['meshes']):
        for p in m['primitives']:
            if 'material' in p and p['material'] >= nmat: errs.append(f'mesh {mi} bad material')
            pa = j['accessors'][p['attributes']['POSITION']]; cnt = pa['count']
            f = g._slice(pa, 3, 'f', 4)
            if any(math.isnan(x) or math.isinf(x) for x in f): bad_nan += 1
            for c in range(3):
                vals = f[c::3]
                if abs(min(vals) - pa['min'][c]) > 1e-3 or abs(max(vals) - pa['max'][c]) > 1e-3: bad_minmax += 1; break
            if 'indices' in p:
                ia = j['accessors'][p['indices']]; fmt, sz = {5125: ('I', 4), 5123: ('H', 2), 5121: ('B', 1)}[ia['componentType']]
                I = g._slice(ia, 1, fmt, sz)
                if max(I) >= cnt: bad_idx += 1
                if len(I) % 3: errs.append(f'mesh {mi} index count not multiple of 3')
                tri += len(I) // 3
            if 'NORMAL' in p['attributes']:
                na = j['accessors'][p['attributes']['NORMAL']]
                if na['count'] != cnt: errs.append(f'mesh {mi} normal count mismatch')
                nf = g._slice(na, 3, 'f', 4)
                for q in range(0, min(len(nf), 3000), 3):
                    l = math.sqrt(nf[q]**2 + nf[q+1]**2 + nf[q+2]**2)
                    if abs(l - 1) > 1e-3: bad_norm += 1; break
    if bad_idx: errs.append(f'{bad_idx} meshes with index >= vertex count')
    if bad_nan: errs.append(f'{bad_nan} meshes with NaN/Inf')
    if bad_norm: errs.append(f'{bad_norm} meshes with non-unit normals')
    if bad_minmax: errs.append(f'{bad_minmax} meshes with wrong POSITION min/max')
    return errs, {'size_MB': round(g.size / 1e6, 2), 'meshes': nm, 'nodes': len(j['nodes']), 'tris': tri, 'materials': nmat}
if __name__ == '__main__':
    for p in sys.argv[1:]:
        e, s = validate(p); print(p.split('/')[-1], s, 'OK' if not e else e)
