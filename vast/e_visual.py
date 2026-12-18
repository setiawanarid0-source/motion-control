"""E input conditioning and opt-in colour recovery for E Single at export."""


def photo_detail(rgb):
    """Gently boost existing middle-frequency luminance only, at the H3 input size."""
    import numpy as np
    from scipy.ndimage import gaussian_filter, maximum_filter, minimum_filter

    # Ignore uniform areas, pixel-scale noise, hard contours and clipped colors.
    # Local extrema and the per-channel cap prevent overshoot on the photo.
    y = rgb[..., 0]*.299 + rgb[..., 1]*.587 + rgb[..., 2]*.114
    low = gaussian_filter(y, .95, mode='mirror')
    band = low - gaussian_filter(low, 2., mode='mirror')
    span = maximum_filter(low, 7) - minimum_filter(low, 7)
    weight = np.clip((span - .6)/2., 0, 1) * np.clip((30. - span)/18., 0, 1)
    d = np.clip(.48 * band * weight, -2., 2.)
    d = np.clip(d, minimum_filter(y, 5) - y, maximum_filter(y, 5) - y)
    d = np.clip(d, -rgb.min(axis=-1), 255. - rgb.max(axis=-1))
    return rgb + d[..., None]


class VantaEPhoto:
    RETURN_TYPES = ('IMAGE',)
    FUNCTION = 'prepare'
    CATEGORY = 'Vanta'

    @classmethod
    def INPUT_TYPES(cls):
        return {'required': {'image': ('IMAGE',)}}

    def prepare(self, image):
        import torch
        if image.ndim != 4 or image.shape[0] != 1 or image.shape[3] != 3:
            return (image,)
        # The ordinary grid is about 2 MP. Process large references in stripes
        # with enough halo for both Gaussian passes and the local extrema.
        out = torch.empty_like(image)
        for top in range(0, image.shape[1], 384):
            end = min(top + 384, image.shape[1])
            first, last = max(0, top-16), min(image.shape[1], end+16)
            rgb = image[0, first:last].detach().cpu().float().numpy() * 255.
            tuned = photo_detail(rgb)[top-first:end-first]
            out[0, top:end].copy_(torch.from_numpy(tuned / 255.))
        return (out,)


def prepare_motion_frame(rgb):
    """Suppress only confident cool markings on the motion copy, never on the output.
    The test is local to one RGB frame so repeated context receives identical data.
    Ambiguous, cropped and covered subjects can pass through unchanged.
    """
    import numpy as np
    from PIL import Image
    H, W = rgb.shape[:2]
    if min(H, W) < 64 or rgb.ndim != 3 or rgb.shape[2] != 3 or rgb.dtype != np.uint8:
        return rgb
    scale = min(1., 352 / max(W, H))
    h, w = round(H * scale), round(W * scale)
    if min(h, w) < 64:
        return rgb
    # Only estimate the support at reduced resolution. No resizing of the guide itself.
    sample = Image.fromarray(rgb).resize((w, h), Image.Resampling.BOX)
    small = np.asarray(sample, dtype=np.float32)
    red, green, blue = small.transpose(2, 0, 1)
    lum = .299*red + .587*green + .114*blue
    warm = ((lum > 35) & (red-green > .092*lum) & (red-green < .55*lum)
            & (green-blue > -.03*lum) & (red-blue > .13*lum))
    if warm.sum() < .06*h*w:
        return rgb
    # Keep the fine outline when it is clear. A second pass separates
    # regions connected by a narrow color bridge (e.g. a crossing arm).
    result = _localized_mark(rgb, small, warm, lum, 3)
    kernel = 2 * round(.02 * min(w, h)) + 1
    if result is rgb and kernel > 3:
        return _localized_mark(rgb, small, warm, lum, kernel)
    return result


def _localized_mark(rgb, small, warm, lum, kernel):
    import numpy as np
    from PIL import Image
    from scipy import ndimage as nd
    h, w = warm.shape
    H, W = rgb.shape[:2]
    opened = nd.maximum_filter(nd.minimum_filter(warm, kernel), kernel)
    blobs, _ = nd.label(opened)
    counts = np.bincount(blobs.ravel())
    regions = [(counts[k], x.start, y.start, x.stop-x.start, y.stop-y.start, k)
               for k, (y, x) in enumerate(nd.find_objects(blobs), 1)
               if counts[k] > .009*h*w]
    # Require one dominant upper region with a separate, broad lower patch.
    # Reject additional subjects and long thin arm-like regions.
    upper = [item for item in regions if item[0] > .023*h*w and item[2] < h/2
             and min(item[3:5]) > .13*min(w,h)]
    if not upper:
        return rgb
    size, ux, top, uw, uh, key = min(upper, key=lambda part: part[2])
    if any(k != key and abs(y-top) < min(uh, bh)*.35 and n > .45*size and x > 0 and x+bw < w
           for n, x, y, bw, bh, k in regions):
        return rgb
    lower = [(n, x, y, bw, bh, k) for n, x, y, bw, bh, k in regions
             if y > top + max(.31*h, 1.2*np.sqrt(size)) and x > 0 and x+bw < w
             and .67*bh < bw < 2.25*bh and min(bw, bh) > .095*min(h,w)
             and abs(x+bw/2-ux-uw/2) < .85*uw and n > .44*bw*bh]
    if len(lower) != 1:
        return rgb
    n, x, y, bw, bh, k = lower[0]
    pad = round(bw*.65)
    x0, x1 = max(0, x-pad), min(w, x+bw+pad)
    y0, y1 = y, min(h, y+bh+round(.12*bh))
    area = np.s_[y0:y1, x0:x1]
    clean = blobs[area] == k
    tone = np.median(small[area][clean], axis=0)
    mid = float(.299*tone[0] + .587*tone[1] + .114*tone[2])
    if mid < 38 or tone[0]-tone[1] < .12*mid:
        return rgb

    # Require dark, cool, locally textured clusters with broad skin contact.
    # Protect neutral shadows, pink fingers and continuous dark fabrics.
    r, g, b = small[area].transpose(2, 0, 1)
    l = lum[area]
    warmth = min(.14, .62*(tone[0]-tone[1])/mid)
    candidate = ((r-g < warmth*l) & (g >= .97*b) & (g-b > .026*mid)
                 & (l < .8*mid) & (l > .31*mid) & (r > .87*g))
    candidate[:round(.18*bh)] = False
    candidate = nd.binary_opening(nd.binary_closing(candidate), np.ones((2,2), np.uint8))
    ids, count = nd.label(candidate)
    if not count:
        return rgb
    contact = nd.binary_dilation(clean, iterations=max(2,round(.07*bw)))
    weights = np.bincount(ids.ravel(), minlength=count+1)
    votes = np.bincount(ids[contact], minlength=count+1)
    hits = np.flatnonzero((weights > max(9, .015*n)) & (weights < .5*n)
                          & (votes > .11*weights) & (np.arange(count+1) > 0))
    if not len(hits):
        return rgb
    hits = hits[np.argsort(weights[hits])[::-1]]
    if len(hits) > 1 and weights[hits[1]] > weights[hits[0]]*.5:
        return rgb
    ink = ids == hits[0]
    yy, xx = np.nonzero(ink)
    if (np.ptp(yy) < .11*bh or np.ptp(xx) < .085*bw or yy.mean() < (.47 if kernel == 3 else .27)*bh
            or np.ptp(xx) > .62*bw or np.ptp(yy) > .73*bh):
        return rgb
    spread = float(l[ink].std()) / mid
    if spread < .027:
        return rgb

    # Soften toward the surrounding tone with the patch's own edge shading.
    # Recheck each native pixel so the small mask cannot paint over a crossing hand.
    soft = nd.gaussian_filter(ink.astype(np.float32), max(.8, .035*bw))
    alpha = np.clip(soft*1.65, 0, 1) * min(.78, (spread-.027)*28)
    depth = nd.distance_transform_edt(ink | clean)
    level = .63 + .28*np.clip(depth / (.22*bw), 0, 1)
    level = nd.gaussian_filter(level.astype(np.float32), max(.8, .04*bw))
    x0, x1, y0, y1 = round(x0*W/w), round(x1*W/w), round(y0*H/h), round(y1*H/h)
    def expand(a):
        return np.asarray(Image.fromarray(a.astype(np.float32)).resize(
            (x1-x0,y1-y0), Image.Resampling.BILINEAR))
    src = rgb[y0:y1,x0:x1].astype(np.float32)
    r,g,b = src.transpose(2,0,1)
    l = .299*r + .587*g + .114*b
    weight = expand(alpha).copy()
    weight *= np.clip((l/mid-.24)/.12, 0, 1) * np.clip((.89-l/mid)/.16, 0, 1)
    weight *= np.clip((warmth+.04-(r-g)/np.maximum(l,1))/.065, 0, 1)
    weight *= np.clip((g-b)/(.04*mid), 0, 1)
    if not np.any(weight > .025):
        return rgb
    result = rgb.copy()
    dst = src + weight[...,None]*(expand(level)[...,None]*tone - src)
    result[y0:y1,x0:x1] = np.clip(np.rint(dst),0,255).astype(np.uint8)
    return result


def guide_corrections(frames, offset, single_segment=False):
    """Use only immediate neighbors. Repeated context must be identical in
    both reads, even if one of those reads stops inside the overlap.
    """
    import numpy as np
    def detect(frame):
        rgb = np.rint(frame * 255.).clip(0, 255).astype(np.uint8)
        tuned = prepare_motion_frame(rgb)
        if tuned is rgb:
            return None
        mask = np.any(tuned != rgb, axis=2)
        return (mask, tuned[mask].astype(np.float32) / 255.) if mask.any() else None

    # Original E takes 124 frames and carries 5 into the next window.
    stride, context = 124 - 5, 5
    left = False
    current = detect(frames[0]) if len(frames) else None
    for i in range(len(frames)):
        right = detect(frames[i+1]) if i+1 < len(frames) else None
        if current is not None:
            index = offset + i
            # Only overlapping E windows need identical boundary treatment.
            overlap = not single_segment and index >= stride
            prev = left and not (overlap and index % stride == 0)
            after = right is not None and not (overlap and index % stride == context-1)
            # Discard isolated detections. Fade at the ends of a run.
            if prev or after:
                mask, tuned = current
                yield i, mask, tuned if prev and after else (frames[i][mask] + tuned)*.5
        left, current = current is not None, right


def protect_guide(images, offset, single_segment=False):
    """Only update affected pixels of the fresh CPU buffer owned by VHS."""
    import torch
    if (images.device.type != 'cpu' or images.ndim != 4 or images.shape[-1] != 3
            or images.dtype != torch.float32):
        return images
    frames = images.detach().numpy()
    if frames.flags.writeable:
        for i, mask, tuned in guide_corrections(frames, offset, single_segment):
            frames[i][mask] = tuned
    return images


class VantaEGuide:
    """Run the original VHS loader synchronously when lookahead is disabled."""
    RETURN_TYPES = ('IMAGE',)
    FUNCTION = 'read'
    CATEGORY = 'Vanta'

    @classmethod
    def INPUT_TYPES(cls):
        from nodes import NODE_CLASS_MAPPINGS as catalog
        native = catalog['VHS_LoadVideo'].INPUT_TYPES()
        return {'required': dict(native['required'], format=native['optional']['format']),
                'optional': {'single_segment': ('BOOLEAN', {'default': False})}}

    def read(self, single_segment=False, **args):
        from nodes import NODE_CLASS_MAPPINGS as catalog
        images = catalog['VHS_LoadVideo']().load_video(**args)[0]
        if single_segment and (args['skip_first_frames'] != 0 or len(images) != args['frame_load_cap']):
            raise ValueError('Jumlah frame panduan E Satu Segmen tidak sesuai video.')
        return (protect_guide(images, args['skip_first_frames'], single_segment),)


def _strap_pair(rgb):
    """Require two slender dark shoulder bands ending in the same dark garment."""
    import cv2 as cv
    import numpy as np

    h, w = rgb.shape[:2]
    if min(h, w) < 480 or max(h, w) > 3 * min(h, w):
        return
    scale = 640 / min(h, w)
    small = cv.resize(rgb, (round(w * scale), round(h * scale)), interpolation=cv.INTER_AREA)
    a = cv.cvtColor(small, cv.COLOR_RGB2GRAY)
    h, w = a.shape
    side = np.minimum(np.roll(a, 9, 1), np.roll(a, -9, 1))
    mask = (a < 56) & (cv.erode(cv.subtract(side, a), np.ones((3, 1), np.uint8)) > 52)
    mask[:, :14] = mask[:, -14:] = False
    mask[: h // 5] = mask[4 * h // 5 :] = False
    blob = cv.dilate(mask.astype(np.uint8), cv.getStructuringElement(cv.MORPH_ELLIPSE, (11, 19)))
    _, labels, stats, _ = cv.connectedComponentsWithStats(blob)
    bands = []
    for i in np.flatnonzero((stats[:, 3] > 95) & (stats[:, 3] < 330)):
        if not i:
            continue
        x, y, b, height, _ = stats[i]
        ys, xs = np.where((labels[y : y + height, x : x + b] == i) & mask[y : y + height, x : x + b])
        ys, xs = ys + y, xs + x
        if len(xs) < 140 or np.ptp(ys) < 82:
            continue
        k, t = np.polyfit(ys, xs, 1)
        if abs(k) > 0.7 or np.std(xs - k * ys - t) > 4 or len(np.unique(ys)) < 0.76 * np.ptp(ys):
            continue
        start, end = int(ys.min()), int(ys.max())
        p = round(k * end + t)
        if not 22 < p < w - 22 or np.mean(a[end + 8 : end + 34, p - 19 : p + 19] < 62) < 0.5:
            continue
        color = np.median(small[ys, xs], axis=0)
        width = len(xs) / len(np.unique(ys))
        if 2.4 <= width <= 8 and np.ptp(color) < 24:
            bands.append((p, start, end, width, color))
    if len(bands) != 2:
        return
    left, right = sorted(bands, key=lambda b: b[0])
    edge = max(left[2], right[2])
    if (
        not 145 < right[0] - left[0] < 500
        or abs(left[1] - right[1]) > 42
        or abs(left[2] - right[2]) > 85
        or np.mean(a[edge + 10 : edge + 38, left[0] : right[0]] < 62) < 0.75
    ):
        return
    return np.array([b[:4] for b in (left, right)]) * (1080 / 640), np.stack([left[4], right[4]])


def _stitches(a):
    import cv2 as cv
    import numpy as np

    # Isolated pits, with brighter fabric above, below and to either side.
    # An arm contour or a lone solid edge does not qualify.
    kern = np.zeros((9, 9), np.uint8)
    kern[[0, -1], 4] = kern[4, [0, -1]] = 1
    side = cv.erode(cv.GaussianBlur(a, (3, 3), 0.65), kern)
    hits = ((cv.subtract(side, a) > 11) & (a > 14) & (cv.blur(a, (7, 7)) > 62)).astype(np.uint8)
    _, _, stats, points = cv.connectedComponentsWithStats(hits)
    small = (stats[:, 2] <= 6) & (stats[:, 3] <= 6)
    points = points[small]
    if not 6 <= len(points) <= 900:
        return
    x, y = points.round().astype(int).T
    bins = np.zeros(((len(a) + 2) // 3, (a.shape[1] + 2) // 3), np.uint8)
    bins[y // 3, x // 3] = 1
    dense = cv.dilate(bins, cv.getStructuringElement(cv.MORPH_ELLIPSE, (7, 11)))
    _, label, stats, _ = cv.connectedComponentsWithStats(dense)
    group = label[y // 3, x // 3]
    for i in np.flatnonzero((stats[:, 3] >= 18) & (stats[:, 3] < 180)):
        if not i:
            continue
        line = points[group == i]
        if len(line) < 4 or len(line) > 130:
            continue
        line = line[np.argsort(line[:, 1])]
        x, y = line.T
        gap = np.ptp(y)
        if gap < 24 or not 0.055 * gap <= len(line) <= 0.55 * gap:
            continue
        # Take midpoints when two parallel rows are visible.
        first, second = np.where(
            (np.abs(y[:, None] - y) < 6) & ((x[:, None] - x) > 6) & ((x[:, None] - x) < 15)
        )
        pairs = (line[first] + line[second]) * 0.5
        paired = len(pairs) >= 4 and np.ptp(pairs[:, 1]) > 0.24 * gap
        z = pairs if paired else line
        x, y = z.T
        # Remove short tangents from hair and other nearby edges.
        vx, vy, x0, y0 = cv.fitLine(z.astype(np.float32), cv.DIST_WELSCH, 0, 0.03, 0.03).ravel()
        if abs(vy) < 0.79:
            continue
        err = np.abs(x - x0 - (y - y0) * vx / vy)
        z = z[err < (12 if paired else 7)]
        if len(z) < 4 or np.ptp(z[:, 1]) < 18:
            continue
        z = z[np.argsort(z[:, 1])]
        if not paired and ((np.ptp(x) > 0.8 * gap) or (len(z) > 12 and np.median(np.diff(z[:, 1])) < 4)):
            continue
        if paired:
            # Include the rest of the trace where only one row is visible.
            xx, yy = points.T
            estimate = x0 + (yy - y0) * vx / vy
            outer = (
                (np.min(np.abs(yy[:, None] - z[:, 1]), axis=1) > 5)
                & (np.abs(xx - estimate) < 14)
                & (yy > z[0, 1] - 24)
                & (yy < z[-1, 1] + 110)
            )
            extra = np.column_stack((xx - np.clip(xx - estimate, -4.5, 4.5), yy))[outer]
            z = np.vstack([z, extra])
            z = z[np.argsort(z[:, 1])]
        pieces = np.split(z, np.flatnonzero(np.diff(z[:, 1]) > 40) + 1)
        z = max(pieces, key=lambda p: np.ptp(p[:, 1]))
        if len(z) < 4 or np.ptp(z[:, 1]) < 24:
            continue
        ix, iy = z.round().astype(int).T
        # Ignore outlines of a correctly rendered dark band.
        light = np.median(a[iy[:, None], (ix[:, None] + np.arange(-3, 4)).clip(0, a.shape[1] - 1)], axis=1)
        if np.median(light) < 65:
            continue
        z = z[light > 48]
        if len(z) > 3:
            z = max(np.split(z, np.flatnonzero(np.diff(z[:, 1]) > 40) + 1), key=lambda p: np.ptp(p[:, 1]))
        if len(z) > 3:
            yield z, paired


class StrapColor:
    """Track faded, stitched shoulder straps in a 1080p RGB export.

    Both the photo and frame zero must show the same pair of dark straps.
    No static image patch or old coordinates are carried into a new frame.
    All distance thresholds below are in pixels on the actual 1080p output.
    """

    def __init__(self, reference, first):
        import numpy as np

        self.bands = None
        if min(first.shape[:2]) != 1080:
            return
        photo = _strap_pair(reference)
        if photo is None:
            return
        start = _strap_pair(first)
        if start is None or np.abs(photo[0][:, :3] - start[0][:, :3]).max() > 75:
            return
        self.bands, self.colors = photo
        self.prev = self.bands[:, 0].copy()
        self.age = np.full(2, 100)

    def lines(self, a):
        import numpy as np

        start = max(0, round(self.bands[:, 1].min() - 44))
        end = min(len(a), round(self.bands[:, 2].max() + 150))
        best = [None, None]
        self.age += 1
        for z, paired in _stitches(a[start:end]):
            z[:, 1] += start
            lo, hi = z[0, 1], z[-1, 1]
            length = hi - lo
            x = np.median(z[-4:, 0])
            k = np.argmin(np.abs(self.prev - x))
            base, top, bottom, _ = self.bands[k]
            span = bottom - top
            if (
                abs(x - base) > 0.47 * (self.bands[1, 0] - self.bands[0, 0])
                or abs(x - self.prev[k]) > (85 if self.age[k] < 7 else 175)
                or hi < bottom - 0.63 * span
                or hi > bottom + 0.48 * span
                or length > 1.45 * span
                or lo < top - 78
            ):
                continue
            p, b = round(x), round(hi)
            cloth = np.mean(a[b + 12 : b + 60, max(0, p - 25) : p + 25] < 65) if b + 12 < len(a) else 0.0
            # One row alone can only continue a previously confirmed pair
            # across partial occlusion, and must still reach dark cloth.
            if paired:
                if self.age[k] > 10 and (len(z) < 10 or (lo > top + 0.35 * span and cloth < 0.65)):
                    continue
                if length < 0.34 * span and (
                    self.age[k] > 10 or (cloth < 0.18 and abs(x - self.prev[k]) > 35)
                ):
                    continue
            elif self.age[k] > 10 or cloth < 0.17 or length < 0.105 * span or abs(x - self.prev[k]) > 50:
                continue
            score = length * (1.0 + paired)
            if best[k] is None or score > best[k][0]:
                best[k] = (score, z, paired)
        result = []
        for k, item in enumerate(best):
            if item is None:
                continue
            _, z, paired = item
            self.prev[k] = np.median(z[-4:, 0])
            self.age[k] = 0
            result.append((k, z, paired))
        return result

    def correct(self, rgb):
        import cv2 as cv
        import numpy as np

        if self.bands is None:
            return rgb
        a = cv.cvtColor(rgb, cv.COLOR_RGB2GRAY)
        h, w = a.shape
        out = rgb
        for k, z, paired in self.lines(a):
            x, y = z.T
            yy = np.arange(max(0, int(y.min()) - 24), min(h, int(y.max()) + 31))
            # Local regression follows the curve, including perspective and bending.
            dy = y[None, :] - yy[:, None]
            wt = np.exp(-0.5 * (dy / 37) ** 2)
            wt /= np.maximum(wt.sum(axis=1, keepdims=True), 1.0e-9)
            mx = wt @ x
            my = (wt * dy).sum(axis=1)
            slope = (wt * (dy - my[:, None])) @ x / ((wt * (dy - my[:, None]) ** 2).sum(axis=1) + 6.0)
            mid = mx - my * slope.clip(-0.8, 0.8)
            cols = np.rint(mid).astype(int)
            if cols.min() < 14 or cols.max() >= w - 14:
                continue
            # Stop at a hand or a gap; never extend a line to a previous pose.
            sample = np.percentile(a[yy[:, None], cols[:, None] + np.arange(-5, 6)], 30, axis=1)
            fabric = np.convolve((sample < 55).astype(int), [1, 1, 1], 'same') >= 2
            prior = yy[fabric & (yy < min(y[0] + 120, y.mean()))]
            after = yy[fabric & (yy > max(y[-1] - 32, y.mean()))]
            top = prior[-1] if len(prior) else y[0]
            bot = after[0] if len(after) else y[-1]
            if bot - top < 20:
                continue
            width = np.clip(self.bands[k, 3] * 1.12, 9.0, 11.0) if paired else 6.0
            xx = cols[:, None] + np.arange(-12, 13)
            dist = np.abs(xx - mid[:, None]) / np.sqrt(1 + slope[:, None] ** 2)
            edge = np.clip(0.5 + (width * 0.5 - dist) / 2.1, 0.0, 1.0)
            # A neutral or cool background cannot be a faded warm seam.
            warm = rgb[yy[:, None], xx, 0].astype(float) - rgb[yy[:, None], xx, 2]
            edge *= np.clip((warm - 7.0) / 12.0, 0.0, 1.0)
            alpha = (
                edge
                * np.minimum(
                    (yy - top + 1) / (3 if len(prior) else 4), (bot - yy + 1) / (3 if len(after) else 4)
                ).clip(0, 1)[:, None]
            )
            rows, cols = np.nonzero(alpha > 0.001)
            ix = yy[rows], xx[rows, cols]
            value = a[ix]
            amount = alpha[rows, cols] * np.clip((value.astype(float) - 36.0) / 29.0, 0.0, 1.0)
            if out is rgb:
                out = rgb.copy()
            color = self.colors[k][None, :] * (0.68 + 0.25 * np.clip(value[:, None] / 146.0, 0.0, 1.25))
            out[ix] = np.rint(rgb[ix] + amount[:, None] * (color - rgb[ix])).astype(np.uint8)
        return out


def strap_frames(pixels, reference, width, height):
    """Filter a bounded RGB stream. Keep the original bytes on any uncertain match."""
    import cv2 as cv
    import numpy as np

    frames = iter(pixels)
    guard = None
    for raw in frames:
        try:
            image = np.frombuffer(raw, np.uint8).reshape(height, width, 3)
            if guard is None:
                photo = cv.imread(str(reference), cv.IMREAD_COLOR)
                if photo is None:
                    yield raw
                    break
                guard = StrapColor(cv.cvtColor(photo, cv.COLOR_BGR2RGB), image)
                del photo
                if guard.bands is None:
                    yield raw
                    break
                yield raw
                continue
            result = guard.correct(image)
        except (cv.error, ValueError, ArithmeticError, np.linalg.LinAlgError):
            # Optional colour matching must never discard a completed H3 frame.
            print('VANTA_E_STRAPS skipped', flush=True)
            yield raw
            break
        yield raw if result is image else result.tobytes()
    yield from frames
