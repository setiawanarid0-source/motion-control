"""Install the exact E3 wheel lock and smoke-test ComfyUI without any GPU or owner data."""
import json
import os
import shutil
import subprocess
import sys
import time
import urllib.request
from pathlib import Path

import worker

# Keep the template index loaded. Its optional media and web documentation aren't needed for API rendering.
graph = json.loads(Path('H3-Character-Swap-Relay-V2.api.json').read_text())
manifest = {'graph': graph}
worker.prepare_tools(manifest)
for repo in worker.node_repos(manifest):
    worker.clone(repo)
node = worker.COMFY / 'custom_nodes' / 'vanta_compact'
node.mkdir(exist_ok=True)
shutil.copy('compact_nodes.py', node / '__init__.py')
shutil.copy('motion_nodes.py', node / 'motion_nodes.py')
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
    missing = ({n['class_type'] for n in graph.values()} |
               {'VantaEDriver','VantaEWindow','VantaMotionMap','VantaMotionPrompt','RTDETR_detect','SDPoseKeypointExtractor',
                'MiniMaxH3FunControlNetApply','ModelPatchLoader','VantaPhotoRelaySource','VantaAppendRelay','VantaStoreSegment', 'VantaRifeEncode', 'RIFEInterpolation'}) - catalog.keys()
    if missing:
        raise RuntimeError(f'Missing Relay nodes: {missing}')
    for key, node in graph.items():
        for name, value in node['inputs'].items():
            if not isinstance(value, list):
                continue
            parent, slot = value
            ports = catalog[graph[parent]['class_type']]['output']
            assert 0 <= slot < len(ports), (parent, slot, key, name)
    # No prompt submission, weights or owner inputs. Exercise the history
    # layout guard on the exact ComfyUI checkout installed on the worker.
    subprocess.run([sys.executable, '-c',
        'import sys;sys.path.insert(0,"custom_nodes/h3-relay");'
        'import comfy.options;comfy.options.enable_args_parsing();'
        'from h3_relay.vendor.context_loop.sliding_context import require_sliding_history_support;'
        'require_sliding_history_support()', '--cpu'],cwd=worker.COMFY,check=True)
finally:
    proc.terminate()
    proc.wait(timeout=20)
env = dict(os.environ)
env['PYTHONPATH'] = os.pathsep.join([str(worker.COMFY),str(worker.COMFY/'custom_nodes/h3-relay'),env.get('PYTHONPATH','')])
subprocess.run([sys.executable,str(Path('check_photo.py').resolve())],env=env,check=True)
print('ComfyUI CPU startup succeeded, required nodes present')

# Start the original E profile separately. A Relay-only catalog can pass even
# when VHS, the seed adapter or the pinned context implementation is missing.
original = {'graph': {}, 'spec': {'originalE': True, 'directE': True}, 'memoryProfile': True}
for repo in worker.node_repos(original):
    worker.clone(repo)
(worker.COMFY / 'custom_nodes/vanta_compact/motion_nodes.py').unlink(missing_ok=True)
ports = json.loads(Path('e-ports.json').read_text())
proc = subprocess.Popen([sys.executable, 'main.py', '--cpu', *worker.memory_flags(original),
                         '--listen', '127.0.0.1', '--disable-auto-launch'],
                        cwd=worker.COMFY, env=worker.render_env(original))
try:
    for _ in range(100):
        if proc.poll() is not None:
            raise RuntimeError('Original E profile stopped before listing nodes')
        try:
            catalog = worker.local('/object_info')
            break
        except worker.requests.RequestException:
            time.sleep(1)
    else:
        raise TimeoutError('Original E profile did not start')
    missing = ports.keys() - catalog.keys()
    if missing:
        raise RuntimeError(f'Missing original E nodes: {missing}')
    for name, count in ports.items():
        if len(catalog[name]['output']) < count:
            raise RuntimeError(f'Original E needs {count} outputs on {name}')
    for name, keys in {
        'MiniMaxH3MotionContext': {'hold', 'geiru_drop', 'sound_release', 'context_latent'},
        'VHS_LoadVideo': {'video', 'force_rate', 'frame_load_cap', 'skip_first_frames'},
        'VHS_LoadAudioUpload': {'audio', 'start_time', 'duration'},
        'MathExpression|pysssss': {'expression'},
    }.items():
        inputs = catalog[name]['input']
        missing = keys - set(inputs.get('required', {})) - set(inputs.get('optional', {}))
        if missing:
            raise RuntimeError(f'Missing original E inputs at {name}: {missing}')
    print('Original E CPU startup and output slots verified for', len(ports), 'node classes')
finally:
    proc.terminate()
    proc.wait(timeout=20)
