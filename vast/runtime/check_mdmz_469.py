"""Small initialized H3 on CPU. No checkpoint, rental, prompts or external API."""
import os
from types import SimpleNamespace
from unittest.mock import patch

import torch
from comfy_execution.utils import CurrentNodeContext


def check_sampler(catalog):
    import sys
    node = catalog['VantaMdmz469']
    opt = sys.modules[node.__module__]
    h3 = opt.h3
    torch.manual_seed(1904)
    model = h3.MiniMaxH3Model(hidden_size=32, num_layers=2, token_refiner_num_layers=0,
        num_attention_heads=2, attention_head_dim=64, ffn_hidden_size=64,
        latents_dim=4, audio_latents_dim=4, text_dim=32, time_embed_hidden_size=32,
        time_embed_dim=24, rope_inv_freq_len=8, dtype=torch.float32,
        device='cpu', operations=torch.nn).eval().requires_grad_(False)
    model.rope.inv_freq.copy_(torch.linspace(.2, 1, 8))
    untouched = (h3._mod_scale_shift, h3.rope_rotation_table, model._forward, model.blocks[0].forward)
    x = [torch.randn(1, 4, 3, 4, 6), torch.randn(1, 4, 2, 3)]
    context = torch.randn(1, 6, 32)
    sigmas = torch.linspace(1, 0, 21)

    def payload(audio):
        refs = [dict(kind='image', latent_h=4, latent_w=4),
                dict(kind='video', latent_t=3, latent_h=4, latent_w=6, ref_audio_t=0)]
        if audio:
            refs.append(dict(kind='audio', ref_audio_t=4))
        return dict(layout=h3.PackedLayout(6, 3, 4, 6, 3, refs=refs), refs=refs, seed=42,
                    cond_video_latents=[torch.randn(1,4,1,4,4), torch.randn(1,4,3,4,6)],
                    cond_audio_latents=[torch.randn(1,4,2,4)] if audio else [])

    class Guider:
        model_options = {'transformer_options': {}}
        model_patcher = SimpleNamespace(get_model_object=lambda name: SimpleNamespace(latent_dimensions=3))

        def sample(self, noise, latent, sampler, steps, **kwargs):
            opts = self.model_options['transformer_options']
            assert steps is sigmas and sampler is marker and kwargs['seed'] == 42
            for i in range(20):
                if fail and i == 2:
                    raise InterruptedError('controlled cancellation')
                t = sigmas[i:i+1] * 1000
                # Change both target streams on every call. Only reference rows
                # and the position table may be reused.
                target = [z + i / 31 for z in x]
                baseline = model(target, t, context, {}, cond)
                actual = model(target, t, context, opts, cond)
                assert all(torch.equal(u.view(torch.int32), v.view(torch.int32))
                           for u, v in zip(baseline, actual)), i
                assert 'patches_replace' not in opts
            return latent

    marker = object()
    guider = Guider()
    noise = SimpleNamespace(seed=42, generate_noise=lambda latent: torch.zeros_like(x[0]))
    inputs = (noise, guider, marker, sigmas, {'samples': x[0]})
    for audio, fail in [(True, False), (False, False), (True, True)]:
        run = opt._Run()
        cond = payload(audio)
        with (torch.inference_mode(), CurrentNodeContext('test', '469'),
              patch.object(opt, '_Run', return_value=run),
              patch('latent_preview.prepare_callback', return_value=None)):
            try:
                output = node().sample(*inputs)
                assert not fail and len(output) == 2 and torch.equal(output[0]['samples'], x[0])
            except InterruptedError:
                assert fail
        count = 1 if fail else 19
        assert run.hits == dict(video=count, audio=count if audio else 0, rope=count), run.hits
        assert not run.cache and guider.model_options == {'transformer_options': {}}
        assert untouched == (h3._mod_scale_shift, h3.rope_rotation_table, model._forward, model.blocks[0].forward)
        print('PASS MDMZ 469 H3 CPU, audio / interruption / hits', audio, fail, run.hits)

    # Same geometry does not imply same reference or same seed.
    run = opt._Run()
    view = opt._View(model, run)
    device = torch.device('cpu')
    previous = view._cond_video_rows(cond, device)
    for change in ['seed', 'visual_cond_noise_aug', 'inplace', 'replace']:
        if change == 'inplace':
            cond['cond_video_latents'][0].add_(1.)
        elif change == 'replace':
            cond['cond_video_latents'][0] = torch.randn_like(cond['cond_video_latents'][0])
        else:
            cond[change] = 123 if change == 'seed' else 0.85
        result = view._cond_video_rows(cond, device)
        assert not torch.equal(previous, result)
        assert torch.equal(result, model._cond_video_rows(cond, device))
        previous = result
    pos = cond['layout'].position_ids
    for dtype in [torch.float32, torch.bfloat16, torch.float16]:
        for _ in range(2):
            pos.add_(.125)
            table = view.rotation((pos, device), dtype)
            assert torch.equal(table, h3.rope_rotation_table(model.rope_freqs(pos, device), dtype))
    assert sum(run.hits.values()) == 0
    run.close()
    for env, node_id in [('{}', '469'), (os.environ['VANTA_NODE_INPUTS'], '468')]:
        with patch.dict(os.environ, VANTA_NODE_INPUTS=env), CurrentNodeContext('bad', node_id):
            try:
                node().sample(*inputs)
            except ValueError:
                continue
            raise AssertionError('accepted unrelated graph')
    print('PASS MDMZ 469 cache invalidation, cleanup, node and workflow isolation')
