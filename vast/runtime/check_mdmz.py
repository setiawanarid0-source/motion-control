"""Validate MDMZ on pinned ComfyUI, without weights, queueing or a GPU."""
import asyncio
from copy import deepcopy
from itertools import product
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


async def check_ports(graph, catalog):
    # Exercise both audio branches, both resolutions and both guide lengths
    # against the real CPU node registry, including the Qwen input ports.
    for high, audio, pad in product((False, True), repeat=3):
        body = deepcopy(graph)
        ref, crop, output = (body[i]['inputs'] for i in ('464', '1104', '490'))
        if high:
            ref.update(width=1088, height=1920)
            crop.update(width=1080, height=1920, x=4, y=0)
        if not audio:
            del ref['ref_audios.ref_audio_0']
            output['audio'] = False
            text = body['910']['inputs']
            text['string_b'] = ''.join(line for line in text['string_b'].splitlines(True)
                                       if not line.startswith('<Audio 1>'))
        if not pad:
            for key in ('1101', '1102', '1103'):
                del body[key]
            ref.update(length=22)
            ref['ref_videos.ref_video_0'] = ['456', 0]
            body['970']['inputs']['frame_load_cap'] = 22
            body['vast_part_0']['inputs']['frame_count'] = 22
            output.update(frames=22, output_frames=55)
        edges = 0
        for key, node in body.items():
            for port, link in node['inputs'].items():
                if not isinstance(link, list):
                    continue
                source, slot = link
                assert source in body and type(slot) is int and slot >= 0, (key, port, link)
                assert body[source]['class_type'] in catalog
                edges += 1
        valid, errors, outputs, details = await execution.validate_prompt('mdmz', body, None)
        assert valid and not errors and not details and outputs == ['490'], (errors, outputs, details)
        print('PASS MDMZ ports', crop['width'], audio, pad, len(body), edges)
    broken = deepcopy(graph)
    broken['86']['inputs']['image'] = ['85', 0]
    valid, _, _, details = await execution.validate_prompt('mdmz-wrong-slot', broken, None)
    assert not valid and '86' in details, details


async def check_prompt(graph, catalog):
    # Replace only Qwen's inference result with synthetic text. Execute
    # the original string nodes through ComfyUI, without loading weights.
    seen = []

    class Receive:
        @classmethod
        def INPUT_TYPES(cls):
            return {'required': {'prompt': ('STRING', {'forceInput': True})}}

        RETURN_TYPES = ()
        OUTPUT_NODE = True
        FUNCTION = 'receive'

        def receive(self, prompt):
            seen.append(prompt)
            return ()

    runner = execution.PromptExecutor(server.PromptServer.instance, cache_type=execution.CacheType.NONE,
                                      cache_args={'ram': 0, 'ram_inactive': 0})
    with patch.dict(catalog, VantaCheckPrompt=Receive):
        for i, label in enumerate(('red scarf', 'blue jacket')):
            keys = ('88', '87', '910', '1010', '1011', '1012', '963', '964', '995')
            probe = {k: deepcopy(graph[k]) for k in keys}
            probe['86'] = dict(class_type='PrimitiveStringMultiline',
                               inputs=dict(value=label + '\n<Video 9>\nretention_analysis:'))
            probe['result'] = dict(class_type='VantaCheckPrompt', inputs={'prompt': graph['464']['inputs']['prompt']})
            run = await runner.execute_async(probe, 'mdmz-probe-' + str(i), execute_outputs=['result'])
            assert run.success and len(seen) == i + 1
            prompt = seen[-1]
            assert label in prompt and '<Video 9>' not in prompt
            assert prompt.count('\nretention_analysis:') == 1
            assert 'Background rule:' in prompt and 'Environment: taken from <Picture 1>' in prompt
            assert prompt.index(label) < prompt.index('<Video 1> is the source clip')
        assert 'red scarf' not in seen[1] and 'blue jacket' not in seen[0]
    print('PASS MDMZ prompt assembly and separation on the CPU executor')


async def check(tmp):
    job = json.loads(Path(__file__).with_name('mdmz-check.json').read_text())
    graph = job['graph']
    optimized = json.loads(os.environ['VANTA_NODE_INPUTS']).get('sampler469') is True
    if optimized:
        job['spec'].update(eProfile='mdmz-469-v1', revision='mdmz-h3-469-v1+vast-rife60.1')
        graph['469']['class_type'] = 'VantaMdmz469'
    assert worker.mdmz469(job) == optimized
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
    await check_ports(graph, catalog)
    assert ('VantaMdmz469' in catalog) == optimized
    if optimized:
        from check_mdmz_469 import check_sampler
        check_sampler(catalog)
    await check_prompt(graph, catalog)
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
