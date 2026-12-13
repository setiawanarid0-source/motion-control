"""Install the exact E3 wheel lock and smoke-test ComfyUI without any GPU or owner data."""
import json
import shutil
import subprocess
import sys
import time
import urllib.request
from pathlib import Path

import worker

# Keep the template index loaded. Its optional media and web documentation aren't needed for API rendering.
worker.prepare_tools({})
for repo in list(worker.REPOS)[1:]:
    worker.clone(repo)
node = worker.COMFY / 'custom_nodes' / 'vanta_compact'
node.mkdir(exist_ok=True)
shutil.copy('compact_nodes.py', node / '__init__.py')
lock = json.loads(Path('deps.json').read_text())
wheels = worker.prepared_wheels(lock)
if not wheels or worker.install_packages(lock, wheels) != 'prepared':
    raise RuntimeError('Locked E3 setup failed')
print('Verified', len(wheels), 'wheels, total', sum(p.stat().st_size for p in wheels), 'bytes')
proc = subprocess.Popen([sys.executable, 'main.py', '--cpu', '--listen', '127.0.0.1',
                         '--disable-auto-launch'], cwd=worker.COMFY)
try:
    for _ in range(100):
        if proc.poll() is not None:
            raise RuntimeError('ComfyUI stopped during the CPU startup check')
        try:
            with urllib.request.urlopen('http://127.0.0.1:8188/object_info', timeout=8) as response:
                catalog = json.load(response)
            break
        except OSError:
            time.sleep(1)
    else:
        raise TimeoutError('ComfyUI did not start')
    missing = {'VHS_LoadVideo', 'VHS_VideoCombine', 'MiniMaxH3MotionContext', 'VantaRifeEncode',
               'VantaReleaseH3Models', 'RIFEInterpolation', 'MiniMaxH3ReferenceToVideo',
               'CLIPLoader', 'TextGenerate', 'StringConcatenate'} - catalog.keys()
    if missing:
        raise RuntimeError(f'Missing nodes: {missing}')
    # Check the photo-only branch against the pinned server without loading
    # a model or queueing any prompt. The baseline uses the singular image port.
    for name, port, kind in [('TextGenerate', 'image', 'IMAGE'),
                             ('TextGenerate', 'clip', 'CLIP'),
                             ('StringConcatenate', 'string_a', 'STRING'),
                             ('StringConcatenate', 'string_b', 'STRING'),
                             ('MiniMaxH3ReferenceToVideo', 'prompt', 'STRING')]:
        inputs = catalog[name]['input']
        field = inputs.get('required', {}).get(port) or inputs.get('optional', {}).get(port)
        if not field or field[0] != kind:
            raise RuntimeError(f'Incompatible E3 photo input: {name}.{port}')
    for name in ['TextGenerate', 'StringConcatenate']:
        if catalog[name]['output'][0] != 'STRING':
            raise RuntimeError(f'Incompatible E3 photo output: {name}')
finally:
    proc.terminate()
    proc.wait(timeout=20)
print('ComfyUI CPU startup succeeded, required nodes present')
