# 画像の差分検出

Kakudo のデモ一覧で「製造・物流」から「画像の差分検出」を開きます。変更前 A と変更後 B（基準）を選ぶと、AをBの大きさ・向きに自動で合わせ、色や形が変わった箇所を色付きで示します。このパソコン上のローカルアプリで処理するため、画像は外部へ送信しません。

- 縮尺・回転・トリミングが違っても重なります。位置合わせは、画像の特徴点（SIFT）とRANSAC、特徴点が少ない画像では位相相関（フーリエ・メリン変換）、仕上げにECCを使います。
- 「用途」は検出の初期値です。写真の補正チェックは小さな色の変化まで、図面は細い線や文字、間違い探しは色や形のはっきりしたちがいを拾うように調整してあります。
- 表示は、重ね合わせ・スワイプ・差分のみ・点滅・Aだけ・Bだけから選べます。スワイプはキャンバス上のドラッグでも動かせます。差分の色、ハイライトの濃さ、感度、最小の大きさ、位置ずれの許容は、結果を見ながら変えられます。
- 画面下の一覧で、見つかったちがいの位置と大きさを確認できます。画像とJSONで保存できます。

## 使うための準備

OpenCV が必要です。`uv sync --extra image-diff` を実行してから `kakudo dev` を起動します。

## サンプル

- **写真の補正**（`sample-retouch-*.png`）: 生成したポートレート写真（背景の本棚・額縁・窓枠・観葉植物は未編集）の目・輪郭・唇・頬に、補正アプリ風の加工を加え、わずかにトリミング・縮小（0.75倍）・明るさ変更をしたペアです。
- **図面**（`sample-drawing-*.png`）: 二重線外壁・建具・設備・寸法線を持つ間取り図に、テーブル・キッチン・ドア・アイランド・寸法（`W=1800` → `W=2400`）の5か所の変更を加え、縮小（0.80倍）・回転（2°）・ノイズを付けたスキャン風のペアです。
- **間違い探し**（`sample-spot-*.png`）: 生成した絵本風イラストに、鳥・雲・屋根の色・窓の光・猫の毛色・花の色の6か所の違いを加え、トリミング・縮小（0.90倍）・回転（1.5°）をしたペアです。

`make_samples.py` は、`sample-retouch-a.png` / `sample-spot-a.png` に対する加工と、`sample-drawing-*.png` の生成を再現するスクリプトです。

## ImageGenの生成プロンプト

ビルトイン ImageGen で画面案の [image-diff-ui.webp](../../spec/assets/image-diff-ui.webp) と、`sample-retouch-a.png` / `sample-spot-a.png` の元画像を生成しました。実装画面は他の Kakudo デモと同じ共有 CSS・配色・見出しを使います。

### 画面案

```text
Desktop UI mockup for the Kakudo demo "画像の差分検出" (PNG, 16:9).
Light page background #f4f7f5, white rounded panels (12px radius) with 1px #d6e2dc borders, deep green accent #175e4b, dark green-gray ink text #192e2a, system sans-serif with Japanese labels, compact utilitarian layout, no gradients, no sidebars.
Header with "Kakudo" and "デモ一覧"; title "画像の差分検出"; panel "比べる画像" with two dashed drop zones ("変更前 A" / "変更後 B（基準）"), selects "用途" / "位置合わせ", and sample buttons; 4-card KPI strip (位置合わせ / 縮尺 / 回転 / 見つかったちがい); panel "重ねて確かめる" with segmented mode row, overlay canvas with numbered red highlights, right-side tuning sliders, color swatches, and checkboxes; bottom thumbnail grid "見つかったちがい".
```

### 写真の補正サンプル元画像

```text
Photorealistic portrait photo (vertical ~3:4) of a smiling young Japanese woman in a bright, sunlit café/studio room. Front-facing head and shoulders, clear unobstructed view of eyes, eyebrows, nose, lips, cheeks, and full jawline, simple cream knit sweater. Crisp, in-focus structured background (wooden bookshelf with books, framed art, window mullions, potted monstera plant) so SIFT locks onto the unedited background. Soft even lighting, no text or watermarks.
```

### 間違い探しサンプル元画像

```text
Bright, clean Japanese picture-book style landscape illustration (horizontal 4:3) of a sunny countryside scene. Flat/soft-shaded storybook style with crisp outlines and distinct solid-ish color regions: a cozy cottage on the right with a red roof, chimney, wooden door, and warm window; a yellow sun and fluffy white clouds in the sky; three green trees; colorful flowers on rolling grass; a winding cream garden path; a flying bird and a small cat sitting near the path. No text or watermarks.
```

## 限界

- 共通する部分が少ない画像や、特徴の少ない画像は、位置合わせの確からしさが下がります。そのときは画面に警告を出します。
- 見つけるのは見た目のちがいです。意味のあるちがいかどうかは、人が判断してください。
