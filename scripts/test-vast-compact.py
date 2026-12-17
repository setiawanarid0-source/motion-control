"""Check segment seams, final-frame coverage and the actual streaming MP4 writer without a GPU."""
import json
import os
import time
from concurrent.futures import Future, ThreadPoolExecutor
from contextlib import contextmanager, nullcontext
from threading import Event
from types import SimpleNamespace
from unittest.mock import patch
from pathlib import Path
import subprocess
import sys
import tempfile
import unittest

import numpy as np

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
from vast import compact_nodes as compact
from vast.compact_nodes import frame_blocks, encode_mp4, DualRife, VantaStoreSegment


class Frames(np.ndarray):
    device = SimpleNamespace(type='cpu')

    def detach(self): return self
    def to(self, **kwargs): return self
    def contiguous(self): return np.ascontiguousarray(self).view(Frames)
    def numpy(self): return np.asarray(self)


class Fl2vaWindowTest(unittest.TestCase):
    def test_timed_rgb_audio_and_padding(self):
        count = 181
        frames = np.broadcast_to(np.arange(count, dtype=np.uint8)[:, None, None, None],
                                 (count, 9, 11, 3)).copy().view(Frames)
        wave = np.repeat(np.arange(count, dtype=np.float32), 2000)
        track = {'sample_rate': 48000, 'waveform': np.tile(wave, (1, 2, 1)).view(Frames)}
        runner = compact.VantaFL2VAWindow()
        with patch.dict(sys.modules, {'torch': SimpleNamespace(from_numpy=lambda x: x)}):
            def read(*args):
                return runner.window((frames, track), *args)
            first, audio = read(0, 175, 175)
            tail, end = read(170, 11, 22, 170)
            self.assertEqual(first.shape, (175, 32, 32, 3))
            np.testing.assert_allclose(first[-5:], tail[:5])
            np.testing.assert_allclose(tail[11:], 180/255)
            self.assertFalse(end['waveform'][..., 22000:].any())
            joined = np.concatenate((audio['waveform'], end['waveform'][..., 10000:22000]), axis=-1)
            np.testing.assert_array_equal(joined, track['waveform'])
            np.testing.assert_allclose(np.r_[first[:, 0, 0, 0], tail[5:11, -1, -1, 2]]*255,
                                       np.arange(count), atol=0.00002)
            for bad in [(170, 11, 22), (170, 11, 22, 171), (170, 12, 22, 170),
                        (0, 174, 175), (170, 11, 21, 170), (170, 11, 39, 170)]:
                self.assertRaises(ValueError, read, *bad)


class PhotoMotionTest(unittest.TestCase):
    def test_shape_recovers_internal_position_without_changing_background(self):
        images = np.zeros((12, 96, 64, 3), dtype=np.float32)
        images[:6, 44:] = 1
        images[6:, 58:] = 1
        masks = np.zeros(images.shape[:3], dtype=np.float32)
        masks[:, 8:88, 8:56] = 1
        original = compact._motion_planes(images, masks)
        out = compact._shape_planes(images, masks)
        np.testing.assert_array_equal(original[4], original[10])
        self.assertGreater(np.abs(out[4]-out[10]).max(), .05)
        self.assertTrue(0 <= out.min() <= out.max() <= 1)
        self.assertLessEqual(np.abs(out-original).max(), 45/255 + 1e-6)
        np.testing.assert_array_equal(out[masks==0], original[masks==0])
        other = images.copy()
        other[:, :, :8] = 1-other[:, :, :8]
        delta = compact._shape_planes(other, masks)-compact._motion_planes(other, masks)
        np.testing.assert_allclose(out-original, delta, atol=1e-6)
        for invalid in (np.zeros_like(masks), np.ones_like(masks)):
            np.testing.assert_array_equal(compact._shape_planes(images, invalid),
                                          compact._motion_planes(images, invalid))

    def test_shape_overlap_is_not_corrected_twice(self):
        rng = np.random.default_rng(192)
        v = rng.random((175, 32, 64, 3), dtype=np.float32)
        m = np.zeros(v.shape[:3], dtype=np.float32)
        m[:, 4:26, 8:55] = 1
        first = compact._shape_planes(v[:124], m[:124])
        expected = compact._shape_planes(v[121:], m[121:])[3:]
        m[119:124] = 0
        last = compact._shape_planes(v[119:], m[119:], first[-5:])
        np.testing.assert_array_equal(last[:5], first[-5:])
        np.testing.assert_array_equal(last[5:], expected)
        np.testing.assert_array_equal(compact._shape_planes(v[119:125],m[119:125],first[-5:]),last[:6])
        self.assertIs(compact.VantaEShapeGuide.build,compact._shape_planes)
        self.assertIs(compact.VantaEMotionGuide.build,compact._motion_planes)

    def test_no_static_appearance_even_with_missed_detection(self):
        rng = np.random.default_rng(341)
        static = np.broadcast_to(rng.random((1, 64, 96, 3), dtype=np.float32), (8, 64, 96, 3))
        masks = np.zeros(static.shape[:3], dtype=np.float32)
        masks[:, 8:60, 11:80] = 1
        for mask in [masks, np.zeros_like(masks), np.ones_like(masks)]:
            guide = compact._motion_planes(static, mask)
            np.testing.assert_array_equal(guide, compact._motion_planes(1-static, mask))
            self.assertTrue((guide[0] == guide[-1]).all())
            self.assertTrue(0.4 < guide.min() <= guide.max() < 0.7)
        self.assertGreater(compact._motion_planes(static, masks)[0, 30, 48], .6)

    def test_real_time_order_and_overlap_even_if_tracker_restarts_differently(self):
        rng = np.random.default_rng(404)
        video = rng.random((175, 32, 64, 3), dtype=np.float32)
        masks = np.zeros((175, 32, 64), dtype=np.float32)
        masks[:, 4:26, 8:55] = 1
        saved = video.copy()
        full = np.concatenate([compact._motion_planes(video[:124], masks[:124]),
                               compact._motion_planes(video[121:], masks[121:])[3:]])
        first = compact._motion_planes(video[:124], masks[:124])
        second_masks = masks[119:].copy()
        second_masks[:5] = 1-second_masks[:5]
        second = compact._motion_planes(video[119:], second_masks, first[-5:])
        np.testing.assert_array_equal(second[:5], first[-5:])
        np.testing.assert_array_equal(np.concatenate([first, second[5:]]), full)
        np.testing.assert_array_equal(video, saved)
        self.assertTrue(0 <= full.min() <= full.max() <= 1)
        self.assertTrue(np.all(np.any(np.diff(full, axis=0),axis=(1,2))))

    def test_motion_survives_outside_the_matte_and_inside_it(self):
        for mask in [False, True]:
            v = np.zeros((9, 48, 64, 3), dtype=np.float32)
            m = np.zeros(v.shape[:3], dtype=np.float32)
            if mask:
                m[:, 5:45, 4:60] = 1
            for i in range(len(v)):
                v[i, 12:36, 8+i*5:14+i*5] = 1
            out = compact._motion_planes(v,m)
            peaks = np.argmax(out[1:,24],axis=-1)
            np.testing.assert_allclose(np.diff(peaks), 5, atol=1)
            self.assertGreater(float(out[6,24,40] - out[6,24,25]), .08)
        for n in (0,5,125):
            with self.assertRaises(ValueError):
                compact._motion_planes(np.zeros((n,48,64,3)),np.zeros((n,48,64)))
        with self.assertRaises(ValueError):
            compact._motion_planes(v,m[:-1])
        with self.assertRaises(ValueError):
            compact._motion_planes(v,m,m[:4])


class HybridETest(unittest.TestCase):
    @contextmanager
    def writer(self):
        with tempfile.TemporaryDirectory() as tmp, patch.dict(sys.modules, {
                'folder_paths': SimpleNamespace(get_temp_directory=lambda: tmp),
                'torch': SimpleNamespace(float32=np.float32, inference_mode=nullcontext)}), \
                ThreadPoolExecutor(max_workers=1) as pool, \
                patch.object(compact.VantaEWrite, '_pool', pool), \
                patch.object(compact.VantaEWrite, '_previous', None):
            yield compact.VantaEWrite()

    def test_writer_returns_before_disk_finishes_and_bounds_pending_work(self):
        started, release, waiting = Event(), Event(), Event()
        original = compact._spool_segment

        def slow_disk(*args):
            started.set()
            if not release.wait(5):
                raise TimeoutError('writer did not return before disk completion')
            return original(*args)

        images = np.zeros((8, 3, 4, 3), dtype=np.float32).view(Frames)
        with self.writer() as writer, patch.object(compact, '_spool_segment', slow_disk), \
                ThreadPoolExecutor(max_workers=1) as caller:
            try:
                first, = writer.write(images, 8)
                future, = first
                self.assertIsInstance(future, Future)
                self.assertTrue(started.wait(3))
                self.assertFalse(future.done())
                result = future.result

                def await_previous(*args, **kwargs):
                    waiting.set()
                    return result(*args, **kwargs)

                # Comfy creates independent instances. The next node must wait
                # before submitting a second large tensor to the writer pool.
                with patch.object(future, 'result', await_previous), \
                        patch.object(writer._pool, 'submit', wraps=writer._pool.submit) as submit:
                    producer = caller.submit(compact.VantaEWrite().write, images, 8)
                    self.assertTrue(waiting.wait(3))
                    submit.assert_not_called()
            finally:
                release.set()
            second, = producer.result(timeout=5)
            self.assertEqual(len(compact.resolve_parts(first + second, 16)), 2)

    def test_reverse_arrival_preserves_all_pixels_and_rife_seams(self):
        data = np.arange(360*5*8*3, dtype=np.float32).reshape(360,5,8,3).view(Frames)
        images = data[:,1:4,2:6]  # Non-contiguous crops as returned by ImageCrop.
        with self.writer() as writer:
            last, = writer.write(images[243:], 117)
            middle, = writer.write(images[124:243], 119)
            first, = writer.write(images[:124], 124)
            join = compact.VantaEJoin().join
            right, = join(middle, last)
            timeline, = join(first, right)
            parts = compact.resolve_parts(timeline, 360)
            self.assertIsInstance(parts, tuple)
            self.assertEqual([part[1] for part in parts], [124,119,117])
            actual = np.concatenate([np.fromfile(path, dtype=np.float32).reshape(n,h,w,3)
                                     for path,n,h,w in parts])
            np.testing.assert_array_equal(actual, images)
            reference = list(frame_blocks(parts, 360))
            ahead = list(compact.prefetch_blocks(parts, 360))
            self.assertEqual([n for _,n in ahead], [n for _,n in reference])
            self.assertEqual(sum(n for _,n in ahead), 900)
            for (block,_), (target,_) in zip(ahead, reference):
                np.testing.assert_array_equal(block, target)

    def test_rejects_inconsistent_or_duplicate_segments(self):
        images = np.zeros((8,3,4,3), dtype=np.float32).view(Frames)
        with self.writer() as writer:
            with self.assertRaises(ValueError):
                writer.write(images, 7)
            first, = writer.write(images, 8)
            other, = writer.write(images[:,:,:2], 8)
            for segments, count in [(first + first, 16), (first, 7), (first + other, 16)]:
                with self.subTest(count=count, parts=segments), self.assertRaises(ValueError):
                    compact.resolve_parts(segments, count)

    def test_writer_failure_reaches_consumer(self):
        images = np.zeros((8,3,4,3), dtype=np.float32).view(Frames)
        with self.writer() as writer, patch.object(compact, '_spool_segment', side_effect=OSError('disk full')):
            failed, = writer.write(images, 8)
            with self.assertRaisesRegex(OSError, 'disk full'):
                compact.resolve_parts(failed, 8)
            with self.assertRaisesRegex(OSError, 'disk full'):
                compact.VantaEWrite().write(images, 8)

    def test_writer_keeps_device_transfers_on_caller_and_recovers_if_threads_unavailable(self):
        images = np.arange(8*3*4*3, dtype=np.float32).reshape(8,3,4,3).view(Frames)
        with self.writer() as writer, patch.object(writer._pool, 'submit', side_effect=RuntimeError) as submit:
            with patch.object(Frames, 'device', SimpleNamespace(type='cuda')):
                device, = writer.write(images, 8)
                submit.assert_not_called()
            cpu, = writer.write(images, 8)
            submit.assert_called_once()
            for task in device + cpu:
                self.assertTrue(task.done())
                path, n, h, w = task.result()
                np.testing.assert_array_equal(np.fromfile(path, dtype=np.float32).reshape(n,h,w,3), images)

    def test_read_thread_unavailable_keeps_the_serial_iterator(self):
        def source(*args):
            yield 'first', 20
            yield 'last', 10

        with patch.object(compact, 'frame_blocks', source), \
                patch.object(compact.ThreadPoolExecutor, 'submit', side_effect=RuntimeError):
            self.assertEqual(list(compact.prefetch_blocks([], 12)), [('first', 20), ('last', 10)])

    def test_next_block_reads_during_consumption_and_surfaces_errors(self):
        started, release = Event(), Event()

        def stream(parts, expected):
            yield np.zeros((9,1,1,3), dtype=np.float32), 20
            started.set()
            if not release.wait(5):
                raise TimeoutError('consumer stalled')
            raise OSError('unreadable next block')

        with patch.object(compact, 'frame_blocks', stream):
            blocks = compact.prefetch_blocks((), 16)
            try:
                self.assertEqual(next(blocks)[1], 20)
                self.assertTrue(started.wait(3))
            finally:
                release.set()
            with self.assertRaisesRegex(OSError, 'unreadable next block'):
                next(blocks)


class StreamingTest(unittest.TestCase):
    def test_photo_export_crops_only_the_grid_border(self):
        # No model or media. Exercise the real MP4 encoder with numeric test buffers.
        with tempfile.TemporaryDirectory() as tmp:
            output=Path(tmp)/'result.mp4'
            for w,h in [(720,1280),(1080,1920),(2048,1080),(2160,3840),(4096,2160),(95,103)]:
                W,H=(w+31)//32*32,(h+31)//32*32
                with patch.dict(os.environ,{'VANTA_PHOTO_CROP':f'{w}x{h}','VANTA_FFMPEG_THREADS':'2'}):
                    with patch('subprocess.Popen',wraps=subprocess.Popen) as popen:
                        encode_mp4(output,[bytes(W*H*3)]*2,W,H,2,2/60,None,12)
                        cmd=popen.call_args.args[0]
                        self.assertNotIn('scale=',str(cmd))
                        self.assertIn(f'crop={w}:{h}:{(W-w)//2}:{(H-h)//2}:exact=1,setsar=1',cmd)
                    track=json.loads(subprocess.check_output(['ffprobe','-v','error','-show_streams','-of','json',str(output)]))['streams'][0]
                    self.assertEqual((track['width'],track['height'],track['avg_frame_rate'],track['nb_frames']),(w,h,'60/1','2'))
                    self.assertEqual(track['pix_fmt'],'yuv444p' if (w%2 or h%2) else 'yuv420p')
                    with self.assertRaises(ValueError):
                        encode_mp4(output,[],W+32,H,2,2/60,None,12)

    def test_legacy_relay_delivery_scales_after_rife_only(self):
        with tempfile.TemporaryDirectory() as tmp, patch.dict(os.environ, {
                'VANTA_RELAY_EXPORT':'1080x1972', 'VANTA_FFMPEG_THREADS':'2'}):
            output=Path(tmp)/'relay.mp4'
            # Use synthetic RGB buffers, no image model or GPU execution.
            encode_mp4(output, [bytes(736*1344*3)]*3,736,1344,3,3/60,None,12)
            info=json.loads(subprocess.check_output(['ffprobe','-v','error','-show_streams','-of','json',str(output)]))
            stream=info['streams'][0]
            self.assertEqual((stream['width'],stream['height'],stream['nb_frames'],stream['avg_frame_rate']),
                             (1080,1972,'3','60/1'))
            with self.assertRaises(ValueError):
                encode_mp4(output,[],1024,768,3,3/60,None,12)

    def test_writer_slices_decoded_frames_without_full_copy(self):
        with tempfile.TemporaryDirectory() as temp, patch.dict(sys.modules, {
                'folder_paths': SimpleNamespace(get_temp_directory=lambda:temp),
                'torch': SimpleNamespace(float32=np.float32)}):
            writer = VantaStoreSegment()
            data = np.arange(124*5*8*3, dtype=np.float32).reshape(124,5,8,3).view(Frames)
            first, pos = writer.store(data[:,1:4,2:6],119,start_frame=0,frame_count=124)
            second, _ = writer.store(data[:90,1:4,2:6],0,first,start_frame=5,frame_count=82)
            self.assertEqual(pos,119)
            self.assertEqual([x[1] for x in second], [124,82])
            expected = np.concatenate([data, data[5:87]])[:,1:4,2:6]
            actual = np.concatenate([np.fromfile(path,dtype=np.float32).reshape(count,h,w,3)
                                     for path,count,h,w in second])
            np.testing.assert_array_equal(actual,expected)
            with self.assertRaises(ValueError):
                writer.store(data[:80],0,start_frame=5,frame_count=82)

    def test_global_timebase(self):
        with tempfile.TemporaryDirectory() as temp:
            for count in (1,6,8,9,98,125,167,480,504,1440):
                cut = min(119, max(1,count//2))
                parts = []
                for start in range(0,count,cut):
                    values = np.arange(start,min(count,start+cut),dtype=np.float32)
                    file = Path(temp) / str(start)
                    np.repeat(values,3).tofile(file)
                    parts.append((file,len(values),1,1))
                positions = []
                for block,take in frame_blocks(parts,count):
                    self.assertLessEqual(len(block),9)
                    local = block[:,0,0,0]
                    for i in range(take):
                        positions.append(np.interp(i*2/5, np.arange(len(local)), local))
                np.testing.assert_allclose(positions,np.minimum(count-1,np.arange(count*5//2)*2/5))

    def test_second_device_streams_before_last_segment(self):
        """Real pipe and FFmpeg, with a local CUDA/VFI stand-in. No network or GPU."""
        with tempfile.TemporaryDirectory() as temp:
            root = Path(temp)
            folders = SimpleNamespace(get_output_directory=lambda:temp, get_temp_directory=lambda:temp,
                                      get_input_directory=lambda:temp, models_dir=temp)
            (root/'torch.py').write_text("""
import contextlib, os
from types import SimpleNamespace
assert os.environ['CUDA_VISIBLE_DEVICES']=='GPU-second'
assert 'VANTA_JOB_TOKEN' not in os.environ
cuda=SimpleNamespace(device_count=lambda:1)
amp=SimpleNamespace(autocast=lambda device:contextlib.nullcontext())
uint8='uint8'
def from_numpy(x):return x
""")
            (root/'rife').mkdir()
            (root/'rife/__init__.py').touch()
            (root/'rife/rife_comfyui_wrapper.py').write_text("""
class Pixel:
    def clamp(self,*args):return self
    def __mul__(self,value):return self
    def to(self,dtype):return self
    def contiguous(self):return self
    def cpu(self):return self
    def numpy(self):return self
    def tobytes(self):return bytes(32*32*3)
class RIFEWrapper:
    def __init__(self,path,use_fp16):
        assert use_fp16 and path.endswith('/rife/flownet.pkl')
    def interpolate_frames(self,images,source,target,scale,batch_size):
        assert (source,target,scale,batch_size)==(24,60,1,2)
        return [Pixel()]*(len(images)*5//2)
""")
            cfg = dict(frames=16, output_frames=40, model_name='flownet.pkl', batch_size=2, crf=14, audio=False)
            with patch.dict(os.environ, {'VANTA_RIFE_GPU':'GPU-second', 'VANTA_JOB_TOKEN':'fake',
                      'VANTA_RIFE_CONFIG':json.dumps(cfg),'PYTHONPATH':temp+os.pathsep+os.getenv('PYTHONPATH','')}):
                pipeline = DualRife(folders)
            try:
                for start, count in [(0, 9), (9, 7)]:
                    file = root/str(start)
                    np.zeros((count,32,32,3), dtype=np.float32).tofile(file)
                    pipeline.submit((str(file),count,32,32))
                    if not start:
                        limit = time.monotonic()+10
                        while not pipeline.progress.exists() and pipeline.process.poll() is None and time.monotonic()<limit:
                            time.sleep(.05)
                        self.assertEqual(pipeline.progress.read_text(),'20')
                progress = []
                pipeline.finish(progress.append)
                self.assertEqual(progress[-1],40)
                self.assertFalse(any(Path(x).exists() for x in pipeline.parts))
                info=subprocess.check_output(['ffprobe','-v','error','-show_streams','-of','json',str(pipeline.output)])
                stream=json.loads(info)['streams'][0]
                self.assertEqual((stream['avg_frame_rate'],stream['nb_frames']),('60/1','40'))
            finally:
                if pipeline.process.poll() is None:
                    pipeline.process.kill()
                    pipeline.process.wait()

    def test_reject_truncated_stream(self):
        with tempfile.TemporaryDirectory() as temp:
            path=Path(temp)/'part'
            np.zeros(3,dtype=np.float32).tofile(path)
            with self.assertRaises(ValueError):
                list(frame_blocks(iter([(path,1,1,1)]),2))

    def test_payload_size_is_checked_and_no_second_array_is_stacked(self):
        with tempfile.TemporaryDirectory() as temp:
            path=Path(temp)/'part'
            for size in [26,28]:
                np.zeros(size,dtype=np.float32).tofile(path)
                with self.assertRaises(ValueError):
                    list(frame_blocks([(path,9,1,1)],9))
            data=np.arange(27,dtype=np.float32)
            data.tofile(path)
            with patch.object(np,'stack',side_effect=AssertionError('unexpected duplicate')):
                seq=frame_blocks([(path,9,1,1)],9)
                b,_=next(seq)
                b[-1].fill(-1)
                c,_=next(seq)
                np.testing.assert_array_equal(c.ravel(),data[-3:])

    def test_encode_with_and_without_audio(self):
        with tempfile.TemporaryDirectory() as temp:
            output=Path(temp)/'final.mp4'
            audio=Path(temp)/'guide.wav'
            subprocess.run(['ffmpeg','-loglevel','error','-f','lavfi','-i','sine=frequency=250:duration=1','-y',str(audio)],check=True)
            for source in (None,audio):
                frames=(bytes([i])*32*32*3 for i in range(15))
                encode_mp4(output,frames,32,32,15,.25,source,12)
                probe=subprocess.check_output(['ffprobe','-v','error','-show_streams','-of','json',str(output)])
                v,*others=json.loads(probe)['streams']
                self.assertEqual((v['codec_name'],v['avg_frame_rate'],v['nb_frames']),('h264','60/1','15'))
                self.assertEqual(bool(others),bool(source))


if __name__=='__main__':
    unittest.main()
