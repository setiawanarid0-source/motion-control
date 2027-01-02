"""MDMZ v1 I/O in the job-local ComfyUI process. No guide generation here."""
import gc
import json
import os
from pathlib import Path
import subprocess


class UnloadAllModels:
    """MDMZ #1021. Pass the sampled AV latent intact to the original VAE."""
    @classmethod
    def INPUT_TYPES(cls):
        return {'required': {'value': ('LATENT',)}}

    RETURN_TYPES = ('LATENT',)
    FUNCTION = 'release'
    CATEGORY = 'Vanta/MDMZ'

    def release(self, value):
        from comfy import model_management
        model_management.unload_all_models()
        gc.collect()
        model_management.soft_empty_cache(True)
        return (value,)


def _probe(path):
    # Check stream metadata inside the reader only. VHS/OpenCV samples by
    # average frame rate, so VFR files need the source presentation timestamps.
    probe = subprocess.run(['ffprobe', '-v', 'error', '-protocol_whitelist', 'file',
                            '-show_streams', '-of', 'json', path], capture_output=True,
                           timeout=60, check=True)
    streams = json.loads(probe.stdout)['streams']
    video = next(s for s in streams if s['codec_type'] == 'video')
    audio = [s for s in streams if s['codec_type'] == 'audio']
    angle = next((s['rotation'] for s in video.get('side_data_list', []) if 'rotation' in s),
                 video.get('tags', {}).get('rotate', 0))
    rotation = round(float(angle)) % 360
    if rotation not in (0, 90, 180, 270):
        raise ValueError('Format sumber tidak sesuai dengan orientasi video.')
    width, height = video['width'], video['height']
    if rotation in (90, 270):
        width, height = height, width
    use_vhs = not rotation and video.get('avg_frame_rate') == video.get('r_frame_rate')
    return width, height, use_vhs, audio


def _timestamp_frames(path, n, w, h):
    """Read RGB natively with FFmpeg autorotation, no spatial resize or re-encode."""
    import numpy as np
    import torch
    cmd = ['ffmpeg', '-v', 'error', '-nostdin', '-protocol_whitelist', 'file', '-filter_threads', '1',
           '-threads', '2', '-i', path, '-map', '0:v:0', '-an',
           '-vf', 'setpts=PTS-STARTPTS,fps=fps=24:round=near:eof_action=pass',
           '-frames:v', str(n), '-threads:v', '1', '-f', 'rawvideo', '-pix_fmt', 'rgb24', 'pipe:1']
    frames = np.empty((n, h, w, 3), dtype=np.float32)
    rgb = np.empty((h, w, 3), dtype=np.uint8)
    with subprocess.Popen(cmd, stdout=subprocess.PIPE) as proc:
        try:
            for i in range(n):
                if proc.stdout.readinto(rgb) != rgb.nbytes:
                    raise ValueError(f'Frame video sumber kurang pada frame {i + 1}/{n}.')
                np.divide(rgb, 255, out=frames[i], dtype=np.float32)
            if proc.stdout.read(1) or proc.wait():
                raise ValueError('Kodek video gagal membaca panduan MDMZ.')
        finally:
            if proc.poll() is None:
                proc.kill()
    return torch.from_numpy(frames)


def _audio(path, n, track):
    """Read the same soundtrack as the MP4 writer when VHS cannot supply it."""
    import numpy as np
    import torch
    channels = min(2, max(1, track.get('channels', 2)))
    rate = int(track.get('sample_rate') or 48000)
    pcm = subprocess.run(['ffmpeg', '-v', 'error', '-nostdin', '-protocol_whitelist', 'file',
                          '-i', path, '-map', '0:a:0', '-vn', '-t', str(n / 24),
                          '-ac', str(channels), '-ar', str(rate), '-f', 'f32le', 'pipe:1'],
                         timeout=120, check=True, capture_output=True).stdout
    if not pcm:
        raise ValueError('Audio panduan tidak terbaca.')
    waveform = np.frombuffer(pcm, dtype='<f4').reshape(-1, channels).T.copy()
    return {'waveform': torch.from_numpy(waveform[None]), 'sample_rate': rate}


class VantaMdmzVideo:
    """Use original #970 normally, with timestamp support for rotated and VFR media."""
    @classmethod
    def INPUT_TYPES(cls):
        return {'required': {'video': (['guide.mp4'],),
                             'force_rate': ('FLOAT', {'default': 24., 'min': 24., 'max': 24.}),
                             'frame_load_cap': ('INT', {'min': 6, 'max': 362}),
                             'skip_first_frames': ('INT', {'default': 0, 'min': 0, 'max': 0}),
                             'select_every_nth': ('INT', {'default': 1, 'min': 1, 'max': 1})}}

    RETURN_TYPES = ('IMAGE', 'INT', 'AUDIO')
    FUNCTION = 'read'
    CATEGORY = 'Vanta/MDMZ'

    def read(self, video, force_rate, frame_load_cap, skip_first_frames, select_every_nth):
        import folder_paths
        from nodes import NODE_CLASS_MAPPINGS as catalog
        spec = json.loads(os.environ['VANTA_NODE_INPUTS'])
        n = spec['frames']
        if (spec['mode'] != 'mdmz' or video != 'guide.mp4' or force_rate != 24
                or frame_load_cap != n or not 6 <= n <= 362 or skip_first_frames or select_every_nth != 1):
            raise ValueError('Jumlah frame panduan MDMZ tidak sesuai.')
        path = Path(folder_paths.get_input_directory()) / video
        w, h, use_vhs, tracks = _probe(path)
        if bool(tracks) != spec['hasAudio']:
            raise ValueError('Audio panduan tidak sesuai dengan sumber.')
        images = audio = None
        if use_vhs:
            loader = catalog['VHS_LoadVideo']()
            images, count, lazy_audio, _ = loader.load_video(
                video=video, force_rate=force_rate, frame_load_cap=n, skip_first_frames=0,
                select_every_nth=1, custom_width=0, custom_height=0, format='None')
            if count != n or tuple(images.shape) != (n, h, w, 3):
                images = None
            elif len(tracks) == 1 and tracks[0].get('channels') in (1, 2):
                audio = lazy_audio
        if images is None:
            images = _timestamp_frames(path, n, w, h)
        if tracks and audio is None:
            audio = _audio(path, n, tracks[0])
        return images, n, audio


NODE_CLASS_MAPPINGS = {'VantaMdmzVideo': VantaMdmzVideo, 'UnloadAllModels': UnloadAllModels}
