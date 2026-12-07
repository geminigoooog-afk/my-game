# マップ検査・修正ツール (Python 3)
    python fixmap.py 入力.glb 出力.glb [--no-normals]   地形・物体・道路・木・飛行場・水面などを自動検出して修正
    python analyze.py a.glb b.glb ...                    問題点の指標を出力
    python validate.py a.glb ...                         GLBの構造検証
    python make_hangar.py maps/hangar.glb                格納庫マップを生成
    python make_maps_json.py <maps フォルダ>             maps.json を生成 (※元ファイルのパスはスクリプト内で指定)
