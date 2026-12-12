# 教室の冷房、いつ動かす？

[index.html](index.html) をローカルのブラウザで開きます。授業中だけ冷房を使う通常運転と、授業の最大2時間前から冷房を使える最適化運転を、授業中の室温、最大電力、1日の総消費電力量で比較します。グラフに触れるか「比較する時刻」を動かすと、同じ15分区間の値を読めます。

ブラウザでは外気の最高気温、授業の開始・終了、午後の電力上限を選べます。48通りの条件が事前計算済みです。「午後ピークを抑える」では、1日全体のピークが朝に移る様子も見られます。「ピークは減る・電力量は増える」と「厳しい電力上限を試す」では、それぞれ1日の電力量の増加と、上限内で授業中の室温を保てない場合を確認できます。

## 一日の風と座席温度

同じ合成教室で、冷房を「授業開始から」使う案と「30分前から」使う案を並べて表示します。外気の最高気温は37 ℃、授業は09:00〜17:00です。時刻バーを動かすと、両方の教室、座席の温度と風速、冷房電力が一緒に切り替わります。教室をドラッグすると両方が同じ向きに回転します。

一日は00:00〜24:00を、選んだ時刻から1分・5分・10分刻みで再生できます。「再生範囲と刻み」で08:30、09:00、17:00を選ぶと、運転の切替前後1分ずつを1秒刻みで確認できます。電力グラフの着色部は午後の比較区間（13:00〜16:00）です。

風の軌跡と動く点は、選択時刻にOpenFOAMが計算した風速の3成分から求めます。「座席面」は床上1.10 m、「鉛直面」は吹出口の中心を通る断面で、共通の色尺度で温度を表示します。座席は教室内の印、座席一覧、プルダウンで選べます。表では選択時刻の温度と風速、授業中に27 ℃を超えた分数、午後の最大電力、1日の電力量を比較します。「席・分」は全座席の超過分数の合計です。

WebGL 2を利用できるブラウザでは3Dの軌跡を、それ以外の環境では同じ計算値から風向の矢印と温度断面を表示します。ページ下部の「試算条件」では、最高気温や電力上限を変えた別の室温・電力試算を確認できます。 [実装計画書](../../spec/classroom-cooling-fluid-simulation-implementation-plan.md)

流体計算では空気の流れ、温度、浮力を計算します。格子より小さい空気の混合は一定の渦粘性と熱拡散で近似し、給排気口と在室者の発熱領域は格子の細かさを変えても同じ形状になるようにしています。00:00の初期状態は室温24 ℃で、空気は静止しています。早く温度が変わる室内材の熱容量は室内に配分し、近くの空気と同じ温度で熱を蓄えるものとして扱います。

### 一日分の再生データを生成する

Apple SiliconのmacOSでは、OpenFOAM OpenCFD v2406のネイティブアプリに含まれる `openfoam` コマンドから実行します。LinuxのOpenFOAM環境では、コマンドの先頭の `openfoam` を外します。 [macOS向けネイティブ版の配布元](https://github.com/gerlero/openfoam-app/releases/tag/v2.1.0) · [使用した熱流体ソルバー](https://api.openfoam.com/2406/group__grpHeatTransferSolvers.html)

```sh
openfoam uv run --project examples/classroom-cooling --locked python \
  examples/classroom-cooling/fluid/generate.py --work-dir /tmp/kakudo-classroom
```

指定した作業ディレクトリに計算ケースとログを作ります。流量、熱収支、格子・時間刻みの感度を確認してから、`fluid-presets.js` と `fluid-data-*.js` を書き出します。`fluid-data-*.js` は内容ごとに名前を付け、各ファイルを2 MiB以内にしています。HTMLをローカルで開いた場合も、選んだ時刻のデータだけを読み込みます。ソルバーの版、入力ハッシュ、比較試験の結果は `fluid-presets.js` の `generation` に記録します。

## 任意条件を計算する

リポジトリのルートで実行します。最高気温は −20〜60 ℃、時刻は 00:00〜24:00 の15分刻みです。午後の追加上限は 0〜4 kW で、`--afternoon-limit` を省略すると冷房機の定格だけが適用されます。

```sh
uv run --project examples/classroom-cooling --locked python examples/classroom-cooling/simulate.py run \
  --outdoor-max 33.5 --class-start 08:45 --class-end 16:15 --afternoon-limit 1.65 \
  --output cooling-result.json
```

画面の「CLIの結果を読み込む」で `cooling-result.json` を選びます。`--output` を省略するとJSONは標準出力に出ます。PyTorchとSciPyはこのデモのPython環境に入ります。ブラウザ表示はHTMLファイル一式で動きます。

## 計算の前提

- 室温と壁・床・家具の温度の初期値はともに24 ℃。熱容量は空気とすぐに温度が変わる室内側で0.35 kWh/℃、壁・床・家具で5.0 kWh/℃とします。外気と室内、室内と壁・床・家具の熱抵抗は、それぞれ2.6 ℃/kW、0.75 ℃/kWです。
- 外気温は15:00が最高、03:00が最低となる日較差11.5 ℃の曲線です。日中の入熱は日射が最大3.0 kW、授業中の在室者が2.3 kWです。同じ15分区間の外気温、入熱、冷房電力は一定とし、二つの温度の熱収支を区間ごとに解きます。
- 冷房機の定格は4 kW、成績係数（COP）は3です。通常運転は授業中、現在の温度とその区間の入熱から、区間終了時の室温を25.5 ℃に近づける出力を決めます。
- 最適化運転では `torch.autograd` で、各区間の冷房電力に対する室温の勾配を計算します。SLSQPは授業中の24〜27 ℃、冷房機の定格、13:00〜16:00の電力上限を制約にして、午後ピーク、総消費電力量の順に最小化します。室温条件を満たせない場合は、設定範囲からの最大逸脱を最小にした案を表示します。
- 授業中の15分区間の始点か終点が設定範囲外であれば、その区間の15分を数えます。電力量は15分区間の電力（kW）×0.25時間の合計です。外気、在室者、教室と冷房機の設定値は合成データです。

[米国エネルギー省の建物負荷調整資料](https://www1.eere.energy.gov/buildings/pdfs/75478.pdf#page=24) · [PyTorchの自動微分](https://docs.pytorch.org/tutorials/beginner/basics/autogradqs_tutorial) · [SciPyのSLSQP](https://docs.scipy.org/doc/scipy/reference/optimize.minimize-slsqp.html)

## 事前計算と検証

```sh
uv run --project examples/classroom-cooling --locked python examples/classroom-cooling/simulate.py presets
uv run --project examples/classroom-cooling --locked python -m unittest discover -s examples/classroom-cooling -v
```
