"""Condition the CPU input copies for E. No face model or output postprocessing."""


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
        if single_segment:
            import folder_paths
            from pathlib import Path
            from .workflow_guide import prepare
            if args['video'] != 'guide.mp4' or args['skip_first_frames'] != 0:
                raise ValueError('E Satu Segmen memerlukan seluruh video referensi.')
            prepare('single', Path(folder_paths.get_input_directory()) / args['video'], args['frame_load_cap'])
        images = catalog['VHS_LoadVideo']().load_video(**args)[0]
        if single_segment and (args['skip_first_frames'] != 0 or len(images) != args['frame_load_cap']):
            raise ValueError('Jumlah frame panduan E Satu Segmen tidak sesuai video.')
        return (protect_guide(images, args['skip_first_frames'], single_segment),)
