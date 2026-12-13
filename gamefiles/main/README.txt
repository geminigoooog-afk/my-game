SKY THUNDER  爆撃機・攻撃機モデル組み込み版 (複数ファイル構成)

■ 起動方法
  index.html をダブルクリックで開くと、ブラウザの制限(file://)でGLBが読めず、
  従来の手続き生成モデルのままになります。必ず次のどちらかで起動してください。
    Windows : serve.bat をダブルクリック (Python が必要)
    その他  : ./serve.sh   →  http://localhost:8000/index.html

■ フォルダ構成
  index.html               ゲーム本体 (残骸表示を GLB 対応にする3行のみ変更)
  js/model-loader.js       GLB の読込・11m正規化・翼/尾翼/プロペラ/炎の取り付け
  js/collision-system.js   models/*.json のコライダーによる弾・接触・部位ダメージ判定
  models/models.json       機体ID → GLB / 判定JSON の対応表 (全26機)
  models/*.glb, *.json     爆撃機・攻撃機モデル

■ 機体IDとファイルの対応
  ki48=01_Ki-48  g4m1=02_G4M1  f1=03_F-1  pe2=04_Pe-2  tu2=05_Tu-2  il28=06_IL-28
  tu16=07_Tu-16  su24m=08_Su-24M  tu22m3=09_Tu-22M3  he111=10_He111H  ju88=11_Ju88A-4
  il28de=12.5_IL-28_EG  ar234=13_Ar234B  tornado=14_Tornado_IDS  b26=15_B-26B
  b17=16_B-17G  b57=17_B-57B  b52=18_B-52D  a10=19_A-10A  f111=20_F-111
  b18=21_SaabB18B  a32=22_SaabA32A  aj37=23_AJ37  h6=24_H-6  q5=25_Q-5  jh7=26_JH-7
  差し替え・追加は models/models.json を編集するだけです (HTML編集不要)。

■ 動作仕様
  ・GLBは最大寸法11mに正規化し、原点を中心へ。ゲーム側の拡大(spec.sc)がそのまま掛かります。
  ・被弾で左翼/右翼/尾翼が壊れるとモデルの該当部位が消えます。
  ・プロペラ機は回転、ジェット機はノズル後端にアフターバーナー炎が付きます。
  ・当たり判定は JSON の8部位 (胴体/エンジン/操縦席/燃料/左右翼/水平尾翼/垂直尾翼)。
    被弾側がプレイヤー=margin 1.5m、AI=3.2m。判定を見たいときは
      http://localhost:8000/index.html?colDebug=1
  ・ファイルが無い・壊れている場合は自動で従来モデル+球判定にフォールバックします。
