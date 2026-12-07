"""python test/smoke_game.py  — ゲーム(index.html)を実Chromiumで起動し、スタブTHREEでも通るはずの経路の例外を検出する。
   three.js は描画しないので、見た目・当たり判定の挙動の確認にはならない(組み込みミスの検出用)。"""
import sys, os, subprocess, time, json
from playwright.sync_api import sync_playwright
ROOT = os.path.abspath(os.path.join(os.path.dirname(__file__), '..'))
STUB = open(os.path.join(ROOT, 'test', 'smoke_stub_three.js'), encoding='utf-8').read()
srv = subprocess.Popen([sys.executable, '-m', 'http.server', '8765', '--bind', '127.0.0.1'], cwd=ROOT, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
time.sleep(0.8); errors = []; logs = []
try:
    with sync_playwright() as p:
        b = p.chromium.launch(args=['--use-gl=swiftshader', '--no-sandbox']); pg = b.new_page(viewport={'width': 1366, 'height': 768})
        pg.on('pageerror', lambda e: errors.append(str(e)[:300])); pg.on('console', lambda m: logs.append((m.type, m.text[:200])))
        def route(r):
            u = r.request.url
            if u.startswith('http://127.0.0.1'): return r.continue_()
            if 'three.min.js' in u: return r.fulfill(body=STUB, content_type='application/javascript')
            if 'GLTFLoader' in u or 'OrbitControls' in u: return r.fulfill(body='/* stub */', content_type='application/javascript')
            return r.abort()
        pg.route('**/*', route)
        pg.goto('http://127.0.0.1:8765/index.html'); pg.wait_for_timeout(2500)
        info = pg.evaluate("""() => ({ ext: !!window.GameExt, hangar: !!(window.GameExt && window.GameExt.hangar), hangarOk: !!(window.GameExt && window.GameExt.hangar && window.GameExt.hangar.available),
            hangarActive: !!(window.GameExt && window.GameExt.hangar && window.GameExt.hangar.active), maps: !!(window.GameExt && window.GameExt.maps), loadout: !!(window.GameExt && window.GameExt.loadout && window.GameExt.loadout.ready()),
            hangarUI: !!document.getElementById('hangarUI'), hangarUIdisplay: document.getElementById('hangarUI') && document.getElementById('hangarUI').style.display,
            menuDisplay: document.getElementById('menuOverlay').style.display || getComputedStyle(document.getElementById('menuOverlay')).display })""")
        print('INFO', json.dumps(info))
        b.close()
finally:
    srv.terminate()
print('PAGE ERRORS:', len(errors)); [print('  -', e) for e in errors[:12]]
warn = [l for l in logs if l[0] in ('error', 'warning') and 'GameExt' in l[1]]; print('GameExt logs:'); [print('  ', l) for l in warn[:10]]
