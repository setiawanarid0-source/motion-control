"""Single-job Vast output nodes. H3's original floating-point frames stay lossless on disk."""
import subprocess
import tempfile
from pathlib import Path


def frame_blocks(parts, expected):
    """An even source block aligns the 24→60 timeline; carry one lookahead across every boundary."""
    import numpy as np
    block_size = 8
    if sum(count for _, count, _, _ in parts) != expected or not parts:
        raise ValueError('Jumlah frame dari segmen H3 berbeda dari video referensi.')
    height, width = parts[0][2:]
    def frames():
        for path, count, h, w in parts:
            if (h, w) != (height, width):
                raise ValueError('Ukuran segmen H3 berubah.')
            shape = (count, h, w, 3)
            with open(path, 'rb') as stream:
                for _ in range(shape[0]):
                    yield np.fromfile(stream, dtype=np.float32, count=h*w*3).reshape(h,w,3)
    source = frames()
    lookahead = next(source)
    for start in range(0, expected, block_size):
        count = min(block_size, expected-start)
        chunk = [lookahead]
        chunk.extend(next(source) for _ in range(count-1))
        lookahead = next(source, None)
        if lookahead is not None:
            chunk.append(lookahead)
        yield np.stack(chunk), count*5//2


def encode_mp4(output, pixels, width, height, output_frames, duration, audio_file, crf):
    tmp = output.with_suffix('.partial.mp4')
    cmd = ['ffmpeg','-hide_banner','-loglevel','error','-y','-f','rawvideo','-pix_fmt','rgb24',
           '-s',f'{width}x{height}','-r','60','-i','pipe:0']
    if audio_file:
        cmd += ['-i',str(audio_file),'-map','0:v','-map','1:a:0',
                '-af',f'atrim=end={duration:.9f},asetpts=PTS-STARTPTS','-c:a','aac']
    cmd += ['-c:v','libx264','-pix_fmt','yuv420p','-crf',str(crf),'-movflags','+faststart',str(tmp)]
    proc = subprocess.Popen(cmd, stdin=subprocess.PIPE)
    written = 0
    try:
        with proc.stdin:
            for frame in pixels:
                proc.stdin.write(frame)
                written += 1
        if proc.wait() != 0 or written != output_frames:
            raise RuntimeError('Penyimpanan MP4 60 FPS gagal.')
        tmp.replace(output)
    finally:
        if proc.poll() is None:
            proc.kill()
        proc.wait()
        tmp.unlink(missing_ok=True)


class VantaStoreSegment:
    @classmethod
    def INPUT_TYPES(cls):
        return {'required': {'images': ('IMAGE',), 'next_start': ('INT', {'min': 0, 'max': 2147483647})},
                'optional': {'previous': ('VANTA_PARTS',)}}
    RETURN_TYPES = ('VANTA_PARTS', 'INT')
    FUNCTION = 'store'
    CATEGORY = 'Vanta'

    def store(self, images, next_start, previous=()):
        import folder_paths
        import torch
        count, h, w, channels = images.shape
        if count < 1 or channels != 3:
            raise ValueError('Segmen H3 harus berisi frame RGB.')
        with tempfile.NamedTemporaryFile(dir=folder_paths.get_temp_directory(), delete=False, suffix='.rgbf') as f:
            for frame in images:
                frame.detach().to(device='cpu', dtype=torch.float32).contiguous().numpy().tofile(f)
        return ((*previous, (f.name, count, h, w)), next_start)


class VantaRifeEncode:
    @classmethod
    def INPUT_TYPES(cls):
        return {'required': {'segments': ('VANTA_PARTS',), 'frames': ('INT', {'min': 1, 'max': 2147483647}),
                             'output_frames': ('INT', {'min': 1, 'max': 2147483647}),
                             'audio': ('BOOLEAN',), 'crf': ('INT', {'min': 0, 'max': 51}),
                             'model_name': ('STRING',), 'batch_size': ('INT', {'min': 1, 'max': 2})}}
    RETURN_TYPES = ()
    OUTPUT_NODE = True
    FUNCTION = 'encode'
    CATEGORY = 'Vanta'

    def encode(self, segments, frames, output_frames, audio, crf, model_name, batch_size):
        import folder_paths
        import torch
        from comfy import model_management
        from comfy.utils import ProgressBar
        from nodes import NODE_CLASS_MAPPINGS as catalog
        model_management.unload_all_models()
        model_management.soft_empty_cache()
        rife = catalog['RIFEInterpolation']()
        if output_frames not in (frames*5//2, frames*5//2-1):
            raise ValueError('Jumlah frame MP4 tidak sesuai dengan referensi.')
        model = rife._get_or_load_model(model_name, use_fp16=True)
        h, w = segments[0][2:]
        output = Path(folder_paths.get_output_directory()) / 'Vanta-E3-60.mp4'
        def pixels():
            progress = ProgressBar(output_frames)
            written = 0
            for chunk, take in frame_blocks(segments, frames):
                take = min(take, output_frames-written)
                with torch.amp.autocast('cuda'):
                    result = model.interpolate_frames(torch.from_numpy(chunk), 24, 60, 1.0, batch_size=batch_size)
                if len(result) < take:
                    raise ValueError('Jumlah frame keluaran RIFE kurang.')
                for frame in result[:take]:
                    yield (frame.clamp(0,1)*255).to(torch.uint8).contiguous().cpu().numpy().tobytes()
                written += take
                progress.update_absolute(written)
                del result
        try:
            guide = Path(folder_paths.get_input_directory()) / 'guide.mp4' if audio else None
            encode_mp4(output, pixels(), w, h, output_frames, frames/24, guide, crf)
        finally:
            for path, *_ in segments:
                Path(path).unlink(missing_ok=True)
        return {'ui': {'gifs': [{'filename': output.name,'subfolder':'','type':'output'}]}, 'result': ()}


NODE_CLASS_MAPPINGS = {'VantaStoreSegment': VantaStoreSegment, 'VantaRifeEncode': VantaRifeEncode}
