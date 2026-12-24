"""Memory-bounded dense MiniMax H3 blocks for the Native Guide graph only.

Keep all keys/values for every query. Only independent attention heads and
pointwise operations are scheduled separately. No temporal attention mask.
"""


def _tiles(n, segments, rows):
    for start in range(0, n, rows):
        end = min(start + rows, n)
        local = []
        for a, b, mod in segments:
            left, right = max(a, start), min(b, end)
            if left < right:
                sub = mod if isinstance(mod, int) else mod[left - a:right - a]
                local.append((left - start, right - start, sub))
        yield start, end, local


class _HeadGroup:
    """Reuse the pinned attention's own RoPE, Q/K norms and chosen backend."""
    def __init__(self, block, tiles, shift, scale, first, count):
        src = block.attn
        self.block, self.tiles = block, tiles
        self.shift, self.scale = shift, scale
        self.first, self.heads, self.head_dim = first, count, src.head_dim
        self.q_norm, self.k_norm = src.q_norm, src.k_norm
        self.comfy_attention = src.comfy_attention

    def qkv_proj(self, x):
        from comfy.ldm.minimax import model as h3
        # Keep the original quantized Linear and both LoRAs. Recompute small
        # projections instead of keeping N * 3 * 56 * 128 values resident.
        attn = self.block.attn
        buf = x.new_empty((len(x), 3, self.heads, self.head_dim))
        for start, end, segments in self.tiles:
            h = h3._mod_scale_shift(self.block.norm1(x[start:end]), self.shift, self.scale, segments)
            qkv = attn.qkv_proj(h).reshape(end - start, 3, attn.heads, self.head_dim)
            buf[start:end].copy_(qkv[:, :, self.first:self.first + self.heads])
            del h, qkv
        return buf.flatten(1)

    @staticmethod
    def out_proj(x):
        # The real projection mixes all heads and must run after reassembly.
        return x


class _DenseBlock:
    def __init__(self, block, heads=8, rows=8192):
        self.block, self.heads, self.rows = block, heads, rows

    def __call__(self, args, extra):
        from comfy.ldm.minimax import model as h3
        block, x = self.block, args['img']
        attn = block.attn
        tiles = list(_tiles(len(x), args['mod_segments'], self.rows))
        shift, scale, gate, shift2, scale2, gate2 = block.adaln_proj(args['t_emb'])
        merged = x.new_empty((len(x), attn.heads * attn.head_dim))
        for first in range(0, attn.heads, self.heads):
            h3.comfy.model_management.throw_exception_if_processing_interrupted()
            count = min(self.heads, attn.heads - first)
            group = _HeadGroup(block, tiles, shift, scale, first, count)
            out = h3.Attention.forward(group, x, args['rope_freqs'], args['transformer_options'])
            merged[:, first * attn.head_dim:(first + count) * attn.head_dim].copy_(out)
            del out

        for start, end, segments in tiles:
            h3._mod_gate(x[start:end], gate, attn.out_proj(merged[start:end]), segments)
        del merged
        for start, end, segments in tiles:
            h = h3._mod_scale_shift(block.norm2(x[start:end]), shift2, scale2, segments)
            h3._mod_gate(x[start:end], gate2, block.mlp(h), segments)
            del h
        return {'img': x}


class VantaNativeH3Memory:
    @classmethod
    def INPUT_TYPES(cls):
        return {'required': {'model': ('MODEL',)}}

    RETURN_TYPES = ('MODEL',)
    FUNCTION = 'apply'
    CATEGORY = 'Vanta'

    def apply(self, model):
        from comfy.ldm.minimax import model as h3
        out = model.clone()
        blocks = out.get_model_object('diffusion_model').blocks
        existing = out.model_options.get('transformer_options', {}).get('patches_replace', {}).get('dit', {})
        if not blocks or any(not isinstance(b, h3.DiTBlock) or ('double_block', i) in existing
                             for i, b in enumerate(blocks)):
            raise ValueError('Alissonerdx memerlukan blok MiniMax H3 standar.')
        for i, block in enumerate(blocks):
            out.set_model_patch_replace(_DenseBlock(block), 'dit', 'double_block', i)
        return (out,)
