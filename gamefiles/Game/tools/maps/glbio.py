"""最小限のGLB読み書き（trimesh出力のようなPOSITION/indices中心のGLB向け）"""
import struct, json, re, math, collections

class GLB:
    def __init__(self, path):
        b = open(path, 'rb').read()
        self.path = path; self.size = len(b)
        magic, ver, length = struct.unpack('<4sII', b[:12])
        assert magic == b'glTF' and ver == 2, 'not glb2'
        off = 12; self.chunks = []
        while off < len(b):
            cl, ct = struct.unpack('<II', b[off:off+8]); self.chunks.append((ct, b[off+8:off+8+cl])); off += 8 + cl
        self.j = json.loads(self.chunks[0][1]); self.bin = self.chunks[1][1] if len(self.chunks) > 1 else b''
        self.nodes = self.j['nodes']; self.meshes = self.j['meshes']; self.acc = self.j['accessors']; self.bv = self.j['bufferViews']
        self.byname = {n.get('name', ''): i for i, n in enumerate(self.nodes)}

    def _slice(self, a, ncomp, fmt, size):
        v = self.bv[a['bufferView']]; off = v.get('byteOffset', 0) + a.get('byteOffset', 0)
        n = a['count'] * ncomp; return struct.unpack('<%d%s' % (n, fmt), self.bin[off:off + n * size])
    def prim(self, ni):
        return self.meshes[self.nodes[ni]['mesh']]['primitives'][0]
    def positions(self, ni):
        a = self.acc[self.prim(ni)['attributes']['POSITION']]; f = self._slice(a, 3, 'f', 4)
        return [[f[k], f[k+1], f[k+2]] for k in range(0, len(f), 3)]
    def indices(self, ni):
        p = self.prim(ni)
        if 'indices' not in p: return list(range(self.acc[p['attributes']['POSITION']]['count']))
        a = self.acc[p['indices']]; ct = a['componentType']
        fmt, size = {5125: ('I', 4), 5123: ('H', 2), 5121: ('B', 1)}[ct]
        return list(self._slice(a, 1, fmt, size))
    def tri_count(self, ni):
        p = self.prim(ni); return (self.acc[p['indices']]['count'] if 'indices' in p else self.acc[p['attributes']['POSITION']]['count']) // 3
    def bounds(self, ni):
        a = self.acc[self.prim(ni)['attributes']['POSITION']]; return a['min'], a['max']
    def material_name(self, ni):
        m = self.prim(ni).get('material'); return self.j['materials'][m]['name'] if m is not None else None

class Builder:
    """修正後のGLBを新規に組み立てる(全バッファを作り直す)"""
    def __init__(self, src_json):
        self.j = {k: v for k, v in src_json.items() if k not in ('accessors', 'bufferViews', 'buffers', 'meshes', 'nodes', 'scenes', 'scene')}
        self.accessors = []; self.bvs = []; self.data = bytearray(); self.meshes = []; self.nodes = []
    def _add_view(self, raw, target):
        while len(self.data) % 4: self.data += b'\0'
        self.bvs.append({'buffer': 0, 'byteOffset': len(self.data), 'byteLength': len(raw), 'target': target}); self.data += raw
        return len(self.bvs) - 1
    def add_positions(self, P):
        flat = [c for p in P for c in p]; v = self._add_view(struct.pack('<%df' % len(flat), *flat), 34962)
        mn = [min(p[k] for p in P) for k in range(3)]; mx = [max(p[k] for p in P) for k in range(3)]
        self.accessors.append({'bufferView': v, 'componentType': 5126, 'count': len(P), 'type': 'VEC3', 'min': mn, 'max': mx}); return len(self.accessors) - 1
    def add_normals(self, N):
        flat = [c for p in N for c in p]; v = self._add_view(struct.pack('<%df' % len(flat), *flat), 34962)
        self.accessors.append({'bufferView': v, 'componentType': 5126, 'count': len(N), 'type': 'VEC3'}); return len(self.accessors) - 1
    def add_indices(self, I):
        v = self._add_view(struct.pack('<%dI' % len(I), *I), 34963)
        self.accessors.append({'bufferView': v, 'componentType': 5125, 'count': len(I), 'type': 'SCALAR', 'min': [min(I)], 'max': [max(I)]}); return len(self.accessors) - 1
    def add_node(self, name, P, I, material, N=None, extras=None):
        attrs = {'POSITION': self.add_positions(P)}
        if N is not None: attrs['NORMAL'] = self.add_normals(N)
        prim = {'attributes': attrs, 'indices': self.add_indices(I), 'mode': 4}
        if material is not None: prim['material'] = material
        self.meshes.append({'primitives': [prim]})
        node = {'name': name, 'mesh': len(self.meshes) - 1}
        if extras: node['extras'] = extras
        self.nodes.append(node)
    def write(self, path):
        j = dict(self.j); j['accessors'] = self.accessors; j['bufferViews'] = self.bvs; j['meshes'] = self.meshes; j['nodes'] = self.nodes
        j['scenes'] = [{'nodes': list(range(len(self.nodes)))}]; j['scene'] = 0
        while len(self.data) % 4: self.data += b'\0'
        j['buffers'] = [{'byteLength': len(self.data)}]
        js = json.dumps(j, separators=(',', ':')).encode()
        while len(js) % 4: js += b' '
        total = 12 + 8 + len(js) + 8 + len(self.data)
        with open(path, 'wb') as f:
            f.write(struct.pack('<4sII', b'glTF', 2, total))
            f.write(struct.pack('<II', len(js), 0x4E4F534A)); f.write(js)
            f.write(struct.pack('<II', len(self.data), 0x004E4942)); f.write(bytes(self.data))
