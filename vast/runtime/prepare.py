"""Prepare the E3 wheel list outside the rental and smoke-test ComfyUI without a GPU."""
import hashlib
import importlib.metadata
import json
import shutil
import subprocess
import sys
import time
import urllib.request
from pathlib import Path
from urllib.parse import urlsplit

import worker

worker.prepare_tools({})
for repo in list(worker.REPOS)[1:]:
    worker.clone(repo)
node = worker.COMFY / 'custom_nodes' / 'vanta_compact'
node.mkdir(exist_ok=True)
shutil.copy('compact_nodes.py', node / '__init__.py')
packages = {'torch': '2.9.1', 'torchvision': '0.24.1', 'torchaudio': '2.9.1'}
base = {p: importlib.metadata.version(p) for p in packages}
assert all(base[p].split('+')[0] == v for p, v in packages.items()), base
pin = Path('constraints.txt')
pin.write_text(''.join(f'{p}=={v}\n' for p, v in packages.items()))
args = []
for repo in worker.REPOS:
    req = worker.WORK / repo / 'requirements.txt'
    if req.exists():
        args.extend(['-r', str(req)])
worker.run([sys.executable, '-m', 'pip', 'install', '--no-compile', '--only-binary=:all:',
            '-c', pin, '--report', 'report.json', *args, 'websocket-client'])
wheels = []
for item in json.loads(Path('report.json').read_text())['install']:
    src = item['download_info']
    url = src['url']
    assert urlsplit(url).netloc == 'files.pythonhosted.org' and url.endswith('.whl'), url
    wheels.append([url, src['archive_info']['hashes']['sha256']])
assert wheels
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
               'VantaReleaseH3Models', 'RIFEInterpolation'} - catalog.keys()
    if missing:
        raise RuntimeError(f'Missing nodes: {missing}')
finally:
    proc.terminate()
    proc.wait(timeout=20)
doc = {'python': list(sys.version_info[:2]), 'base': base, 'repos': worker.REPOS, 'wheels': sorted(wheels)}
Path('deps.json').write_text(json.dumps(doc, separators=(',', ':'))+'\n')
print('Validated', len(wheels), 'wheels', hashlib.sha256(Path('deps.json').read_bytes()).hexdigest())
