"""Align two images (scale, rotation, crop) and find the regions that differ.

Alignment goes from coarse to fine: SIFT features with RANSAC, then Fourier-Mellin phase
correlation when there are too few features, then ECC refinement. Differences are CIE Lab
colour distances with tolerance for tiny shifts and thin resampling residue.
"""

import base64

import cv2  # pyright: ignore[reportMissingImports]
import numpy as np

MAX_SIDE = 2400
MODELS = ("similarity", "homography", "none")


# ---------------------------------------------------------------- alignment
def _gray(img):
    g = cv2.cvtColor(img, cv2.COLOR_BGR2GRAY) if img.ndim == 3 else img
    return g


def _sift_matches(a, b):
    sift = cv2.SIFT.create(nfeatures=8000)
    ka, da = sift.detectAndCompute(_gray(a), None)
    kb, db = sift.detectAndCompute(_gray(b), None)
    if da is None or db is None or len(ka) < 8 or len(kb) < 8:
        return None
    knn = cv2.BFMatcher().knnMatch(da, db, k=2)
    good = [m for m, n in (p for p in knn if len(p) == 2) if m.distance < 0.75 * n.distance]
    if len(good) < 8:
        return None
    return (np.asarray([ka[m.queryIdx].pt for m in good], dtype=np.float32),
            np.asarray([kb[m.trainIdx].pt for m in good], dtype=np.float32))


def _feature_align(a, b, model):
    mt = _sift_matches(a, b)
    if mt is None:
        return None
    pa, pb = mt
    if model == "homography":
        H, inl = cv2.findHomography(pa, pb, cv2.USAC_MAGSAC, 3.0)
    else:  # similarity: 縮尺+回転+平行移動 (トリミングはこれで表現される)
        M, inl = cv2.estimateAffinePartial2D(pa, pb, method=cv2.RANSAC, ransacReprojThreshold=3.0)
        H = None if M is None else np.vstack([M, [0, 0, 1]])
    if H is None or inl is None:
        return None
    n = int(inl.sum())
    if n < 10 or n / len(pa) < 0.15:
        return None
    return H.astype(np.float64), n / len(pa), "features"


def _fourier_mellin(a, b):
    """相似変換を周波数領域で推定。a->b の 3x3 を返す。"""
    S = 512
    ga = cv2.resize(_gray(a), (S, S)).astype(np.float32)
    gb = cv2.resize(_gray(b), (S, S)).astype(np.float32)
    win = cv2.createHanningWindow((S, S), cv2.CV_32F)
    def lp(g):
        f = np.fft.fftshift(np.abs(np.fft.fft2(g * win)))
        f = np.log1p(f).astype(np.float32)
        return cv2.warpPolar(f, (S, S), (S / 2, S / 2), S / 2, cv2.WARP_POLAR_LOG)
    (dx, dy), resp = cv2.phaseCorrelate(lp(ga), lp(gb))
    scale = np.exp(dx * np.log(S / 2) / S)
    angle = dy * 360.0 / S
    best = None
    for ang in (angle, angle + 180):          # 位相の180度曖昧性
        R = cv2.getRotationMatrix2D((S / 2, S / 2), -ang, scale)
        w = cv2.warpAffine(ga, R, (S, S))
        (tx, ty), r = cv2.phaseCorrelate(w, gb, win)
        if best is None or r > best[0]:
            best = (r, R, tx, ty)
    r, R, tx, ty = best
    M = np.vstack([R, [0, 0, 1]]); M[0, 2] += tx; M[1, 2] += ty
    # 正規化座標 -> 実座標
    Sa = np.diag([S / a.shape[1], S / a.shape[0], 1.0])
    Sb = np.diag([b.shape[1] / S, b.shape[0] / S, 1.0])
    return Sb @ M @ Sa, float(min(1, r)), "fourier-mellin"


def _ecc_refine(a, b, H, iters=100):
    """H で b の座標系へ寄せた a を、ECC でサブピクセルに微調整 (射影モデル)。"""
    h, w = b.shape[:2]
    scale = 1.0 if max(h, w) <= 1600 else 1600 / max(h, w)
    S = np.diag([scale, scale, 1.0])
    gb = cv2.resize(_gray(b), None, fx=scale, fy=scale).astype(np.float32)
    ga = cv2.resize(_gray(a), None, fx=scale, fy=scale).astype(np.float32)
    # a_small -> b_small の初期値
    W0 = (S @ H @ np.linalg.inv(S)).astype(np.float32)
    # 勾配画像 (照明・色変化に強い)
    def grad(g):
        g = cv2.GaussianBlur(g, (0, 0), 1.2)
        return cv2.magnitude(cv2.Sobel(g, cv2.CV_32F, 1, 0), cv2.Sobel(g, cv2.CV_32F, 0, 1))
    try:
        # findTransformECC の warp は「template座標->input座標」(WARP_INVERSE_MAP 指定で a->b として使う)
        _, Wn = cv2.findTransformECC(grad(gb), grad(ga), np.linalg.inv(W0).astype(np.float32),
                                     cv2.MOTION_HOMOGRAPHY,
                                     (cv2.TERM_CRITERIA_EPS | cv2.TERM_CRITERIA_COUNT, iters, 1e-6),
                                     np.empty(0, dtype=np.uint8), 5)
        Hn = np.linalg.inv(Wn)
        return np.linalg.inv(S) @ Hn @ S
    except cv2.error:
        return H


def align(a, b, model="similarity", refine=True):
    """a を b の座標系へ写す 3x3 行列を返す。"""
    res = _feature_align(a, b, model)
    if res is None:
        res = _fourier_mellin(a, b)
    H, conf, method = res
    if refine and not (method == "features" and conf > 0.5):   # 特徴点が十分良ければECCは不要(むしろ劣化する)
        H = _ecc_refine(a, b, H)
    return H, conf, method


# ---------------------------------------------------------------- photometric / diff
def photometric_match(a, b, mask):
    """a の明るさ/色を b の統計(平均・分散, Lab各チャンネル)に合わせる。"""
    la = cv2.cvtColor(a, cv2.COLOR_BGR2LAB).astype(np.float32)
    lb = cv2.cvtColor(b, cv2.COLOR_BGR2LAB).astype(np.float32)
    m = mask > 0
    if m.sum() < 100:
        return a
    for c in range(3):
        ma, sa = la[..., c][m].mean(), la[..., c][m].std() + 1e-3
        mb, sb = lb[..., c][m].mean(), lb[..., c][m].std() + 1e-3
        la[..., c] = (la[..., c] - ma) * (sb / sa) + mb
    return cv2.cvtColor(np.clip(la, 0, 255).astype(np.uint8), cv2.COLOR_LAB2BGR)


def diff_mask(a, b, valid, thresh=12.0, blur=2.0, min_area=60, dilate=3, tol_px=2, thick=6):
    """CIE Lab の色差 ΔE。位置ズレ許容: b を tol_px 近傍で最小化(morphological min)。"""
    img_a = cv2.GaussianBlur(a, (0, 0), blur) if blur > 0 else a
    img_b = cv2.GaussianBlur(b, (0, 0), blur) if blur > 0 else b
    la = cv2.cvtColor(img_a, cv2.COLOR_BGR2LAB).astype(np.float32)
    lb = cv2.cvtColor(img_b, cv2.COLOR_BGR2LAB).astype(np.float32)
    la[..., 0] *= 100 / 255; lb[..., 0] *= 100 / 255
    la[..., 1:] -= 128; lb[..., 1:] -= 128
    best = np.full(a.shape[:2], np.inf, dtype=np.float32)
    k = tol_px
    for dy in range(-k, k + 1):                       # 微小ズレ(アンチエイリアス/サブピクセル)吸収
        for dx in range(-k, k + 1):
            sh = np.roll(lb, (dy, dx), axis=(0, 1))
            d = np.linalg.norm(la - sh, axis=2)
            best = np.minimum(best, d)
    m = ((best > thresh) & (valid > 0)).astype(np.uint8) * 255
    m = cv2.morphologyEx(m, cv2.MORPH_OPEN, np.ones((thick, thick), np.uint8))  # 細線状のリサンプリング残差を除去
    if dilate:
        m = cv2.dilate(m, cv2.getStructuringElement(cv2.MORPH_ELLIPSE, (dilate * 2 + 1,) * 2))
    n, lab, st, _ = cv2.connectedComponentsWithStats(m)
    out = np.zeros_like(m)
    boxes = []
    for i in range(1, n):
        x, y, w, h, ar = st[i]
        if ar >= min_area:
            out[lab == i] = 255
            boxes.append([int(x), int(y), int(w), int(h)])
    return out, boxes, best


# ---------------------------------------------------------------- service layer
def decode(data_url: str) -> np.ndarray:
    if not isinstance(data_url, str) or not data_url.startswith("data:image/") or "," not in data_url:
        raise ValueError("画像を読み取れませんでした。PNG・JPEG・WebPの画像を選んでください。")
    raw = base64.b64decode(data_url.split(",", 1)[1], validate=False)
    image = cv2.imdecode(np.frombuffer(raw, np.uint8), cv2.IMREAD_UNCHANGED)
    if image is None:
        raise ValueError("画像を読み取れませんでした。PNG・JPEG・WebPの画像を選んでください。")
    if image.ndim == 2:
        image = cv2.cvtColor(image, cv2.COLOR_GRAY2BGR)
    if image.shape[2] == 4:  # flatten transparency onto white
        alpha = image[..., 3:4].astype(np.float32) / 255
        image = (image[..., :3] * alpha + 255 * (1 - alpha)).astype(np.uint8)
    if max(image.shape[:2]) > MAX_SIDE:
        scale = MAX_SIDE / max(image.shape[:2])
        image = cv2.resize(image, None, fx=scale, fy=scale, interpolation=cv2.INTER_AREA)
    return image


def encode(image: np.ndarray) -> str:
    ok, buffer = cv2.imencode(".png", image)
    if not ok:
        raise ValueError("画像を書き出せませんでした。")
    return "data:image/png;base64," + base64.b64encode(buffer.tobytes()).decode()


def align_pair(a_url: str, b_url: str, model: str = "similarity") -> dict:
    """Warp A into B's frame. The aligned A is returned as RGBA; alpha marks where A has content."""
    if model not in MODELS:
        raise ValueError("位置合わせの方法が正しくありません。")
    a, b = decode(a_url), decode(b_url)
    height, width = b.shape[:2]
    if model == "none":
        matrix, confidence, method = np.diag([width / a.shape[1], height / a.shape[0], 1.0]), 1.0, "none"
    else:
        matrix, confidence, method = align(a, b, model)
    scale = float(np.hypot(matrix[0, 0], matrix[1, 0]))
    interpolation = cv2.INTER_AREA if scale < 1 else cv2.INTER_LINEAR
    warped = cv2.warpPerspective(a, matrix, (width, height), flags=interpolation)
    valid = cv2.warpPerspective(np.full(a.shape[:2], 255, np.uint8), matrix, (width, height),
                                flags=cv2.INTER_NEAREST)
    valid = cv2.erode(valid, np.ones((5, 5), np.uint8))
    warped = photometric_match(warped, b, valid)
    return {
        "aligned": encode(np.dstack([warped, valid])),
        "base": encode(b),
        "width": width,
        "height": height,
        "method": method,
        "confidence": round(float(min(1.0, max(0.0, confidence))), 3),
        "scale": round(scale, 3),
        "rotation": round(float(np.degrees(np.arctan2(matrix[1, 0], matrix[0, 0]))), 2),
        "low_confidence": bool(method != "none" and confidence < 0.3),
    }


def find_differences(aligned_url: str, b_url: str, *, thresh: float, blur: float, min_area: int,
                     tol: int, thick: int, dilate: int) -> dict:
    raw = base64.b64decode(aligned_url.split(",", 1)[1])
    rgba = cv2.imdecode(np.frombuffer(raw, np.uint8), cv2.IMREAD_UNCHANGED)
    b = decode(b_url)
    if rgba is None or rgba.ndim != 3 or rgba.shape[2] != 4 or rgba.shape[:2] != b.shape[:2]:
        raise ValueError("位置合わせ済みの画像と基準画像の大きさが合いません。")
    mask, boxes, _ = diff_mask(rgba[..., :3], b, rgba[..., 3], thresh=thresh, blur=blur, min_area=min_area,
                               dilate=dilate, tol_px=tol, thick=thick)
    return {"mask": encode(mask), "boxes": boxes}
