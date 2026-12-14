"""Prepare the RGB driver for an isolated RunningHub E60 Canvas trial.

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
    return repair_track(positions)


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
    # Process only the contribution of the actor on the driving branch.
    res = sensor(small, labels, p)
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
                    wrist_region, tuple(p[j + phase, :2].round().astype(int)), round(0.26 * span), 1, -1
                )
        wrist_blend = cv.GaussianBlur(wrist_region.astype(np.float32), (0, 0), max(1.0, span * 0.039))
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


def signature(data, points):
    _, _, (_, y, w, h), span, *_ = data
    s, hip, axis, span, head = body_axes(points)
    return np.array([span / head, w / head, (y + 0.5 * h - s[1]) / head], np.float32)


def calibrate(photo, samples):
    # Use a single robust adjustment for the whole clip. Do not change it
    # at a window boundary or fit proportions to an individual raised arm.
    values = np.asarray(samples)
    if len(values) < 2 or not np.isfinite(values).all() or np.min(values) <= 0:
        raise ValueError("insufficient_calibration")
    reference = np.median(values, axis=0)
    return np.clip((photo / reference - 1) * 0.72, -0.09, 0.09)


def align(frame, labels, points, tone, correction):
    small = fit(frame, 544)
    clean, alpha, arms, seen = shield(small, labels, points, tone)
    # Keep undisturbed pixels at native resolution. Remap only the guide,
    # never rendered frames. There is no pose image or new conditioning node.
    h, w = frame.shape[:2]
    change = cv.resize(clean.astype(np.float32) - small, (w, h), interpolation=cv.INTER_LINEAR)
    source = np.clip(frame + change, 0, 255).astype(np.uint8)
    s, hip, axis, span, head = body_axes(points)
    y, x = np.indices(labels.shape, dtype=np.float32)
    r = (y - s[1]) / span
    center = s[0] + np.clip(r / 1.25, 0, 1) * (hip[0] - s[0])
    distance = (x - center) / span

    def falloff(value):
        t = np.clip(value, 0, 1)
        return t * t * (3 - 2 * t)

    blend = falloff((2.24 - r) / 0.65) * falloff((0.87 - np.abs(distance)) / 0.27)
    # Permit a small horizontal offset at the shoulder line itself. Keep
    # neck, vertical motion and the whole face clear.
    sides = falloff((np.abs(distance) - 0.21) / 0.18)
    ramp = falloff((r - 0.04) / 0.44)
    lateral = np.maximum(ramp, sides * falloff((r + 0.25) / 0.28))
    # Make changes decay continuously to zero before any occluding edge.
    # A binary cut at a hand boundary leaves visible doubled fingertips.
    keep = (
        (labels == 3)
        | (labels == 0)
        | (labels == 1)
        | (arms > 0)
        | (r < -0.25)
        | ((r < 0.03) & (sides == 0))
    )
    dist = cv.distanceTransform((~keep).astype(np.uint8), cv.DIST_L2, 5)
    blend *= falloff(dist / (0.22 * span))
    shoulder, waist, height = correction
    dx = -(x - center) * blend * lateral * (shoulder + (waist - shoulder) * falloff((r - 0.4) / 0.78))
    dy = -(y - s[1]) * blend * ramp * height
    # Smaller corrections near borders and moving hands.
    for a in (dx, dy):
        a[:] = cv.GaussianBlur(a, (0, 0), max(1.0, span * 0.074))
        a *= np.tanh(dist * 0.32 / (np.abs(a) + 1.0e-5))
    yf, xf = np.indices((h, w), dtype=np.float32)
    dx = cv.resize(dx, (w, h)) * w / labels.shape[1]
    dy = cv.resize(dy, (w, h)) * h / labels.shape[0]
    result = cv.remap(source, xf + dx, yf + dy, cv.INTER_LINEAR, borderMode=cv.BORDER_REPLICATE)
    keep = cv.resize(keep.astype(np.uint8), (w, h), interpolation=cv.INTER_NEAREST) > 0
    result[keep] = frame[keep]
    return result, alpha, seen


def prepare(photo, video, dst, frames, models):
    from mediapipe.tasks import python as tasks
    from mediapipe.tasks.python import vision
    import mediapipe as mp

    cv.setNumThreads(1)

    def base(name):
        return tasks.BaseOptions(model_asset_path=model(models, name))

    def image(x):
        return mp.Image(image_format=mp.ImageFormat.SRGB, data=cv.cvtColor(x, cv.COLOR_BGR2RGB))

    if not 6 <= frames <= 3592 or Path(dst).exists() or Path(dst).resolve() == Path(video).resolve():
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
        if list(seg.labels) != ["background", "hair", "body-skin", "face-skin", "clothes", "others"]:
            raise ValueError("different_segmentation_labels")
        with Image.open(photo) as f:
            ref = fit(np.asarray(ImageOps.exif_transpose(f).convert("RGB"))[:, :, ::-1].copy(), 544)
        anchor = landmarks(tracker, image(ref))
        if anchor is None:
            raise ValueError("unreliable_photo")
        region = sensor(ref, parts(seg, image(ref)), anchor)
        if region is None:
            raise ValueError("photo_waist_not_visible")
        ref_sig = signature(region, anchor)
        trajectory, filled = track(video, tracker, image, frames)
        cap = cv.VideoCapture(video)
        ctx.callback(cap.release)
        w, h = int(cap.get(cv.CAP_PROP_FRAME_WIDTH)), int(cap.get(cv.CAP_PROP_FRAME_HEIGHT))
        if (
            int(cap.get(cv.CAP_PROP_FRAME_COUNT)) != frames
            or abs(cap.get(cv.CAP_PROP_FPS) - 24) > 0.0001
        ):
            raise ValueError("invalid_timeline")
        # Bound memory even on long clips. Compute scale from evenly
        # distributed views and re-use their masks in the streaming pass.
        calibration = set(np.linspace(0, frames - 1, min(17, frames)).round().astype(int))
        samples = []
        cache = {}
        for i, pt in enumerate(trajectory):
            if not cap.grab():
                raise ValueError("truncated_calibration")
            if i in calibration:
                ok, f = cap.retrieve()
                if not ok:
                    raise ValueError("truncated_sample")
                small = fit(f, 544)
                cache[i] = parts(seg, image(small))
                data = sensor(small, cache[i], pt)
                if data is not None:
                    samples.append(signature(data, pt))
        if len(samples) < 0.6 * len(calibration):
            raise ValueError("unreliable_calibration")
        offsets = calibrate(ref_sig, samples)
        cap.release()
        cap = cv.VideoCapture(video)
        ctx.callback(cap.release)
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
                lab = cache.pop(i) if i in cache else parts(seg, image(fit(f, 544)))
                out, gate, seen = align(f, lab, pt, region[1], offsets)
                tracked += int(seen)
                if np.count_nonzero(gate > 0.4) > gate.size * 0.0002:
                    changed += 1
                encoder.stdin.write(out.tobytes())
            encoder.stdin.close()
            if encoder.wait(timeout=45) != 0 or tracked < 0.85 * frames:
                raise ValueError("insufficient_coverage")
        finally:
            if encoder.poll() is None:
                encoder.kill()
                encoder.wait()
    return dict(
        frames=frames,
        tracked=tracked,
        active=changed,
        interpolated_landmarks=filled,
        correction=[round(float(a), 5) for a in offsets],
    )


if __name__ == "__main__":
    photo, video, dst, frames, model_dir = sys.argv[1:]
    print(json.dumps(prepare(photo, video, dst, int(frames), model_dir)))
