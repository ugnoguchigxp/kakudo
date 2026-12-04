# 教室の冷房、いつ動かす？

[index.html](index.html) をローカルのブラウザで開きます。授業中だけ冷房を使う通常運転と、授業の最大2時間前から冷房を使える最適化運転を、授業中の室温、最大電力、1日の総消費電力量で比較します。グラフに触れるか「比較する時刻」を動かすと、同じ15分区間の値を読めます。

ブラウザでは外気の最高気温、授業の開始・終了、午後の電力上限を選べます。48通りの条件が事前計算済みです。「午後ピークを抑える」では、1日全体のピークが朝に移る様子も見られます。「ピークは減る・電力量は増える」と「厳しい電力上限を試す」では、それぞれ1日の電力量の増加と、上限内で授業中の室温を保てない場合を確認できます。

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
