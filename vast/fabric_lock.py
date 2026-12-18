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
        self.mask = mask
        self.plain = {}
        # Estimate each garment separately, from its reliable interior.
        # An occluding arm can split the target into multiple fragments.
        for part_id, (x, y, w, h, count) in enumerate(self.bounds[1:], 1):
            if count < 72:
                continue
            box = np.s_[y:y+h, x:x+w]
            pixels = small[box][(self.parts[box] == part_id) & (self.inside[box] > .8)]
            if len(pixels) < 48:
                continue
            median = np.median(pixels, axis=0).astype(np.float32)
            error = np.max(abs(pixels-median), axis=1)
            if np.percentile(error, 95) < 17 and np.percentile(error, 99) < 27:
                self.plain[part_id] = median
        # Normalized low pass. No halo from bright skin beside a dark fabric.
        mask3 = mask[:, :, None]
        def low(data):
            return cv.GaussianBlur(data, (0, 0), max(1.5, min(mask.shape) / 80))
        self.base = low(small * mask3) / np.maximum(.001, low(mask))[:, :, None]


def _strap_pair(rgb):
    """Require two slender dark shoulder bands ending in the same dark garment."""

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


class _NarrowBands:
    """Track faded, stitched shoulder straps in a 1080p RGB export.

    Both the photo and frame zero must show the same pair of dark straps.
    No static image patch or old coordinates are carried into a new frame.
    All distance thresholds below are in pixels on the actual 1080p output.
    """

    def __init__(self, reference, first):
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

    def correct(self, rgb, out):
        if self.bands is None:
            return out
        a = cv.cvtColor(rgb, cv.COLOR_RGB2GRAY)
        h, w = a.shape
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
            # Join any surviving dark tip, without extrapolating across an
            # occluder. The end of a light trace can be several pixels off
            # the centre of the surviving buckle.
            if len(prior):
                u = int(prior[-1])
                pos = np.searchsorted(yy,u)
                scan = cols[pos] + np.arange(-11,12)
                dark = scan[a[u,scan]<55]
                if 2 <= len(dark) <= 17:
                    offset = np.clip(np.mean(dark)-mid[pos],-7.,7.)
                    mid += offset * np.exp(-.5*((yy-u)/16.)**2)
                top -= 3
            if len(after):
                bot += 3
            width = np.clip(self.bands[k, 3]*1.08, 6.5, 10.) if paired else 5.5
            cols = np.rint(mid).astype(int)
            if cols.min()<24 or cols.max()>=w-24:
                continue
            xx = cols[:, None]+np.arange(-23,24)
            dx = (xx-mid[:,None])/np.sqrt(1+slope[:,None]**2)
            dist = abs(dx)
            edge = np.clip(.5+(width*.5-dist)/2.3,0.,1.)
            pix = rgb[yy[:,None],xx].astype(np.float32)
            warm = np.clip((pix[:,:,0]-pix[:,:,2]-7.)/12.,0.,1.)
            end = np.clip(np.minimum(yy-top+1,bot-yy+1)/(3 if paired else 4),0.,1.)
            alpha = end[:,None]*warm
            value = a[yy[:,None],xx].astype(np.float32)
            darkness = np.clip((value-34.)/26.,0.,1.)
            color = self.colors[k]*(.67+.24*np.clip(value/146.,0.,1.25))[:,:,None]
            weight = np.zeros_like(alpha)
            if paired:
                # Remove residual perforations on the pale trim only when
                # both adjacent sides agree. A hand/hair boundary is a veto.
                left = np.median(pix[:,:4],axis=1)
                right = np.median(pix[:,-4:],axis=1)
                luma = np.minimum(left[:,1],right[:,1])
                span = np.max(abs(left-right),axis=1)
                trust = np.clip((45.-span)/22.,0.,1.)*np.clip((luma-45.)/35.,0.,1.)
                trust = cv.GaussianBlur(trust.astype(np.float32)[:,None],(1,9),2.)
                trust = trust.reshape(-1,1)
                blend = np.clip((21.+dx)/42.,0.,1.)[:,:,None]
                surround = left[:,None]+blend*(right-left)[:,None]
                # A dark edge can be wider than the rows of perforations.
                # Extend the clean-up only up to that edge, and never
                # beyond neighbouring samples with a matching tone.
                darker = np.mean(surround-pix,axis=2)
                fringe = np.clip((darker-5.)/12.,0.,1.)
                radius = np.maximum(np.clip((14.-dist)/5.,0.,1.),
                                    fringe*np.clip((20.-dist)/3.,0.,1.))
                weight = trust*alpha*radius
                weight *= np.clip((value-28.)/12.,0.,1.)
                pix += weight[:,:,None]*np.clip(surround-pix,-36,80)
            alpha *= edge*darkness
            selected = (alpha>.001) | (weight>.001)
            corrected = pix + alpha[:,:,None]*(color-pix)
            if out is rgb:
                out = rgb.copy()
            rows, j = np.nonzero(selected)
            out[yy[rows],xx[rows,j]] = np.uint8(np.clip(np.rint(corrected[rows,j]),0,255))
        return out


class _Hem:
    """Detect a new row of perforations right beside a plain, cropped hem.

    Only follow an edge supported by the photo, frame zero and the
    current mask. A line inferred from the previous pose is never used.
    """
    def __init__(self, photo, ref, first, current):
        self.active = False
        if min(photo.shape[:2]) != 1080:
            return
        a = self.profile(photo, ref)
        b = self.profile(first, current)
        if a is None or b is None:
            return
        xx = a[1] & b[1]
        if (xx.sum() < .22*len(xx) or np.median(abs(a[0][xx]-b[0][xx])) > 40
                or a[2].sum() > 5 or b[2].sum() > 5):
            return
        self.active = True

    @staticmethod
    def profile(rgb, surface, *, allow_split=False):
        # Limit the search to one uniform, clearly visible garment reaching
        # the bottom crop. Stay inside the horizontal extent of that garment.
        H, W = rgb.shape[:2]
        parts = [k for k, colour in surface.plain.items()
                 if np.max(colour) < 35 and np.mean(surface.parts[-1]==k) > .25]
        if len(parts) == 2 and allow_split:
            # A foreground occluder reaching the lower crop can split one
            # waistband. Accept only two like-coloured, aligned neighbours.
            a, b = sorted(parts, key=lambda k:surface.bounds[k,0])
            left, right = surface.bounds[a], surface.bounds[b]
            gap = right[0]-left[0]-left[2]
            if (gap < 0 or gap > .18*surface.parts.shape[1]
                    or abs(left[1]-right[1]) > .065*surface.parts.shape[0]
                    or np.max(abs(surface.plain[a]-surface.plain[b])) > 9):
                return
        elif len(parts) != 1:
            return
        height = min(round(H*.34), 630)
        g = cv.cvtColor(rgb[-height:], cv.COLOR_RGB2GRAY)
        dark = cv.morphologyEx((g<45).astype(np.uint8),cv.MORPH_CLOSE,np.ones((7,1),np.uint8))
        # Find the first light pixel working up from the bottom. A sleeve or
        # hand crossing this margin must not receive the colour of a seam.
        row = height - np.argmin(dark[::-1], axis=0)
        valid = (row>64) & (row<height-40)
        x = np.arange(W)
        row = row.clip(64,height-40)
        sy, sx = surface.parts.shape
        col = ((x+.5)*sx/W).astype(int)
        label = surface.parts[((H-height+row+22)*sy/H).astype(int), col]
        smooth = cv.blur(row.astype(np.float32)[None,:],(19,1))[0]
        valid &= np.isin(label, parts) & (abs(smooth-row)<4) & (g[row-43, x]>55)
        if valid.sum()<.14*W:
            return
        # Look for compact dark points on a narrow light
        # strip. A normal edge, a wrinkle or a single speck is insufficient.
        kernel = np.zeros((7,7),np.uint8)
        kernel[[0,-1],3] = kernel[3,[0,-1]] = 1
        contrast = cv.subtract(cv.erode(cv.GaussianBlur(g,(3,3),.6),kernel),g)
        y = row - np.arange(4,36)[:,None]
        hits = (contrast[y,x]>10) & (g[y,x]>22) & valid
        return H-height+row, valid, hits

    def correct(self, raw, current, out):
        if not self.active:
            return out
        found = self.profile(raw, current, allow_split=True)
        if found is None:
            return out
        row, valid, hits = found
        # Require multiple independent gaps along this moving edge.
        _, _, stats, points = cv.connectedComponentsWithStats(hits.astype(np.uint8))
        good = (stats[:,2]<=6) & (stats[:,3]<=6)
        peaks = points[good]
        if not 8<=len(peaks)<=190 or np.ptp(peaks[:,0])<.08*len(row):
            return out
        ix = np.zeros(len(row),np.float32)
        ix[np.rint(peaks[:,0]).astype(int)] = 1.
        def along(vals, n):
            return cv.boxFilter(vals[None,:],-1,(n,1),normalize=False)[0]
        support = np.clip((along(ix,125)-1)*.45,0,1)
        support = (along(support,41)/41)*valid
        if not np.any(support):
            return out
        # Correct the perforated strip up to its detected outer edge using
        # the adjacent tone. Keep the existing boundary and the skin beyond
        # the strip intact. Do not extend the dark cloth over a light area.
        continuity = (np.abs(np.diff(row,prepend=row[:1])) < 3) & valid
        broad = np.clip((along(continuity.astype(np.float32),27)-19)/8,0,1)
        support *= broad
        peak_y = np.zeros(len(row), np.float32)
        np.maximum.at(peak_y,np.rint(peaks[:,0]).astype(int),peaks[:,1]+4)
        limit = along(peak_y,65)/np.maximum(1,along(ix,65))
        limit = np.clip(along(limit,21)/21+9,10,35)
        x = np.flatnonzero(support>.01)
        if not len(x):
            return out
        d = np.arange(1,39)[:,None]
        y = row[x]-d
        patch = raw[y,x].astype(np.float32)
        def local_colour(offset):
            line = raw[row-offset, np.arange(len(row))].astype(np.float32)
            weight = (support*valid).astype(np.float32)
            def smooth(v):
                return cv.GaussianBlur(v[None],(19,1),4.)[0]
            return (smooth(line*weight[:,None])/np.maximum(.001,smooth(weight))[:,None])[x]
        upper = local_colour(limit.astype(int)+3)
        lower = local_colour(2)
        # Preserve the falloff due to the moving shadow. Taper at both ends.
        gradient = np.clip(upper-lower,3.,26.)
        tone = upper-gradient*(np.maximum(0.,1.-(d-1)/limit[x])**2)[:,:,None]
        opacity = np.clip((limit[x]-d+1)/4,0,1)*support[x]
        opacity *= np.clip((d-1)/2,0,1)
        opacity *= np.clip((patch[:,:,0]-patch[:,:,2]-7)/12,0,1)
        change = np.clip(tone-patch,-41,52)*opacity[:,:,None]
        if out is raw:
            out = raw.copy()
        out[y,x] = np.clip(np.rint(patch+change),0,255).astype(np.uint8)
        return out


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
        reference = cv.resize(photo, self.small, interpolation=cv.INTER_AREA)
        self.ref = Surface(reference, self.segment(reference))
        # A low-contrast print may have a narrow colour range. Keep it
        # on the texture path, even if the video has lost the pattern.
        contrast = cv.absdiff(reference, cv.GaussianBlur(reference, (7, 7), 1.75)).max(axis=2)
        for part in list(self.ref.plain):
            core = cv.erode((self.ref.parts == part).astype(np.uint8), np.ones((7, 7), np.uint8))
            detail = contrast[core > 0]
            if len(detail) < 24 or np.percentile(detail, 90) > 4:
                del self.ref.plain[part]
        self.trim = None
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

    def _uniform(self, current, delta):
        # Independent evidence of a plain fabric. Do not relax the location
        # checks for a print: a vote for a colour does not locate a motif.
        target = current.parts
        warped = cv.remap(self.ref.parts, self.grid+delta, None, cv.INTER_NEAREST)
        data = np.zeros((*target.shape, 4), np.float32)
        for part, observed in current.plain.items():
            x, y, w, h, area = current.bounds[part]
            box = np.s_[y:y+h, x:x+w]
            visible = target[box] == part
            votes = np.bincount(warped[box][visible])
            if len(votes) < 2:
                continue
            best = 1 + votes[1:].argmax()
            colour = self.ref.plain.get(best)
            if colour is None or np.max(abs(colour-observed)) > 21:
                continue
            # Partial matches need independent agreement at the original
            # pose AND in the displaced map. A dark patch alone never votes.
            if votes[best] < .45*area:
                support = np.count_nonzero(self.ref.parts[box][visible] == best)
                if (votes[best] < .12*area or votes[best] < .9*votes[1:].sum()
                        or support < .55*area or area > .4*self.ref.bounds[best, 4]):
                    continue
            data[box][visible] = (*colour, 1.)
        return data

    def apply(self, rgb):
        if rgb.shape != self.photo.shape or rgb.dtype != np.uint8:
            raise ValueError('Ukuran frame kain tidak sesuai.')
        current = self._surface(rgb)
        if self.trim is None:
            self.trim = (_NarrowBands(self.photo, rgb), _Hem(self.photo, self.ref, rgb, current))
        if np.array_equal(rgb, self.photo):
            self.prev = None
            return rgb
        if not self.ref.inside.any() or not current.inside.any() or min(self.small) < 32:
            self.prev = None
            return rgb
        delta, confidence, base = self._match(current)
        solids = self._uniform(current, delta)
        delta = delta.copy()
        if np.any(solids[:, :, 3]):
            # Avoid wavy folds from pixel flow on untextured panels. Smooth
            # only displacements within the same surface, never RGB detail.
            for part in current.plain:
                x, y, w, h, _ = current.bounds[part]
                box = np.s_[y:y+h, x:x+w]
                same = (current.parts[box] == part) & (solids[box][:,:,3] > 0)
                if not np.any(same):
                    continue
                mass = confidence[box] * same
                def smooth(values):
                    return cv.GaussianBlur(values, (0,0), max(1.,min(w,h)*.062))
                denom = smooth(mass)
                mean = smooth(delta[box]*mass[:,:,None])/np.maximum(.01,denom)[:,:,None]
                difference = mean-delta[box]
                taper = np.clip((denom-.1)*4,0,1) * np.clip(2-cv.magnitude(*cv.split(difference))/5,0,1)
                delta[box] = delta[box]+difference*(same*taper)[:,:,None]
            xy = self.grid+delta
            confidence = np.minimum(confidence, _warp(self.ref.inside,xy))
            base = _warp(self.ref.base,xy)
        valid = (confidence > .01) | (solids[:, :, 3] > 0)
        x, y, w, h = cv.boundingRect(valid.astype(np.uint8))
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
        # A smooth garment needs a stable base colour too. Only use the
        # aligned weave on trustworthy pixels. Along the inside hem and
        # disjoint fragments, recover the base colour without dragging
        # high-frequency detail across a hand or stamping an old pose.
        correction = np.clip(change, -30, 30) * strength[:, :, None]
        if np.any(solids[:, :, 3]):
            # Normalized edges prevent any dark outline at the mask boundary.
            paint = _warp(solids,small)
            tone = paint[:,:,:3] / np.maximum(.001,paint[:,:,3:4])
            diff = cv.absdiff(patch, tone.astype(np.uint8))
            r, g, b = cv.split(diff)
            agreement = np.clip((34.-cv.max(cv.max(r,g),b).astype(np.float32))/13.,0,1)
            interior = _warp(cv.GaussianBlur(current.mask, (7,7), 1.1), small)
            support = paint[:, :, 3] * agreement * np.clip((interior-.40)*1.8,0,1)
            # Use the original photo for both the broad pattern and fine
            # detail. Moving shadows have a small bounded contribution.
            shade = np.clip((light-tone)*.30, -5., 5.)
            # Retain some fold relief where geometry is uncertain.
            flat = tone + shade + np.clip(.25*(patch-light), -3., 3.) - patch
            local = cv.subtract(sample, patch, dtype=cv.CV_32F) - np.clip(.12*shift, -4., 4.)
            detailed = np.clip(_warp(confidence, small)*1.3,0,1)*np.clip((51.-gap)/20.,0,1)
            blend = flat + detailed[:,:,None]*(local-flat)
            correction += (.98*np.clip(blend,-30,30)-correction)*support[:,:,None]
        result = rgb.copy()
        result[y0:y1, x0:x1] = cv.add(patch, correction, dtype=cv.CV_8U)
        bands, hem = self.trim
        result = bands.correct(rgb, result)
        return hem.correct(rgb, current, result)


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
