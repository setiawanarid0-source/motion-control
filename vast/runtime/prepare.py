"""Install the exact E3 wheel lock and smoke-test ComfyUI without any GPU or owner data."""
import json
import os
import shutil
import subprocess
import sys
import tempfile
import time
import urllib.request
from pathlib import Path

import worker

# Force Git transport errors on this clean worker. All checkout, wheel,
# ComfyUI and media checks below must run using the verified fallback.
from unittest.mock import patch

real_run = worker.run
real_apt = worker.apt_command
apt_steps = []


def fail_first_download(args, timeout):
    stage = ('index' if 'update' in args else
             'download' if '--download-only' in args else 'offline')
    apt_steps.append(stage)
    if len(apt_steps) == 1:
        assert stage == 'index'
        return  # simulate successful index update on the host
    if len(apt_steps) == 2:
        assert stage == 'download'
        raise subprocess.TimeoutExpired(args, timeout)
    assert any(str(v).startswith('Dir::Etc::sourcelist=/tmp/vanta-apt-') for v in args)
    if stage == 'offline':
        assert '--no-download' in args and '--download-only' not in args
        cache = Path(next(v.split('=', 1)[1] for v in args if v.startswith('Dir::Cache::archives=')))
        assert any(cache.glob('*.deb')), 'No packages staged for offline install'
    started = time.monotonic()
    try:
        return real_apt(args, timeout)
    except subprocess.CalledProcessError as error:
        # Diagnostics for this public Ubuntu-only test container. Never send
        # subprocess output to a job, a lease log or the owner's browser.
        for stream in (error.stdout, error.stderr):
            print((stream or b'')[-6000:].decode('utf-8', 'replace'))
        raise
    finally:
        print('Ubuntu recovery', stage, 'elapsed seconds', round(time.monotonic()-started, 1))


# Simulate a stalled download after a successful index update. All recovery
# commands use real signed Ubuntu indexes, downloads and offline dpkg.
with patch.object(worker, 'apt_command', fail_first_download), patch.object(worker, 'start_stage') as recovery:
    worker.mdmz_tools()
    assert [s.args[0] for s in recovery.call_args_list] == [
        'apt-index', 'apt-download', 'apt-retry', 'apt-index', 'apt-download', 'apt-install', 'apt-check']
assert apt_steps == ['index', 'download', 'index', 'download', 'offline'], apt_steps
print('PASS: timed-out tool download recovered, signed Ubuntu packages staged and installed offline once')

with patch.object(worker, 'apt_command', side_effect=AssertionError('repeated install')), \
        patch.object(worker, 'start_stage') as verify:
    worker.mdmz_tools()
    verify.assert_called_once_with('apt-check')
print('PASS: MDMZ checks the installed tools without another APT operation')


def unavailable_git(args, **kwargs):
    if args[0] == 'git' and 'fetch' in args:
        raise subprocess.CalledProcessError(128, args, stderr=b'fatal: early EOF')
    return real_run(args, **kwargs)


def check_comfy_recovery():
    # Reproduce the double failure with no GPU or owner data. All subsequent
    # smoke tests actually run using the pinned ZIP installed by the worker.
    def inventory(root):
        return {str(p.relative_to(root)): (p.stat().st_mode & 0o111, worker.hash_file(p).digest())
                for p in root.rglob('*') if p.is_file() and '.git' not in p.relative_to(root).parts}

    real_get = worker.requests.get
    requested = []
    repo, revision = worker.REPOS['ComfyUI']

    def bad_primary(url, **kw):
        requested.append(url)
        if url == f'https://codeload.github.com/{repo}/tar.gz/{revision}':
            response = worker.requests.Response()
            response.status_code = 200
            response._content = b'truncated'
            response._content_consumed = True
            return response
        return real_get(url, **kw)

    worker.WORK.mkdir(parents=True, exist_ok=True)
    with tempfile.TemporaryDirectory() as tmp:
        worker.archive_source('ComfyUI', Path(tmp))
        expected = inventory(Path(tmp))
    with patch.object(worker, 'run', unavailable_git), patch.object(worker.requests, 'get', bad_primary):
        worker.prepare_tools({'spec': {'revision': worker._TRACE_REVISION, 'eProfile': 'e-single-1', 'h3Segments': 1}})
    assert requested == [f'https://codeload.github.com/{repo}/{kind}/{revision}' for kind in ('tar.gz', 'zip')]
    actual = inventory(worker.COMFY)
    actual.pop('custom_nodes/vanta_handoff/__init__.py')
    assert expected and actual == expected
    print('PASS Git 128 and truncated TAR recovered via pinned ZIP. Identical ComfyUI files:', len(actual))


check_comfy_recovery()


def load_sources(profile):
    with patch.object(worker, 'run', unavailable_git):
        for repo in worker.node_repos(profile):
            worker.clone(repo)
    print('Verified archive recovery after Git failure:', worker.node_repos(profile))

# Keep the template index loaded. Its optional media and web documentation aren't needed for API rendering.
graph = json.loads(Path('H3-Character-Swap-Relay-V2.api.json').read_text())
manifest = {'graph': graph}
load_sources(manifest)
node = worker.COMFY / 'custom_nodes' / 'vanta_compact'
node.mkdir(exist_ok=True)
shutil.copy('compact_nodes.py', node / '__init__.py')
shutil.copy('motion_nodes.py', node / 'motion_nodes.py')
shutil.copy('e_visual.py', node / 'e_visual.py')
for script in ('workflow_inputs.py', 'workflow_guide.py', 'single_scene.py', 'fl2va_guide.py'):
    shutil.copy(script, node / script)
lock = json.loads(Path('deps.json').read_text())
wheels = worker.prepared_wheels(lock)
if not wheels or worker.install_packages(lock, wheels) != 'prepared':
    raise RuntimeError('Locked E3 setup failed')
print('Verified', len(wheels), 'wheels, total', sum(p.stat().st_size for p in wheels), 'bytes')

# Exercise the same private guide packages, two checked public tracking
# models and isolated interpreter as a real E Single lease. No owner media.
def check_single_tracker():
    import tempfile
    original = worker.download
    def download(url, dest, digest=None, private=False):
        if private:
            assert dest.name in ('workflow_guide.py', 'single_scene.py')
            shutil.copy(dest.name, dest)
        else:
            original(url, dest, digest)
    with tempfile.TemporaryDirectory() as tmp, patch.object(worker, 'download', download):
        worker.install_guide_nodes(Path(tmp), 'single')
        subprocess.run([sys.executable, '-I', '-B', '-c', """
import sys
from pathlib import Path
from contextlib import ExitStack
root = Path(sys.argv[1])
sys.path[:0] = [str(root), str(root / 'guide_packages')]
import single_scene as scene
import numpy as np
with ExitStack() as stack:
    mask = scene.person_models(stack, root)
    for i, width in enumerate((357, 358, 359, 360)):
        image = np.zeros((640, width, 3), np.uint8)
        for plane in (mask(image), mask(image, i)):
            for channel in plane if isinstance(plane, tuple) else (plane,):
                assert channel.shape == image.shape[:2] and np.isfinite(channel).all()
print('PASS pinned E tracker, 4 widths, actual pose and segmentation models')
""", tmp], check=True, timeout=90)


check_single_tracker()

# Exercise the E worker's media path in the actual container, including its
# distribution FFmpeg, after the Python wheel install. Only synthetic media.
def check_e_guide():
    import tempfile
    for name in ('ffmpeg', 'ffprobe'):
        version = subprocess.check_output([name, '-version'], text=True).splitlines()[0]
        print('E media tool', shutil.which(name), version)
    with tempfile.TemporaryDirectory() as temp:
        path = Path(temp) / 'guide.mp4'
        # Audio-first phone clip, 1201 video frames, with the final fraction
        # trimmed according to Vanta's 24 fps timeline.
        worker.run(['/usr/bin/ffmpeg', '-v', 'error', '-nostdin', '-filter_threads', '1',
                    '-f', 'lavfi', '-i', 'sine=frequency=440:sample_rate=48000:duration=20.053333',
                    '-f', 'lavfi', '-i', 'testsrc2=size=360x640:rate=60:duration=20.01666',
                    '-map', '0:a', '-map', '1:v', '-c:a', 'aac', '-ac', '2', '-c:v', 'libx264',
                    '-pix_fmt', 'yuv420p', '-preset', 'ultrafast', '-threads', '2', path], timeout=60)
        spec = dict(driverWidth=384, driverHeight=640, driverContentWidth=360,
                    driverContentHeight=640, frames=480, hasAudio=True)
        # Run the legacy selector on the same synthetic input for comparison.
        # The supported behavior below is mandatory regardless of tool version.
        legacy = subprocess.run(['ffprobe', '-v', 'error', '-protocol_whitelist', 'file',
                                 '-show_entries', 'stream_side_data=rotation', '-of', 'json', path],
                                capture_output=True, text=True, timeout=15)
        if legacy.returncode:
            print('Legacy rotation selector unavailable:', legacy.stderr.strip()[:180])
        from workflow_inputs import prepare_e_guide
        prepare_e_guide(path, spec)
        streams = json.loads(worker.run(['ffprobe', '-v', 'error', '-count_frames',
                                        '-show_streams', '-of', 'json', path], capture_output=True).stdout)['streams']
        video, audio = streams
        assert (video['width'], video['height'], video['nb_read_frames']) == (384, 640, '480')
        assert video['avg_frame_rate'] == '24/1' and audio['codec_name'] == 'aac'
        assert abs(float(audio['duration']) - 20) < 1/24
        print('PASS original E guide in worker image, 480 decoded frames at 24 fps with AAC')


check_e_guide()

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

akatz = json.loads(Path('akatz-single-check.json').read_text())
akatz_env = worker.render_env(akatz)
akatz_env['PYTHONPATH'] = str(worker.COMFY)
subprocess.run([sys.executable, str(Path('check_akatz_single.py').resolve()), '--cpu', *worker.memory_flags(akatz)],
               cwd=worker.COMFY, env=akatz_env, check=True, timeout=160)

# Exercise FL2VA in an isolated CPU process before installing original E's nodes.
pika = json.loads(Path('fl2va-check.json').read_text())
pika_env = worker.render_env(pika)
pika_env['PYTHONPATH'] = str(worker.COMFY)
subprocess.run([sys.executable, str(Path('check_fl2va.py').resolve()), '--cpu', *worker.memory_flags(pika)],
               cwd=worker.COMFY, env=pika_env, check=True, timeout=160)

# Start the original E profile separately. A Relay-only catalog can pass even
# when VHS, the seed adapter or the pinned context implementation is missing.
original = {'graph': {}, 'spec': {'originalE': True, 'directE': True, 'visualProfile': 'e-visual-1'}, 'memoryProfile': True}
load_sources(original)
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
    missing = (ports.keys() | {'RIFEInterpolation', 'VantaEVideo', 'VantaEWrite', 'VantaEJoin',
                               'CheckpointLoaderSimple', 'CLIPTextEncode', 'SAM3_VideoTrack',
                               'SAM3_TrackToMask', 'VantaEMotionGuide', 'VantaEShapeGuide',
                               'MiniMaxH3JoinMatch', 'VantaEGuide', 'VantaEPhoto'}) - catalog.keys()
    if missing:
        raise RuntimeError(f'Missing original E nodes: {missing}')
    match = catalog['MiniMaxH3JoinMatch']['input']
    assert 'manual' in match['required']['tuning'][0], match
    assert match['optional']['context_latent'][0] == 'LATENT'
    assert catalog['MiniMaxH3MotionContext']['output'][1] == 'INT'
    for name, count in ports.items():
        if len(catalog[name]['output']) < count:
            raise RuntimeError(f'Original E needs {count} outputs on {name}')
    for name, keys in {
        'SAM3_VideoTrack': {'model','images','conditioning','detection_threshold','max_objects','detect_interval'},
        'SAM3_TrackToMask': {'track_data','object_indices'},
        'VantaEMotionGuide': {'images','mask','previous'},
        'VantaEShapeGuide': {'images','mask','previous'},
        'MiniMaxH3MotionContext': {'hold', 'geiru_drop', 'sound_release', 'context_latent'},
        'VHS_LoadVideo': {'video', 'force_rate', 'frame_load_cap', 'skip_first_frames'},
        'VHS_LoadAudioUpload': {'audio', 'start_time', 'duration'},
        'MathExpression|pysssss': {'expression'},
    }.items():
        inputs = catalog[name]['input']
        missing = keys - set(inputs.get('required', {})) - set(inputs.get('optional', {}))
        if missing:
            raise RuntimeError(f'Missing original E inputs at {name}: {missing}')
    for name, outputs in {'CheckpointLoaderSimple':['MODEL','CLIP'], 'CLIPTextEncode':['CONDITIONING'],
                          'SAM3_VideoTrack':['SAM3_TRACK_DATA'], 'SAM3_TrackToMask':['MASK'],
                          'VantaEMotionGuide':['IMAGE','MASK'], 'VantaEShapeGuide':['IMAGE','MASK']}.items():
        assert catalog[name]['output'][:len(outputs)] == outputs, name
    print('Original E CPU startup and output slots verified for', len(ports), 'node classes')
finally:
    proc.terminate()
    proc.wait(timeout=20)

# Also exercise the check H3 runs on first use, beyond catalog registration.
subprocess.run([sys.executable, '-c',
    'import sys;sys.path.insert(0,"custom_nodes/H3-Motion-Context");'
    'import comfy.options;comfy.options.enable_args_parsing();'
    'import layout_contract;layout_contract.ensure("original E CPU test")',
    '--cpu'], cwd=worker.COMFY, check=True)
print('Original E H3 layout contract verified on CPU')

# Compare actual pinned VHS reads in an isolated CPU process. No prompt or model.
subprocess.run([sys.executable, '-c', r"""
import os, subprocess, sys, tempfile, types
from pathlib import Path
from unittest.mock import patch
import comfy.options
comfy.options.enable_args_parsing()
import nodes, server, folder_paths, torch
# VHS imports a queue for batch continuation. No server is needed for video reads.
server.PromptServer.instance = types.SimpleNamespace(prompt_queue=None)
sys.path.insert(0, 'custom_nodes')
import asyncio, execution
os.environ['VANTA_E_VISUAL'] = '1'
import vanta_compact as compact
from vanta_compact import VantaEGuide, VantaEPhoto
del os.environ['VANTA_E_VISUAL']
nodes.NODE_CLASS_MAPPINGS.update(VantaEGuide=VantaEGuide, VantaEPhoto=VantaEPhoto)
from vanta_compact import VantaEVideo, VantaEWrite, VantaEJoin
nodes.NODE_CLASS_MAPPINGS.update(VantaEVideo=VantaEVideo, VantaEWrite=VantaEWrite,
                                 VantaEJoin=VantaEJoin, VantaRifeEncode=compact.VantaRifeEncode)
pkg = types.ModuleType('vhs_check')
pkg.__path__ = [str(Path('custom_nodes/VideoHelperSuite/videohelpersuite').resolve())]
sys.modules[pkg.__name__] = pkg
from vhs_check import load_video_nodes as vhs
nodes.NODE_CLASS_MAPPINGS['VHS_LoadVideo'] = vhs.LoadVideoUpload
with tempfile.TemporaryDirectory() as tmp, torch.inference_mode():
    folder_paths.set_input_directory(tmp)
    subprocess.run(['ffmpeg', '-v', 'error', '-nostdin', '-f', 'lavfi', '-i',
                    'testsrc2=size=96x128:rate=24:duration=3', '-c:v', 'libx264',
                    '-threads', '1', '-pix_fmt', 'yuv420p', str(Path(tmp)/'guide.mp4')], check=True)
    graph = {str(i): dict(class_type='VantaEVideo',
             inputs=dict(video='guide.mp4', force_rate=24, format='None',
                         custom_width=0, custom_height=0, select_every_nth=1,
                         frame_load_cap=18, skip_first_frames=i*12)) for i in range(4)}
    assert graph['0']['inputs'].keys() == VantaEVideo.INPUT_TYPES()['required'].keys()
    expected = {k: vhs.LoadVideoUpload().load_video(**n['inputs'])[0] for k, n in graph.items()}
    # Feed packed masks through the real tracker unpacker, then over a cut.
    # Synthetic frames only. No model weights or GPU are needed.
    from comfy_extras.nodes_sam3 import SAM3_TrackToMask
    from comfy.ldm.sam3.tracker import pack_masks
    video = expected['0']
    count, height, width, _ = video.shape
    mask = torch.zeros((count,1,32,32), dtype=torch.bool)
    mask[:,:,8:24,8:24] = True
    packed = torch.stack([pack_masks(m) for m in mask])
    data = {'packed_masks': packed, 'n_frames': count, 'orig_size': (height,width)}
    tracked = SAM3_TrackToMask.execute(data).result[0]
    guide = compact.VantaEMotionGuide()
    first, tail = guide.guide(video, tracked)
    rest, _ = guide.guide(expected['1'], torch.zeros_like(tracked), previous=tail)
    assert first.shape == video.shape and tail.shape == (5,height,width)
    assert torch.equal(rest[:5], first[-5:]) and torch.equal(first[...,0], first[...,2])
    assert torch.equal(torch.cat([first,first[-1:]])[:count],first)
    assert torch.isfinite(first).all() and rest.min() >= 0 and rest.max() <= 1
    print('Original E motion guide verified with SAM3 masks and native VHS frames on CPU')
    shape = compact.VantaEShapeGuide()
    posed, prev = shape.guide(video, tracked)
    extra, _ = shape.guide(expected['1'], torch.zeros_like(tracked), previous=prev)
    assert posed.shape == video.shape and torch.equal(extra[:5], posed[-5:])
    assert torch.equal(extra[5:], rest[5:]) and torch.equal(posed[...,0], posed[...,2])
    assert torch.isfinite(posed).all() and posed.min() >= 0 and posed.max() <= 1
    print('E shape guide CPU ports and exact overlap verified')
    # Validate port types on the production ComfyUI code without queueing.
    check_graph = {key: graph[key] for key in ('0', '1')}
    for i in ('0', '1'):
        check_graph['w'+i] = dict(class_type='VantaEWrite', inputs=dict(images=[i,0], count=18))
    check_graph['join'] = dict(class_type='VantaEJoin',inputs=dict(left=['w0',0], right=['w1',0]))
    check_graph['490'] = dict(class_type='VantaRifeEncode',inputs=dict(segments=['join',0], frames=36,
                                     output_frames=90, audio=False, crf=12, model_name='flownet.pkl', batch_size=2))
    valid = asyncio.run(execution.validate_prompt('local-validation', check_graph, None))
    assert valid[0] and not valid[3], valid
    folder_paths.set_temp_directory(tmp)
    right, = VantaEWrite().write(expected['1'], 18)
    left, = VantaEWrite().write(expected['0'], 18)
    segments, = VantaEJoin().join(left, right)
    parts = compact.resolve_parts(segments, 36)
    ref = torch.cat([expected['0'], expected['1']])
    for index, (block, take) in enumerate(compact.prefetch_blocks(parts, 36)):
        assert torch.equal(ref[index*8:index*8+9], torch.from_numpy(block))
    print('ComfyUI validated E ports and exact FP32 assembly across cuts')
    progress = vhs.ProgressBar
    def check(key):
        result, = VantaEVideo().read(graph, key, **graph[key]['inputs'])
        assert result.device.type == 'cpu' and torch.equal(result, expected[key])
    check('3')
    key, _, future = VantaEVideo._pending
    assert key == '2' and torch.equal(future.result(timeout=15), expected['2'])
    assert vhs.ProgressBar is progress
    check('1')  # Unexpected order must not consume the wrong read.
    assert VantaEVideo._pending[2] is future
    with patch.object(vhs.LoadVideoUpload, 'load_video', side_effect=AssertionError('cache miss')):
        check('2')
    check('0')
    assert VantaEVideo._pending is VantaEVideo._pool is VantaEVideo._prompt is None
    with patch.object(VantaEVideo, '_background', side_effect=OSError('read failed')):
        for key in ('3', '2', '1', '0'):
            check(key)
    assert VantaEVideo._pending is VantaEVideo._pool is VantaEVideo._prompt is None
    # New quotes also process the synchronous, uncapped reader.
    os.environ['VANTA_E_VISUAL'] = '1'
    reader = VantaEGuide()
    full = dict(graph['0']['inputs'], frame_load_cap=0)
    whole, = reader.read(**full)
    assert whole.shape == (72, 128, 96, 3) and torch.isfinite(whole).all()
    for key in ('3', '2', '1', '0'):
        args = graph[key]['inputs']
        buffered, = VantaEVideo().read(graph, key, **args)
        direct, = reader.read(**args)
        assert torch.equal(buffered, direct)
    check_graph['0'] = dict(class_type='VantaEGuide', inputs=full)
    check_graph['photo'] = dict(class_type='VantaEPhoto', inputs=dict(image=['0', 0]))
    check_graph['w0']['inputs']['images'] = ['photo', 0]
    valid = asyncio.run(execution.validate_prompt('local-visual', check_graph, None))
    assert valid[0] and not valid[3], valid
    from vanta_compact.e_visual import photo_detail
    photo = torch.rand(1, 796, 64, 3)*.06 + .45
    saved = photo.clone()
    out, = VantaEPhoto().prepare(photo)
    control = torch.from_numpy(photo_detail(saved[0].numpy()*255.) / 255.)
    torch.testing.assert_close(out[0], control, rtol=0, atol=1e-6)
    assert torch.equal(photo, saved) and 0 < (out-photo).abs().max() <= 2.001/255
    sys.path.insert(0, 'custom_nodes/H3-Motion-Context')
    from join_match import MiniMaxH3JoinMatch
    from comfy.nested_tensor import NestedTensor
    prev = torch.linspace(-1,1,16).reshape(1,1,1,4,4).expand(1,24,37,4,4).clone()
    audio = torch.rand(1,32,2,207)
    def correct(current):
        result, = MiniMaxH3JoinMatch().apply(
            samples={'samples': NestedTensor((current, audio))},
            context_latent={'samples': NestedTensor((prev, audio*0))},
            strength=.65, context_length=5, tuning='manual', min_excess=1.5,
            match_spread=True, min_excess_spread=1.5, match_detail=True, min_excess_detail=1.5)
        frames, sound = result['samples'].unbind()
        assert torch.equal(sound, audio)
        return frames
    torch.testing.assert_close(correct(prev+.04), prev+.014, rtol=1e-5, atol=1e-5)
    assert torch.equal(correct(prev), prev)
    print('Verified visual E CPU controls, native VHS, photo stripes and H3 AV continuity')
print('CPU lookahead matches native VHS, including reordered reads and fallback')
""", '--cpu'], cwd=worker.COMFY, check=True, timeout=120)

# Same original E installation, separate graph and full-length guide.
single = json.loads(Path('single-check.json').read_text())
single['spec']['revision'] = worker._TRACE_REVISION
single_env = worker.render_env(single)
single_env['PYTHONPATH'] = str(worker.COMFY)
subprocess.run([sys.executable, str(Path('check_single.py').resolve()), '--cpu', *worker.memory_flags(single)],
               cwd=worker.COMFY, env=single_env, check=True, timeout=160)

# MDMZ runs in a separate process with only the extensions selected by its worker.
mdmz = json.loads(Path('mdmz-check.json').read_text())
mdmz_package = worker.COMFY / 'custom_nodes' / 'vanta_mdmz'
mdmz_package.mkdir(exist_ok=True)
shutil.copy('mdmz_nodes.py', mdmz_package / '__init__.py')
mdmz_env = worker.render_env(mdmz)
mdmz_env['PYTHONPATH'] = str(worker.COMFY)
subprocess.run([sys.executable, str(Path('check_mdmz.py').resolve()), '--cpu', *worker.memory_flags(mdmz)],
               cwd=worker.COMFY, env=mdmz_env, check=True, timeout=120)

# A second process exercises the isolated sampler. Never import it for v1.
mdmz['spec'].update(eProfile='mdmz-469-v1', revision='mdmz-h3-469-v1+vast-rife60.1')
opt_package = worker.COMFY / 'custom_nodes' / 'vanta_mdmz469'
opt_package.mkdir(exist_ok=True)
shutil.copy('mdmz_469.py', opt_package / '__init__.py')
opt_env = worker.render_env(mdmz)
opt_env['PYTHONPATH'] = str(worker.COMFY)
subprocess.run([sys.executable, str(Path('check_mdmz.py').resolve()), '--cpu', *worker.memory_flags(mdmz)],
               cwd=worker.COMFY, env=opt_env, check=True, timeout=160)
