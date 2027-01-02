"""Validate MDMZ on pinned ComfyUI, without weights, queueing or a GPU."""
import asyncio
import json
import os
from pathlib import Path
import subprocess
import tempfile
from unittest.mock import patch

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
    job = json.loads(Path(__file__).with_name('mdmz-check.json').read_text())
    graph = job['graph']
    assert worker.mdmz(job) and not worker.original_e(job)
    folder_paths.set_input_directory(str(tmp))
    folder_paths.set_temp_directory(str(tmp))
    for filename in job['models']:
        path = tmp / filename
        path.parent.mkdir(parents=True, exist_ok=True)
        path.touch()
        folder_paths.add_model_folder_path(path.parent.name, str(path.parent))
    Image.new('RGB', (72, 128)).save(tmp / 'photo.png')
    video = tmp / 'guide.mp4'
    subprocess.run(['ffmpeg', '-v', 'error', '-f', 'lavfi', '-i', 'testsrc2=size=96x128:rate=30',
                    '-f', 'lavfi', '-i', 'sine=frequency=440:sample_rate=48000', '-t', '1',
                    '-c:v', 'libx264', '-threads', '1', '-c:a', 'aac', str(video)], check=True)
    original = video.read_bytes()
    server.PromptServer(asyncio.get_running_loop(), default_asset_manager())
    trace = worker.GraphTrace(job)
    env = {}
    with patch.object(worker, 'WORK', tmp):
        trace.open(env)
    with patch.dict(os.environ, env):
        await nodes.init_extra_nodes(init_api_nodes=False)
    catalog = nodes.NODE_CLASS_MAPPINGS
    missing = ({n['class_type'] for n in graph.values()} | {'VHS_LoadVideo', 'RIFEInterpolation'}) - catalog.keys()
    assert not missing, missing
    assert worker.visual_graph(job, worker.hybrid_graph(job, catalog), catalog) == graph
    req = server.PromptServer.instance.trigger_on_prompt({'prompt': graph})
    assert req['prompt'] == graph
    valid, errors, outputs, details = await execution.validate_prompt('mdmz', graph, None)
    assert valid and not errors and not details and outputs == ['490'], (errors, outputs, details)
    source = catalog['VantaMdmzVideo']()
    images, frames, audio = source.read(**{**graph['970']['inputs'], 'force_rate': 24.0})
    assert frames == 24 and tuple(images.shape) == (24, 128, 96, 3)
    assert audio['waveform'].shape[-1] > 0 and original == video.read_bytes()
    # Exercise the exact post-sampler handoff, without executing H3.
    latent = {'samples': torch.zeros((1, 2, 3))}
    assert catalog['UnloadAllModels']().release(latent)[0] is latent
    trace.close()
    print('PASS MDMZ full graph validated, native 30 to 24 FPS reader, audio and RIFE output ports')


if __name__ == '__main__':
    torch.set_num_threads(2)
    with tempfile.TemporaryDirectory() as work:
        asyncio.run(check(Path(work)))
