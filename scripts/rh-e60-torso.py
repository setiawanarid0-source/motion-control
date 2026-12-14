"""Prepare the RGB driver for RunningHub E60 generation and Canvas export.

Estimate one small, bounded torso adjustment from the photo and the clip.
Reduce cool dark markings on the visible waist of the driver, keeping
foreground occlusions and the photo intact. This is a heuristic for this
kind of input, not a tattoo detector. Never process an H3 result, feed a
pose map to H3 or substitute a frame from another time.
"""

import hashlib
import json
from pathlib import Path
import subprocess
import sys
from contextlib import ExitStack

import cv2 as cv
import numpy as np
from PIL import Image, ImageOps

MODELS = {
    "pose_landmarker_lite.task": "59929e1d1ee95287735ddd833b19cf4ac46d29bc7afddbbf6753c459690d574a",
    "selfie_multiclass_256x256.tflite": "c6748b1253a99067ef71f7e26ca71096cd449baefa8f101900ea23016507e0e0",
}


def model(base, name):
    path = Path(base) / name
    if hashlib.sha256(path.read_bytes()).hexdigest() != MODELS[name]:
        raise ValueError("detector_checksum")
    return str(path)


def fit(frame, size):
    h, w = frame.shape[:2]
    scale = min(1.0, size / max(h, w))
    if scale < 1:
        return cv.resize(frame, (round(w * scale), round(h * scale)), interpolation=cv.INTER_AREA)
    return frame


def landmarks(tracker, image):
    out = tracker.detect(image).pose_landmarks
    if len(out) == 0:
        return None
    if len(out) != 1:
        raise ValueError("ambiguous_subject")
    p = np.asarray(
        [(pt.x * image.width, pt.y * image.height, pt.visibility) for pt in out[0]], np.float32
    )
    if not np.isfinite(p).all() or np.min(p[[0, 7, 8, 11, 12], 2]) < 0.65:
        raise ValueError("uncertain_subject")
    if np.linalg.norm(p[11, :2] - p[12, :2]) < 0.09 * max(image.height, image.width):
        raise ValueError("insufficient_area")
    return p


def repair_track(points):
    # Interpolate only a short, internally bracketed dropout. Do not insert,
    # copy or interpolate video frames. Never switch subjects across a cut.
    positions = np.asarray(points, np.float32)
    frames = len(positions)
    valid = np.flatnonzero(np.isfinite(positions).all(axis=(1, 2)))
    if (
        len(valid) < 2
        or valid[0] != 0
        or valid[-1] != frames - 1
        or np.max(np.diff(valid)) > 3
        or len(valid) < 0.96 * frames
    ):
        raise ValueError("uncertain_track")
    s = (positions[valid, 11, :2] + positions[valid, 12, :2]) * 0.5
    widths = np.linalg.norm(positions[valid, 11, :2] - positions[valid, 12, :2], axis=1)
    if np.any(np.linalg.norm(np.diff(s, axis=0), axis=1) > 0.44 * widths[:-1]) or np.any(
        np.abs(np.diff(widths)) > 0.38 * widths[:-1]
    ):
        raise ValueError("motion_cut")
    for a, b in zip(valid, valid[1:]):
        if b - a > 1:
            positions[a + 1 : b] = np.linspace(positions[a], positions[b], b - a + 1)[1:-1]
    extended = np.pad(positions, ((2, 2), (0, 0), (0, 0)), mode="edge")
    out = sum(extended[i : i + frames] * weight for i, weight in enumerate([1, 4, 6, 4, 1])) / 16
    out[:, 13:23] = positions[:, 13:23]
    return out, frames - len(valid)


def track(path, tracker, image, frames):
    cap = cv.VideoCapture(path)
    try:
        positions = []
        for _ in range(frames):
            ok, frame = cap.read()
            if not ok:
                raise ValueError("missing_frame")
            point = landmarks(tracker, image(fit(frame, 544)))
            positions.append(point if point is not None else np.full((33, 3), np.nan))
    finally:
        cap.release()
    # Retain the raw estimates for a like-for-like measurement after encoding.
    return (*repair_track(np.array(positions, copy=True)), positions)


def body_axes(p):
    s = (p[11, :2] + p[12, :2]) / 2
    h = (p[23, :2] + p[24, :2]) / 2
    axis = p[11, :2] - p[12, :2]
    span = float(np.linalg.norm(axis))
    head = float(np.linalg.norm(p[7, :2] - p[8, :2]))
    if span < 28 or head < 12 or h[1] < s[1] + 0.18 * span or axis[0] < 0.25 * span:
        raise ValueError("unreliable_torso")
    return s, h, axis / span, span, head


def parts(seg, image):
    result = seg.segment(image)
    return result.category_mask.numpy_view().squeeze().copy()


def working_area(labels, p):
    s, hip, axis, span, head = body_axes(p)
    y, x = np.indices(labels.shape, dtype=np.float32)
    t = (y - s[1] - 0.5 * axis[1] * (x - s[0])) / span
    cx = s[0] + np.clip(t / 1.24, 0, 1) * (hip[0] - s[0])
    u = (x - cx) / span
    zone = (np.abs(u) < 0.73) & (t > 0.63) & (t < 2.34)
    cm = (labels == 2) & (np.abs(u) < 0.61) & (t > 0.70) & (t < 2.30)
    n, ids, stats, cents = cv.connectedComponentsWithStats(cm.astype(np.uint8))
    area = np.zeros(n, np.uint8)
    for i in range(1, n):
        x0, y0, w, h, sz = stats[i]
        a, b = np.rint(cents[i]).astype(int)
        if sz > 0.022 * span**2 and w > span * 0.19 and abs(u[b, a]) < 0.38 and t[b, a] > 0.88:
            area[i] = 1
    return area[ids].astype(bool), zone, span, t, u, cx


def sensor(im, labels, p):
    clear, zone, span, t, u, cx = working_area(labels, p)
    if not clear.any():
        return None
    gray = cv.cvtColor(im, cv.COLOR_BGR2GRAY)
    target = np.percentile(gray[clear], 76)
    if target < 36:
        return None
    # Stay inside the visible skin. Near a border, use the actual RGB
    # boundary instead of the coarse segmentation edge.
    core = cv.erode(clear.astype(np.uint8), np.ones((5, 5), np.uint8))
    margin = cv.distanceTransform((~clear).astype(np.uint8), cv.DIST_L2, 3)
    selected = zone & (margin < span * 0.092) & (gray > target * 0.24)
    selected &= (labels != 3) & (labels != 0)
    k = max(1, round(0.014 * span))
    r = cv.getStructuringElement(cv.MORPH_ELLIPSE, (2 * k + 1, 2 * k + 1))
    m = cv.morphologyEx(selected.astype(np.uint8), cv.MORPH_CLOSE, r)
    m = cv.morphologyEx(m, cv.MORPH_OPEN, r)
    # Remove islands across a hair, dress or arm boundary.
    _, ids = cv.connectedComponents(m)
    seeds = (core > 0) & (gray > target * 0.65) & (np.abs(u) < 0.39) & (t > 0.91)
    marked = np.bincount(ids[seeds].ravel(), minlength=int(ids.max()) + 1) > span**2 * 0.008
    marked[0] = False
    valid = marked[ids]
    if not valid.any():
        return None
    bright = valid & (gray > target * 0.83) & (gray < target * 1.19) & clear
    if bright.sum() < 0.012 * span**2:
        return None
    tone = np.median(im[bright], axis=0).astype(np.float32)
    x, y, w, h = cv.boundingRect(valid.astype(np.uint8))
    return valid, tone, (x, y, w, h), span, t, u, cx


def shield(small, labels, p, photo):
    # With covered skin in the still, retain the geometry and hand protection
    # without inventing an exposed skin tone.
    res = sensor(small, labels, p) if photo is not None else None
    s, hip, axis, span, head = body_axes(p)
    gate = np.zeros_like(labels, np.float32)
    raw = small.copy()
    # Include occluding arms only where the arm actually crosses visible skin
    # en route to the wrist. A guessed elbow behind the torso is not a mask.
    arms = np.zeros_like(labels, np.uint8)
    for j in (13, 14):
        a, b = p[j], p[j + 2]
        if min(a[2], b[2]) < 0.4:
            continue
        line = np.linspace(a[:2], b[:2], 14).round().astype(int)
        line = line[
            (line[:, 0] >= 0)
            & (line[:, 1] >= 0)
            & (line[:, 0] < labels.shape[1])
            & (line[:, 1] < len(labels))
        ]
        if len(line) < 5 or (labels[line[:, 1], line[:, 0]] == 2).mean() < 0.67:
            continue
        cv.line(
            arms,
            tuple(a[:2].round().astype(int)),
            tuple(b[:2].round().astype(int)),
            1,
            round(0.24 * span),
        )
        poly = np.array([p[j + i, :2] for i in (2, 4, 6, 8)], np.int32)
        hand = np.zeros_like(arms)
        cv.fillConvexPoly(hand, cv.convexHull(poly), 1)
        r = max(3, round(span * 0.134))
        arms |= cv.dilate(hand, cv.getStructuringElement(cv.MORPH_ELLIPSE, (2 * r + 1, 2 * r + 1)))
    if res is not None:
        valid, tone, (_, y0, _, box_h), span, t, u, _ = res
        dist = cv.distanceTransform(valid.astype(np.uint8), cv.DIST_L2, 3)
        # Follow the skin boundary smoothly through the entire repair,
        # including the darker transition from a mark back into clean skin.
        depth = cv.GaussianBlur(dist, (0, 0), max(1, 0.029 * span))
        shade = np.clip(depth / (span * 0.29), 0, 1)
        level = 0.60 + 0.40 * (1.0 - (1 - shade) ** 2)
        gray = cv.cvtColor(small, cv.COLOR_BGR2GRAY).astype(np.float32)
        mid = tone[0] * 0.114 + tone[1] * 0.587 + tone[2] * 0.299
        b, g, r = cv.split(small.astype(np.float32))
        warmth = (r - g) / np.maximum(gray, 1)

        def smoothstep(a):
            a = np.clip(a, 0, 1)
            return a * a * (3 - 2 * a)

        # Require a local departure from the surrounding skin in both tone
        # and chroma. Do not flatten fingers, natural shadows or the navel
        # when the actor turns or reaches across the abdomen.
        limit = min(0.14, 0.62 * (tone[2] - tone[1]) / mid)
        ink = (warmth < limit) & (gray < mid * 0.80) & (g >= b * 0.97)
        row = (np.arange(len(labels), dtype=np.float32)[:, None] - y0) / box_h
        ink &= valid & (arms == 0) & (row > 0.34) & (t > 0.93)
        ink &= (labels == 2) | ((g - b > 0.04 * mid) & (gray > 0.3 * mid))
        # A dark garment outside the skin may share the same colour. Accept
        # boundary pixels only if their cluster has an interior skin seed.
        count, cluster = cv.connectedComponents(ink.astype(np.uint8))
        votes = np.bincount(cluster[ink & (labels == 2)], minlength=count)
        # A dark patch near a moving hand can be assigned to fabric.
        # Require adjacency to the waist and a sizable cluster. Use
        # narrower changes in that region so the fingers remain visible.
        gap = cv.distanceTransform(((labels != 2) | ~valid).astype(np.uint8), cv.DIST_L2, 3)
        contact = np.bincount(cluster[ink & (gap < 0.055 * span)], minlength=count)
        reliable = votes >= max(3, span**2 * 0.00045)
        ink &= reliable[cluster] | (contact[cluster] >= max(18, span**2 * 0.002))
        density = cv.GaussianBlur(ink.astype(np.float32), (0, 0), max(1, span * 0.027))
        # The first render with a narrow repair left a dark inner rim.
        # Feather on neighbouring clean skin instead of within that rim.
        proximity = cv.distanceTransform((density < 0.20).astype(np.uint8), cv.DIST_L2, 5)
        effect = 1 - smoothstep((proximity / span - 0.06) / 0.105)
        edge = cv.GaussianBlur(valid.astype(np.float32), (0, 0), max(0.8, 0.009 * span))
        gate = np.clip(edge * 1.3 - 0.15, 0, 1) * effect
        gate *= smoothstep((mid * 1.16 - gray) / (0.17 * mid))
        # Near the lower boundary a pink fingertip can run beyond its
        # detected polygon. Keep the soft chroma edge of that foreground.
        near_bottom = smoothstep(
            (np.arange(len(labels), dtype=np.float32)[:, None] - len(labels) + 0.65 * span)
            / (0.33 * span)
        )
        # Also check wrist/hand positions outside the frame. A partially
        # visible hand can occlude the waist without a visible elbow.
        wrist_region = np.zeros_like(arms)
        for j in (15, 16):
            if p[j, 2] < 0.20:
                continue
            for phase in (0, 2, 4, 6):
                cv.circle(
                    wrist_region,
                    tuple(p[j + phase, :2].round().astype(int)),
                    round(0.26 * span),
                    1,
                    -1,
                )
        wrist_blend = cv.GaussianBlur(
            wrist_region.astype(np.float32), (0, 0), max(1.0, span * 0.039)
        )
        # Protect only pink ridges connected to a contrasting lower edge.
        warm = smoothstep((warmth - 0.11) / 0.07) * smoothstep(
            (0.095 - (g - b) / np.maximum(gray, 1)) / 0.05
        )
        ridge = cv.morphologyEx(warm, cv.MORPH_OPEN, np.ones((3, 3), np.uint8))
        ridge = cv.GaussianBlur(ridge, (0, 0), max(0.85, 0.009 * span))
        gate *= 1 - near_bottom * wrist_blend * ridge
        goal = (0.72 * tone + 0.28 * photo) * level[..., None]
        gate[(labels == 3) | (labels == 1) | (labels == 0) | (arms != 0)] = 0
        raw = np.clip(small + gate[:, :, None] * (goal - small), 0, 255).astype(np.uint8)
    return raw, gate, arms, res is not None


def photo_bounds(labels, points):
    """Normalized bounds of the visible person below the neck, from the still only."""
    s, _, _, span, _ = body_axes(points)
    h, w = labels.shape
    top = max(0, int(np.floor(min(points[11:13, 1]) - 0.29 * span)))
    # Keep the arms and clothes, including at the edge of the original photo.
    # Ignore isolated classification noise away from the subject.
    subject = (labels != 0).astype(np.uint8)
    _, regions, stats, _ = cv.connectedComponentsWithStats(subject)
    sizes = stats[:, cv.CC_STAT_AREA]
    mask = (regions > 0) & (sizes[regions] >= max(8, 0.007 * span**2))
    mask[:top] = False
    yy, xx = np.nonzero(mask)
    if not len(xx) or yy.max() - s[1] < 0.48 * span:
        raise ValueError("insufficient_visible_body")
    pad = 0.055 * span
    left = max(0.0, min(xx.min(), points[11:13, 0].min()) - pad)
    right = min(w, max(xx.max() + 1, points[11:13, 0].max()) + pad)
    bottom = min(h, yy.max() + 1 + pad)
    return [float(left / w), top / h, float(right / w), float(bottom / h)]


def signature(points, size):
    """Use skeletal proportions. A patch of exposed skin is not a waist width."""
    s, hip, _, span, head = body_axes(points)
    h, w = size
    hips = points[23:25]
    visible = np.min(hips[:, 2]) >= 0.6 and np.all((hips[:, :2] >= 0) & (hips[:, :2] < [w, h]))
    width = float(np.linalg.norm(hips[0, :2] - hips[1, :2]))
    return [
        span / head,
        width / head if visible else np.nan,
        (hip[1] - s[1]) / head if visible else np.nan,
    ]


def calibrate(photo, samples):
    # A single clip-wide scale avoids retargeting to every new pose.
    values = np.asarray(samples, np.float32)
    target = np.asarray(photo, np.float32)
    if values.ndim != 2 or values.shape[1] != 3 or len(values) < 2:
        raise ValueError("insufficient_calibration")
    offsets = np.zeros(3, np.float32)
    for j, col in enumerate(values.T):
        valid = col[np.isfinite(col) & (col > 0)]
        if not np.isfinite(target[j]) or target[j] <= 0 or len(valid) < max(2, 0.4 * len(col)):
            if j == 0:
                raise ValueError("insufficient_calibration")
            continue  # No projection of an unseen hip from a cropped photo.
        offsets[j] = np.clip((target[j] / np.median(valid) - 1) * 0.85, -0.09, 0.09)
    return offsets


def smooth(t):
    t = np.clip(t, 0, 1)
    return t * t * (3 - 2 * t)


def geometry(labels, points, arms, correction):
    """Inverse sampling field for the driver. Cross the outline instead of pinning it."""
    s, hip, axis, span, _ = body_axes(points)
    y, x = np.indices(labels.shape, dtype=np.float32)
    along = ((y - s[1]) * axis[0] - (x - s[0]) * axis[1]) / span
    length = np.clip((hip[1] - s[1]) / span, 0.8, 1.85)
    phase = np.clip((y - s[1]) / (length * span), 0, 1)
    center = s[0] + phase * (hip[0] - s[0])
    side = np.abs(x - center) / span
    # Extend the sampling field a short distance beyond the silhouette. A
    # zero displacement at the person's border only stretches inner texture.
    outside = cv.distanceTransform((labels == 0).astype(np.uint8), cv.DIST_L2, 3)
    head = (labels == 3) | ((labels == 1) & (along < -0.25))
    protected = head | (arms != 0) | (along < -0.39) | (outside > 0.32 * span)
    free = cv.distanceTransform((~protected).astype(np.uint8), cv.DIST_L2, 5)
    outline = smooth((0.32 - outside / span) / 0.30)
    band = outline * smooth((1.16 - side) / 0.34)
    band *= smooth((length + 1.0 - along) / 0.78)
    neck = smooth((along - 0.015) / 0.38)
    shoulder_edge = smooth((side - 0.12) / 0.22) * smooth((along + 0.39) / 0.31)
    shoulder, waist, height = correction
    width = shoulder + (waist - shoulder) * smooth((along / length - 0.61) / 0.68)
    dx = (center - x) * (width / (1 + width)) * np.maximum(neck, shoulder_edge)
    # A bent or cropped torso makes the vertical estimate less reliable.
    dy = (s[1] - y) * (height / (1 + height)) * neck * 0.55
    # Bound the combined displacement at occlusions. Preserve original
    # pixels under the face and foreground hands, including tilted shoulders.
    dx = cv.GaussianBlur(dx * band, (0, 0), max(1.0, 0.042 * span))
    dy = cv.GaussianBlur(dy * band, (0, 0), max(1.0, 0.042 * span))
    limit = np.tanh(free * 0.50 / (np.hypot(dx, dy) + 1.0e-5))
    return dx * limit, dy * limit, protected


def align(frame, labels, points, tone, correction):
    small = fit(frame, 544)
    clean, alpha, arms, seen = shield(small, labels, points, tone)
    h, w = frame.shape[:2]
    change = cv.resize(clean.astype(np.float32) - small, (w, h), interpolation=cv.INTER_LINEAR)
    source = np.clip(frame + change, 0, 255).astype(np.uint8)
    dx, dy, keep = geometry(labels, points, arms, correction)
    yf, xf = np.indices((h, w), dtype=np.float32)
    dx = cv.resize(dx, (w, h)) * w / labels.shape[1]
    dy = cv.resize(dy, (w, h)) * h / labels.shape[0]
    # OpenCV needs float32 maps, including on older NumPy builds.
    result = cv.remap(source, (xf + dx).astype(np.float32, copy=False),
                      (yf + dy).astype(np.float32, copy=False), cv.INTER_LINEAR,
                      borderMode=cv.BORDER_REPLICATE)
    keep = cv.resize(keep.astype(np.uint8), (w, h), interpolation=cv.INTER_NEAREST) > 0
    result[keep] = frame[keep]
    return result, alpha, seen


def check_measurements(pairs, expected, offset, required):
    if len(pairs) < required:
        raise ValueError("insufficient_verification")
    pairs = np.asarray(pairs, np.float32)
    if not np.isfinite(pairs).all() or not np.isfinite(expected):
        raise ValueError("invalid_measurement")
    before, after = np.median(pairs, axis=0)
    error_in, error_out = np.median(abs(pairs - expected), axis=0)
    # Changes smaller than measurement noise cannot be treated as proof.
    # Reject an inert field, reversal or excessive overshoot on a clear mismatch.
    if abs(offset) >= 0.04 and abs(before / expected - 1) >= 0.04:
        # Require at least one fifth of the proposed change in the actual
        # median. A few pixels of detector jitter must not pass as a fix.
        progress = (after - before) * np.sign(offset)
        if progress < 0.20 * before * abs(offset) or error_out >= error_in:
            raise ValueError("shoulders_not_improved")
    return len(pairs)


def verify_driver(path, tracker, image, original, target, offset):
    # Inspect paired timestamps across the *encoded* file. Do not compare a
    # smoothed prediction to new detections or send raw points to the provider.
    n = len(original)
    samples = set(np.linspace(0, n - 1, min(n, 64)).round().astype(int))
    cap = cv.VideoCapture(path)
    pairs = []
    try:
        for i, points in enumerate(original):
            if not cap.grab():
                raise ValueError("truncated_trial")
            if i not in samples or not np.isfinite(points).all():
                continue
            ok, f = cap.retrieve()
            if not ok:
                raise ValueError("unreadable_trial")
            moved = landmarks(tracker, image(fit(f, 544)))
            if moved is not None:
                _, _, _, a, b = body_axes(points)
                _, _, _, c, d = body_axes(moved)
                pairs.append((a / b, c / d))
        if cap.grab():
            raise ValueError("extra_frame")
    finally:
        cap.release()
    return check_measurements(pairs, target, offset, max(6, int(np.ceil(0.8 * len(samples)))))


def prepare(photo, video, dst, frames, models):
    from mediapipe.tasks import python as tasks
    from mediapipe.tasks.python import vision
    import mediapipe as mp

    cv.setNumThreads(1)

    def base(name):
        return tasks.BaseOptions(model_asset_path=model(models, name))

    def image(x):
        return mp.Image(image_format=mp.ImageFormat.SRGB, data=cv.cvtColor(x, cv.COLOR_BGR2RGB))

    if (
        not 6 <= frames <= 3592
        or Path(dst).exists()
        or Path(dst).resolve() == Path(video).resolve()
    ):
        raise ValueError("invalid_conditioning_paths")
    with ExitStack() as ctx:
        tracker = ctx.enter_context(
            vision.PoseLandmarker.create_from_options(
                vision.PoseLandmarkerOptions(
                    base_options=base("pose_landmarker_lite.task"), num_poses=2
                )
            )
        )
        seg = ctx.enter_context(
            vision.ImageSegmenter.create_from_options(
                vision.ImageSegmenterOptions(
                    base_options=base("selfie_multiclass_256x256.tflite"),
                    output_category_mask=True,
                    output_confidence_masks=False,
                )
            )
        )
        if list(seg.labels) != [
            "background",
            "hair",
            "body-skin",
            "face-skin",
            "clothes",
            "others",
        ]:
            raise ValueError("different_segmentation_labels")
        with Image.open(photo) as f:
            ref = fit(np.asarray(ImageOps.exif_transpose(f).convert("RGB"))[:, :, ::-1].copy(), 544)
        anchor = landmarks(tracker, image(ref))
        if anchor is None:
            raise ValueError("unreliable_photo")
        photo_parts = parts(seg, image(ref))
        bounds = photo_bounds(photo_parts, anchor)
        region = sensor(ref, photo_parts, anchor)
        skin = region[1] if region is not None else None
        ref_sig = signature(anchor, photo_parts.shape)
        trajectory, filled, original = track(video, tracker, image, frames)
        cap = cv.VideoCapture(video)
        ctx.callback(cap.release)
        w, h = int(cap.get(cv.CAP_PROP_FRAME_WIDTH)), int(cap.get(cv.CAP_PROP_FRAME_HEIGHT))
        if (
            int(cap.get(cv.CAP_PROP_FRAME_COUNT)) != frames
            or abs(cap.get(cv.CAP_PROP_FPS) - 24) > 0.0001
        ):
            raise ValueError("invalid_timeline")
        scale = min(1, 544 / max(w, h))
        size = round(h * scale), round(w * scale)
        offsets = calibrate(ref_sig, [signature(pt, size) for pt in trajectory])
        args = [
            "ffmpeg",
            "-v",
            "error",
            "-nostdin",
            "-n",
            "-f",
            "rawvideo",
            "-pix_fmt",
            "bgr24",
            "-s",
            f"{w}x{h}",
            "-framerate",
            "24",
            "-i",
            "pipe:0",
            "-protocol_whitelist",
            "file",
            "-i",
            video,
            "-map",
            "0:v:0",
            "-map",
            "1:a:0?",
            "-c:a",
            "copy",
            "-c:v",
            "libx264",
            "-threads",
            "2",
            "-preset",
            "fast",
            "-crf",
            "10",
            "-pix_fmt",
            "yuv420p" if not (w % 2 or h % 2) else "yuv444p",
            "-movflags",
            "+faststart",
            dst,
        ]
        encoder = subprocess.Popen(args, stdin=subprocess.PIPE, stdout=subprocess.DEVNULL)
        changed = tracked = 0
        try:
            for i, pt in enumerate(trajectory):
                ok, f = cap.read()
                if not ok:
                    raise ValueError("truncated_motion")
                lab = parts(seg, image(fit(f, 544)))
                out, gate, seen = align(f, lab, pt, skin, offsets)
                tracked += int(seen)
                if np.count_nonzero(gate > 0.4) > gate.size * 0.0002:
                    changed += 1
                encoder.stdin.write(out.tobytes())
            encoder.stdin.close()
            if encoder.wait(timeout=45) != 0:
                raise ValueError("insufficient_coverage")
        finally:
            if encoder.poll() is None:
                encoder.kill()
                encoder.wait()
        pairs = verify_driver(dst, tracker, image, original, ref_sig[0], offsets[0])
    return dict(
        frames=frames,
        tracked=tracked,
        photo_bounds=bounds,
        skin_reference=skin is not None,
        verified_pairs=pairs,
        active=changed,
        interpolated_landmarks=filled,
        correction=[round(float(a), 5) for a in offsets],
    )


if __name__ == "__main__":
    photo, video, dst, frames, model_dir = sys.argv[1:]
    print(json.dumps(prepare(photo, video, dst, int(frames), model_dir)))
