# 工程の渋滞周期

Kakudo のデモ一覧で「生産工程スイート」から「工程の渋滞周期」を開きます。初期表示ではシード42の3日分の模擬ログを使います。乱数シードを変えて「再計算」を押すと、その条件で判定を更新します。

- 上の比較図で、60分、90分、不規則な処理停止の待ち件数と、日別のFFTを同じ目盛りで比べます。横の点線が30%の判定線で、縦の破線が検出した周期です。
- 「周期内の投入と完了」では、一括投入と処理停止のそれぞれで待ち件数が増える分を確認します。判定一覧に、日別の最大ピークと原因候補を出します。

同じ分析を、実行結果つきの [Pythonノートブック](../workflow-delay/periodic-delay-fft.ipynb) と [実装計画書](../../spec/workflow-delay-fft-implementation-plan.md) で確認できます。

## ImageGenの生成プロンプト

ビルトイン ImageGen で比較図の配置を検討するための [画面案](../../spec/assets/workflow-periodicity-ui.webp) と [搬送ラインの写真](conveyor.webp) を生成しました。実装画面は他のKakudoデモと同じ見出し、操作ボタン、結果カード、配色を使います。グラフにはPythonの計算結果を表示します。

### 画面案

```text
Use case: ui-mockup
Asset type: landscape desktop UI concept for the Kakudo workflow periodicity demo
Primary request: Design a polished Japanese data-analysis workspace for comparing simulated processing stoppages every 60 minutes, every 90 minutes, and at irregular times. Full browser-width app design, straight-on high-fidelity product screenshot, no browser chrome or device frame.
Composition: Small utilitarian top header with “Kakudo” and “デモ一覧”. A shallow dark ink-blue hero has “工程の渋滞周期” and a single brief line on the left, a cool toned photograph of an industrial carton conveyor on the right. Directly below, a narrow light toolbar has a field labelled “乱数シード” showing 42, button “再計算”, and compact context “1分間隔 · 3日分”. Under it, a three-column results strip with “60分おきに停止”, “90分おきに停止”, “不規則な停止”, and values “60分”, “90分”, “周期未検出”. Below is the primary two-column analysis matrix headed “待ち件数” and “日別FFTスペクトル”, with aligned chart pairs for all three cases. Use believable thin traces, shared axis scales, varied irregular peaks, clear 60 and 90 minute peaks, subtle reference lines. Leave a compact row of legend and units; charts should dominate.
Visual direction: Quiet Japanese technical editorial layout, crisp white data surfaces, cool gray page, deep ink-blue typography, restrained teal and muted ochre data accents, compact rounded corners, confident spacing, sharp legible type and accessible contrast. Use the exact Japanese labels quoted above. No sidebars, ornamental headings, badges or extra CTA, fake brand logos, watermark, or perspective rendering.
```

### 搬送ラインの写真

```text
Use case: photorealistic-natural
Asset type: wide decorative banner photograph for the right side of a workflow analysis dashboard
Subject: a real industrial fulfillment conveyor with a few plain kraft cartons at visible intervals, steel rollers and tidy sensor mounts, seen diagonally from slightly above. The repeated rollers and gaps between boxes evoke process timing.
Composition: very wide landscape crop with the strongest detail in the center-right. The left edge recedes softly into deep midnight teal-blue shadow so it blends into a dark ink-blue dashboard header. Keep the conveyor and cartons identifiable at small scale.
Style: sophisticated industrial editorial photography, cool navy and cyan ambient light with natural muted amber cardboard, restrained contrast and realistic materials. No people, UI widgets, charts, drawn overlays, typographic elements, markings, logos or watermarks.
```
