"""Stream the visible fabric detail of node 30 through the final 60 fps node.

Work in photo coordinates, never copy a previous *edited* frame. Both masks,
photometric checks and motion are derived from unedited images. The motion
video and its softened guide supply no texture.
"""
from pathlib import Path
import sys

import cv2 as cv
import numpy as np


def _warp(values, coords):
    return cv.remap(values, coords, None, cv.INTER_LINEAR, borderMode=cv.BORDER_CONSTANT)


def _weight(classes):
    bg, hair, skin, face, clothes, other = classes
    # No auxiliary class, silhouette filling or dilation across a hand.
    unsafe = np.maximum.reduce((bg, hair, skin, face, other))
    return np.clip((clothes - .60) * 4, 0, 1) * np.clip((.23 - unsafe) * 6, 0, 1)


def _masker(model, mp):
    def segment(rgb):
        result = model.segment(mp.Image(image_format=mp.ImageFormat.SRGB, data=rgb))
        return _weight([part.numpy_view().reshape(rgb.shape[:2]) for part in result.confidence_masks])
    return segment


def _outline(part):
    center, size, angle = cv.minAreaRect(cv.findNonZero(part.astype(np.uint8)))
    if abs(angle) > 45:
        angle -= np.copysign(90., angle)
        size = size[::-1]
    return np.float32(center), np.float32(size) + 1, np.deg2rad(angle)


def _turned(part, source, grid):
    # Work in the garment's own axes. Accept a rotation only if it
    # explains the observed silhouette better than the unrotated fit.
    c, size, theta = _outline(part)
    r, ref_size, phi = _outline(source)
    if abs(phi-theta) > .75 or np.any(np.abs(ref_size/size-1) > .35):
        return None
    def axes(angle):
        x, y = np.cos(angle), np.sin(angle)
        return np.float32([[x, -y], [y, x]])
    ratio = np.where(abs(ref_size-size) < 1.5, 1., ref_size/size)
    affine = (axes(phi) * ratio) @ axes(theta).T
    candidate = cv.transform(grid-c, affine) + r
    mapped = cv.remap(source, candidate, None, cv.INTER_NEAREST)
    area = source.sum() / abs(np.linalg.det(affine))
    overlap = 2*np.count_nonzero(part & (mapped > 0)) / (part.sum()+area)
    return candidate, overlap


def _bends(part, source, grid):
    # Follow local offsets of opposing edges. Neither edge can determine
    # a stretch alone. Reject interrupted outlines and large distortions.
    def fit(a, b, coord):
        def edges(m):
            return m.argmax(1), m.shape[1]-m[:, ::-1].argmax(1)
        left, right = edges(a)
        x, y = edges(b)
        span, original = right-left, y-x
        valid = (span > a.shape[1]*.50) & (original > b.shape[1]*.50)
        if valid.mean() < .74:
            return None
        ratio = original / np.maximum(span, 1)
        good = valid & (np.abs(ratio - np.median(ratio[valid])) < .08)
        if good.mean() < .74:
            return None
        def smooth(arr):
            m = np.interp(np.arange(len(a)), np.flatnonzero(good), arr[good])
            return cv.GaussianBlur(m.astype(np.float32), (1,9), 1.75).reshape(-1,1)
        scale = smooth(ratio)
        return (coord - smooth((left+right-1)*.5)) * scale + smooth((x+y-1)*.5)
    x = fit(part, source, grid[:, :, 0])
    y = fit(part.T, source.T, grid[:, :, 1].T)
    if x is not None and y is not None:
        return np.dstack((x, y.T))


class Surface:
    def __init__(self, small, mask):
        # Give plain fabrics a trackable outline, retaining the image's
        # interior features. At the boundary, prefer losing a few pixels
        # over stamping skin or the background onto the clothing.
        gray = cv.cvtColor(small, cv.COLOR_RGB2GRAY)
        silhouette = (mask > .5).astype(np.uint8)
        _, self.parts, self.bounds, _ = cv.connectedComponentsWithStats(silhouette)
        contours, _ = cv.findContours(silhouette, cv.RETR_EXTERNAL, cv.CHAIN_APPROX_SIMPLE)
        cv.drawContours(silhouette, contours, -1, 1, cv.FILLED)
        distance = cv.distanceTransform(silhouette, cv.DIST_L2, 3)
        shape = np.minimum(95 * silhouette + distance*2., 245).astype(np.uint8)
        self.track = cv.addWeighted(cv.GaussianBlur(gray, (0, 0), 3), .24, shape, .76, 0.)
        self.inside = cv.erode(mask, np.ones((3, 3), np.uint8))
        # Normalized low pass. No halo from bright skin beside a dark fabric.
        mask3 = mask[:, :, None]
        def low(data):
            return cv.GaussianBlur(data, (0, 0), max(1.5, min(mask.shape) / 80))
        self.base = low(small * mask3) / np.maximum(.001, low(mask))[:, :, None]


class FabricLock:
    def __init__(self, photo, segment):
        self.height, self.width = photo.shape[:2]
        scale = min(1., 448 / max(self.height, self.width))
        w, h = max(1, round(self.width*scale)), max(1, round(self.height*scale))
        self.small = w, h
        self.scale = np.float32([self.width/w, self.height/h])
        self.segment = segment
        self.photo = photo
        self.grid = np.dstack(np.meshgrid(np.arange(w), np.arange(h))).astype(np.float32)
        self.ref = self._surface(photo)
        self.flow = cv.DISOpticalFlow_create(cv.DISOPTICAL_FLOW_PRESET_FAST)
        self.flow.setUseMeanNormalization(False)
        self.prev = None

    def _surface(self, frame):
        rgb = cv.resize(frame, self.small, interpolation=cv.INTER_AREA)
        return Surface(rgb, self.segment(rgb))

    def _panels(self, target, delta, ok):
        # Match each detected island to a single photo garment. Only refine
        # to an outline transform for nearly congruent, fully visible pieces.
        ref = self.ref
        mapped = cv.remap(ref.parts, self.grid + delta, None, cv.INTER_NEAREST)
        keep = np.zeros_like(mapped)
        anchored = np.zeros_like(ok)
        for i, (x,y,w,h,count) in enumerate(target.bounds[1:], 1):
            if count < 24:
                continue
            box = np.s_[y:y+h, x:x+w]
            part = target.parts[box] == i
            votes = np.bincount(mapped[box][part])
            if len(votes) == 1:
                continue
            j = 1 + votes[1:].argmax()
            if votes[j] < .45*count:
                continue
            rx,ry,rw,rh,_ = ref.bounds[j]
            # The outline's translation is more reliable than local flow on
            # smooth or repeating weave. Partial views retain nonrigid flow.
            # A hem at the image boundary has no closed contour. A free
            # displacement estimate may run out of the image there. Use the
            # shared visible extent as an anchor only on the same crop edge.
            W, H = self.small
            edge = ((x == rx == 0 or x+w == rx+rw == W) or
                    (y == ry == 0 or y+h == ry+rh == H))
            if min(w,h,rw,rh) >= 12 and .66*rw < w < 1.51*rw and .66*rh < h < 1.51*rh:
                source = (ref.parts[ry:ry+rh,rx:rx+rw] == j).astype(np.uint8)
                local = self.grid[box] - np.float32([x,y])
                shape = cv.resize(source, (w,h), interpolation=cv.INTER_NEAREST)
                visible = np.count_nonzero(part & (shape > 0))
                overlap = 2 * visible / (count+shape.sum())
                if min(rw,rh) >= 24 and (w,h) == (rw,rh) and visible >= .62*shape.sum():
                    overlap = max(overlap, visible/count)
                match = (local+.5)*np.float32([rw/w,rh/h])-.5
                if not edge and overlap < .995:
                    rotated = _turned(part, source, local)
                    if rotated and rotated[1] > max(.91, overlap+.003):
                        match, overlap = rotated
                    else:
                        bends = _bends(part, shape, local)
                        if bends is not None:
                            fitted = cv.remap(shape, bends, None, cv.INTER_NEAREST)
                            score = 2*np.count_nonzero(part & (fitted > 0)) / (count+fitted.sum())
                            if score > overlap:
                                match = (bends+.5)*np.float32([rw/w,rh/h])-.5
                                overlap = score
                blend = np.clip((overlap-.89)/.10, 0., 1.)
                if edge:
                    blend = max(blend, np.clip((overlap-.70)/.18, 0., 1.))
                if blend:
                    offset = match + np.float32([rx,ry]) - self.grid[box]
                    anchored[box][part] = blend
                    delta[box][part] += (offset[part] - delta[box][part]) * blend
                    ok[box][part] += (1.-ok[box][part]) * blend
            keep[box][part] = j
        return keep, anchored

    def _match(self, target):
        # Independently register each output to the same photo. An occlusion
        # should not accumulate tracking error or permanently remove a region.
        ref = self.ref
        to_photo = cv.GaussianBlur(self.flow.calc(target.track, ref.track, None), (0,0), 3)
        back = cv.GaussianBlur(self.flow.calc(ref.track, target.track, None), (0,0), 3)
        coords = self.grid + to_photo
        error = to_photo + _warp(back, coords)
        ok = np.clip(1.25 - cv.magnitude(*cv.split(error)) / 4, 0, 1)
        keep, anchored = self._panels(target, to_photo, ok)
        # Carry a coordinate only when fresh registration agrees. The old
        # mask can never reactivate an occluded pixel in the new frame.
        if self.prev is not None:
            previous, delta, confidence = self.prev
            step = cv.GaussianBlur(self.flow.calc(target.track, previous, None), (0, 0), 3)
            last = self.grid + step
            prior = step + _warp(delta, last)
            residual = cv.magnitude(*cv.split(prior - to_photo))
            carried = _warp(confidence, last)
            use = .86 * carried * np.clip(1.25 - residual/8, 0, 1) * (1.-anchored)
            # Slow the onset of weak matches, never delay hiding an occluder.
            ok = np.minimum(ok, carried + .25 + .75*anchored)
            to_photo += use[:, :, None] * (prior - to_photo)
        coords = self.grid + to_photo
        # Reject folds, reversals or stretching far outside the reference.
        dx = cv.Sobel(coords, cv.CV_32F, 1, 0, scale=1/8)
        dy = cv.Sobel(coords, cv.CV_32F, 0, 1, scale=1/8)
        area = dx[:, :, 0]*dy[:, :, 1] - dx[:, :, 1]*dy[:, :, 0]
        ok *= np.clip((area-.35)*3, 0, 1) * np.clip(2.6-area, 0, 1)
        labels = cv.remap(ref.parts, coords, None, cv.INTER_NEAREST)
        ok *= (keep > 0) & (keep == labels)
        ok *= target.inside * _warp(ref.inside, coords)
        base = _warp(ref.base, coords)
        mismatch = np.max(np.abs(base-target.base), axis=2)
        ok *= np.clip((58-mismatch)/30, 0, 1)
        self.prev = target.track, to_photo, ok
        return to_photo, ok, base

    def apply(self, rgb):
        if rgb.shape != self.photo.shape or rgb.dtype != np.uint8:
            raise ValueError('Ukuran frame kain tidak sesuai.')
        current = self._surface(rgb)
        if not self.ref.inside.any() or not current.inside.any() or min(self.small) < 32:
            self.prev = None
            return rgb
        delta, confidence, base = self._match(current)
        x, y, w, h = cv.boundingRect((confidence > .01).astype(np.uint8))
        if not w:
            return rgb
        # Upsample displacements (not absolute positions) with pixel-centre
        # alignment. Touch only the enclosing rectangle of visible clothing.
        sx, sy = self.scale
        x0, y0 = max(0, int((x-1)*sx)), max(0, int((y-1)*sy))
        x1, y1 = min(self.width, int((x+w+1)*sx)), min(self.height, int((y+h+1)*sy))
        gx = np.arange(x0, x1, dtype=np.float32)
        gy = np.arange(y0, y1, dtype=np.float32)
        small = np.dstack(np.meshgrid((gx+.5)/sx-.5, (gy+.5)/sy-.5))
        coords = _warp(delta * self.scale, small)
        coords[:, :, 0] += gx
        coords[:, :, 1] += gy[:, None]
        # Bicubic sampling protects the weave from repeated subpixel blur.
        sample = cv.remap(self.photo, coords, None, cv.INTER_CUBIC, borderMode=cv.BORDER_REPLICATE)
        patch = rgb[y0:y1, x0:x1]
        # Keep moving shading and folds, replace local colour and luminance
        # detail with the aligned original. Only allow a small diffuse bias.
        source = _warp(base, small)
        light = _warp(current.base, small)
        change = cv.subtract(sample, patch, dtype=cv.CV_32F)
        shift = source - light
        change -= shift - np.clip(.50*shift, -7, 7)
        # The full-size check also stops narrow unsegmented occluders.
        red, green, blue = cv.split(cv.absdiff(sample, patch))
        gap = cv.max(cv.max(red, green), blue).astype(np.float32)
        strength = .96 * _warp(confidence, small) * np.clip((54-gap)/23, 0, 1)
        correction = np.clip(change, -30, 30) * strength[:, :, None]
        result = rgb.copy()
        result[y0:y1, x0:x1] = cv.add(patch, correction, dtype=cv.CV_8U)
        return result


def frames(stream, photo, width, height, *, root=Path(__file__).resolve().parent):
    """One model and one bounded state per export, including the dual RIFE path."""
    vendor = str(root / 'guide_packages')
    if vendor not in sys.path:
        sys.path.append(vendor)
    import mediapipe as mp
    from mediapipe.tasks.python import vision
    from PIL import Image, ImageOps

    with Image.open(photo) as image:
        rgb = np.asarray(ImageOps.exif_transpose(image).convert('RGB'))
    reference = cv.resize(rgb, (width, height), interpolation=cv.INTER_LANCZOS4)
    del rgb
    threads = cv.getNumThreads()
    total = changed = 0
    try:
        cv.setNumThreads(min(threads, 2))
        with vision.ImageSegmenter.create_from_model_path(str(root / 'selfie_multiclass_256x256.tflite')) as model:
            if list(model.labels) != ['background', 'hair', 'body-skin', 'face-skin', 'clothes', 'others']:
                raise ValueError('Label pendeteksi kain tidak sesuai.')
            lock = FabricLock(reference, _masker(model, mp))
            for raw in stream:
                image = np.frombuffer(raw, np.uint8).reshape(height, width, 3)
                output = lock.apply(image)
                total += 1
                if output is not image and not np.array_equal(image, output):
                    changed += 1
                    yield output.tobytes()
                else:
                    yield raw
        print('VANTA_FABRIC_FRAMES', total, changed, flush=True)
    finally:
        cv.setNumThreads(threads)
