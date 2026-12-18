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
    def masks(stack, root):
        def mask(rgb, i=None):
            result = np.zeros(rgb.shape[:2], np.float32)
            result[32:, 15:50] = 1
            return result if i is None else (result, np.zeros_like(result))
        return mask
    before = (tmp / 'guide.mp4').read_bytes()
    real = scene.build
    with patch.object(scene, 'build', side_effect=lambda *args: real(*args, models=masks)) as build:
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


if __name__ == '__main__':
    torch.set_num_threads(2)
    with tempfile.TemporaryDirectory() as work:
        asyncio.run(check(Path(work)))
