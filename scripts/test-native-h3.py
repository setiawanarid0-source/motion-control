"""CPU-only parity check against the same ComfyUI revision as the worker.
Run with the pinned ComfyUI checkout on PYTHONPATH. No model files required.
"""
import sys
import unittest
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / 'vast'))
sys.argv[1:] = ['--cpu']
import comfy.options
comfy.options.enable_args_parsing()
import torch
import comfy.model_management
import comfy.ops
from comfy.ldm.minimax import model as h3
from comfy.model_patcher import ModelPatcher
from native_h3 import VantaNativeH3Memory, _DenseBlock

sys.argv[1:] = []


def make_block(dtype):
    block = h3.DiTBlock(64, 5, 128, 96, 32, 1e-6, 1e-6, dtype=dtype, device='cpu',
                        operations=comfy.ops.disable_weight_init)
    for p in block.parameters():
        p.uniform_(-0.12, 0.12)
    return block.requires_grad_(False)


class NativeMemory(unittest.TestCase):
    @torch.inference_mode()
    def test_dense_math(self):
        torch.manual_seed(17)
        for dtype in [torch.float32, torch.bfloat16]:
            b = make_block(dtype)
            for n in [11, 39, 62]:
                x, t = torch.randn(n, 64, dtype=dtype), torch.randn(3, 32, dtype=dtype)
                segs = [(0, 3, 1), (3, n-4, torch.arange(n-7) % 9), (n-4, n, 2)]
                rope = h3.rope_rotation_table(torch.randn(n, 96), dtype)
                ref = b(x.clone(), t, segs, rope)
                shapes, tiles = [], []
                original = h3.optimized_attention

                def observe(q, k, v, heads, **kwargs):
                    shapes.append((q.tensor.shape, k.tensor.shape, v.tensor.shape, heads))
                    return original(q, k, v, heads, **kwargs)

                def tile(module, inputs):
                    tiles.append(len(inputs[0]))

                hooks = [m.register_forward_pre_hook(tile) for m in [b.attn.qkv_proj, b.attn.out_proj, b.mlp]]
                h3.optimized_attention = observe
                try:
                    got = _DenseBlock(b, heads=2, rows=13)({
                        'img': x.clone(), 't_emb': t, 'mod_segments': segs, 'rope_freqs': rope,
                        'transformer_options': {}}, {})['img']
                finally:
                    h3.optimized_attention = original
                    for hook in hooks:
                        hook.remove()
                self.assertEqual(shapes, [((1, h, n, 128),)*3+(h,) for h in [2, 2, 1]])
                self.assertLessEqual(max(tiles), 13)
                torch.testing.assert_close(ref, got, atol=1e-5 if dtype==torch.float32 else .016, rtol=0)
                print(dtype, n, 'max difference', float((ref-got).abs().max()))

    @torch.inference_mode()
    def test_patch_is_local(self):
        m = torch.nn.Module()
        m.diffusion_model = torch.nn.Module()
        m.diffusion_model.blocks = torch.nn.ModuleList([make_block(torch.float32), make_block(torch.float32)])
        patcher = ModelPatcher(m, torch.device('cpu'), torch.device('cpu'))
        patched, = VantaNativeH3Memory().apply(patcher)
        self.assertNotIn('patches_replace', patcher.model_options['transformer_options'])
        self.assertEqual(set(patched.model_options['transformer_options']['patches_replace']['dit']),
                         {('double_block', 0), ('double_block', 1)})
        with self.assertRaises(ValueError):
            VantaNativeH3Memory().apply(patched)

    @torch.inference_mode()
    def test_pinned_dispatch_all_56_heads(self):
        torch.manual_seed(42)
        model = torch.nn.Module()
        core = model.diffusion_model = h3.MiniMaxH3Model(
            hidden_size=64, num_layers=1, token_refiner_num_layers=0, num_attention_heads=56,
            attention_head_dim=128, ffn_hidden_size=96, text_dim=64, time_embed_hidden_size=64,
            time_embed_dim=32, dtype=torch.bfloat16, device='cpu', operations=comfy.ops.disable_weight_init)
        core.requires_grad_(False)
        for p in core.parameters():
            p.uniform_(-.08, .08)
        core.rope.inv_freq.fill_(.6)
        patcher = ModelPatcher(model, torch.device('cpu'), torch.device('cpu'))
        patched, = VantaNativeH3Memory().apply(patcher)
        guide = torch.empty(1, 24, 3, 4, 6)
        layout = h3.PackedLayout(4, 3, 4, 6, 3, keyframes=[{'resolved_frame_index': 0, 'latent': guide}])
        x = torch.randn(layout.seq_len, 64, dtype=torch.bfloat16)
        t = torch.randn(2, 32, dtype=torch.bfloat16)
        segments = [(a, b, h3.SEG_TAG[kind]) for a, b, kind in layout.segments]
        expected = core._run_blocks(x.clone(), t, segments, layout, {})
        calls = []
        hook = core.blocks[0].attn.qkv_proj.register_forward_pre_hook(lambda m, args: calls.append(len(args[0])))
        try:
            actual = core._run_blocks(x.clone(), t, segments, layout, patched.model_options['transformer_options'])
        finally:
            hook.remove()
        self.assertEqual(calls, [len(x)]*7)
        torch.testing.assert_close(actual, expected, rtol=0, atol=.016)
        print('56 heads, full attention length', len(x), 'max difference', float((actual-expected).abs().max()))

    def test_packed_video_rows(self):
        latent = torch.empty((1, 24, 142, 120, 68), device='meta')
        layout = h3.PackedLayout(0, 142, 120, 68, 0, keyframes=[{'resolved_frame_index': 0, 'latent': latent}])
        self.assertEqual(layout.seq_len, 579360)


if __name__ == '__main__':
    unittest.main()
