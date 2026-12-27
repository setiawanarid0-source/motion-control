"""Shared implementation of the existing E Single and FL2VA input nodes.

The first reader runs synchronously in the existing prompt. E Single keeps
native tracking out of the interpreter that owns the H3 model.
"""
import filecmp
import json
import os
from pathlib import Path
import signal
import subprocess
import sys
import tempfile
from threading import Lock


_ROOT = Path(__file__).resolve().parent
_LOCK = Lock()
_ready = None


def _single(photo, video, output, w, h, frames, audio):
    # Either 1004 (audio first) or 1000 can be the first reader. A native
    # abort cannot be caught by Python. Use a fresh interpreter, never fork
    # a live CUDA runtime into a Python worker. No frames cross this pipe.
    env = dict(os.environ, CUDA_VISIBLE_DEVICES='', OPENBLAS_NUM_THREADS='1',
               MKL_NUM_THREADS='1', OMP_NUM_THREADS='1', MALLOC_ARENA_MAX='2')
    args = [str(photo), str(video), str(output), w, h, frames, audio]
    with tempfile.TemporaryFile(dir=output.parent) as log:
        result = subprocess.run([sys.executable, '-I', '-B', str(_ROOT / 'workflow_guide.py')],
                                input=json.dumps(args).encode(), env=env,
                                stdout=subprocess.PIPE, stderr=log)
        if result.returncode:
            # Native errors can include private paths. Report fixed categories only.
            log.seek(max(0, log.tell() - 32768))
            tail = log.read().lower()
            reason = 'pembuatan panduan terhenti'
            for marker, message in (
                    (b'pthread_create failed', 'thread pelacak tidak dapat dibuat'),
                    (b"can't start new thread", 'thread pelacak tidak dapat dibuat'),
                    (b'cannot allocate memory', 'alokasi RAM gagal'),
                    (b'mask_layout', 'susunan mask pelacak tidak sesuai'),
                    (b'channelsize()', 'susunan kanal mask tidak sesuai'),
                    (b'tracker_version', 'versi pelacak privat tidak sesuai'),
                    (b'wrong_labels', 'model pemisah subjek tidak sesuai'),
                    (b'no space left on device', 'ruang disk tidak cukup'),
                    (b'error while loading shared libraries', 'pustaka media tidak tersedia'),
                    (b'unknown encoder', 'encoder video tidak tersedia'),
                    (b'no such filter', 'filter media tidak tersedia'),
                    (b'invalid data found', 'format sumber tidak terbaca'),
                    (b'photo_decode', 'foto tidak dapat dibaca'),
                    (b'photo_person', 'subjek foto tidak terbaca'),
                    (b'photo_scene', 'latar foto tidak terbaca'),
                    (b'video_person', 'subjek video tidak terbaca'),
                    (b'short_decode', 'frame video sumber kurang'),
                    (b'guide_codec', 'kodek video gagal'),
                    (b'invalid_scene_audio', 'audio panduan tidak sesuai'),
                    (b'invalid_scene_video', 'video panduan tidak sesuai')):
                if marker in tail:
                    reason = message
                    break
            # Read only the child's structured diagnostic. Never copy its
            # traceback, exception text, stdout or a private path to History.
            try:
                failure = json.loads(result.stdout)
            except (ValueError, UnicodeError):
                failure = None
            if isinstance(failure, dict):
                stage, kind = failure.get('stage'), failure.get('kind')
                if stage in _STAGES.values() and kind in _ERRORS:
                    if reason == 'pembuatan panduan terhenti':
                        reason = 'gagal'
                    reason += f' [{stage}, {kind}'
                    index = failure.get('index')
                    if type(index) is int and 0 <= index < frames:
                        reason += f', frame {index + 1}/{frames}'
                    line = failure.get('line')
                    if type(line) is int and 0 < line < 100000:
                        reason += f', single_scene.py#{line}'
                    reason += ']'
            code = 'SIGABRT' if result.returncode == -signal.SIGABRT else str(result.returncode)
            raise RuntimeError(f'Panduan latar E ({code}): {reason}.')
    try:
        info = json.loads(result.stdout)
    except ValueError:
        info = None
    if not isinstance(info, dict):
        raise ValueError('Laporan panduan latar E tidak valid.')
    return info


def _build(mode, photo, video, output, w, h, frames, audio):
    if mode == 'single':
        return _single(photo, video, output, w, h, frames, audio)
    vendor = str(_ROOT / 'guide_packages')
    if vendor not in sys.path:
        sys.path.append(vendor)
    import cv2
    threads = cv2.getNumThreads()
    try:
        from .fl2va_guide import build
        return build(video, output, w, h, frames, audio, _ROOT)
    finally:
        cv2.setNumThreads(threads)


def _signature(path):
    stats = path.stat()
    return stats.st_dev, stats.st_ino, stats.st_size, stats.st_mtime_ns


def prepare(mode, source, frames, dimensions=None):
    """Prepare once, even when audio node 1004 runs before video node 1000."""
    import folder_paths
    global _ready
    root = Path(folder_paths.get_input_directory()).resolve()
    video = root / 'guide.mp4'
    config = json.loads(os.environ.get('VANTA_WORKFLOW_GUIDE', '{}'))
    if (mode not in ('single', 'fl2va') or config.get('mode') != mode
            or config.get('frames') != frames or Path(source).resolve() != video):
        raise ValueError('Masukan panduan gerak tidak sesuai dengan workflow.')
    w, h, audio = config['driverContentWidth'], config['driverContentHeight'], config['hasAudio']
    if dimensions is not None and dimensions != (w, h, audio):
        raise ValueError('Ukuran atau audio panduan tidak sesuai dengan video.')
    with _LOCK:
        # The existing export nodes, including RIFE on a second GPU, read this
        # same job-local path. Do not modify a staged original or re-encode it
        # if ComfyUI requests this input twice.
        if _ready is not None:
            if _ready != (config, video, _signature(video)):
                raise ValueError('Berkas panduan berubah selama workflow berjalan.')
            return
        with tempfile.TemporaryDirectory(dir=root, prefix='.motion-') as tmp:
            output = Path(tmp) / 'prepared.mp4'
            info = _build(mode, root / 'photo.png', video, output, w, h, frames, audio)
            single = mode == 'single'
            counts = ('tracked', 'moving') if single else ('body', 'face', 'hands')
            # Both builders probe frame count, clock, dimensions and audio
            # before returning. Never let a failed guide fall back to raw video.
            if (info.get('frames') != frames or not output.is_file() or not output.stat().st_size
                    or not all(type(info.get(k)) is int and 0 <= info[k] <= frames for k in counts)
                    or filecmp.cmp(str(output), str(video), shallow=False)):
                raise ValueError('Panduan gerak tidak valid.')
            if single:
                if (info['tracked'] != frames or info.get('audio') != audio
                        or (info.get('width'), info.get('height')) != (config['driverWidth'], config['driverHeight'])):
                    raise ValueError('Panduan latar foto tidak sesuai dengan video.')
            elif not max(info['body'], info['face']):
                raise ValueError('Gerak orang pada video tidak terbaca.')
            output.replace(video)
            _ready = (config, video, _signature(video))


class VantaAkatzSinglePlan:
    """One H3 window on the E grid. No overlap, continuation or 362-frame clamp."""
    @classmethod
    def INPUT_TYPES(cls):
        return {'required': {'source_frames': ('INT', {'min': 6, 'max': 3592}),
                             'model_frames': ('INT', {'min': 22, 'max': 3592}),
                             'seed': ('INT', {'min': 0, 'max': 2**64-1})}}

    RETURN_TYPES = ('H3_RELAY_WINDOW', 'STRING', 'INT', 'H3_RELAY_WINDOWS')
    OUTPUT_IS_LIST = (True, False, False, False)
    FUNCTION = 'plan'
    CATEGORY = 'Vanta'

    def plan(self, source_frames, model_frames, seed):
        n = source_frames
        if not 6 <= n <= 3592 or model_frames != 5 + 17 * ((n - 5 + 16) // 17):
            raise ValueError('Durasi satu segmen tidak sesuai dengan video.')
        entry = dict(contract='h3-relay-window-v2', schedule='adaptive', seed=seed, index=0,
                     source_frames=n, source_start=0, source_end_exclusive=n,
                     window_frames=model_frames, padded_tail_frames=model_frames-n,
                     history_frames=0, history_start=None, history_end_exclusive=None,
                     initial_history_frames=0, discarded_overlap=0, delivered_frames=n)
        windows = [entry]
        return windows, json.dumps(dict(contract=entry['contract'], fps=24, windows=windows)), 1, {'windows': windows}


class VantaAkatzScene:
    """Re-use Akatz's tracked person; E supplies the photo plate and camera transform."""
    @classmethod
    def INPUT_TYPES(cls):
        dim = ('INT', {'min': 64, 'max': 8192})
        return {'required': {'images': ('IMAGE',), 'masks': ('MASK',), 'photo': ('IMAGE',),
                             'width': dim, 'height': dim, 'frames': ('INT', {'min': 6, 'max': 3592})}}

    RETURN_TYPES = ('IMAGE',)
    FUNCTION = 'compose'
    CATEGORY = 'Vanta'

    def compose(self, images, masks, photo, width, height, frames):
        import numpy as np
        import torch
        from contextlib import ExitStack
        from .single_scene import Camera, clean_plate, composite, person_models, reduced, cv
        w, h = width, height
        W, H = ((d+31)//32*32 for d in (w, h))
        if (tuple(images.shape) != (frames, H, W, 3) or tuple(masks.shape) != (frames, H, W)
                or len(photo) != 1 or photo.shape[-1] != 3):
            raise ValueError('Kanvas, durasi atau mask Akatz tidak sesuai.')
        x, y = (W-w)//2, (H-h)//2

        def rgb8(tensor):
            return np.rint(tensor.detach().cpu().numpy().clip(0, 1) * 255).astype(np.uint8)

        vendor = str(_ROOT / 'guide_packages')
        if vendor not in sys.path:
            sys.path.append(vendor)
        with ExitStack() as stack:
            stack.callback(cv.setNumThreads, cv.getNumThreads())
            cv.setNumThreads(2)
            original = rgb8(photo[0])
            mask = person_models(stack, _ROOT, photo_only=True)
            plate = clean_plate(original, mask(reduced(original)), w, h)
            del original
            camera = Camera()
            # Never mutate a shared input. The independent expanded mask is
            # still consumed by the official latent branch on this same grid.
            output = torch.empty_like(images, device='cpu')
            for i in range(frames):
                frame = rgb8(images[i, y:y+h, x:x+w])
                prob = masks[i, y:y+h, x:x+w].detach().cpu().float().numpy()
                if not np.isfinite(prob).all() or not (prob > .5).any():
                    raise ValueError(f'Mask subjek Akatz kosong pada frame {i}.')
                small = reduced(frame)
                matrix = camera.update(small, cv.resize(prob, small.shape[1::-1], interpolation=cv.INTER_AREA))
                # Camera tracks on a reduced image. Map that transform to the
                # full mask coordinates expected by E's compositor.
                scale = np.diag([w/small.shape[1], h/small.shape[0], 1.])
                rgb = composite(plate, frame, prob, scale @ matrix @ np.linalg.inv(scale))
                if x or y or W != w or H != h:
                    rgb = cv.copyMakeBorder(rgb, y, H-h-y, x, W-w-x, cv.BORDER_REPLICATE)
                np.multiply(rgb, 1/255, out=output[i].numpy(), dtype=np.float32)
            return (output,)


_STAGES = {'_run': 'impor', 'build': 'penyiapan', 'person_models': 'model pelacak',
           'mask': 'mask', 'semantic': 'segmentasi', 'plane': 'baca mask',
           'clean_plate': 'latar foto', 'shadow_mask': 'bayangan',
           'track_camera': 'kamera', 'update': 'kamera', 'composite': 'komposisi',
           'verify': 'validasi'}
_ERRORS = ('ImportError', 'ModuleNotFoundError', 'OSError', 'MemoryError', 'TimeoutError',
           'FileNotFoundError', 'PermissionError', 'BrokenPipeError', 'CalledProcessError',
           'RuntimeError', 'ValueError', 'TypeError', 'KeyError', 'AttributeError',
           'IndexError', 'OverflowError', 'OpenCV', 'lainnya')


def _run():
    # Isolated Python ignores PYTHONPATH, the working directory and user
    # packages. Load only the installed node and its pinned tracking wheels.
    sys.path.insert(0, str(_ROOT))
    sys.path.insert(1, str(_ROOT / 'guide_packages'))
    from single_scene import build
    photo, video, output, w, h, frames, audio = json.load(sys.stdin)
    print(json.dumps(build(Path(photo), Path(video), Path(output), w, h, frames, audio, _ROOT)))


if __name__ == '__main__':
    try:
        _run()
    except Exception as exc:
        stage, index, line = 'impor', None, None
        tb = exc.__traceback__
        while tb:
            frame = tb.tb_frame
            if frame.f_globals.get('__name__') == 'single_scene':
                if os.environ.get('VANTA_E_TRACE'):
                    line = tb.tb_lineno
                name = frame.f_code.co_name
                stage = _STAGES.get(name, stage)
                if name == 'build':
                    index = frame.f_locals.get('i')
            tb = tb.tb_next
        kind = 'OpenCV' if type(exc).__module__ == 'cv2' else type(exc).__name__
        print(json.dumps(dict(stage=stage, kind=kind if kind in _ERRORS else 'lainnya',
                              index=index if type(index) is int else None, line=line)), flush=True)
        raise
