"""Validate a full 30 s E timeline on the pinned CPU runtime. No weights, queue or sampling."""
import asyncio
import os
from importlib import import_module
from unittest.mock import patch
import numpy as np
import json
from pathlib import Path
import shutil
import subprocess
import tempfile

import comfy.options
comfy.options.enable_args_parsing()
import execution
import folder_paths
import nodes
import server
import torch
from app.assets.manager import default_asset_manager
from PIL import Image

import worker


def check_context(catalog):
    from comfy.ldm.minimax.model import PackedLayout
    from comfy.ldm.modules.attention import (AttentionTensorContainer, attention_pytorch,
                                             optimized_attention)
    from comfy.model_patcher import ModelPatcher
    import copy
    from types import SimpleNamespace

    class Stub:
        set_model_optimized_attention = ModelPatcher.set_model_optimized_attention

        def __init__(self):
            self.model_options = {'transformer_options': {}}

        def clone(self):
            return copy.deepcopy(self)

    src = Stub()
    src.set_model_optimized_attention(attention_pytorch)
    base = src.model_options['transformer_options']['optimized_attention_override']
    cls = catalog['VantaEContext124']
    node = cls()
    torch.manual_seed(17)
    for frames in (125, 175, 192, 264, 312, 361, 504, 552, 648, 720):
        model, = node.apply(src, frames)
        options = model.model_options['transformer_options']
        assert src.model_options['transformer_options']['optimized_attention_override'] is base
        t = 2 + 5 * ((frames - 5 + 16) // 17)
        refs = [dict(kind='image', latent_h=2, latent_w=4),
                dict(kind='video_audio', latent_t=t, latent_h=2, latent_w=2, ref_audio_t=2)]
        layout = PackedLayout(5, t, 2, 2, 2, refs=refs)
        options['minimax_h3_layout'] = layout

        def call(q, k, v):
            return optimized_attention(*(AttentionTensorContainer(x) for x in (q, k, v)), 2,
                                       skip_reshape=True, mask=None, transformer_options=options)

        # The dense oracle below uses just one spatial cell per time step.
        # Real H3 never creates this matrix.
        n = layout.seq_len
        q, k, v = torch.randn(3, 1, 2, n, 8)
        oracle = torch.ones(n, n, dtype=torch.bool)
        picture, video = [(a,b) for a,b,kind in layout.segments if kind == 'ref_img']
        target = layout.segments[-1][0]
        ends = torch.tensor(([1,4,4,4,4] * t)[:t]).cumsum(0)
        starts = torch.cat([torch.zeros(1, dtype=ends.dtype), ends[:-1]])
        low = ((starts+ends-124)//2).clamp(0, int(ends[-1])-124)
        allowed = (starts[None,:] >= low[:,None]) & (ends[None,:] <= low[:,None]+124)
        assert allowed.diagonal().all()
        oracle[target:,video[0]:video[1]] = allowed
        expected = torch.nn.functional.scaled_dot_product_attention(q,k,v,attn_mask=oracle)
        actual = call(q,k,v)
        torch.testing.assert_close(actual,expected.transpose(1,2).reshape(1,n,16),atol=2e-6,rtol=1e-5)
        other = v.clone()
        other[:,:,video[1]-1] += 10
        later = call(q,k,other)
        assert torch.equal(actual[:,target],later[:,target]) and not torch.equal(actual[:,-1],later[:,-1])
        other = v.clone()
        other[:,:,picture[0]:picture[1]] += 10
        assert (call(q,k,other)[:,target:]-actual[:,target:]).abs().sum(-1).gt(0).all()
        short = call(q[:,:,:5],k[:,:,:5],v[:,:,:5])
        torch.testing.assert_close(short,attention_pytorch(q[:,:,:5], k[:,:,:5], v[:,:,:5], 2, skip_reshape=True))
    print('PASS adaptive reference attention on real H3 layouts, one-cell CPU oracle, photo and driver isolation')


def check_packed_schedule(visual):
    """CPU stand-in for the pinned INT8 launch interface, never a CUDA timing test."""
    from dataclasses import make_dataclass
    from types import SimpleNamespace

    size = 39893
    fields = 'q q_scale k v k_scale v_scale input_dtype original_head_dim cta_k attention_scale attn_mask'
    packed = make_dataclass('Packed', fields.split())(
        torch.randint(-100, 100, (1, 2, size, 128), dtype=torch.int8),
        torch.randn(1, 2, ((size+127)//128)*32),
        object(), object(), object(), object(), torch.float32, 128, 128, .125, None)
    runs = [(0, 777, None), (777, 18444, (64, 64, 160, 600)),
            (18444, 19333, (64, 128, 224, 600)), (19333, size, (64, 504, 600, 600))]
    for aligned in (False, True):
        lengths = []
        expected = [(a, b, lo, hi, scope) for first, stop, scope in runs
                    for a, b, lo, hi in visual._context_tiles(first, stop, aligned)]
        def prepare(row, scale):
            assert scale == .125 and row.shape == (1, 2, 2, size) and row.stride(2) == 0
            return row[0:1, 0:1, 0].clone()
        def consume(tile):
            a, b, lo, hi, scope = expected[len(lengths)]
            assert not any(getattr(tile, k) is not getattr(packed, k) for k in ('k','v','k_scale','v_scale'))
            assert torch.equal(tile.q_scale, packed.q_scale[:, :, lo*32:hi*32])
            assert tile.q.is_contiguous() and tile.q_scale.is_contiguous()
            assert torch.equal(tile.q, packed.q[:, :, lo*128:b])
            if scope:
                assert torch.equal(tile.attn_mask, visual._key_bias(scope, size, 'cpu')[:,:,0])
            else:
                assert tile.attn_mask is None
            lengths.append(tile.q.shape[2])
            return tile.q.float()
        backend = SimpleNamespace(_prepare_attn_mask=prepare, int8_attention_from_prequantized=consume)
        actual = visual._packed_context(packed, runs, backend, aligned=aligned)
        assert torch.equal(actual, packed.q.transpose(1, 2).flatten(2).float())
        if not aligned:
            before = lengths
        else:
            assert len(lengths) == len(before) and sum(lengths) < sum(before) and max(lengths) <= 8192
    for start in range(128):
        for count in (1, 128, 8191, 8192, 8193, 16384, 16385, 17000):
            plan = list(visual._context_tiles(start, start+count, True))
            assert len(plan) == (count+8191)//8192
            cursor = start
            for a, b, lo, hi in plan:
                assert a == cursor and a < b and lo == a//128 and hi == (b+127)//128
                cursor = b
            assert cursor == start + count
    print('PASS packed Q rows, scale alignment, scope resets and both sides of tile boundaries')


def check_mask_geometry(scene):
    """Use the production mask reader with synthetic detector responses."""
    from contextlib import ExitStack, nullcontext
    from types import SimpleNamespace as Obj

    def plane(values, contiguous=True):
        def view():
            assert contiguous, 'unsafe numpy_view was reached'
            return values
        h, w = values.shape
        return Obj(height=h, width=w, is_contiguous=lambda: contiguous, numpy_view=view)

    parts = Obj(labels=['background', 'hair', 'body-skin', 'face-skin', 'clothes', 'others'])
    body = Obj()
    vision = Obj(ImageSegmenter=Obj(create_from_model_path=lambda _: nullcontext(parts)),
                 PoseLandmarker=Obj(create_from_options=lambda _: nullcontext(body)),
                 PoseLandmarkerOptions=Obj, RunningMode=Obj(VIDEO=1))
    modules = {'mediapipe': Obj(__version__='0.10.32', __file__='guide_packages/mediapipe/__init__.py',
                                ImageFormat=Obj(SRGB=1), Image=lambda image_format, data: data),
               'mediapipe.tasks.python': Obj(vision=vision, BaseOptions=Obj)}
    point = Obj(x=.9, y=.5, visibility=1.)
    with ExitStack() as stack, patch.dict('sys.modules', modules):
        mask = scene.person_models(stack, Path('.'))
        for i, w in enumerate((357, 358, 359, 360)):
            rgb = np.arange(40*w*3, dtype=np.uint8).reshape(40, w, 3)
            expected = np.pad(rgb, ((0,0), (0,360-w), (0,0)), mode='edge')
            rows = np.linspace(.8, 1, 360, dtype=np.float32)[None,:].repeat(40, axis=0)

            def detect(image, time):
                assert time == i * 1000 // 24 and np.array_equal(image, expected)
                return Obj(segmentation_masks=[plane(rows)], pose_landmarks=[[point]*33])

            body.detect_for_video = detect
            with patch.object(scene.cv, 'line', wraps=scene.cv.line) as draw:
                result = mask(rgb, i)
                assert draw.call_args.args[1:3] == ((324, 20), (324, 20))
            assert np.array_equal(result, rows[:, :w])
            assert not np.shares_memory(result, rows)

        for index in (None, 4):
            bad = plane(rows, contiguous=False)
            parts.segment = lambda image: Obj(confidence_masks=[bad]*6)
            body.detect_for_video = lambda image, time: Obj(segmentation_masks=[bad])
            try:
                mask(rgb, index)
            except ValueError as exc:
                assert str(exc) == 'mask_layout'
            else:
                raise AssertionError('non-contiguous float mask accepted')
    # A detached semantic patch is not a garment. Protect the silhouette,
    # tracked bones and visible fingertips. The camera still gets #246's mask.
    prob = np.zeros((40, 358), dtype=np.float32)
    prob[10:20, 10:20] = .95
    binary = (prob > .45).astype(np.uint8)
    missing = np.zeros_like(binary)
    missing[10, 80] = 1
    repair = np.zeros_like(binary, dtype=bool)
    repair[10, [20, 30, 81, 325]] = True
    point = Obj(x=.9, y=.25, visibility=.8)
    expected = prob.copy()
    expected[repair] = 1.
    filtered, camera = scene.repair_masks(prob, binary, missing, repair, np.ones_like(prob), [point], 1, 360)
    assert np.array_equal(camera, expected)
    expected[10, 30] = 0
    assert np.array_equal(filtered, expected)
    print('PASS E pose alignment, crop, landmark coordinates and unsafe mask rejection')


async def check(tmp):
    with patch.object(worker, 'WORK', tmp):
        assert 'SIGABRT' in str(worker.process_error(-6, None, '1004'))
        assert 'thread' not in str(worker.process_error(-6, None, '1004'))
        (tmp / 'comfy.log').write_text('pthread_create failed PRIVATE_TEST_PATH')
        detail = str(worker.process_error(-6, None, '1004'))
        assert 'thread' in detail and 'node 1004' in detail and 'PRIVATE_TEST_PATH' not in detail
        (tmp / 'comfy.log').unlink()
    fixture = json.loads(Path(__file__).with_name('single-check.json').read_text())
    fixture['spec']['revision'] = worker._TRACE_REVISION
    assert os.environ.get('VANTA_E_SINGLE_V5') == '1'
    fixture['graph']['e_context'] = dict(class_type='VantaEContext124', inputs=dict(model=['8',0], frames=720))
    fixture['graph']['1010']['inputs']['model'] = ['e_context', 0]
    folder_paths.set_input_directory(str(tmp))
    folder_paths.set_temp_directory(str(tmp))
    for name in fixture['models']:
        path = tmp / name
        path.parent.mkdir(parents=True, exist_ok=True)
        path.touch()
        folder_paths.add_model_folder_path(path.parent.name, str(path.parent))
    Image.new('RGB', (72, 128)).save(tmp / 'photo.png')
    subprocess.run(['ffmpeg', '-v', 'error', '-f', 'lavfi', '-i', 'testsrc2=size=96x128:rate=24',
                    '-f', 'lavfi', '-i', 'sine=frequency=440:sample_rate=48000', '-t', '30',
                    '-c:v', 'libx264', '-threads', '1', '-c:a', 'aac', str(tmp / 'guide.mp4')], check=True)
    server.PromptServer(asyncio.get_running_loop(), default_asset_manager())
    observer = worker.GraphTrace(fixture)
    env = {}
    with patch.object(worker, 'WORK', tmp):
        observer.open(env)
    assert 'VANTA_E_TRACE' in env
    with patch.dict(os.environ, env):
        await nodes.init_extra_nodes(init_api_nodes=False)
    assert getattr(execution.execute, '_vanta_observed', False)
    catalog = nodes.NODE_CLASS_MAPPINGS
    graph = worker.visual_graph(fixture, worker.hybrid_graph(fixture, catalog), catalog)
    assert graph['1010']['inputs']['model'] == ['e_context', 0] and graph['e_context']['inputs']['model'] == ['8', 0]
    assert worker.visual_counts(graph) == {'photo': 2, 'guide': 1, 'joins': 0}
    assert sum(n['class_type'] == 'SamplerCustomAdvanced' for n in graph.values()) == 1
    # Use the actual pinned Comfy handler. It can bind existing readers but
    # must never change the prompt or touch input bytes before execution.
    original = json.dumps(graph, sort_keys=True)
    raw = (tmp / 'guide.mp4').read_bytes()
    native = catalog.copy()
    req = server.PromptServer.instance.trigger_on_prompt({'prompt': graph})
    assert json.dumps(req['prompt'], sort_keys=True) == original
    assert catalog['VHS_LoadAudioUpload'] is not native['VHS_LoadAudioUpload']
    assert (tmp / 'guide.mp4').read_bytes() == raw
    valid, errors, outputs, details = await execution.validate_prompt('single-check', graph, None)
    assert valid and not errors and not details and outputs == ['490'], (errors, outputs, details)
    # Exercise the actual pinned executor, including cache handling and
    # resolved tensors. No weights, generation, rent or network traffic.
    probe = {'30':dict(class_type='LoadImage',inputs={'image':'photo.png'}),
             '33':dict(class_type='ImageScale',inputs=dict(image=['30',0],width=36,height=64,
                                                         crop='disabled',upscale_method='nearest-exact'))}
    observer.graph = probe
    observer.phase = 'run'
    runner = execution.PromptExecutor(server.PromptServer.instance, cache_type=execution.CacheType.NONE,
                                      cache_args={'ram':0, 'ram_inactive':0})
    run = await runner.execute_async(probe, 'trace-cpu', execute_outputs=['33'])
    assert run.success
    observation = observer.snapshot(True)
    assert observation['finished'] == ['30','33'], observation
    assert observation['edges'] == [['30',0,'33','image','1x128x72x3','1x128x72x3',None]], observation
    assert 'photo.png' not in json.dumps(observation)
    broken = json.loads(original)
    broken['e_context']['inputs']['model'] = ['40',0]
    ok, err, _, details = await execution.validate_prompt('invalid-port', broken, None)
    assert not ok and details
    observer.graph = broken
    observer.phase = 'validation'
    from types import SimpleNamespace
    observer.validation(SimpleNamespace(json=lambda:dict(node_errors=details,error=err)), {})
    report = observer.snapshot(True)
    assert (report['node'], report['port'], report['reason']) == ('e_context','model','return_type_mismatch'), report
    assert any(link[:4]==['40',0,'e_context','model'] for link in report['edges'])
    observer.close()
    print('PASS E v5 executor captured real image ports and a rejected SAMPLER to MODEL connection')
    candidate = json.loads(json.dumps(graph))
    candidate['1010']['inputs']['model'] = candidate.pop('e_context')['inputs']['model']
    ok, err, outputs, details = await execution.validate_prompt('archived-v4', candidate, None)
    assert ok and not err and not details and outputs == ['490'], (err, outputs, details)
    check_context(catalog)
    check_packed_schedule(import_module(catalog['VantaEContext124'].__module__))
    # Exercise actual VHS and the three CPU padding nodes without invoking H3.
    def read(key, **edges):
        node = graph[str(key)]
        obj = catalog[node['class_type']]()
        return getattr(obj, obj.FUNCTION)(**{**node['inputs'], **edges})[0]
    # Use the production interpreter boundary and real FFmpeg pipeline.
    # Only the person model is a fixture. Never download owner media.
    package = catalog['VantaEGuide'].__module__.rsplit('.', 1)[0]
    reader = import_module(package + '.workflow_guide')
    check_mask_geometry(import_module(package + '.single_scene'))
    isolated = tmp / 'test-node'
    isolated.mkdir()
    shutil.copy(reader._ROOT / 'workflow_guide.py', isolated)
    shutil.copy(reader._ROOT / 'single_scene.py', isolated / 'original_scene.py')
    scene = isolated / 'single_scene.py'
    with patch.object(reader, '_ROOT', isolated):
        scene.write_text("""
def mask():
    raise RuntimeError('PRIVATE_TEST_PATH')
def build(photo, video, output, *args):
    i = 12
    output.write_bytes(b'partial')
    mask()
""")
        try:
            read(1004)
        except RuntimeError as exc:
            assert 'mask, RuntimeError, frame 13/720' in str(exc) and 'PRIVATE_TEST_PATH' not in str(exc)
        else:
            raise AssertionError('reader exception ignored')
        assert reader._ready is None and (tmp / 'guide.mp4').read_bytes() == raw
        assert not list(tmp.glob('.motion-*'))
        # A native abort must neither take down ComfyUI nor feed unprepared
        # or partially written frames to VHS. Do not leak stderr in History.
        scene.write_text("""
import os, resource, sys
def build(photo, video, output, *args):
    output.write_bytes(b'partial')
    resource.setrlimit(resource.RLIMIT_CORE, (0, 0))
    print('pthread_create failed PRIVATE_TEST_PATH', file=sys.stderr, flush=True)
    os.abort()
""")
        try:
            read(1004)
        except RuntimeError as exc:
            assert 'SIGABRT' in str(exc) and 'thread' in str(exc) and 'PRIVATE_TEST_PATH' not in str(exc)
        else:
            raise AssertionError('native failure passed through to VHS')
        assert reader._ready is None and (tmp / 'guide.mp4').read_bytes() == raw
        assert not list(tmp.glob('.motion-*'))
        print('PASS node 1004 survived SIGABRT, preserved input and rejected partial guide')
        scene.write_text("""
import os, numpy as np
from original_scene import build as real
def masks(stack, root):
    def mask(rgb, i=None):
        result = np.zeros(rgb.shape[:2], np.float32)
        result[32:, 15:50] = 1
        return result
    return mask
def build(*args):
    assert os.environ['CUDA_VISIBLE_DEVICES'] == ''
    assert os.environ['OPENBLAS_NUM_THREADS'] == '1'
    return real(*args, models=masks)
""")
    with patch.object(reader, '_ROOT', isolated), patch.object(reader, '_single', wraps=reader._single) as build:
        audio = read(1004)
        assert audio['waveform'].shape[-1] > 0
        video = read(1000)
    build.assert_called_once()
    assert raw != (tmp / 'guide.mp4').read_bytes()

    assert video.shape == (720, 128, 96, 3)
    last = read(1001, image=video)
    guide = read(1003, image1=video, image2=read(1002, image=last))
    assert guide.shape[0] == graph['1005']['inputs']['length'] == 736
    assert torch.equal(guide[:720], video) and torch.equal(guide[720:], video[-1:].expand(16, -1, -1, -1))
    assert graph['1004']['inputs']['duration'] == 30
    parts = read('vast_part_0', images=guide)
    assert len(parts) == 1 and parts[0][1] == 720
    assert graph['490']['inputs']['output_frames'] == 1800
    print('PASS single E CPU validation, 720 real frames, 16 trimmed, one sampler and one MP4 output')

    # VHS interprets only mono and stereo correctly. Exercise the E-only
    # downmix on the real FFmpeg + pinned reader in this CPU container.
    surround = tmp / 'surround.mp4'
    downmix = tmp / 'stereo.mp4'
    subprocess.run(['ffmpeg', '-v', 'error', '-f', 'lavfi', '-i', 'testsrc2=size=96x128:rate=24',
                    '-f', 'lavfi', '-i', 'anullsrc=r=48000:cl=5.1', '-t', '1',
                    '-c:v', 'libx264', '-threads', '1', '-c:a', 'aac', str(surround)], check=True)
    with patch.object(reader, '_ROOT', isolated):
        result = reader._single(tmp / 'photo.png', surround, downmix, 96, 128, 24, True)
    assert result['tracked'] == 24
    audio, duration = native['VHS_LoadAudioUpload']().load_audio(audio='stereo.mp4', start_time=0, duration=1)
    assert audio['waveform'].shape == (1, 2, 48000) and abs(duration - 1) < 1 / 24
    print('PASS surround source decoded by VHS as one second of stereo')

    # All four legacy E selections share these two VHS readers. Use a
    # separate, unaligned source to exercise the real lazy 30 -> 24 fps path.
    media = import_module(package + '.workflow_inputs')
    path = tmp / 'guide.mp4'
    subprocess.run(['ffmpeg', '-y', '-v', 'error', '-f', 'lavfi', '-i', 'testsrc2=size=94x122:rate=30',
                    '-f', 'lavfi', '-i', 'sine=frequency=440:sample_rate=48000', '-t', '1',
                    '-c:v', 'libx264', '-threads', '1', '-c:a', 'aac', str(path)], check=True)
    raw = path.read_bytes()
    reader = media.Inputs(dict(mode='video', convertToSrgb=False, driverContentWidth=94,
                               driverContentHeight=122, driverWidth=96, driverHeight=128,
                               frames=24, hasAudio=True), tmp)
    with patch.object(media, 'prepare_e_guide', wraps=media.prepare_e_guide) as convert:
        reader.bind(native)
        assert path.read_bytes() == raw
        sound, _ = native['VHS_LoadAudioUpload']().load_audio(audio='guide.mp4', start_time=0, duration=1)
        assert sound['waveform'].shape[-1] > 0
        args = dict(video='guide.mp4',force_rate=24,format='None',custom_height=0,
                    custom_width=0,select_every_nth=1,frame_load_cap=0,skip_first_frames=0)
        images = native['VHS_LoadVideo']().load_video(**args)[0]
        assert images.shape == (24,128,96,3)
        convert.assert_called_once()
    print('PASS actual VHS audio before video, 24 frames, 96x128, one conversion')


if __name__ == '__main__':
    torch.set_num_threads(2)
    with tempfile.TemporaryDirectory() as work:
        asyncio.run(check(Path(work)))
