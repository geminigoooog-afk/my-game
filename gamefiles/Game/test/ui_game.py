"""python test/ui_game.py [出力フォルダ] — 格納庫UIの操作・保存・マップ適用・出撃・リザルトを実Chromiumで検証(three.jsはスタブ)"""
import sys, os, subprocess, time, json
from playwright.sync_api import sync_playwright
ROOT = os.path.abspath(os.path.join(os.path.dirname(__file__), '..')); OUT = sys.argv[1] if len(sys.argv) > 1 else '/tmp/ui_shots'; os.makedirs(OUT, exist_ok=True)
STUB = open(os.path.join(ROOT, 'test', 'smoke_stub_three.js'), encoding='utf-8').read()
srv = subprocess.Popen([sys.executable, '-m', 'http.server', '8766', '--bind', '127.0.0.1'], cwd=ROOT, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL); time.sleep(0.8)
fails = []; errors = []
def check(c, m):
    if not c: fails.append(m); print('  FAIL:', m)
try:
    with sync_playwright() as p:
        b = p.chromium.launch(args=['--no-sandbox']); pg = b.new_page(viewport={'width': 1366, 'height': 768})
        pg.on('pageerror', lambda e: errors.append(str(e)[:300]))
        def route(r):
            u = r.request.url
            if u.startswith('http://127.0.0.1'): return r.continue_()
            if 'three.min.js' in u: return r.fulfill(body=STUB, content_type='application/javascript')
            if 'GLTFLoader' in u or 'OrbitControls' in u: return r.fulfill(body='/* stub */', content_type='application/javascript')
            return r.abort()
        pg.route('**/*', route); pg.goto('http://127.0.0.1:8766/index.html'); pg.wait_for_timeout(1800)
        ev = pg.evaluate
        check(ev("GameExt.hangar.active"), 'hangar active at startup')
        check(ev("document.getElementById('menuOverlay').style.display") == 'none', 'legacy menu hidden while hangar shown')
        n_maps = ev("GameExt.maps.validEntries().then(l => l.length)") if False else pg.evaluate("() => GameExt.maps.validEntries().then(l => l.map(e => e.id))")
        print('valid maps (metadata AND glb present):', n_maps); check(len(n_maps) == 6, '6 battle maps pass the metadata+GLB check')
        # --- 機体: 初期は ki10 (ペイロード無し)
        pg.screenshot(path=f'{OUT}/01_hangar_ki10.png')
        check('ミサイルを搭載できません' in pg.inner_text('#hgRight'), 'ki10 shows "cannot carry missiles"')
        check(pg.locator('.hg-slot').count() == 3, '3 crew slots')
        # --- F-15C を解放して配備 → 武装編集
        ev("() => { const h = GameExt.host, sv = h.getSave(); for (const id of ['f15c','f4','f22','jf86']) if (!sv.unlocked.includes(id)) sv.unlocked.push(id); sv.deck = ['ki10','f15c','jf86']; sv.activeSlot = 1; h.save(); GameExt.hangar.refresh(); }")
        pg.wait_for_timeout(200); pg.screenshot(path=f'{OUT}/02_hangar_f15c.png')
        txt = pg.inner_text('#hgRight'); check('ペイロード使用量' in txt and '8 発' in txt, 'F-15C payload max 8: ' + txt[:0])
        ir0 = int(pg.inner_text('#hgN_ir')); rad0 = int(pg.inner_text('#hgN_rad')); print('F-15C default counts IR/RAD:', ir0, rad0); check(ir0 + rad0 <= 8, 'default within payload')
        pg.click('#hgNone'); check(pg.inner_text('#hgN_ir') == '0' and pg.inner_text('#hgN_rad') == '0', '"全て降ろす" -> 0/0')
        for _ in range(6): pg.click('[data-inc=ir]')
        check(pg.inner_text('#hgN_ir') == '4', 'IR capped at maxIr=4 (clicked 6 times): ' + pg.inner_text('#hgN_ir'))
        for _ in range(9): pg.click('[data-inc=rad]')
        r, i = pg.inner_text('#hgN_rad'), pg.inner_text('#hgN_ir'); print('after +9 radar: IR', i, 'RAD', r); check(int(r) + int(i) <= 8 and int(r) == 8 - int(i) or int(r) <= 8, 'total payload <= 8')
        check(int(i) + int(r) <= 8, 'IR+RAD never exceeds payload')
        # 種類の変更
        opts = pg.eval_on_selector('[data-sel=ir]', 'e => Array.from(e.options).map(o => o.value)'); print('IR options for F-15C:', opts)
        check(len(opts) >= 2, 'multiple IR missiles selectable'); other = [o for o in opts if o != pg.eval_on_selector('[data-sel=ir]', 'e => e.value')][0]
        pg.select_option('[data-sel=ir]', other)
        saved = ev("() => JSON.parse(JSON.stringify(GameExt.host.getSave().loadouts.f15c))"); print('saved loadout:', saved)
        check(saved.get('irType') == other, 'chosen IR type persisted in saveState.loadouts'); check(saved['ir'] + saved['radar'] <= 8, 'saved counts within payload')
        pg.screenshot(path=f'{OUT}/03_loadout_edited.png')
        # 旧エディタ(getEffectiveConfig)にも反映される
        cfg = ev("() => { const h = GameExt.host; const c = h.getEffectiveConfig(h.getPlane('f15c')); return {ir: c.irCount, rad: c.radarCount, irMsl: c.irSpec && c.irSpec.msl}; }")
        check(cfg['irMsl'] == other and cfg['ir'] == saved['ir'], 'getEffectiveConfig uses the chosen missile and counts: ' + json.dumps(cfg))
        pg.click('#hgReset'); check('irType' not in ev("() => GameExt.host.getSave().loadouts.f15c || {}"), '"標準に戻す" clears saved loadout')
        # F-86 (IRのみ)
        pg.click('.hg-slot:nth-child(3)'); pg.wait_for_timeout(100); t = pg.inner_text('#hgRight'); check('赤外線(IR)ミサイル' in t and 'レーダー誘導ミサイル' not in t, 'F-86: IR slot only')
        # 搭乗員スロット / 機体変更
        pg.click('.hg-slot:nth-child(1)'); pg.select_option('#hgPlaneSel', 'jf86'); check(ev("() => GameExt.host.getSave().deck[0]") == 'jf86', 'plane change assigns to active slot')
        # --- 開発ツリー ←→ 格納庫
        pg.click('#hgTreeBtn'); pg.wait_for_timeout(150); check(ev("document.getElementById('menuOverlay').style.display") == 'flex', 'tree overlay opens'); check(pg.is_visible('#hangarReturnBtn'), 'return-to-hangar button visible')
        pg.screenshot(path=f'{OUT}/04_tree_overlay.png'); pg.click('#hangarReturnBtn'); pg.wait_for_timeout(150)
        check(ev("document.getElementById('menuOverlay').style.display") == 'none' and ev("GameExt.hangar.active"), 'return button goes back to hangar')
        # --- マップ適用 (偽のマップインスタンスで getTerrainHeight / 境界 / 環境を検証)
        base = ev("() => GameExt.host.getTerrainHeight(1500, -800)"); check(isinstance(base, (int, float)) and base == base, 'procedural terrain height is a number')
        ev("""() => { window.__fake = { entry: { name: 'テスト', environment: { sky: '#ff0000' }, oceanTint: null }, group: { parent: null }, height: (x, z) => 1234 + x * 0, update() { window.__upd = (window.__upd || 0) + 1; }, dispose() { window.__disp = true; }, arenaRadius: 20000, useMapWater: false };
          GameExt.host.applyMap(window.__fake); }""")
        check(ev("GameExt.host.getTerrainHeight(5, 5)") == 1234, 'getTerrainHeight delegates to the external map'); check(ev("GameExt.host.getArenaRadius()") == 20000, 'arena radius switched to the map value')
        check(ev("window.__upd") >= 1, 'map.update called on apply')
        ev("() => GameExt.host.applyMap(null)")
        check(ev("GameExt.host.getTerrainHeight(1500, -800)") == base, 'applyMap(null) restores the procedural terrain'); check(ev("GameExt.host.getArenaRadius()") == 32000, 'arena radius restored to 32000'); check(ev("window.__disp") is True, 'old map disposed')
        # --- 出撃(外部モデル/マップが読めなくても必ず開始する)
        ev("() => { const sv = GameExt.host.getSave(); sv.activeSlot = 0; GameExt.hangar.refresh(); }")
        busy_txt = ev("() => { const b = document.getElementById('hgSortie'); b.click(); return b.textContent + '|disabled=' + b.disabled; }"); check('読み込み中' in busy_txt and 'disabled=true' in busy_txt, 'sortie button shows busy state right after click: ' + busy_txt)
        pg.wait_for_function("() => document.getElementById('hud').style.display === 'block'", timeout=15000)
        st = ev("() => ({ hangarActive: GameExt.hangar.active, hangarUI: document.getElementById('hangarUI').style.display, hud: document.getElementById('hud').style.display, map: !!GameExt.host.getActiveMap() })")
        print('after sortie:', st); check(not st['hangarActive'] and st['hangarUI'] == 'none' and st['hud'] == 'block', 'sortie starts the match and hides the hangar'); check(st['map'] is False, 'no usable GLB (stub) => falls back to the generic map')
        # --- リザルト → 格納庫へ戻る
        ev("""() => { const sum = { victory: true, mapName: '太平洋 (Pacific)', durationSec: 431, planeName: 'F-15C イーグル', kills: 4, deaths: 1, score: 1860, damage: 912.4, shots: 480, hits: 96, mslFired: 6, mslHits: 3, rpEarned: 1260, bonusRp: 400, totalRp: 5230 };
          window.__closed = false; GameExt.hangar.showResults(sum, () => { window.__closed = true; }); }""")
        pg.wait_for_timeout(200); pg.screenshot(path=f'{OUT}/05_results.png'); rt = pg.inner_text('#hgRes')
        check('VICTORY' in rt and '20%' in rt and '3 / ' not in rt and '6 / 3' in rt and '+1260' in rt and '7:11' in rt, 'result screen content: ' + rt.replace('\n', ' | ')[:120])
        pg.click('#hgResClose'); pg.wait_for_timeout(100); check(ev("window.__closed") is True, 'close button invokes the callback')
        b.close()
finally:
    srv.terminate()
print('PAGE ERRORS:', len(errors)); [print('  -', e) for e in errors[:10]]
print('UI FAILS:', len(fails)); sys.exit(1 if (fails or errors) else 0)
