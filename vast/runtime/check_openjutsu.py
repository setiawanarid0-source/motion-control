"""Load the Vast OpenJutsu nodes and validate the real prompt on CPU without submitting a job."""
import json
import os
from pathlib import Path
import sys
from unittest.mock import patch

import worker

root = Path('openjutsu').resolve()
pins = json.loads((root / 'sources.json').read_text())
assert list(worker.REPOS['ComfyUI']) == pins['com']
graph = json.loads((root / 'advanced.api.json').read_text())
graph['2']['inputs']['image'] = 'photo.png'
graph['14']['inputs']['file'] = 'guide.mp4'
manifest = {
    'spec': {'revision': worker.OJ_CURRENT, 'openJutsu': True, 'resolution': '1080p'},
    'graph': graph, 'gpuCount': 1, 'memoryProfile': True,
    'openjutsu': {
        'repos': pins,
        'files': {key: (root / key).read_text() for key in
                  ('__init__.py', 'engine.py', 'media.py', 'advanced.api.json')}
    }
}
worker.prepare_tools(manifest)
for name, source in worker.oj_repos(manifest).items():
    worker.clone(name, source)
worker.install_oj_packages(manifest)

# The ComfyUI validators check the model menus and input files. No model is loaded.
for model in json.loads((root / 'models.json').read_text()):
    file = worker.COMFY / 'models' / model['path']
    file.parent.mkdir(parents=True, exist_ok=True)
    file.touch()
folder = worker.COMFY / 'input'
folder.mkdir(exist_ok=True)
ff = ['ffmpeg', '-v', 'error', '-nostdin', '-y', '-f', 'lavfi', '-i']
worker.run([*ff, 'color=blue:size=96x64', '-frames:v', '1', '-threads', '1', folder / 'photo.png'])
worker.run([*ff, 'color=red:size=96x64:rate=24', '-t', '120', '-threads', '1', folder / 'guide.mp4'])
worker._oj = worker.OjMeasurements()
# CI validates headers, decoding, planning and the prompt without storing any model weights.
with patch.object(worker.shutil, 'disk_usage') as disk:
    disk.return_value.free = 150 * 10**9
    checked = worker.early_oj_capacity(manifest, list((worker.WORK/'wheels').glob('av-*.whl')))
    assert checked == disk.return_value.free
    worker.inspect_oj(manifest, checked)
for key, value in worker.render_env(manifest).items():
    if key.startswith('VANTA_OJ_'):
        os.environ[key] = value

# Run the same CLI and node allow-list as production. Never open a listening socket or queue a prompt.
os.chdir(worker.COMFY)
sys.path.insert(0, str(worker.COMFY))
sys.argv = ['main.py', '--cpu', *worker.memory_flags(manifest), '--disable-auto-launch', '--preview-method', 'none']
import main
import execution
import nodes
import torch

loop, _, _ = main.start_comfyui()
registered = nodes.NODE_CLASS_MAPPINGS
needed = {n['class_type'] for n in graph.values()} | {'H3AdvancedSwapPlan', 'H3SourceSlice', 'RIFEInterpolation'}
assert not needed - registered.keys(), sorted(needed - registered.keys())
assert hasattr(registered['RIFEInterpolation'], '_get_or_load_model')
ok, error, outputs, problems = loop.run_until_complete(execution.validate_prompt('cpu-test', graph, ['84']))
assert ok and set(outputs) == {'84'} and not problems, (error, problems)

from custom_nodes.openjutsu_rife60.media import Source, export
src = Source(folder / 'guide.mp4', folder, metadata=json.loads(Path(os.environ['VANTA_OJ_PROBE']).read_text()))
try:
    plan = registered['OJPlan120']().build(
        source_frames=src, picture_1=torch.zeros(1, 64, 96, 3), clip_seconds=6, overlap_frames=39,
        resolution='1080p', steps=6, seed=0, roles='', picture_1_text='test', video_people='main character')
    assert (src.count, src.target, len(json.loads(plan[0])['shots'])) == (2880, 7200, 28)
    measured = worker._oj.snapshot()['ojInput']
    assert (measured['frames'], measured['outputFrames'], measured['h3Segments']) == (2880, 7200, 28)
    assert (measured['peakFrames'], measured['h3ModelFrames'], measured['h3Padding']) == (141, 3948, 15)
    assert (measured['photoWidth'], measured['photoHeight'], measured['hasAudio']) == (96, 64, False)

    # Exercise both FFmpeg processes in the exact worker image. Only the H3
    # generation and neural interpolation are simulated for this CPU check.
    assembled = folder / 'synthetic-h3.mp4'
    worker.run([*ff, 'testsrc2=size=96x64:rate=24', '-frames:v',
                str(src.count + measured['h3Padding']), '-threads', '1', assembled])
    phases = set()

    def interpolate(a, b, t):
        phases.add(t)
        return a if t < .5 else b

    final = export(src, assembled, folder / 'synthetic-60fps.mp4', interpolate)
    assert phases == {.2, .4, .6, .8}
    assert (final.count, final.rate, final.duration, final.audio) == (7200, 60, 120, False)
finally:
    src.close()
print('OpenJutsu Advanced Standard: validated 56 nodes, output 84, 28 segments and synthetic 7200-frame MP4 at 60 fps')
