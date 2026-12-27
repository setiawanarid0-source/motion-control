"""Photo, guide and model conditioning for E. No output postprocessing."""


from contextlib import contextmanager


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


# Only installed on the E Single model clone, downstream of ModelAttentionBackend.
# The driver VAE and Qwen still receive the complete timeline.
def _context_runs(layout, frames):
    from bisect import bisect_left, bisect_right
    from itertools import accumulate
    from comfy.ldm.minimax.model import FRAME_PER_TOKEN

    if tuple(FRAME_PER_TOKEN) != (1, 4, 4, 4, 4):
        raise ValueError('Peta waktu MiniMax H3 tidak sesuai.')
    t = layout.signature[1]
    edges = [0, *accumulate(FRAME_PER_TOKEN[i % 5] for i in range(t))]
    # H3 packs the still, then the video, both labelled ref_img. Do not mask
    # the still or the optional ref_audio rows interleaved between them.
    photo, driver = [(a, b) for a, b, kind in layout.segments if kind == 'ref_img']
    (target,) = [(a, b) for a, b, kind in layout.segments if kind == 'video']
    rs, re = driver
    ts, te = target
    if not (photo[0] < photo[1] <= rs < re <= ts < te == layout.seq_len and
            edges[-1] == 5 + 17 * ((frames - 5 + 16) // 17) and
            (te - ts) % t == (re - rs) % t == 0):
        raise ValueError('Acuan foto, video atau durasi E Satu Segmen tidak sesuai.')
    rows, keys = (te - ts) // t, (re - rs) // t
    # Query rows outside the output video retain unrestricted attention.
    runs = [(0, ts, None)]
    for i in range(t):
        # Clamp before rounding inward. Only whole latent time cells fit.
        start = max(0, min(edges[-1] - 124, (edges[i] + edges[i+1] - 124) // 2))
        left = bisect_left(edges, start)
        right = bisect_right(edges, start + 124) - 1
        if not (left <= i < right and edges[right] - edges[left] <= 124):
            raise ValueError('Konteks video tidak mencakup gerakan saat ini.')
        scope = (rs, rs + left * keys, rs + right * keys, re)
        first = ts + i * rows
        if runs[-1][2] == scope:
            first = runs.pop()[0]
        runs.append((first, ts + (i + 1) * rows, scope))
    return runs


def _key_bias(scope, size, device):
    import torch
    if scope is None:
        return None
    start, left, right, stop = scope
    # One broadcast row at a time. Never construct an S x S attention mask.
    bias = torch.zeros((1, 1, 1, size), device=device, dtype=torch.float32)
    bias[..., start:left] = -torch.inf
    bias[..., right:stop] = -torch.inf
    return bias


def _context_tiles(first, stop, aligned):
    # INT8 Q scales are shared over 128 rows. Align internal boundaries:
    # #256 restarted a partial group on every 8192-row cut, even within
    # one identical mask. A change of scope still needs its own prefix.
    # Do not introduce another launch when a partial leading block
    # would push an otherwise exact run past its last tile.
    if aligned and (stop - first + 8191) // 8192 < (stop - first // 128 * 128 + 8191) // 8192:
        aligned = False
    while first < stop:
        lo = first // 128
        end = min(stop, (lo * 128 if aligned else first) + 8192)
        yield first, end, lo, (end + 127) // 128
        first = end


def _advance_bias(row, previous, scope, size, device):
    # _context_runs moves one contiguous window forward. Keep one row
    # local to this invocation. No model outputs or masks survive a layer.
    # Fall back to full initialization on a reset or a discontinuity.
    if row is None or previous is None or scope is None:
        return _key_bias(scope, size, device)
    start, left, right, stop = scope
    a, old_left, old_right, b = previous
    if a != start or b != stop or not old_left <= left <= old_right <= right:
        return _key_bias(scope, size, device)
    if old_left != left:
        row[..., old_left:left] = -float('inf')
    if old_right != right:
        row[..., old_right:right] = 0.
    return row


def _packed_context(packed, runs, sage, *, aligned=False):
    """Comfy Kitchen 0.2.43 CUDA. Share K/V and their scales over all reads."""
    import torch
    from dataclasses import replace
    batch, heads, size, dim = packed.q.shape
    if (dim != 128 or packed.cta_k != 128 or packed.original_head_dim != dim or
            packed.q_scale.shape != (batch, heads, ((size + 127) // 128) * 32)):
        raise ValueError('Format INT8 MiniMax H3 berbeda dari versi terkunci.')
    out = torch.empty((batch, size, heads, dim), device=packed.q.device, dtype=packed.input_dtype)
    row = previous = None
    for first, stop, scope in runs:
        if aligned:
            row = _advance_bias(row, previous, scope, size, out.device)
            previous = scope
            bias = row
        else:
            bias = _key_bias(scope, size, out.device)
        if bias is not None:
            # The pinned CUDA API packs a zero-stride query dimension into a
            # 3D key bias. The expand is a view, not a materialized matrix.
            bias = sage._prepare_attn_mask(bias.expand(batch, heads, 2, size), packed.attention_scale)
            if bias.ndim != 3:
                raise ValueError('Mask konteks H3 tidak terkemas.')
        # Packing reads the row on the same CUDA stream before any update.
        for a, b, lo, hi in _context_tiles(first, stop, aligned):
            tile = replace(packed, q=packed.q[:, :, lo*128:b].contiguous(),
                           q_scale=packed.q_scale[:, :, lo*32:hi*32].contiguous(),
                           attn_mask=bias)
            value = sage.int8_attention_from_prequantized(tile)
            out[:, a:b].copy_(value[:, :, a-lo*128:].transpose(1, 2))
            del value, tile
        del bias
    return out.flatten(2)


class _EContextAttention:
    def __init__(self, base, frames, *, aligned=False):
        self.aligned = aligned
        self.base = base
        self.frames = frames
        self.signature = self.runs = None

    def _ranges(self, q, options):
        layout = options.get('minimax_h3_layout')
        if layout is None or q.shape[2] == layout.signature[0]:
            return None  # unrelated calls and the text token refiner
        if q.ndim != 4 or q.shape[2] != layout.seq_len:
            raise ValueError('Jumlah baris H3 tidak sesuai dengan susunan E.')
        return self.ranges(layout)

    def ranges(self, layout):
        signature = (layout.signature, tuple(layout.segments))
        if self.signature != signature:
            self.runs = _context_runs(layout, self.frames)
            self.signature = signature
        return self.runs

    def container_function(self, q, k, v, heads, mask=None, **kwargs):
        from comfy.ldm.modules.attention import attention_comfy_kitchen_int8
        base_container = getattr(self.base, 'container_function', None)
        if base_container is None:
            return self(q.take(), k.take(), v.take(), heads, mask=mask, **kwargs)
        runs = self._ranges(q.peek(), kwargs['transformer_options'])
        if runs is None:
            return base_container(q, k, v, heads, mask=mask, **kwargs)
        if (base_container is not attention_comfy_kitchen_int8.container_function or
                mask is not None or not kwargs.get('skip_reshape')):
            raise ValueError('Backend attention E Satu Segmen tidak sesuai.')
        import comfy_kitchen.sage_attention as sage
        # As in the native container path, release all three float views
        # before allocating the output. Quantize the full sequence just once.
        packed = sage.prequantize_int8_attention(q.take(), k.take(), v.take(), scale=kwargs.get('scale'))
        return _packed_context(packed, runs, sage, aligned=self.aligned)

    def __call__(self, q, k, v, heads, mask=None, **kwargs):
        # Retain node 9's selected backend, including its native PyTorch
        # fallback. The non-container path is also exercised on CPU.
        runs = self._ranges(q, kwargs['transformer_options'])
        if runs is None:
            return self.base(None, q, k, v, heads, mask=mask, **kwargs)
        if mask is not None or not kwargs.get('skip_reshape'):
            raise ValueError('Format attention E Satu Segmen tidak sesuai.')
        batch, _, size, dim = q.shape
        out = q.new_empty((batch, size, heads * dim))
        for first, stop, scope in runs:
            bias = _key_bias(scope, size, q.device)
            for a in range(first, stop, 8192):
                b = min(a + 8192, stop)
                part = self.base(None, q[:, :, a:b], k, v, heads, mask=bias, **kwargs)
                out[:, a:b].copy_(part)
                del part
        return out


# E v5 only. The old override ran after H3 had already allocated the entire
# floating QKV projection. Intercept the attention argument on the clone's
# double blocks, before that allocation. No global model or module mutation.
_QKV_ROWS = 4096


def _projection_ranges(size):
    """First gather the 9 tiles sampled by Kitchen, then visit each gap once."""
    samples = [i * (size - 1) // 8 for i in range(9)]
    starts = [s // 128 * 128 for s in samples]
    if size <= _QKV_ROWS or len(set(starts)) != 9:
        raise ValueError('Panjang proyeksi H3 tidak sesuai.')
    yield tuple((a, min(a + 128, size)) for a in starts)
    for left, right in zip(starts, starts[1:]):
        for a in range(left + 128, right, _QKV_ROWS):
            yield ((a, min(a + _QKV_ROWS, right)),)


@contextmanager
def _projection_weight(linear, x):
    """Mirror the pinned Comfy mixed-precision inference path, once per block."""
    import comfy.ops as ops
    import torch

    if not isinstance(linear, ops.MixedPrecisionOp):
        yield linear
        return
    # The H3 ConvRot checkpoint dynamically quantizes each activation row.
    # Other input formats / custom hooks must retain their own forward.
    if (getattr(linear, 'quant_format', None) != 'int8_tensorwise' or
            getattr(linear, 'pre_quant_scale', None) is not None or
            linear._forward_hooks or linear._forward_pre_hooks):
        yield linear
        return
    ops.run_every_op()
    native = (getattr(linear, 'layout_type', None) is not None and
              not linear._full_precision_mm and not getattr(linear, 'comfy_force_cast_weights', False)
              and not linear.weight_function and not linear.bias_function
              and isinstance(linear.weight, ops.QuantizedTensor))
    # Keep the same offload handle and the same patched LoRA weights until
    # the last slab. Never materialize or recast a weight for each slice.
    with ops.CastBiasWeightContext(
            linear, input=None if native else x,
            dtype=linear.weight.dtype if native else x.dtype,
            device=x.device, bias_dtype=x.dtype, compute_dtype=x.dtype,
            want_requant=native, offloadable=True) as (weight, bias):
        if native:
            weight = weight.to(dtype=x.dtype)
        elif linear._full_precision_mm and isinstance(weight, ops.QuantizedTensor):
            weight = weight.dequantize()
        yield lambda rows: torch.nn.functional.linear(rows, weight, bias)


def _project_rows(attn, x, rope, linear, ranges, normalize, qw, kw):
    """Use absolute H3 positions even for the gathered anchor tiles."""
    import torch
    if len(ranges) == 1:
        a, b = ranges[0]
        rows, angles = x[a:b], rope[:, a:b]
    else:
        rows = torch.cat([x[a:b] for a, b in ranges])
        angles = torch.cat([rope[:, a:b] for a, b in ranges], dim=1)
    raw = linear(rows)
    if raw.dtype != x.dtype or raw.device != x.device or raw.shape != (len(rows), 3 * attn.heads * 128):
        raise ValueError('Format proyeksi H3 tidak sesuai.')
    q, k, v = raw.view(1, len(rows), 3, attn.heads, 128).unbind(2)
    normalize(q, k, angles, qw, kw, epsilon=attn.q_norm.eps, rot_dim=angles.shape[-3] * 2)
    return q.transpose(1, 2), k[0], v.transpose(1, 2)


class _Kitchen128:
    """Pinned Kitchen 0.2.43 CUDA split operations used by sage_sdpa_quantize."""
    def __init__(self, sage, x, heads):
        import torch
        backend = sage._cuda_backend
        self.wrap = backend._wrap_for_dlpack
        self.quant_qk = backend._C._quant_qk_per_thread_int8
        self.quant_v = backend._C._quant_v_int8
        self.stream = torch.cuda.current_stream(x.device).cuda_stream
        self.code = sage.DTYPE_TO_CODE[x.dtype]
        self.anchor = torch.empty((1, heads), dtype=torch.int32, device=x.device)

    def qk(self, q, qi, qs, k, ki, ks):
        wrap = self.wrap
        self.quant_qk(wrap(q), wrap(qi), wrap(qs), wrap(k), wrap(ki), wrap(ks),
                      128, 32, 128, 128, self.code, self.stream, self.anchor.data_ptr())

    def v(self, v, vi, vs):
        self.quant_v(self.wrap(v), self.wrap(vi), self.wrap(vs), vi.shape[1], self.code, self.stream)


def _pack_rows(x, heads, project, kitchen, carrier):
    """Quantize bounded Q/K. V alone needs a full per-channel reduction."""
    import torch
    size = len(x)
    tiles = (size + 127) // 128
    tail = size - (tiles - 1) * 128

    def buf(*shape, dtype=torch.int8):
        return torch.empty(shape, dtype=dtype, device=x.device)

    qi = buf(1, heads, size, 128)
    ki = torch.empty_like(qi)
    qs = buf(1, heads, tiles * 32, dtype=torch.float32)
    ks = buf(1, heads, tiles * 4, dtype=torch.float32)
    values = buf(1, heads, size, 128, dtype=x.dtype)

    # Kitchen samples K[i*(n-1)//8] before quantizing independent 128-row
    # tiles. Keep the SAME nine absolute keys in scratch at those locations.
    # Each of eight lanes starts with a private 128-row guard, then 512 real
    # rows. The last original tile stays at the true tail length (no padding
    # before centering). Guards and unused tiles NEVER enter attention.
    width = _QKV_ROWS // 8
    pitch = width + 128
    end = 8 * pitch
    staging = x.new_zeros((end + tail, heads, 128))
    lanes = staging[:end].view(8, pitch, heads, 128)[:, 128:]
    key = staging.transpose(0, 1).unsqueeze(0)
    coded = buf(1, heads, len(staging), 128)
    scales = buf(1, heads, (end // 128 + 1) * 4, dtype=torch.float32)
    real = coded[:, :, :end].unflatten(2, (8, pitch))[:, :, :, 128:]
    gains = scales[:, :, :-4].unflatten(2, (8, pitch // 32))[:, :, :, 4:]

    for ranges in _projection_ranges(size):
        q, k, v = project(ranges)
        count = len(k)
        if q.shape != (1, heads, count, 128) or k.shape[1:] != (heads, 128) or v.shape != q.shape:
            raise ValueError('Ukuran data QKV tidak sesuai.')
        first = len(ranges) == 9
        full = count - tail if first else count
        if first:
            for i in range(8):
                offset = (i * (size - 1) // 8) % 128
                staging[i * pitch + i * (tail - 1) // 8].copy_(k[i * 128 + offset])
            staging[end:].copy_(k[full:])
        groups, extra = divmod(full, width)
        if groups:
            lanes[:groups].copy_(k[:groups * width].view(groups, width, heads, 128))
        if extra:
            lanes[groups, :extra].copy_(k[groups * width:full])
        # Kitchen writes contiguous [head, local row, channel] tensors.
        local_q = buf(1, heads, count, 128)
        local_scale = buf(1, heads, ((count + 127) // 128) * 32, dtype=torch.float32)
        kitchen.qk(q, local_q, local_scale, key, coded, scales)
        for i, (a, b) in enumerate(ranges):
            n, start = b - a, i * 128
            values[:, :, a:b].copy_(v[:, :, start:start+n])
            qi[:, :, a:b].copy_(local_q[:, :, start:start+n])
            lo, hi = a // 128, (b + 127) // 128
            qs[:, :, lo*32:hi*32].copy_(local_scale[:, :, i*32:(i + hi - lo)*32])
            if first:
                pos = end if i == 8 else (start // width) * pitch + 128 + start % width
                ki[:, :, a:b].copy_(coded[:, :, pos:pos+n])
                ks[:, :, lo*4:hi*4].copy_(scales[:, :, pos//32:pos//32+4])
            else:
                mid = a + groups * width
                if groups:
                    ki[:, :, a:mid].unflatten(2, (groups, width)).copy_(real[:, :, :groups])
                    ks[:, :, a//32:mid//32].unflatten(2, (groups, width//32)).copy_(gains[:, :, :groups])
                if extra:
                    ki[:, :, mid:b].copy_(real[:, :, groups, :extra])
                    ks[:, :, mid//32:b//32].copy_(gains[:, :, groups, :extra//32])
        del q, k, v, local_q, local_scale

    del staging, lanes, key, coded, scales, real, gains
    vi = buf(heads * 128, tiles * 128)
    vs = buf(heads * 128, dtype=torch.float32)
    kitchen.v(values, vi, vs)
    del values
    return carrier(q=qi, k=ki, v=vi, q_scale=qs, k_scale=ks, v_scale=vs,
                   original_head_dim=128, input_dtype=x.dtype, attention_scale=128**-0.5,
                   cta_k=128, attn_mask=None)


def _bounded_attention(attn, x, rope, runs):
    import comfy.model_management as mm
    import comfy.quant_ops
    import comfy_kitchen.sage_attention as sage
    if (attn.head_dim != 128 or x.ndim != 2 or rope.shape[1] != len(x) or
            sage._select_cta_k(128, len(x), has_mask=False) != 128):
        raise ValueError('Format attention H3 tidak sesuai dengan Comfy Kitchen.')
    qw = mm.cast_to(attn.q_norm.weight, device=x.device)
    kw = mm.cast_to(attn.k_norm.weight, device=x.device)
    native = _Kitchen128(sage, x, attn.heads)
    with _projection_weight(attn.qkv_proj, x) as linear:
        def project(ranges):
            return _project_rows(attn, x, rope, linear, ranges,
                                 comfy.quant_ops.ck.rms_rope_split_half_, qw, kw)
        packed = _pack_rows(x, attn.heads, project, native, sage.PrequantizedInt8Attention)
    del project, linear
    out = _packed_context(packed, runs, sage, aligned=True)
    del packed
    return attn.out_proj(out.squeeze(0))


def _projection_patch(attn, context):
    def attention(x, rope_freqs, transformer_options):
        import torch
        if not x.is_cuda or len(x) <= _QKV_ROWS or rope_freqs is None:
            return attn(x, rope_freqs=rope_freqs, transformer_options=transformer_options)
        layout = transformer_options['minimax_h3_layout']
        if len(x) != layout.seq_len or x.dtype not in (torch.float16, torch.bfloat16, torch.float32):
            raise ValueError('Panjang atau tipe masukan attention H3 tidak sesuai.')
        return _bounded_attention(attn, x, rope_freqs, context.ranges(layout))

    def block(args, extra):
        return extra['original_block']({**args, 'attention': attention})
    return block


def _install_projection(clone, context):
    from comfy.ldm.modules.attention import attention_comfy_kitchen_int8
    kernel = getattr(context.base, 'container_function', None)
    if kernel is None or kernel is not attention_comfy_kitchen_int8.container_function:
        return
    blocks = clone.get_model_object('diffusion_model').blocks
    other = clone.model_options['transformer_options'].get('patches_replace', {}).get('dit', {})
    if any(('double_block', i) in other for i in range(len(blocks))):
        raise ValueError('Attention H3 sudah diganti oleh patch lain.')
    for i, block in enumerate(blocks):
        clone.set_model_patch_replace(_projection_patch(block.attn, context), 'dit', 'double_block', i)


class VantaEContext124:
    RETURN_TYPES = ('MODEL',)
    FUNCTION = 'apply'
    CATEGORY = 'Vanta'

    @classmethod
    def INPUT_TYPES(cls):
        return {'required': {'model': ('MODEL',), 'frames': ('INT', {'min': 125, 'max': 3592})}}

    def apply(self, model, frames):
        clone = model.clone()
        base = clone.model_options['transformer_options']['optimized_attention_override']
        import os
        aligned = os.environ.get('VANTA_E_SINGLE_V5') == '1'
        context = _EContextAttention(base, frames, aligned=aligned)
        if aligned:
            _install_projection(clone, context)
        clone.set_model_optimized_attention(context)
        return (clone,)
