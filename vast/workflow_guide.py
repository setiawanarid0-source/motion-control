"""Shared implementation of the existing E Single and FL2VA input nodes.

This module is imported by ComfyUI only when the graph executes the node.
There is no separate tracking process, prompt, callback or rental.
"""
import filecmp
import json
import os
from pathlib import Path
import sys
import tempfile
from threading import Lock


_ROOT = Path(__file__).resolve().parent
_LOCK = Lock()
_ready = None


def _build(mode, photo, video, output, w, h, frames, audio):
    # Keep the existing ComfyUI OpenCV, numpy and torch in this process.
    vendor = str(_ROOT / 'guide_packages')
    if vendor not in sys.path:
        sys.path.append(vendor)
    import cv2
    threads = cv2.getNumThreads()
    try:
        if mode == 'single':
            from .single_scene import build
            return build(photo, video, output, w, h, frames, audio, _ROOT)
        from .fl2va_guide import build
        return build(video, output, w, h, frames, audio, _ROOT)
    finally:
        cv2.setNumThreads(threads)


def _signature(path):
    stats = path.stat()
    return stats.st_dev, stats.st_ino, stats.st_size, stats.st_mtime_ns


def prepare(mode, source, frames, dimensions=None):
    """Run once inside node 1000 or 24, before it returns pixels to H3."""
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
            counts = ('tracked', 'moving', 'outfitFrames') if single else ('body', 'face', 'hands')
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
            if single:
                print('VANTA_OUTFIT_FRAMES', info['outfitFrames'], flush=True)
