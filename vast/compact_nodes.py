"""Single-job Vast output nodes. H3's original floating-point frames stay lossless on disk."""
import json
import os
import subprocess
import sys
import tempfile
from pathlib import Path
from concurrent.futures import Future, ThreadPoolExecutor


def frame_blocks(parts, expected):
    """An even source block aligns the 24→60 timeline; carry one lookahead across every boundary."""
    import numpy as np
    block_size = 8
    # Read directly into the RIFE array. A list + np.stack would allocate a
    # second full copy of up to nine 1080p float frames per block.
    start = filled = 0
    size = block = None
    for path, count, h, w in parts:
        if count < 1 or start + filled + count > expected:
            raise ValueError('Jumlah frame H3 berlebih atau segmen kosong.')
        size = size or (h, w)
        if size != (h, w):
            raise ValueError('Ukuran segmen H3 berubah.')
        with open(path, 'rb') as stream:
            for _ in range(count):
                if block is None:
                    block = np.empty((min(block_size+1,expected-start), h, w, 3), dtype=np.float32)
                buf = memoryview(block[filled]).cast('B')
                if stream.readinto(buf) != len(buf):
                    raise ValueError('Data segmen H3 terpotong.')
                del buf
                filled += 1
                if filled == block_size+1:
                    carry = block[-1].copy()
                    yield block, block_size*5//2
                    start += block_size
                    block = np.empty((min(block_size+1,expected-start), h, w, 3), dtype=np.float32)
                    block[0] = carry
                    del carry
                    filled = 1
            if stream.read(1):
                raise ValueError('Data segmen H3 berlebih.')
    if not filled or start + filled != expected:
        raise ValueError('Jumlah frame dari segmen H3 berbeda dari video referensi.')
    yield block, filled*5//2


def prefetch_blocks(parts, expected):
    """Read at most one more 8+1 block while CUDA interpolates the current block."""
    blocks = frame_blocks(parts, expected)
    pool = None
    try:
        try:
            pool = ThreadPoolExecutor(max_workers=1, thread_name_prefix='vanta-read')
            pending = pool.submit(next, blocks, None)
        except (RuntimeError, OSError):
            # Thread limit reached. No block has been consumed yet.
            yield from blocks
            return
        while (block := pending.result()) is not None:
            pending = pool.submit(next, blocks, None)
            yield block
            del block
    finally:
        if pool:
            pool.shutdown(wait=True, cancel_futures=True)
        blocks.close()


def encode_mp4(output, pixels, width, height, output_frames, duration, audio_file, crf):
    tmp = output.with_suffix('.partial.mp4')
    cmd = ['ffmpeg','-hide_banner','-loglevel','error','-y','-f','rawvideo','-pix_fmt','rgb24',
           '-s',f'{width}x{height}','-r','60','-i','pipe:0']
    if audio_file:
        # Encode audio in the same output node and FFmpeg invocation as the
        # final picture. No background transcoder runs alongside sampling.
        cmd += ['-i',str(audio_file),'-map','0:v','-map','1:a:0',
                '-af',f'atrim=end={duration:.9f},asetpts=PTS-STARTPTS','-c:a','aac']
    # Resize only for delivery, after interpolation. Preserve the unscaled
    # native pixels throughout tracking, conditioning, assembly and RIFE.
    export = os.environ.get('VANTA_RELAY_EXPORT')
    crop = os.environ.get('VANTA_PHOTO_CROP')
    pixel_format = 'yuv420p'
    if crop:
        w,h = map(int,crop.split('x'))
        if export or min(w,h)<64 or (w+31)//32*32!=width or (h+31)//32*32!=height:
            raise ValueError('Ukuran keluaran foto tidak cocok dengan kanvas H3.')
        if w%2 or h%2:
            pixel_format = 'yuv444p'
        if (w,h)!=(width,height):
            cmd += ['-vf',f'crop={w}:{h}:{(width-w)//2}:{(height-h)//2}:exact=1,setsar=1']
    elif export:  # Previously started fixed-size leases only.
        w, h = map(int, export.split('x'))
        if min(w, h) != 1080 or w % 2 or h % 2 or abs(w * height - h * width) > max(width, height):
            raise ValueError('Rasio ekspor berbeda dari kanvas H3 Relay.')
        cmd += ['-vf', f'scale={w}:{h}:flags=lanczos,setsar=1']
    threads = os.environ.get('VANTA_FFMPEG_THREADS', '0')
    cmd += ['-c:v','libx264','-threads:v',threads,'-pix_fmt',pixel_format,'-crf',str(crf),'-movflags','+faststart',str(tmp)]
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


def pixels(segments, frames, output_frames, model, batch_size, report):
    import torch
    written = 0
    read = prefetch_blocks if os.environ.get('VANTA_E_READAHEAD') == '1' else frame_blocks
    for chunk, take in read(segments, frames):
        take = min(take, output_frames-written)
        with torch.amp.autocast('cuda'):
            result = model.interpolate_frames(torch.from_numpy(chunk), 24, 60, 1.0, batch_size=batch_size)
        if len(result) < take:
            raise ValueError('Jumlah frame keluaran RIFE kurang.')
        for frame in result[:take]:
            yield (frame.clamp(0,1)*255).to(torch.uint8).contiguous().cpu().numpy().tobytes()
        written += take
        report(written)
        del result


def fabric_stream(stream, guide, width, height, version):
    if version is None:
        return stream
    config = json.loads(os.environ.get('VANTA_WORKFLOW_GUIDE', '{}'))
    if version != 'photo-fabric-v1' or config.get('mode') != 'single':
        raise ValueError('Koreksi kain hanya tersedia untuk E Satu Segmen.')
    if __package__:
        from .fabric_lock import frames
    else:  # The existing second RIFE device runs this file as a script.
        from fabric_lock import frames
    return frames(stream, guide.with_name('photo.png'), width, height)


def result_ui(output):
    return {'ui': {'gifs': [{'filename': output.name,'subfolder':'','type':'output'}]}, 'result': ()}


class DualRife:
    """Feed completed float32 files to a dedicated CUDA process as H3 advances."""
    def __init__(self, folders):
        self.output = Path(folders.get_output_directory()) / 'Vanta-E3-60.mp4'
        self.progress = Path(folders.get_temp_directory()) / 'rife-progress'
        self.parts = []
        env = os.environ.copy()
        env['CUDA_VISIBLE_DEVICES'] = env.pop('VANTA_RIFE_GPU')
        env.pop('VANTA_JOB_TOKEN', None)
        env.pop('VANTA_JOB_URL', None)
        self.process = subprocess.Popen(
            [sys.executable, __file__, str(self.output), str(self.progress),
             str(Path(folders.get_input_directory()) / 'guide.mp4'), str(folders.models_dir)],
            env=env, stdin=subprocess.PIPE, text=True)

    def submit(self, part):
        self.parts.append(part[0])
        try:
            self.process.stdin.write(json.dumps(part) + '\n')
            self.process.stdin.flush()
        except BrokenPipeError as exc:
            raise RuntimeError('Proses RIFE pada GPU kedua berhenti.') from exc

    def finish(self, report):
        try:
            self.process.stdin.close()
            while self.process.poll() is None:
                if self.progress.is_file():
                    report(int(self.progress.read_text()))
                try:
                    self.process.wait(timeout=1)
                except subprocess.TimeoutExpired:
                    pass
            if self.process.returncode != 0 or not self.output.is_file():
                raise RuntimeError('RIFE pada GPU kedua gagal menyelesaikan MP4.')
            if self.progress.is_file():
                report(int(self.progress.read_text()))
        finally:
            if self.process.poll() is None:
                self.process.kill()
                self.process.wait()
            self.progress.unlink(missing_ok=True)
            for path in self.parts:
                Path(path).unlink(missing_ok=True)


def run_rife(output, progress, guide, models):
    # Only GPU 2 is visible in this child. Use the same pinned VFI wrapper and weights as Comfy.
    import torch
    sys.path.insert(0, str(Path(__file__).resolve().parents[1] / 'ComfyUI-VFI'))
    from rife.rife_comfyui_wrapper import RIFEWrapper
    if torch.cuda.device_count() != 1:
        raise RuntimeError('GPU kedua tidak tersedia untuk RIFE.')
    cfg = json.loads(os.environ['VANTA_RIFE_CONFIG'])
    frames, target = cfg['frames'], cfg['output_frames']
    if target not in (frames*5//2, frames*5//2-1):
        raise ValueError('Jumlah frame MP4 tidak sesuai dengan referensi.')
    model = RIFEWrapper(str(models / 'rife' / cfg['model_name']), use_fp16=True)
    first = json.loads(sys.stdin.readline())
    def parts():
        yield first
        for line in sys.stdin:
            yield json.loads(line)
    def report(value):
        tmp = progress.with_suffix('.tmp')
        tmp.write_text(str(value))
        tmp.replace(progress)
    stream = pixels(parts(), frames, target, model, cfg['batch_size'], report)
    stream = fabric_stream(stream, guide, first[3], first[2], cfg.get('fabric_lock'))
    encode_mp4(output, stream, first[3], first[2], target, frames/24, guide if cfg['audio'] else None, cfg['crf'])


# A single worker owns exactly one Comfy prompt and one private temp directory.
def _file_frames(prefix, count, h, w, *, rgb8=False):
    import folder_paths
    import torch
    with tempfile.NamedTemporaryFile(dir=folder_paths.get_temp_directory(), prefix=prefix,
                                     suffix='.rgb8' if rgb8 else '.rgbf', delete=False) as f:
        f.truncate(count*h*w*(3 if rgb8 else 12))
        path = f.name
    return torch.from_file(path, shared=True, size=count*h*w*3, dtype=torch.uint8 if rgb8 else torch.float32).view(count, h, w, 3)


def _photo_guide(path, width, height, count, audio, *, direct=False, trim=False):
    """Fit the motion guide only. The still and generated pixels never enter this filter."""
    import numpy as np
    import torch
    w, h = (width,height) if direct else ((width+31)//32*32, (height+31)//32*32)
    left, top = (w-width)//2, (h-height)//2
    images = _file_frames('vanta-guide-', count, h, w, rgb8=direct)
    # On Linux the mapping remains valid until the last consuming tensor goes away.
    Path(images.untyped_storage().filename).unlink()
    base = ['ffmpeg','-v','error','-nostdin','-protocol_whitelist','file','-threads','2',
            '-filter_threads','2','-i',path]
    filters = ('setpts=PTS-STARTPTS,fps=fps=24:round=near:eof_action=round,'
               f"scale=w='max(1,round(min({width},{height}*dar)))':"
               f"h='max(1,round(min({height},{width}/dar)))':flags=bicubic,"
               f'format=rgb24,setsar=1,pad={width}:{height}:(ow-iw)/2:(oh-ih)/2:black')
    cmd = base+['-map','0:v:0','-an','-vf',filters,'-frames:v',str(count if trim else count+1),
                '-threads:v','1','-f','rawvideo','-pix_fmt','rgb24','pipe:1']
    buf = bytearray(width*height*3)
    frame = np.frombuffer(buf, dtype=np.uint8).reshape(height,width,3)
    with subprocess.Popen(cmd,stdout=subprocess.PIPE) as proc:
        try:
            for i in range(count):
                if proc.stdout.readinto(buf) != len(buf):
                    raise ValueError('Video gerak lebih pendek dari hasil pemeriksaan awal.')
                canvas = images[i].numpy()
                if direct:
                    # E has its own video grid inside H3. Keep the source
                    # unpadded and expand only the requested window to float.
                    canvas[:] = frame
                    continue
                visible = canvas[top:top+height,left:left+width]
                np.multiply(frame, 1/255, out=visible, dtype=np.float32)
                canvas[top:top+height,:left] = visible[:,:1]
                canvas[top:top+height,left+width:] = visible[:,-1:]
                canvas[:top] = canvas[top:top+1]
                canvas[top+height:] = canvas[top+height-1:top+height]
            if proc.stdout.read(1) or proc.wait():
                raise ValueError('Jumlah frame video gerak tidak cocok.')
        finally:
            if proc.poll() is None:
                proc.kill()
    # Source audio conditioning at 48 kHz. The encoder separately reads the
    # original track from guide.mp4 and keeps its duration and timing.
    wave = torch.zeros((1,2,count*2000),dtype=torch.float32)
    if audio:
        pcm = subprocess.run(base+['-map','0:a:0','-vn','-t',str(count/24),'-ac','2','-ar','48000',
              '-f','f32le','pipe:1'],capture_output=True,timeout=120,check=True).stdout
        samples = np.frombuffer(pcm,dtype='<f4').reshape(-1,2).T[:,:count*2000]
        wave[0,:,:samples.shape[1]].numpy()[:] = samples
    return images, {'waveform':wave,'sample_rate':48000}


class VantaEDriver:
    @classmethod
    def INPUT_TYPES(cls):
        dim = ('INT', {'min':1,'max':1920})
        return {'required':{'video':('VIDEO',),'width':dim,'height':dim,
                            'frames':('INT',{'min':6,'max':3592}),'audio':('BOOLEAN',)}}
    RETURN_TYPES = ('VANTA_E_SOURCE',)
    FUNCTION = 'decode'
    CATEGORY = 'Vanta'

    trim = False

    def decode(self, video, width, height, frames, audio):
        path = video.get_stream_source()
        if not isinstance(path, str) or any(video.get_active_trim_window()):
            raise ValueError('E memerlukan video referensi utuh.')
        return (_photo_guide(path,width,height,frames,audio,direct=True,trim=self.trim),)


class VantaFL2VADriver(VantaEDriver):
    # Staging caps the timestamp count by the actual stream duration.
    # Ignore surplus VFR tail frames. A short decode remains an error.
    trim = True

    def decode(self, video, width, height, frames, audio):
        from .workflow_guide import prepare
        path = video.get_stream_source()
        if not isinstance(path, str) or any(video.get_active_trim_window()):
            raise ValueError('FL2VA memerlukan video referensi utuh.')
        prepare('fl2va', path, frames, (width, height, audio))
        return (_photo_guide(path, width, height, frames, audio, direct=True, trim=True),)


class VantaFL2VAWindow:
    """Read just one AV window from the authenticated 24 fps source."""
    @classmethod
    def INPUT_TYPES(cls):
        size = ('INT', {'min': 6, 'max': 175})
        return {'required': {'source': ('VANTA_E_SOURCE',), 'start': ('INT', {'min': 0, 'max': 3591}),
                             'count': size, 'length': size},
                'optional': {'after': ('INT', {'forceInput': True})}}

    RETURN_TYPES = ('IMAGE', 'AUDIO')
    FUNCTION = 'window'
    CATEGORY = 'Vanta'

    def window(self, source, start, count, length, after=None):
        import numpy as np
        import torch
        frames, track = source
        end = start + count
        if (not 6 <= count <= length <= 175 or start < 0 or end > len(frames)
                or length % 17 != 5 or length - count >= 17
                or (end != len(frames) and length != count)
                or (after != start if start else after is not None)
                or track['sample_rate'] != 48000 or track['waveform'].shape[-1] != 2000 * len(frames)):
            raise ValueError('Jendela E FL2VA tidak sesuai dengan video atau audio.')
        # Preserve all driver pixels. Extend only the 32 px grid margins and
        # the short tail, or H3 will round the reference DOWN by up to 16 frames.
        _, h, w, _ = frames.shape
        pad_h, pad_w = (-h) % 32, (-w) % 32
        y, x = pad_h // 2, pad_w // 2
        pixels = np.empty((length, h + pad_h, w + pad_w, 3), dtype=np.float32)
        visible = pixels[:count, y:y+h, x:x+w]
        np.multiply(frames[start:end].numpy(), 1/255, out=visible, dtype=np.float32)
        pixels[:count, y:y+h, :x] = visible[:, :, :1]
        pixels[:count, y:y+h, x+w:] = visible[:, :, -1:]
        pixels[:count, :y] = pixels[:count, y:y+1]
        pixels[:count, y+h:] = pixels[:count, y+h-1:y+h]
        pixels[count:] = pixels[count-1:count]
        audio = np.zeros((1, 2, length * 2000), dtype=np.float32)
        audio[..., :count*2000] = track['waveform'][..., start*2000:end*2000].numpy()
        return torch.from_numpy(pixels), {'waveform': torch.from_numpy(audio), 'sample_rate': 48000}


class VantaEWindow:
    @classmethod
    def INPUT_TYPES(cls):
        return {'required':{'source':('VANTA_E_SOURCE',),'start':('INT',{'min':0,'max':3591}),
                            'count':('INT',{'min':6,'max':124}),'context':('INT',{'min':0,'max':5})}}
    RETURN_TYPES = ('IMAGE','AUDIO','AUDIO')
    FUNCTION = 'window'
    CATEGORY = 'Vanta'

    def window(self, source, start, count, context):
        frames, track = source
        end = start+count
        if (start < 0 or end > len(frames) or count != min(124,len(frames)-start)
                or start % 119 or context != (5 if start else 0) or count <= context):
            raise ValueError('Rentang gerak dan konteks E tidak cocok.')
        # 48 kHz / 24 fps. Pair the complete window with the video reference
        # and guide only newly generated audio after the pinned context.
        def audio(offset):
            return {'waveform':track['waveform'][...,offset*2000:end*2000], 'sample_rate':48000}
        return frames[start:end].float().div_(255), audio(start), audio(start+context)


class VantaPhotoRelaySource:
    @classmethod
    def INPUT_TYPES(cls):
        dim = ('INT', {'min':64, 'max':8192})
        return {'required':{'video':('VIDEO',), 'photo':('IMAGE',), 'width':dim,'height':dim,
                            'frames':('INT',{'min':6,'max':3592}),'audio':('BOOLEAN',)},
                'optional':{'motion_analysis':('BOOLEAN',{'default':False}),
                            'photo_width':dim,'photo_height':dim}}
    RETURN_TYPES = ('IMAGE','AUDIO','IMAGE','INT','INT','INT')
    FUNCTION = 'prepare'
    CATEGORY = 'Vanta'

    def prepare(self, video, photo, width, height, frames, audio, motion_analysis=False,
                photo_width=None, photo_height=None):
        import torch.nn.functional as F
        pw, ph = photo_width or width, photo_height or height
        if tuple(photo.shape) != (1,ph,pw,3):
            raise ValueError('Dimensi foto setelah orientasi EXIF berubah.')
        source = video.get_stream_source()
        if not isinstance(source, str) or any(video.get_active_trim_window()):
            raise ValueError('Gunakan file referensi utuh untuk H3 Relay.')
        dx, dy = (-width)%32, (-height)%32
        px, py = (-pw)%32, (-ph)%32
        if px or py:
            border = (px//2,px-px//2,py//2,py-py//2)
            photo = F.pad(photo.movedim(-1,1),border,mode='replicate').movedim(1,-1)
        # Only pose/camera analysis uses a bounded working copy. Never rescale
        # the reference photo or video output. Keep the same axes as the photo.
        aw, ah = width, height
        if motion_analysis:
            scale = min(1., 1024 / max(width+dx, height+dy))
            aw, ah = [max(32, round(side*scale/32)*32) for side in (width+dx,height+dy)]
        guide, track = _photo_guide(source,aw,ah,frames,audio)
        return guide, track, photo, width+dx, height+dy, frames


class VantaAppendRelay:
    """Same Relay V2 source-audio timeline, constant additional RAM per window."""
    @classmethod
    def INPUT_TYPES(cls):
        return {'required':{'frames':('IMAGE',),'window':('H3_RELAY_WINDOW',)},
                'optional':{'previous':('H3_RELAY_WINDOW_STATE',)}}
    RETURN_TYPES = ('H3_RELAY_WINDOW_STATE',)
    FUNCTION = 'append'
    CATEGORY = 'Vanta'

    def append(self, frames, window, previous=None):
        start,end,total = (window[k] for k in ('source_start','source_end_exclusive','source_frames'))
        skip = window['discarded_overlap']
        used = len(previous['frames']) if previous else 0
        size,h,w,channels = frames.shape
        if (window['contract']!='h3-relay-window-v2' or window['initial_history_frames'] or
                size!=window['window_frames'] or channels!=3 or not 0<=skip<=1 or
                start+skip!=used or not used<end<=total or end-start>size):
            raise ValueError('Batas segmen H3 tidak cocok. Tidak ada frame yang diulang.')
        storage = previous['_buffer'] if previous else _file_frames('vanta-joined-', total, h, w)
        if tuple(storage.shape)!=(total,h,w,3):
            raise ValueError('Kanvas berubah di antara segmen H3.')
        for i in range(used,end):
            storage[i].copy_(frames[i-start].detach())
        return ({'contract':window['contract'],'frames':storage[:end], '_buffer':storage,
                 'source_frames':total,'audio':None,'initial_history_frames':0,'records':[],
                 'windows':[*previous['windows'],window] if previous else [window]},)


def _spool_segment(images, directory):
    if os.environ.get('VANTA_PHOTO_CROP'):
        # Relay Finish returns a view of the complete mapped timeline. Reuse
        # its lossless data for both one-card and two-card RIFE.
        filename = images.untyped_storage().filename
        if filename and images.is_contiguous() and not images.storage_offset():
            p = Path(filename)
            if (p.parent.resolve()==Path(directory).resolve() and p.name.startswith('vanta-joined-')
                    and p.stat().st_size==images.numel()*4):
                return filename
        raise ValueError('Penyimpanan segmen H3 tidak sesuai dengan ukuran foto.')
    import torch
    with tempfile.NamedTemporaryFile(dir=directory,delete=False,suffix='.rgbf') as f:
        for frame in images:
            frame.detach().to(device='cpu',dtype=torch.float32).contiguous().numpy().tofile(f)
    return f.name


class VantaEVideo:
    """One job per process. Only the Comfy execution thread owns the lookahead."""
    RETURN_TYPES = ('IMAGE',)
    FUNCTION = 'read'
    CATEGORY = 'Vanta'
    _prompt = _pending = _pool = None
    _disabled = False
    _seen = set()

    @classmethod
    def INPUT_TYPES(cls):
        from nodes import NODE_CLASS_MAPPINGS as catalog
        native = catalog['VHS_LoadVideo'].INPUT_TYPES()
        return {'required': dict(native['required'], format=native['optional']['format']),
                'hidden': {'prompt': 'PROMPT', 'unique_id': 'UNIQUE_ID'}}

    @staticmethod
    def _eligible(args):
        cap, skip = args.get('frame_load_cap'), args.get('skip_first_frames')
        return (type(cap) is int and 1 <= cap <= 124 and type(skip) is int and skip >= 0
                and args == dict(video='guide.mp4', force_rate=24, format='None',
                                 custom_width=0, custom_height=0, select_every_nth=1,
                                 frame_load_cap=cap, skip_first_frames=skip))

    @staticmethod
    def _background(native, args):
        # Isolate VHS progress. Its ordinary progress hook belongs to the
        # current GPU node and also consumes Comfy's interrupt flag.
        import importlib.util
        import torch
        module = sys.modules[native.__module__]
        spec = importlib.util.spec_from_file_location(module.__package__ + '._vanta_reader', module.__file__)
        reader = importlib.util.module_from_spec(spec)
        spec.loader.exec_module(reader)
        reader.ProgressBar = lambda total: None
        with torch.inference_mode():
            return reader.LoadVideoUpload().load_video(**args)[0]

    @classmethod
    def _clear(cls):
        if cls._pool is not None:
            cls._pool.shutdown(wait=True, cancel_futures=True)
        cls._prompt = cls._pending = cls._pool = None
        cls._seen.clear()
        cls._disabled = False

    def read(self, prompt, unique_id, **args):
        from nodes import NODE_CLASS_MAPPINGS as catalog
        cls = type(self)
        if cls._prompt is not prompt:
            cls._clear()
            cls._prompt = prompt
        try:
            if not cls._eligible(args):
                raise ValueError('Parameter segmen video E tidak sesuai.')
            native = catalog['VHS_LoadVideo']
            images = None
            if cls._pending is not None and cls._pending[0] == unique_id:
                _, expected, future = cls._pending
                cls._pending = None
                try:
                    candidate = future.result()
                    if expected == args:
                        images = candidate
                    del candidate
                except Exception:
                    cls._disabled = True  # Retry on the main thread, then stay synchronous.
                del future
            if images is None:
                images = native().load_video(**args)[0]
            cls._seen.add(unique_id)
            remaining = [(key, node['inputs']) for key, node in prompt.items()
                         if key not in cls._seen and node['class_type'] == 'VantaEVideo'
                         and cls._eligible(node['inputs'])]
            if not remaining:
                cls._clear()
            elif cls._pending is None and not cls._disabled:
                key, inputs = max(remaining, key=lambda item: item[1]['skip_first_frames'])
                try:
                    if cls._pool is None:
                        cls._pool = ThreadPoolExecutor(max_workers=1, thread_name_prefix='vanta-vhs')
                    copied = dict(inputs)
                    cls._pending = (key, copied, cls._pool.submit(cls._background, native, copied))
                except (OSError, RuntimeError, MemoryError):
                    cls._disabled = True
            if os.environ.get('VANTA_E_VISUAL') == '1':
                images = protect_guide(images, args['skip_first_frames'])
            return (images,)
        except BaseException:
            cls._clear()
            raise


def _motion_planes(images, masks, previous=None):
    """Convert each real E window to a silhouette and signed temporal contrast.

    No absolute RGB or spatial texture from the source, including when
    tracking is lost. A static tattoo and a static wall both subtract out.
    Preserve local movement within the outline (eyes, lips, fingers) and
    camera movement outside it. Do not composite onto the generated pixels.
    """
    import numpy as np
    from PIL import Image, ImageFilter
    n, h, w, channels = images.shape
    if not 6 <= n <= 124 or channels != 3 or masks.shape != (n, h, w):
        raise ValueError('Ukuran panduan gerak E tidak sesuai dengan video.')
    if previous is not None and previous.shape != (5, h, w):
        raise ValueError('Lima frame sambungan panduan E tidak tersedia.')
    planes = np.empty((n, h, w), dtype=np.float32)
    # One-channel CPU workspace. Remove fine compression noise before
    # differencing. Use a fixed time lag across every 24 fps window.
    radius = max(1.0, min(h, w) / 240)
    def smooth(a):
        u8 = np.clip(a * 255 + .5, 0, 255).astype(np.uint8)
        return np.asarray(Image.fromarray(u8).filter(ImageFilter.GaussianBlur(radius)),
                          dtype=np.float32) / 255
    history = []
    empty = 0
    for i, frame in enumerate(images):
        y = smooth(frame[..., 0]*.299 + frame[..., 1]*.587 + frame[..., 2]*.114)
        if previous is not None and i < 5:
            planes[i] = previous[i]
        else:
            matte = smooth(masks[i])
            # Missing or degenerate masks keep the motion signal only.
            # Never fall back to supplying the RGB clip.
            if not .001 < matte.mean() < .999:
                matte.fill(0)
                empty += 1
            delta = y - (history[0] if history else y)
            # Remove whole-frame illumination changes. Limit the visibility
            # of background differences without fixing the camera in place.
            delta -= delta.mean()
            np.clip(delta, -.4, .4, out=delta)
            planes[i] = .42 + .22*matte + (.15 + .35*matte)*delta
        history.append(y)
        if len(history) > 3:
            history.pop(0)
    if empty:
        print('Vanta E motion-only frames without a usable subject mask:', empty, flush=True)
    return planes


def _shape_planes(images, masks, previous=None):
    """Keep the photo guide intact. Add a coarse luminance band only inside
    the subject so a held pose retains internal position cues. All processing
    is per frame on the CPU. No raw frame goes to H3 or to the logs.
    """
    import numpy as np
    from PIL import Image, ImageFilter
    planes = _motion_planes(images, masks, previous)
    n, h, w = planes.shape
    scale = max(w, h) / 640.0
    fine = ImageFilter.GaussianBlur(max(1.0, 4 * scale))
    coarse = ImageFilter.GaussianBlur(max(2.0, 24 * scale))
    start = 5 if previous is not None else 0
    usable = changed = 0
    for i, frame in enumerate(images):
        if i < start:
            continue  # these five outputs already contain the previous correction
        alpha = np.clip(masks[i], 0, 1).astype(np.float32, copy=False)
        if not .001 < alpha.mean() < .999:
            continue
        usable += 1
        y = frame[..., 0]*.299 + frame[..., 1]*.587 + frame[..., 2]*.114
        # Neutralize the outside BEFORE either blur to avoid projecting the
        # driving background onto the subject near their outline.
        y = .5 + alpha * (y - .5)
        base = Image.fromarray(np.clip(y*255+.5, 0, 255).astype(np.uint8))
        band = np.asarray(base.filter(fine), dtype=np.float32) - np.asarray(base.filter(coarse), dtype=np.float32)
        np.clip(band, -90, 90, out=band)
        band *= alpha * (.5 / 255)
        np.clip(planes[i] + band, 0, 1, out=planes[i])
        changed += int(np.max(np.abs(band)) >= 1/255)
    print('VANTA_SHAPE_COUNTS', n - start, usable, changed, flush=True)
    return planes


class VantaEMotionGuide:
    build = staticmethod(_motion_planes)

    @classmethod
    def INPUT_TYPES(cls):
        return {'required': {'images': ('IMAGE',), 'mask': ('MASK',)},
                'optional': {'previous': ('MASK',)}}

    RETURN_TYPES = ('IMAGE', 'MASK')
    RETURN_NAMES = ('guide', 'overlap')
    FUNCTION = 'guide'
    CATEGORY = 'Vanta'

    def guide(self, images, mask, previous=None):
        import torch
        def cpu(tensor):
            return tensor.detach().to(device='cpu', dtype=torch.float32).numpy()
        overlap = None if previous is None else cpu(previous)
        planes = torch.from_numpy(self.build(cpu(images), cpu(mask), overlap))
        # H3 accepts a three-channel image. Expand without allocating three
        # copies here. The next node assembles the padded batch as usual.
        return planes.unsqueeze(-1).expand(-1, -1, -1, 3), planes[-5:].clone()


class VantaEShapeGuide(VantaEMotionGuide):
    build = staticmethod(_shape_planes)


class VantaEWrite:
    """One process per lease. Never queue another crop behind a pending write."""
    RETURN_TYPES = ('VANTA_PARTS',)
    FUNCTION = 'write'
    CATEGORY = 'Vanta'
    _pool = ThreadPoolExecutor(max_workers=1, thread_name_prefix='vanta-write')
    _previous = None

    @classmethod
    def INPUT_TYPES(cls):
        return {'required': {'images': ('IMAGE',), 'count': ('INT', {'min': 1})}}

    def write(self, images, count):
        import folder_paths
        if count < 1 or len(images) != count or images.shape[-1] != 3:
            raise ValueError('Jumlah atau format frame E tidak sesuai.')
        _, h, w, _ = images.shape
        directory = folder_paths.get_temp_directory()
        cls = type(self)
        if cls._previous is not None:
            cls._previous.result()
            cls._previous = None

        def save():
            return (_spool_segment(images, directory), count, h, w)

        # Never dispatch CUDA operations off the Comfy execution thread.
        if images.device.type == 'cpu':
            try:
                future = cls._pool.submit(save)
                cls._previous = future
                return ((future,),)
            except (OSError, RuntimeError):
                pass
        future = Future()
        future.set_result(save())
        return ((future,),)


class VantaEJoin:
    RETURN_TYPES = ('VANTA_PARTS',)
    FUNCTION = 'join'
    CATEGORY = 'Vanta'

    @classmethod
    def INPUT_TYPES(cls):
        return {'required': {'left': ('VANTA_PARTS',), 'right': ('VANTA_PARTS',)}}

    def join(self, left, right):
        # The original ImageBatch tree defines order, not completion time.
        return (left + right,)


def resolve_parts(segments, frames):
    parts = tuple(task.result() for task in segments)
    if (not parts or sum(p[1] for p in parts) != frames or any(p[1] < 1 for p in parts)
            or len({p[0] for p in parts}) != len(parts) or len({p[2:] for p in parts}) != 1):
        raise ValueError('Jumlah, urutan, atau ukuran segmen E tidak sesuai.')
    return parts


class VantaStoreSegment:
    @classmethod
    def INPUT_TYPES(cls):
        return {'required': {'images': ('IMAGE',), 'next_start': ('INT', {'min': 0, 'max': 2147483647})},
                'optional': {'previous': ('VANTA_PARTS',),
                             'start_frame': ('INT', {'min': 0, 'default': 0}),
                             'frame_count': ('INT', {'min': 1, 'default': 1})}}
    RETURN_TYPES = ('VANTA_PARTS', 'INT')
    FUNCTION = 'store'
    CATEGORY = 'Vanta'

    def store(self, images, next_start, previous=(), start_frame=0, frame_count=None):
        import folder_paths
        import torch
        if frame_count is not None:
            if start_frame < 0 or frame_count < 1 or start_frame + frame_count > len(images):
                raise ValueError('Jumlah frame hasil dekode H3 kurang.')
            images = images[start_frame:start_frame + frame_count]
        count, h, w, channels = images.shape
        if count < 1 or channels != 3:
            raise ValueError('Segmen H3 harus berisi frame RGB.')
        part = (_spool_segment(images,folder_paths.get_temp_directory()), count, h, w)
        if os.environ.get('VANTA_RIFE_GPU'):
            pipeline = previous or DualRife(folder_paths)
            pipeline.submit(part)
            return (pipeline, next_start)
        return ((*previous, part), next_start)


class VantaRifeEncode:
    @classmethod
    def INPUT_TYPES(cls):
        return {'required': {'segments': ('VANTA_PARTS',), 'frames': ('INT', {'min': 1, 'max': 2147483647}),
                             'output_frames': ('INT', {'min': 1, 'max': 2147483647}),
                             'audio': ('BOOLEAN',), 'crf': ('INT', {'min': 0, 'max': 51}),
                             'model_name': ('STRING',), 'batch_size': ('INT', {'min': 1, 'max': 2})},
                'optional': {'fabric_lock': ('STRING',)}}
    RETURN_TYPES = ()
    OUTPUT_NODE = True
    FUNCTION = 'encode'
    CATEGORY = 'Vanta'

    def encode(self, segments, frames, output_frames, audio, crf, model_name, batch_size, fabric_lock=None):
        import folder_paths
        from comfy import model_management
        from comfy.utils import ProgressBar
        from nodes import NODE_CLASS_MAPPINGS as catalog
        model_management.unload_all_models()
        model_management.soft_empty_cache()
        if isinstance(segments, DualRife):
            segments.finish(ProgressBar(output_frames).update_absolute)
            return result_ui(segments.output)
        if isinstance(segments[0], Future):
            segments = resolve_parts(segments, frames)
        rife = catalog['RIFEInterpolation']()
        if output_frames not in (frames*5//2, frames*5//2-1):
            raise ValueError('Jumlah frame MP4 tidak sesuai dengan referensi.')
        model = rife._get_or_load_model(model_name, use_fp16=True)
        h, w = segments[0][2:]
        output = Path(folder_paths.get_output_directory()) / 'Vanta-E3-60.mp4'
        try:
            guide = Path(folder_paths.get_input_directory()) / 'guide.mp4'
            progress = ProgressBar(output_frames)
            stream = pixels(segments, frames, output_frames, model, batch_size, progress.update_absolute)
            stream = fabric_stream(stream, guide, w, h, fabric_lock)
            encode_mp4(output, stream, w, h, output_frames, frames/24, guide if audio else None, crf)
        finally:
            for path, *_ in segments:
                Path(path).unlink(missing_ok=True)
        return result_ui(output)


class VantaOriginalESeed:
    """The archived graph uses only the integer output of literal seed nodes."""
    @classmethod
    def INPUT_TYPES(cls):
        return {'required': {'expression': ('STRING',)}}

    RETURN_TYPES = ('INT',)
    FUNCTION = 'seed'
    CATEGORY = 'Vanta'

    @classmethod
    def VALIDATE_INPUTS(cls, expression):
        if (isinstance(expression, str) and 0 < len(expression) <= 20 and
                expression.isascii() and expression.isdecimal() and int(expression) <= 0xffffffffffffffff):
            return True
        return 'Seed E harus berupa bilangan bulat desimal tanpa tanda.'

    def seed(self, expression):
        valid = self.VALIDATE_INPUTS(expression)
        if valid is not True:
            raise ValueError(valid)
        return (int(expression),)


NODE_CLASS_MAPPINGS = {'VantaEDriver':VantaEDriver,'VantaEWindow':VantaEWindow,
                       'VantaPhotoRelaySource':VantaPhotoRelaySource,
                       'VantaAppendRelay':VantaAppendRelay,'VantaStoreSegment': VantaStoreSegment, 'VantaRifeEncode': VantaRifeEncode}


if os.environ.get('VANTA_FL2VA') == '1':
    NODE_CLASS_MAPPINGS.update(VantaFL2VAWindow=VantaFL2VAWindow, VantaFL2VADriver=VantaFL2VADriver)


if os.environ.get('VANTA_ORIGINAL_E') == '1':
    NODE_CLASS_MAPPINGS['VantaEMotionGuide'] = VantaEMotionGuide
    NODE_CLASS_MAPPINGS['VantaEShapeGuide'] = VantaEShapeGuide
    NODE_CLASS_MAPPINGS.update(VantaEWrite=VantaEWrite, VantaEJoin=VantaEJoin, VantaEVideo=VantaEVideo)
    # Port 0 only. E's template uses decimal constants here. Never evaluate expressions.
    NODE_CLASS_MAPPINGS['MathExpression|pysssss'] = VantaOriginalESeed


if __package__ and os.environ.get('VANTA_E_VISUAL') == '1':
    from .e_visual import VantaEPhoto, VantaEGuide, protect_guide
    NODE_CLASS_MAPPINGS.update(VantaEPhoto=VantaEPhoto, VantaEGuide=VantaEGuide)


if __package__ and Path(__file__).with_name('motion_nodes.py').is_file():
    from .motion_nodes import VantaMotionMap, VantaMotionPrompt
    NODE_CLASS_MAPPINGS.update(VantaMotionMap=VantaMotionMap,VantaMotionPrompt=VantaMotionPrompt)


if __package__ and os.environ.get('VANTA_NODE_INPUTS'):
    # Bind the readers after VideoHelperSuite has registered, irrespective
    # of custom-node load order. This never runs in the second RIFE process.
    from .workflow_inputs import register
    register()


if __name__ == '__main__':
    run_rife(*map(Path, sys.argv[1:]))
