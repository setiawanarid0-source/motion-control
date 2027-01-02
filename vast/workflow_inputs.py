"""Load the six Vast workflows' original inputs inside their ComfyUI readers.

One server, one lease, one prompt. No I/O at registration, validation or queue
time. The first consumer prepares the private local file for all later reads.
"""
import json
import os
from pathlib import Path
import subprocess
import tempfile
from threading import Lock


class GuideError(RuntimeError):
    """Safe media error without command lines, file paths or credentials."""


def run(args, **kwargs):
    return subprocess.run([str(v) for v in args], check=True, **kwargs)


def guide_command(stage, args, **kwargs):
    try:
        return run(args, capture_output=True, **kwargs)
    except subprocess.CalledProcessError as exc:
        log = (exc.stderr or b'')[-16384:].lower()
        reason = 'perintah gagal'
        for text, category in (
                (b'photo_person', 'subjek foto tidak terbaca'),
                (b'photo_scene', 'latar foto tidak terbaca'),
                (b'video_person', 'subjek video tidak terbaca'),
                (b'no_track', 'gerak orang tidak terbaca'),
                (b'no space left', 'ruang disk tidak cukup'),
                (b'unknown encoder', 'encoder tidak tersedia'),
                (b'no such filter', 'filter tidak tersedia'),
                (b'option not found', 'opsi tidak didukung'),
                (b'unrecognized option', 'opsi tidak didukung'),
                (b'invalid data found', 'format media tidak terbaca'),
                (b'resource temporarily unavailable', 'sumber daya proses terbatas'),
                (b'cannot allocate memory', 'alokasi memori gagal'),
                (b'error while loading shared libraries', 'pustaka media tidak tersedia')):
            if text in log:
                reason = category
                break
        raise GuideError(f'{stage} gagal ({Path(args[0]).name}, kode {exc.returncode}, {reason}).') from None
    except subprocess.TimeoutExpired:
        raise GuideError(f'{stage} melewati batas waktu.') from None
    except OSError:
        raise GuideError(f'{stage} gagal menjalankan alat media.') from None


def prepare_e_guide(path, spec):
    """Prepare the original 24 fps driver after authenticating the raw upload."""
    width, height = spec['driverWidth'], spec['driverHeight']
    w, h = spec['driverContentWidth'], spec['driverContentHeight']
    frames, audio = spec['frames'], spec['hasAudio']
    if (not all(type(n) is int and n > 0 for n in (width, height, w, h, frames))
            or width % 32 or height % 32 or w > width or h > height or w % 2 or h % 2):
        raise ValueError('Ukuran panduan video E tidak valid.')
    duration = frames / 24

    def probe(file):
        # The pinned Ubuntu image has ffprobe 4.4, which rejects the
        # stream_side_data section selector used by newer FFmpeg builds.
        # Read the same fields from the complete stream records instead.
        stage = 'Pembacaan video sumber' if file == path else 'Pemeriksaan hasil persiapan video'
        raw = guide_command(stage, ['ffprobe', '-v', 'error', '-protocol_whitelist', 'file',
                                    '-show_streams', '-show_format', '-of', 'json', file], timeout=60)
        data = json.loads(raw.stdout)
        video = next(s for s in data['streams'] if s['codec_type'] == 'video')
        sound = next((s for s in data['streams'] if s['codec_type'] == 'audio'), None)
        rotations = [video.get('tags', {}).get('rotate', 0)]
        rotations.extend(item.get('rotation', 0) for item in video.get('side_data_list', []))
        rotated = any(str(value).strip() not in ('', '0', '0.0') for value in rotations)
        ready = ('mp4' in data['format']['format_name'].split(',') and not rotated
                 and video.get('codec_name') == 'h264' and video.get('pix_fmt') == 'yuv420p'
                 and video.get('sample_aspect_ratio') == '1:1' and float(video.get('start_time', -1)) == 0
                 and (video['width'], video['height']) == (width, height)
                 and video.get('r_frame_rate') == video.get('avg_frame_rate') == '24/1'
                 and video.get('nb_frames') == str(frames)
                 and (sound is not None) == audio
                 and (not audio or (sound.get('codec_name') == 'aac'
                                    and float(sound.get('start_time', -1)) == 0
                                    and abs(float(sound.get('duration', 0)) - duration) < 1/24)))
        if file != path and not ready:
            raise ValueError('Panduan E tidak sesuai (frame={}, fps={}, ukuran={}x{}, durasi audio={}).'.format(
                video.get('nb_frames'), video.get('avg_frame_rate'), video['width'], video['height'],
                sound.get('duration') if sound else None))
        return ready, rotated or (video['width'], video['height']) != (w, h)

    ready, resize = probe(path)
    # A single-segment guide is already padded. Avoid another lossy encode.
    if spec.get('eProfile') == 'e-single-1' and spec.get('sceneGuide') in ('photo-scene-v1', 'photo-scene-v2'):
        if not ready:
            raise GuideError('Panduan latar foto tidak sesuai dengan ukuran atau durasi tugas.')
        return
    if ready and (w, h) == (width, height):
        return
    # Limit the video stream inside its filter. A global -frames:v limit
    # can finish muxing before a short audio stream has flushed its padding.
    filters = ['setpts=PTS-STARTPTS', 'fps=fps=24:round=near:eof_action=round', f'trim=end_frame={frames}']
    if resize:
        filters.append(f'scale={w}:{h}:flags=lanczos')
    filters.extend(['setsar=1', f'pad={width}:{height}:(ow-iw)/2:(oh-ih)/2:color=black'])
    cmd = ['ffmpeg', '-hide_banner', '-loglevel', 'error', '-nostdin', '-y',
           '-protocol_whitelist', 'file', '-filter_threads', '1', '-threads', '2', '-i', path, '-map', '0:v:0',
           '-vf', ','.join(filters)]
    if audio:
        # A short audio track must still provide a valid window at the last seam.
        cmd += ['-map', '0:a:0', '-af', f'asetpts=PTS-STARTPTS,apad=whole_dur={duration},atrim=end={duration}',
                '-c:a', 'aac', '-b:a', '192k']
    out = path.with_name('guide-preparing.mp4')
    try:
        guide_command('Konversi video E ke 24 FPS', [
            *cmd, '-t', duration, '-c:v', 'libx264', '-preset', 'fast', '-crf', '12',
            '-maxrate', '24M', '-bufsize', '48M', '-pix_fmt', 'yuv420p', '-threads', '2',
            '-movflags', '+faststart', out], timeout=max(300, duration * 12))
        probe(out)
        out.replace(path)
    finally:
        out.unlink(missing_ok=True)


def _signature(path):
    stat = path.stat()
    return stat.st_dev, stat.st_ino, stat.st_size, stat.st_mtime_ns


def _convert_photo(source, target):
    # Call the same pinned Pillow function in-process. Its CLI normally sets
    # process-wide decompression limits, so restore ComfyUI's limits afterward.
    import runpy
    import warnings
    from PIL import Image
    limit = Image.MAX_IMAGE_PIXELS
    try:
        with warnings.catch_warnings():
            color = runpy.run_path(str(Path(__file__).with_name('reference_color.py')))
            return color['prepare'](source, target)
    finally:
        Image.MAX_IMAGE_PIXELS = limit


class Inputs:
    """Shared by the loaders of this job, including audio-first execution."""
    def __init__(self, spec, root):
        self.spec = spec
        self.root = Path(root)
        self.photo_lock = Lock()
        self.video_lock = Lock()
        self.photo_ready = self.video_ready = None

    def photo(self):
        if not self.spec['convertToSrgb']:
            return
        path = self.root / 'photo.png'
        with self.photo_lock:
            if self.photo_ready is not None:
                if _signature(path) != self.photo_ready:
                    raise GuideError('Foto berubah saat workflow berjalan.')
                return
            with tempfile.TemporaryDirectory(dir=self.root, prefix='.color-') as tmp:
                converted = Path(tmp) / 'reference.png'
                info = _convert_photo(path, converted)
                if not (info.get('convertedToSrgb') and info.get('outputWritten') and
                        (info['width'], info['height']) == (self.spec['photoWidth'], self.spec['photoHeight'])):
                    raise GuideError('Ukuran atau profil warna foto tidak sesuai.')
                converted.replace(path)
            self.photo_ready = _signature(path)

    def video(self):
        path = self.root / 'guide.mp4'
        with self.video_lock:
            if self.video_ready is not None:
                if _signature(path) != self.video_ready:
                    raise GuideError('Video berubah saat workflow berjalan.')
                return
            if self.spec['mode'] == 'single':
                # An audio window can run before node 1000. Both readers
                # use the same idempotent builder and the same private file.
                from .workflow_guide import prepare
                self.photo()
                prepare('single', path, self.spec['frames'])
            elif self.spec['mode'] == 'video':
                prepare_e_guide(path, self.spec)
            else:
                raise GuideError('Mode pembaca video tidak sesuai.')
            self.video_ready = _signature(path)

    def bind(self, catalog):
        # Comfy imports custom packages in filesystem order. Resolve the
        # original readers only after all extensions have registered. Use
        # subclasses in this job's registry, leaving providers, class names,
        # ports, validation, graph, seeds and timing parameters intact.
        updates = {}

        def reader(key, method, prepare):
            base = catalog[key]
            if base.FUNCTION != method:
                raise GuideError('Versi pembaca media tidak sesuai.')
            original = getattr(base, method)

            def read(node, *args, **kwargs):
                prepare()
                return original(node, *args, **kwargs)

            # VantaEVideo's optional lookahead imports the original VHS
            # module. The first foreground read always precedes lookahead.
            updates[key] = type(base.__name__, (base,), {'__module__': base.__module__, method: read})

        mode = self.spec['mode']
        if mode not in ('single', 'video', 'fl2va', 'akatz-single', 'mdmz'):
            raise GuideError('Pilihan workflow tidak sesuai.')
        if self.spec['convertToSrgb']:
            reader('LoadImage', 'load_image', self.photo)
            if mode == 'single':
                reader('VantaEGuide', 'read', self.photo)
        if mode == 'video':
            reader('VHS_LoadVideo', 'load_video', self.video)
        if mode in ('single', 'video') and self.spec['hasAudio']:
            reader('VHS_LoadAudioUpload', 'load_audio', self.video)
        catalog.update(updates)


def register():
    import folder_paths
    from nodes import NODE_CLASS_MAPPINGS
    from server import PromptServer
    inputs = Inputs(json.loads(os.environ['VANTA_NODE_INPUTS']), folder_paths.get_input_directory())
    if inputs.spec['mode'] in ('single', 'mdmz') and os.environ.get('VANTA_E_TRACE'):
        register_observer()
    bound = False

    def on_prompt(request):
        nonlocal bound
        if not bound:
            try:
                inputs.bind(NODE_CLASS_MAPPINGS)
            except (AttributeError, KeyError, GuideError, TypeError):
                # Comfy ignores exceptions from prompt callbacks. Explicitly
                # reject instead of allowing a raw-input render on a mismatch.
                print('VANTA_INPUT_READER_MISMATCH', flush=True)
                return {'prompt': {}}
            bound = True
        return request

    PromptServer.instance.add_on_prompt_handler(on_prompt)


# Private, single-prompt ComfyUI process on #259 only. Read metadata at
# the executor boundaries, including V3 nodes. Never inspect values, keep
# tensors alive, modify the prompt, or enqueue additional work.
def _port(batch):
    if type(batch) not in (list, tuple):
        return '+'
    if not batch or batch[0] is None:
        return 'empty'
    value = batch[0]
    if type(value) is dict:
        value = value.get('samples', value.get('waveform'))
    # Do not resolve lazy audio, a Future, or a nested tensor.
    if type(value).__name__ in ('Tensor', 'ndarray') and type(value).__module__ in ('torch', 'numpy'):
        dims = tuple(value.shape)
        if 0 < len(dims) <= 6 and all(type(x) is int and 0 <= x <= 2**31 for x in dims):
            return 'x'.join(map(str, dims))
    return '+'


def _location(exc):
    # Only known project/engine modules and line numbers. Never use str(exc)
    # or the source line. The worker separately handles the isolated reader.
    source, line = '', 0
    tb = getattr(exc, '__traceback__', None)
    while tb:
        file = Path(tb.tb_frame.f_code.co_filename)
        if file.name in ('workflow_inputs.py', 'workflow_guide.py', 'e_visual.py',
                         'nodes.py', 'execution.py', 'nodes_custom_sampler.py', 'nodes_minimax.py'):
            source, line = file.name, tb.tb_lineno
        elif file.name == '__init__.py' and file.parent.name == 'vanta_compact':
            source, line = 'compact_nodes.py', tb.tb_lineno
        elif file.name == '__init__.py' and file.parent.name == 'vanta_mdmz469':
            source, line = 'mdmz_469.py', tb.tb_lineno
        elif file.name == '__init__.py' and file.parent.name == 'vanta_mdmz':
            source, line = 'mdmz_nodes.py', tb.tb_lineno
        elif file.name in ('nodes_sam3.py', 'nodes_minimax_h3.py') and 'mdmz' in os.environ.get('VANTA_NODE_INPUTS', ''):
            source, line = file.name, tb.tb_lineno
        tb = tb.tb_next
    return [source, line]


def observe_execution(engine, journal):
    """An append-only, bounded journal in shared memory. One writer, no locks."""
    from functools import wraps
    if getattr(engine.execute, '_vanta_observed', False):
        return
    original, compute = engine.execute, engine.get_output_data
    offset = 64  # first cache line belongs to the isolated guide process
    links = {}

    def note(node, phase, payload=None):
        nonlocal offset
        try:
            if phase == 'begin':
                names = [k for k, v in payload.get_node(node)['inputs'].items()
                         if isinstance(v, list) and len(v) == 2 and isinstance(v[0], str)]
                links[node] = names
                data = None
            elif phase == 'input':
                data = {k: _port(payload[k]) if k in payload else 'missing' for k in links.get(node, ())}
            elif phase == 'output':
                data = [_port(batch) for batch in payload]
            elif phase == 'failure':
                data = _location(payload)
            else:
                data = None
            row = json.dumps([node, phase, data], separators=(',', ':')).encode() + b'\n'
            end = offset + len(row)
            if end <= len(journal):
                journal[offset:end] = row
                offset = end
        except Exception:
            pass  # Telemetry must never change an execution result.

    @wraps(compute)
    async def observed_output(prompt_id, unique_id, obj, input_data_all, *args, **kwargs):
        note(unique_id, 'input', input_data_all)
        result = await compute(prompt_id, unique_id, obj, input_data_all, *args, **kwargs)
        if not result[2] and not result[3]:  # normal, synchronous output batches
            note(unique_id, 'output', result[0])
        return result

    @wraps(original)
    async def observed_execute(server, dynprompt, caches, current_item, *args, **kwargs):
        note(current_item, 'begin', dynprompt)
        try:
            result = await original(server, dynprompt, caches, current_item, *args, **kwargs)
        except Exception as exc:
            note(current_item, 'failure', exc)
            raise
        if result[0] == engine.ExecutionResult.SUCCESS:
            note(current_item, 'ok')
        elif result[0] == engine.ExecutionResult.FAILURE:
            note(current_item, 'failure', result[2])
        else:
            note(current_item, 'pending')
        return result

    observed_execute._vanta_observed = True
    engine.execute, engine.get_output_data = observed_execute, observed_output


def register_observer():
    try:
        import execution
        import mmap
        with open(os.environ['VANTA_E_TRACE'], 'r+b') as f:
            journal = mmap.mmap(f.fileno(), 0)
        observe_execution(execution, journal)
    except Exception:
        pass  # ComfyUI events/history are still available if shared memory is unavailable.

