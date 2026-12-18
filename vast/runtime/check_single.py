"""Validate a full 30 s E timeline on the pinned CPU runtime. No weights, queue or sampling."""
import asyncio
from importlib import import_module
from unittest.mock import patch
import numpy as np
import json
from pathlib import Path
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


async def check(tmp):
    fixture = json.loads(Path(__file__).with_name('single-check.json').read_text())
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
    await nodes.init_extra_nodes(init_api_nodes=False)
    catalog = nodes.NODE_CLASS_MAPPINGS
    graph = worker.visual_graph(fixture, worker.hybrid_graph(fixture, catalog), catalog)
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
    # Exercise actual VHS and the three CPU padding nodes without invoking H3.
    def read(key, **edges):
        node = graph[str(key)]
        obj = catalog[node['class_type']]()
        return getattr(obj, obj.FUNCTION)(**{**node['inputs'], **edges})[0]
    # Use synthetic masks in the actual input node. No person model or H3.
    package = catalog['VantaEGuide'].__module__.rsplit('.', 1)[0]
    scene = import_module(package + '.single_scene')
    fabric = import_module(package + '.fabric_lock')
    compact = import_module(package)
    version = graph['490']['inputs']['fabric_lock']
    assert version == fixture['spec']['fabricLock'] == 'photo-fabric-v1'
    # Confirm the new optional port binds the photo even on a silent job.
    with patch.object(fabric, 'frames', return_value=iter([b'frame'])) as lock:
        assert list(compact.fabric_stream([], tmp/'guide.mp4', 72, 128, version)) == [b'frame']
        lock.assert_called_once_with([], tmp/'photo.png', 72, 128)

    def masks(stack, root):
        def mask(rgb, i=None):
            result = np.zeros(rgb.shape[:2], np.float32)
            result[32:, 15:50] = 1
            return result if i is None else (result, np.zeros_like(result))
        return mask
    before = (tmp / 'guide.mp4').read_bytes()
    real = scene.build
    with patch.object(scene, 'build', side_effect=lambda *args: real(*args, models=masks)) as build:
        audio = read(1004)
        assert audio['waveform'].shape[-1] > 0
        video = read(1000)
    build.assert_called_once()
    assert before != (tmp / 'guide.mp4').read_bytes()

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
