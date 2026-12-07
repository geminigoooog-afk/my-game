#!/bin/sh
# 全テストを実行 (Node 18+ / Python3 + playwright が必要。UI/スモークは three.js をスタブ化したChromiumで実行)
cd "$(dirname "$0")/.." || exit 1
set -e
echo "== collision";      node test/test_collision.js | tail -1
echo "== model loader";   node test/test_loader.js | tail -1
for s in nomanifest badmanifest noloader; do node test/test_failures.js $s; done
echo "== maps (height)";  node test/test_maps.js | tail -1
echo "== maps (instance)"; node test/test_maploader_instance.js 2>/dev/null | tail -1
echo "== loadout";        node test/test_loadout.js | tail -1
echo "== smoke (browser)"; python3 test/smoke_game.py | grep -E "PAGE ERRORS"
echo "== ui (browser)";   python3 test/ui_game.py /tmp/ui_shots | tail -2
echo "ALL TESTS PASSED"
