"""CPU-only prompt, E plate, and stock Akatz timing checks. No weights or queue."""
import asyncio
from importlib import import_module
import json
from pathlib import Path
import subprocess
import tempfile
from unittest.mock import patch

import numpy as np
from PIL import Image
import torch
import comfy.options
comfy.options.enable_args_parsing()
import execution
import folder_paths
import nodes
import server
from app.assets.manager import default_asset_manager
from comfy_api.latest._input_impl.video_types import VideoFromFile
import worker


async def check(tmp):
    job = json.loads(Path(__file__).with_name('akatz-single-check.json').read_text())
    graph = job['graph']
    folder_paths.set_input_directory(str(tmp))
    folder_paths.set_temp_directory(str(tmp))
    folders = {}
    for name in job['models']:
        model = tmp / name
        model.parent.mkdir(parents=True, exist_ok=True)
        model.touch()
        folders[name.split('/')[0]] = tmp / name.split('/')[0]
    for kind, directory in folders.items():
        folder_paths.add_model_folder_path(kind, str(directory))
    photo = tmp / 'photo.png'
    source = tmp / 'guide.mp4'
    Image.new('RGB', (96, 96), (40, 120, 170)).save(photo)
    subprocess.run(['ffmpeg', '-v', 'error', '-f', 'lavfi', '-i', 'testsrc2=size=96x96:rate=24',
                    '-frames:v', '6', '-threads', '1', '-c:v', 'libx264', str(source)], check=True)
    before = source.read_bytes()
    server.PromptServer(asyncio.get_running_loop(), default_asset_manager())
    await nodes.init_extra_nodes(init_api_nodes=False)
    catalog = nodes.NODE_CLASS_MAPPINGS
    assert worker.hybrid_graph(job, catalog) == worker.visual_graph(job, graph, catalog) == graph
    request = server.PromptServer.instance.trigger_on_prompt({'prompt': graph})
    assert request['prompt'] is graph
    valid, errors, outputs, details = await execution.validate_prompt('akatz-single', graph, ['490'])
    assert valid and not errors and not details and outputs == ['490'], (errors, outputs, details)
    print('PASS Akatz E single ComfyUI validation, original graph with one RIFE output')

    reader = catalog['VantaPhotoRelaySource']()
    photo_tensor = torch.tensor(np.asarray(Image.open(photo)).copy()).float().div(255)[None]
    raw, audio, _, _, _, n = reader.prepare(VideoFromFile(str(source)), photo_tensor, 96, 96, 6, False,
                                           photo_width=96, photo_height=96, trim_to_frames=True)
    assert n == 6 and not audio['waveform'].any()
    original = raw.clone()
    mask = torch.zeros((6, 96, 96))
    mask[:, 24:72, 24:72] = 1
    module = import_module(catalog['VantaAkatzScene'].__module__.rsplit('.', 1)[0] + '.single_scene')
    with patch.object(module, 'person_models', return_value=lambda image: mask[0].numpy()) as detector:
        result, = catalog['VantaAkatzScene']().compose(raw, mask, photo_tensor, 96, 96, 6)
        assert detector.call_count == 1 and detector.call_args.kwargs == {'photo_only': True}
    assert torch.equal(raw, original) and source.read_bytes() == before
    assert torch.allclose(result[:, 40:56, 40:56], raw[:, 40:56, 40:56], atol=1/255)
    assert torch.allclose(result[:, :8], photo_tensor[:, :8], atol=1/255)
    print('PASS Akatz raw input preserved, E photo outside the recovered mask, subject inside')

    planner = catalog['VantaAkatzSinglePlan']()
    for n in (6, 22, 124, 125, 135, 175, 360, 362, 363, 480, 504, 720, 1440, 3592):
        length = 5 + 17 * ((n+11)//17)
        rows, _, count, plan = planner.plan(n, length, 904239)
        assert len(rows) == count == 1 and plan['windows'] == rows
        if n <= 362:
            assert rows == catalog['H3RelayWindowPlan']().plan(n, '362', '18', 904239)[0]
        source = torch.arange(n).float().view(n, 1, 1, 1).expand(n, 32, 32, 3)
        mask = torch.zeros(n, 32, 32)
        audio = {'waveform': torch.ones(1, 2, n), 'sample_rate': 24}
        window = catalog['H3RelayWindowInputs']().select(source, plan, source_audio=audio, mask=mask)
        assert (window[7], window[8], window[9], window[10]) == (0, length, length, 904239)
        assert len(window[0]) == len(window[1]) == len(window[5]) == length
        assert torch.equal(window[0], window[5]) and torch.equal(window[0][:n], source)
        assert window[2]['waveform'].shape[-1] == length and not window[2]['waveform'][..., n:].any()
        state, = catalog['H3RelayAppendWindow']().append(window[0], window[12])
        frames, sound, fps, _ = catalog['H3RelayFinishWindows']().finish(state, 'source', audio)['result']
        assert fps == 24 and torch.equal(frames, source) and torch.equal(sound['waveform'], audio['waveform'])
    print('PASS actual Akatz window inputs, masks, audio, append and finish for 6 through 3592 frames')


if __name__ == '__main__':
    torch.set_num_threads(2)
    with tempfile.TemporaryDirectory() as directory:
        asyncio.run(check(Path(directory)))
