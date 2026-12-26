"""Generate sample image pairs for the Kakudo image-diff demo.

The CAD floor-plan pair (`sample-drawing-*.png`) is drawn procedurally.
The portrait (`sample-retouch-*.png`) and storybook (`sample-spot-*.png`)
pairs are produced by applying deterministic edits and global transforms
to their base PNG files (already committed as `sample-*-a.png`).
"""

from pathlib import Path

import cv2
import numpy as np

HERE = Path(__file__).resolve().parent


def xform(
    img: np.ndarray,
    crop: tuple[int, int, int, int],
    scale: float,
    rot: float,
    border_mode: int = cv2.BORDER_REFLECT,
    border_val: tuple[int, int, int] = (255, 255, 255),
) -> np.ndarray:
    x0, y0, x1, y1 = crop
    cropped = img[y0:y1, x0:x1]
    interp = cv2.INTER_AREA if scale < 1 else cv2.INTER_LINEAR
    scaled = cv2.resize(cropped, None, fx=scale, fy=scale, interpolation=interp)
    pad = 48
    big = cv2.copyMakeBorder(scaled, pad, pad, pad, pad, border_mode, value=border_val)
    matrix = cv2.getRotationMatrix2D((big.shape[1] / 2, big.shape[0] / 2), rot, 1.0)
    rotated = cv2.warpAffine(big, matrix, (big.shape[1], big.shape[0]), borderMode=border_mode, borderValue=border_val)
    return rotated[pad:-pad, pad:-pad]


def build_retouch(base_path: Path) -> None:
    base = cv2.imread(str(base_path))
    if base is None:
        return
    h, w = base.shape[:2]
    yy, xx = np.mgrid[0:h, 0:w].astype(np.float32)
    map_x, map_y = xx.copy(), yy.copy()

    def bulge(cx: float, cy: float, radius: float, strength: float) -> tuple[np.ndarray, np.ndarray]:
        dx, dy = xx - cx, yy - cy
        r = np.sqrt(dx * dx + dy * dy)
        t = np.where(r < radius, (1.0 - (r / radius) ** 2) ** 2, 0.0)
        factor = 1.0 - strength * t
        return cx + dx * factor - xx, cy + dy * factor - yy

    def push(cx: float, cy: float, radius: float, vx: float, vy: float) -> tuple[np.ndarray, np.ndarray]:
        dx, dy = xx - cx, yy - cy
        r = np.sqrt(dx * dx + dy * dy)
        wgt = np.where(r < radius, (1.0 - (r / radius) ** 2) ** 2, 0.0)
        return -vx * wgt, -vy * wgt

    for ex, ey in ((312, 392), (452, 394)):
        mx, my = bulge(ex, ey, 46.0, 0.36)
        map_x += mx
        map_y += my
    for jx, jy, vx, vy in (
        (272, 515, 14.0, -3.0),
        (295, 558, 12.0, -6.0),
        (496, 515, -14.0, -3.0),
        (473, 558, -12.0, -6.0),
    ):
        mx, my = push(jx, jy, 68.0, vx, vy)
        map_x += mx
        map_y += my

    ret = cv2.remap(base, map_x, map_y, interpolation=cv2.INTER_CUBIC, borderMode=cv2.BORDER_REFLECT)

    lab = cv2.cvtColor(ret, cv2.COLOR_BGR2LAB).astype(np.float32)
    lip_mask = np.zeros((h, w), np.float32)
    cv2.ellipse(lip_mask, (384, 530), (54, 18), 0, 0, 360, 1.0, -1)
    lip_mask = cv2.GaussianBlur(lip_mask, (0, 0), 7)
    lab[..., 1] = np.clip(lab[..., 1] + lip_mask * 18.0, 0, 255)
    lab[..., 0] = np.clip(lab[..., 0] + lip_mask * 6.0, 0, 255)
    ret = cv2.cvtColor(lab.astype(np.uint8), cv2.COLOR_LAB2BGR)

    smooth = cv2.bilateralFilter(ret, 11, 40, 40)
    cheek_mask = np.zeros((h, w), np.float32)
    cv2.ellipse(cheek_mask, (315, 470), (42, 26), 0, 0, 360, 0.85, -1)
    cv2.ellipse(cheek_mask, (453, 470), (42, 26), 0, 0, 360, 0.85, -1)
    cheek_mask = cv2.GaussianBlur(cheek_mask, (0, 0), 12)
    blended = ret.astype(np.float32) * (1 - cheek_mask[..., None]) + np.clip(
        smooth.astype(np.float32) * 1.05 + 8, 0, 255
    ) * cheek_mask[..., None]
    ret_b = xform(np.clip(blended, 0, 255).astype(np.uint8), (30, 36, w - 30, h - 28), 0.75, 0.0)
    ret_b = cv2.convertScaleAbs(ret_b, alpha=1.04, beta=6)
    cv2.imwrite(str(HERE / "sample-retouch-b.png"), ret_b)


def build_spot(base_path: Path) -> None:
    spot_a = cv2.imread(str(base_path))
    if spot_a is None:
        return
    spot = spot_a.copy()
    hsv = cv2.cvtColor(spot, cv2.COLOR_BGR2HSV).astype(np.int32)

    # Remove flying bird and left cloud by horizontal sky interpolation
    for y in range(140, 202):
        left_c, right_c = spot_a[y, 550].astype(np.float32), spot_a[y, 636].astype(np.float32)
        t = np.linspace(0, 1, 630 - 558, dtype=np.float32)[:, None]
        spot[y, 558:630] = np.clip(left_c * (1 - t) + right_c * t, 0, 255).astype(np.uint8)
    for y in range(138, 200):
        left_c, right_c = spot_a[y, 256].astype(np.float32), spot_a[y, 434].astype(np.float32)
        t = np.linspace(0, 1, 424 - 265, dtype=np.float32)[:, None]
        spot[y, 265:424] = np.clip(left_c * (1 - t) + right_c * t, 0, 255).astype(np.uint8)

    # Recolour roof (excluding chimney and door lintel), window light, cat fur, and right flower
    roof_mask = np.zeros(spot.shape[:2], np.uint8)
    pts_roof = np.array([[560, 355], [692, 216], [860, 232], [940, 338], [934, 358], [744, 352], [582, 358]], np.int32)
    cv2.fillPoly(roof_mask, [pts_roof], 255)
    exclude = np.zeros(spot.shape[:2], np.uint8)
    cv2.rectangle(exclude, (780, 200), (848, 286), 255, -1)
    cv2.rectangle(exclude, (620, 345), (718, 390), 255, -1)
    roof_sel = (roof_mask > 0) & (exclude == 0) & (((hsv[..., 0] <= 20) | (hsv[..., 0] >= 165)) & (hsv[..., 1] > 55))
    hsv[roof_sel, 0] = 104
    hsv[roof_sel, 1] = np.clip(hsv[roof_sel, 1] * 0.78, 0, 255)

    win_roi = np.zeros(spot.shape[:2], bool)
    win_roi[378:450, 795:884] = True
    win_sel = win_roi & (hsv[..., 0] >= 14) & (hsv[..., 0] <= 38) & (hsv[..., 1] > 60) & (hsv[..., 2] > 140)
    hsv[win_sel, 0] = 98
    hsv[win_sel, 1] = 110

    cat_roi = np.zeros(spot.shape[:2], bool)
    cat_roi[562:668, 286:388] = True
    cat_sel = cat_roi & (hsv[..., 0] >= 8) & (hsv[..., 0] <= 26) & (hsv[..., 1] > 75) & (hsv[..., 2] > 100)
    hsv[cat_sel, 1] = 18
    hsv[cat_sel, 2] = np.clip(hsv[cat_sel, 2] * 0.72, 0, 255)

    fl_roi = np.zeros(spot.shape[:2], bool)
    fl_roi[536:572, 782:818] = True
    fl_sel = fl_roi & ((hsv[..., 0] <= 16) | (hsv[..., 0] >= 160)) & (hsv[..., 1] > 70)
    hsv[fl_sel, 0] = 142
    hsv[fl_sel, 1] = np.clip(hsv[fl_sel, 1] + 25, 0, 255)

    changed = roof_sel | win_sel | cat_sel | fl_sel
    recolored = cv2.cvtColor(np.clip(hsv, 0, 255).astype(np.uint8), cv2.COLOR_HSV2BGR)
    spot[changed] = recolored[changed]

    spot_b = xform(spot, (24, 18, 936, 702), 0.90, 1.5)
    cv2.imwrite(str(HERE / "sample-spot-b.png"), spot_b)


def build_drawing() -> None:
    dw, dh = 1040, 740
    d = np.full((dh, dw, 3), 255, np.uint8)
    blk, gray, dim, red = (30, 34, 38), (120, 128, 134), (20, 95, 65), (30, 45, 200)

    cv2.rectangle(d, (76, 76), (964, 624), blk, 2)
    cv2.rectangle(d, (86, 86), (954, 614), blk, 2)
    cv2.rectangle(d, (78, 78), (962, 622), (238, 241, 242), 3)
    cv2.rectangle(d, (510, 86), (518, 614), blk, -1)
    cv2.rectangle(d, (86, 366), (510, 374), blk, -1)
    for x in (200, 370, 620, 790):
        cv2.rectangle(d, (x, 76), (x + 76, 86), (255, 255, 255), -1)
        cv2.line(d, (x, 79), (x + 76, 79), blk, 2)
        cv2.line(d, (x, 83), (x + 76, 83), blk, 2)
    cv2.rectangle(d, (160, 614), (228, 624), (255, 255, 255), -1)
    cv2.line(d, (160, 614), (160, 546), blk, 2)
    cv2.ellipse(d, (160, 614), (68, 68), 0, 270, 360, gray, 2)
    cv2.circle(d, (295, 232), 46, blk, 3)
    for cx, cy in ((295, 174), (295, 290), (237, 232), (353, 232)):
        cv2.circle(d, (cx, cy), 12, gray, 2)
    cv2.rectangle(d, (620, 120), (840, 196), blk, 3)
    cv2.rectangle(d, (644, 134), (710, 182), gray, 2)
    cv2.circle(d, (775, 146), 14, gray, 2)
    cv2.circle(d, (808, 170), 12, gray, 2)
    cv2.rectangle(d, (624, 434), (824, 544), blk, 3)
    for i in range(6):
        cv2.line(d, (124 + i * 56, 412), (124 + i * 56, 474), red, 2)
    cv2.putText(d, "LIVING 24.5m2", (130, 336), cv2.FONT_HERSHEY_SIMPLEX, 0.95, blk, 3)
    cv2.putText(d, "KITCHEN", (646, 246), cv2.FONT_HERSHEY_SIMPLEX, 0.95, blk, 3)
    cv2.putText(d, "STORAGE", (142, 524), cv2.FONT_HERSHEY_SIMPLEX, 0.85, blk, 2)
    cv2.line(d, (86, 672), (510, 672), dim, 2)
    cv2.line(d, (86, 656), (86, 686), dim, 2)
    cv2.line(d, (510, 656), (510, 686), dim, 2)
    cv2.putText(d, "W=1800", (222, 662), cv2.FONT_HERSHEY_SIMPLEX, 1.05, dim, 4)

    e = d.copy()
    cv2.rectangle(e, (215, 154), (376, 306), (255, 255, 255), -1)
    cv2.rectangle(e, (268, 186), (392, 264), blk, 3)
    cv2.rectangle(e, (620, 430), (830, 548), (255, 255, 255), -1)
    cv2.rectangle(e, (624, 434), (912, 544), blk, 3)
    cv2.rectangle(e, (504, 290), (524, 362), (255, 255, 255), -1)
    cv2.line(e, (518, 290), (586, 290), blk, 2)
    cv2.ellipse(e, (518, 290), (68, 68), 0, 0, 90, gray, 2)
    cv2.rectangle(e, (556, 120), (620, 196), blk, 3)
    cv2.rectangle(e, (214, 628), (384, 668), (255, 255, 255), -1)
    cv2.putText(e, "W=2400", (222, 662), cv2.FONT_HERSHEY_SIMPLEX, 1.05, dim, 4)

    rng = np.random.default_rng(5)
    e = cv2.GaussianBlur(e, (0, 0), 0.5)
    e = cv2.add(e, rng.integers(0, 5, e.shape, dtype=np.uint8))
    e = xform(e, (24, 20, dw - 24, dh - 18), 0.80, -2.0, border_mode=cv2.BORDER_CONSTANT, border_val=(255, 255, 255))
    cv2.imwrite(str(HERE / "sample-drawing-a.png"), d)
    cv2.imwrite(str(HERE / "sample-drawing-b.png"), e)


if __name__ == "__main__":
    build_retouch(HERE / "sample-retouch-a.png")
    build_spot(HERE / "sample-spot-a.png")
    build_drawing()
