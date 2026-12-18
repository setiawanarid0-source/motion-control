"""CPU-only Comfy prompt validation. No queue, owner assets, weights or model execution."""
import asyncio
from importlib import import_module
from unittest.mock import patch
import numpy as np
import json
import subprocess
import tempfile
from pathlib import Path

import comfy.options
comfy.options.enable_args_parsing()
import execution
import folder_paths
import nodes
import server
import torch
from PIL import Image
from app.assets.manager import default_asset_manager


async def check(tmp):
    fixture = json.loads(Path(__file__).with_name('fl2va-check.json').read_text())
    graph = fixture['graph']
    folder_paths.set_input_directory(str(tmp))
    folder_paths.set_temp_directory(str(tmp))
    # Only filenames are required for loader drop-down validation.
    for filename in fixture['models']:
        path = tmp / filename
        path.parent.mkdir(parents=True, exist_ok=True)
        path.touch()
        folder_paths.add_model_folder_path(path.parent.name, str(path.parent))
    Image.new('RGB', (72, 128)).save(tmp / 'photo.png')
    subprocess.run(['ffmpeg', '-v', 'error', '-f', 'lavfi', '-i', 'testsrc2=size=160x90:rate=24',
                    '-f', 'lavfi', '-i', 'sine=frequency=440:sample_rate=48000', '-t', '7.5',
                    '-c:v', 'libx264', '-threads', '1', '-c:a', 'aac', str(tmp / 'guide.mp4')], check=True)
    server.PromptServer(asyncio.get_running_loop(), default_asset_manager())
    await nodes.init_extra_nodes(init_api_nodes=False)
    missing = {node['class_type'] for node in graph.values()} - nodes.NODE_CLASS_MAPPINGS.keys()
    assert not missing, missing
    raw = (tmp / 'guide.mp4').read_bytes()
    request = server.PromptServer.instance.trigger_on_prompt({'prompt': graph})
    assert request.get('prompt') is graph and (tmp / 'guide.mp4').read_bytes() == raw
    valid, errors, outputs, details = await execution.validate_prompt('fl2va-check', graph, None)
    assert valid and not errors and not details and outputs == ['490'], (errors, outputs, details)
    from comfy_api.latest._input_impl.video_types import VideoFromFile
    driver = nodes.NODE_CLASS_MAPPINGS['VantaFL2VADriver']()
    window = nodes.NODE_CLASS_MAPPINGS['VantaFL2VAWindow']()
    # Exercise node 24 on a synthetic track, then read its actual RGB/audio windows.
    motion = import_module(type(driver).__module__ + '.fl2va_guide')
    poses = []
    for i in range(176):
        pose = np.tile([60+i%24, 45, 0, 1], (33, 1)).astype(np.float32)
        pose[7:9,1] = 20
        pose[11:13,0] += [18,-18]
        pose[23:25,1] = 84
        pose[23:25,0] += [10,-10]
        poses.append(pose)
    track = (poses, [None]*176, [[]]*176, [np.eye(3)]*176)
    before = (tmp / 'guide.mp4').read_bytes()
    with patch.object(motion, 'track', return_value=track) as detector:
        source, = driver.decode(VideoFromFile(str(tmp / 'guide.mp4')), 160, 90, 176, True)
    detector.assert_called_once()
    assert before != (tmp / 'guide.mp4').read_bytes()

    frames, audio = window.window(source, 0, 107, 107)
    more, track = window.window(source, 102, 74, 90, after=102)
    assert frames.shape == (107, 96, 160, 3)
    assert torch.equal(frames[-5:], more[:5])
    joined = torch.cat((frames, more[5:74]))
    assert torch.equal(joined[:, 3:93].mul(255).round().byte(), source[0])
    assert torch.equal(more[74:], more[73:74].expand(16, -1, -1, -1))
    assert audio['waveform'].abs().max() > 0
    pcm = torch.cat((audio['waveform'], track['waveform'][..., 10000:148000]), dim=-1)
    assert torch.equal(pcm, source[1]['waveform'])
    assert not track['waveform'][..., 148000:].any()
    print('PASS FL2VA validate_prompt, real driver, RGB and audio overlap, padding and trim on CPU')


if __name__ == '__main__':
    torch.set_num_threads(2)
    with tempfile.TemporaryDirectory() as work:
        asyncio.run(check(Path(work)))
