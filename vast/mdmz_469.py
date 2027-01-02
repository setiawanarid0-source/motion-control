"""One private H3 sampling call. Loaded only by the separate MDMZ 469 worker."""
from copy import copy
import json
import logging
import os
from types import FunctionType

import torch
import comfy.model_patcher
import comfy.model_prefetch
import comfy.patcher_extension as extension
from comfy.ldm.minimax import model as h3

# No new install or model download. If this runtime lacks Triton, keep the
# original arithmetic. In particular do not substitute a single-rounded FMA.
try:
    import triton
    import triton.language as tl
    from triton.errors import TritonError
except (ImportError, OSError):
    triton = None


if triton is not None:
    @triton.jit
    def _scale_shift(values, factors, offsets, count, WIDTH: tl.constexpr, BLOCK: tl.constexpr):
        i = tl.program_id(0).to(tl.int64) * BLOCK + tl.arange(0, BLOCK)
        keep = i < count
        col = i % WIDTH
        x = tl.load(values + i, keep, 0.).to(tl.float32)
        a = tl.load(factors + col).to(tl.float32)
        b = tl.load(offsets + col).to(tl.float32)
        # Match the original mul_ store then add_ read. Explicit CUDA rounding
        # keeps the backend from contracting or flushing tiny BF16 values.
        rounded = tl.inline_asm_elementwise(
            "mul.rn.f32 $0, $1, $2;", constraints="=f,f,f", args=[x, a],
            dtype=tl.float32, is_pure=True, pack=1)
        rounded = rounded.to(values.dtype.element_ty, fp_downcast_rounding="rtne")
        y = tl.inline_asm_elementwise(
            "add.rn.f32 $0, $1, $2;", constraints="=f,f,f", args=[rounded.to(tl.float32), b],
            dtype=tl.float32, is_pure=True, pack=1)
        y = y.to(values.dtype.element_ty, fp_downcast_rounding="rtne")
        tl.store(values + i, y, keep)


def _launch(x, factor, shift):
    n = x.numel()
    _scale_shift[(triton.cdiv(n, 1024),)](x, factor, shift, n, x.shape[1], 1024,
                                         enable_fp_fusion=False)


def _version(t):
    # The pinned sampler creates inference tensors with no version counter.
    # They are read-only throughout this single positive conditioning branch.
    return None if t.is_inference() else t._version


def _local_function(fn, **replacements):
    """Reuse the pinned function and all its defaults, never edit its globals."""
    if not replacements.keys() <= set(fn.__code__.co_names):
        raise RuntimeError("Versi internal H3 berbeda dari versi MDMZ 469.")
    return FunctionType(fn.__code__, {**fn.__globals__, **replacements},
                        fn.__name__, fn.__defaults__, fn.__closure__)


class _Run:
    """Bounded to one #469 invocation. No carry-over to another seed or prompt."""
    def __init__(self):
        self.cache = {}
        self.hits = dict(video=0, audio=0, rope=0)
        self.checked = {}
        self.fused = 0

    def constant(self, name, tensors, settings, build):
        # Strong references prevent identity reuse. New/reordered tensors,
        # weights, dtype, device, position grid, seed or noise invalidate.
        key = (settings, tuple((id(t), _version(t), t.device, t.dtype, tuple(t.shape),
                                t.stride(), t.data_ptr()) for t in tensors))
        old = self.cache.get(name)
        if old is not None and old[0] == key:
            self.hits[name] += 1
            return old[2]
        self.cache.pop(name, None)
        del old
        # Buffers that outlive a forward must never live in Comfy's temporary
        # allocation graph, whose storage can be reassigned to another layer.
        with comfy.model_prefetch.pause_malloc_graph():
            result = build()
        if result is not None and result.numel() * result.element_size() <= 128 * 1024**2:
            self.cache[name] = (key, tensors, result)
        return result

    def check_kernel(self, x):
        """One small, bitwise comparison before this device/dtype can write h."""
        key = (x.device, x.dtype, x.shape[1])
        if key not in self.checked:
            self.checked[key] = False
            try:
                with comfy.model_prefetch.pause_malloc_graph():
                    with torch.cuda.device(x.device):
                        # Same width and input precision as this checkpoint.
                        probe = torch.arange(x.shape[1], device=x.device, dtype=torch.float32)
                        a = (0.625 + (probe % 37) / 47).to(x.dtype)
                        b = (-0.75 + (probe % 61) / 59).to(x.dtype)
                        y = ((probe % 257 - 128) / 113).to(x.dtype).unsqueeze(0)
                        expected = y.clone().mul_(a).add_(b)
                        _launch(y, a, b)
                        self.checked[key] = torch.equal(y.view(torch.int16), expected.view(torch.int16))
            except torch.cuda.OutOfMemoryError:
                raise
            except (TritonError, RuntimeError, ImportError, OSError, ValueError, TypeError, AttributeError):
                # Only the scratch probe is affected. Never retry a real
                # in-place operation after a partial write.
                logging.warning("MDMZ 469: kernel unavailable, using original H3 scale/shift.")
        return self.checked[key]

    def modulate(self, h, shift, scale, segments):
        if (triton is None or not h.is_cuda or h.ndim != 2 or not h.is_contiguous()
                or h.dtype not in (torch.bfloat16, torch.float16) or not h.shape[1]
                or h.device != shift.device or h.device != scale.device
                or not self.check_kernel(h)):
            return h3._mod_scale_shift(h, shift, scale, segments)
        for start, stop, row in segments:
            if type(row) is not int or stop <= start:
                h3._mod_scale_shift(h, shift, scale, [(start, stop, row)])
                continue
            # The original small row operations include two dtype conversions
            # and the rounded 1+scale. Only the large mul_ and add_ are fused.
            factor = 1.0 + h3._mod_row(scale, row, h.dtype)
            offset = h3._mod_row(shift, row, h.dtype)
            if (factor.shape != (h.shape[1],) or offset.shape != factor.shape
                    or not factor.is_contiguous() or not offset.is_contiguous()):
                h3._mod_scale_shift(h, shift, scale, [(start, stop, row)])
                continue
            _launch(h[start:stop], factor, offset)
            self.fused += 1
        return h

    def wrap(self, executor, *args, **kwargs):
        model = executor.class_obj
        if (type(model) is not h3.MiniMaxH3Model or torch.is_grad_enabled()
                or getattr(executor.original, '__func__', None) is not h3.MiniMaxH3Model._forward
                or executor.idx + 1 != len(executor.wrappers)):
            return executor(*args, **kwargs)
        # This is the last wrapper. The enclosing model.forward retains all
        # original sigma, masking, audio and allocation handling.
        return executor.original.__func__(_View(model, self), *args, **kwargs)

    def close(self):
        self.cache.clear()
        logging.info("MDMZ 469: cache hits video=%d audio=%d RoPE=%d, fused spans=%d",
                     self.hits['video'], self.hits['audio'], self.hits['rope'], self.fused)


class _View:
    """Read-only view of the live H3 model, never patch a module or class."""
    _embed_and_pack = h3.MiniMaxH3Model._embed_and_pack

    def __init__(self, model, run):
        self.model = model
        self.run = run

    def __getattr__(self, name):
        return getattr(self.model, name)

    def _cond_video_rows(self, payload, device):
        tensors = tuple(payload.get('cond_video_latents', ()))
        return self.run.constant('video', tensors,
            (device, self.patch_size, payload.get('seed', 0),
             payload.get('visual_cond_noise_aug', h3.VISUAL_COND_TIMESTEP)),
            lambda: self.model._cond_video_rows(payload, device))

    def _cond_audio_rows(self, payload, device):
        tensors = tuple(payload.get('cond_audio_latents', ()))
        return self.run.constant('audio', tensors,
            (device, payload.get('seed', 0), payload.get('audio_cond_noise_aug', h3.AUDIO_COND_TIMESTEP)),
            lambda: self.model._cond_audio_rows(payload, device))

    @staticmethod
    def rope_freqs(positions, device):
        # Defer both frequency expansion and sin/cos until a real cache miss.
        return positions, device

    def rotation(self, inputs, dtype):
        positions, device = inputs
        return self.run.constant('rope', (positions, self.model.rope.inv_freq), (device, dtype),
            lambda: h3.rope_rotation_table(self.model.rope_freqs(positions, device), dtype))

    def _run_blocks(self, h, t_emb, mod_segments, layout, transformer_options):
        # Keep the pinned loop, including prefetch order and graph boundaries.
        # Replace only its table builder and the two elementwise calls inside
        # DiTBlock. All layers, attention, QKV and outputs execute afresh.
        loop = _local_function(h3.MiniMaxH3Model._run_blocks, rope_rotation_table=self.rotation)
        if transformer_options.get('patches_replace', {}).get('dit'):
            return loop(self, h, t_emb, mod_segments, layout, transformer_options)
        forward = _local_function(h3.DiTBlock.forward, _mod_scale_shift=self.run.modulate)

        def replace(args, callbacks):
            block = self.blocks[args['transformer_options']['block_index']]
            if (type(block) is not h3.DiTBlock or 'forward' in vars(block)
                    or block._forward_pre_hooks or block._forward_hooks):
                return callbacks['original_block'](args)
            return {'img': forward(block, args['img'], args['t_emb'], args['mod_segments'],
                                   args['rope_freqs'], args['transformer_options'])}

        previous = transformer_options.get('patches_replace')
        transformer_options['patches_replace'] = {
            **(previous or {}), 'dit': {('double_block', i): replace for i in range(len(self.blocks))}}
        try:
            return loop(self, h, t_emb, mod_segments, layout, transformer_options)
        finally:
            if previous is None:
                transformer_options.pop('patches_replace', None)
            else:
                transformer_options['patches_replace'] = previous


class VantaMdmz469:
    CATEGORY = 'Vanta/MDMZ'
    RETURN_TYPES = ('LATENT', 'LATENT')
    RETURN_NAMES = ('output', 'denoised_output')
    FUNCTION = 'sample'

    @classmethod
    def INPUT_TYPES(cls):
        return {'required': {'noise': ('NOISE',), 'guider': ('GUIDER',), 'sampler': ('SAMPLER',),
                             'sigmas': ('SIGMAS',), 'latent_image': ('LATENT',)}}

    def sample(self, noise, guider, sampler, sigmas, latent_image):
        from comfy_execution.utils import get_executing_context
        from nodes import NODE_CLASS_MAPPINGS as catalog
        spec = json.loads(os.environ.get('VANTA_NODE_INPUTS', '{}'))
        if (spec.get('mode') != 'mdmz' or spec.get('sampler469') is not True
                or getattr(get_executing_context(), 'node_id', None) != '469'):
            raise ValueError('Sampler 469 hanya untuk MDMZ Optimasi.')
        # No re-encoding, second guider, additional denoise or retry. The
        # existing guider's options remain untouched even on interruption.
        local = copy(guider)
        local.model_options = comfy.model_patcher.create_model_options_clone(guider.model_options)
        run = _Run()
        extension.add_wrapper_with_key(extension.WrappersMP.DIFFUSION_MODEL, 'vanta_mdmz469',
                                       run.wrap, local.model_options, is_model_options=True)
        try:
            return catalog['SamplerCustomAdvanced'].execute(
                noise, local, sampler, sigmas, latent_image).result
        finally:
            run.close()


NODE_CLASS_MAPPINGS = {'VantaMdmz469': VantaMdmz469}
