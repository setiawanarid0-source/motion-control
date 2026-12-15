"""Exercise the worker offline. Media integration tests use the local FFmpeg, Pillow and NumPy."""
import hashlib
import os
import sys
import tempfile
import threading
import unittest
import zipfile
from pathlib import Path
from unittest.mock import Mock, patch

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
# Only the HTTP transport is replaced. Hashing, disk I/O and range validation are real.
http = Mock()
http.RequestException = ConnectionError
sys.modules['requests'] = http
from vast import worker


class Reply:
    def __init__(self, status, chunks, content_range=''):
        self.status_code = status
        self.headers = {'Content-Range': content_range}
        self.chunks = chunks

    def __enter__(self):
        return self

    def __exit__(self, *args):
        return False

    def raise_for_status(self):
        pass

    def iter_content(self, size):
        for value in self.chunks:
            if isinstance(value, Exception):
                raise value
            yield value


class DispatchTest(unittest.TestCase):
    def test_manifest_recovers_without_replaying_render_or_accepting_redirect(self):
        good = Mock(status_code=200)
        good.json.return_value = {'graph': {}}
        with patch.object(worker.time, 'sleep') as wait, patch.object(http, 'post') as post:
            with patch.object(http, 'get', side_effect=[ConnectionError(), Reply(503, []), good]) as get:
                self.assertEqual(worker.fetch_manifest(), {'graph': {}})
                self.assertEqual(get.call_count, 3)
                self.assertFalse(get.call_args.kwargs['allow_redirects'])
                self.assertEqual(wait.call_count, 2)
            for code in [302, 403, 410, 422]:
                with patch.object(http, 'get', return_value=Reply(code, [])) as get:
                    self.assertRaises(RuntimeError, worker.fetch_manifest)
                    self.assertEqual(get.call_count, 1)
            with patch.object(http, 'get', return_value=Reply(503, [])) as get:
                self.assertRaises(RuntimeError, worker.fetch_manifest)
                self.assertEqual(get.call_count, 3)
            post.assert_not_called()

    def test_retry_fetch_keeps_pinned_commit_and_only_checks_out_once(self):
        with tempfile.TemporaryDirectory() as temp, patch.object(worker, 'WORK', Path(temp)), \
                patch.object(worker.time, 'sleep'), patch.object(worker, 'run',
                    side_effect=[None, worker.subprocess.CalledProcessError(128, 'git'), None, None]) as run:
            worker.clone('ComfyUI')
            commands = [c.args[0] for c in run.call_args_list]
            self.assertEqual(commands[1], commands[2])
            self.assertEqual(commands[1][-1], worker.REPOS['ComfyUI'][1])
            self.assertEqual(sum('checkout' in cmd for cmd in commands), 1)

    def test_connection_retries_network_errors_then_stops_on_revocation(self):
        stop = Mock()
        stop.is_set.return_value = stop.wait.return_value = False
        with patch.object(http, 'post', side_effect=[ConnectionError(), Reply(204, []), Reply(403, [])]) as post:
            worker.report_connection(stop)
        self.assertEqual(post.call_count, 3)
        self.assertEqual(stop.wait.call_count, 2)
        stop.wait.assert_called_with(20)
        self.assertEqual(post.call_args.args[0], worker.REMOTE + '/heartbeat')
        self.assertFalse(post.call_args.kwargs['allow_redirects'])

    def test_peak_samples_do_not_sum_cards_or_confuse_pose_and_sampler(self):
        stop = Mock()
        stop.is_set.return_value = False
        stop.wait.side_effect = [False, True, True]
        samples = ['21000,24564\n500,24564', '19999,24564\n600,24564', '9000,24564\n8500,24564']
        with patch.object(worker,'_resources',(2,8)), patch.object(worker,'_memory_high',{}), \
             patch.object(worker,'_memory_stage','h3'), patch.object(worker.subprocess,'run',
                  side_effect=[Mock(stdout=s) for s in samples]):
            worker.sample_memory(stop)
            worker._memory_stage = 'pose'
            worker.sample_memory(stop)
            self.assertEqual(worker.memory_samples(),{'h3':[21000,600],'pose':[9000,8500]})

    def test_device_sample_respects_quota_hides_other_cards_and_survives_nvidia_timeout(self):
        with tempfile.TemporaryDirectory() as temp:
            root=Path(temp)
            (root/'cpu.max').write_text('450000 100000')
            (root/'memory.current').write_text(str(2234*2**20))
            (root/'cpu.stat').write_text('usage_usec 1000000')
            with patch.object(worker,'memory_dirs',return_value=[root]), patch.object(os,'sched_getaffinity',return_value=set(range(8))), \
                 patch.object(worker,'_resources',(1,4.5)), patch.object(worker,'_cpu_sample',None), \
                 patch.object(worker.time,'monotonic',side_effect=[2,4,6]),patch.object(worker.subprocess,'run') as run:
                self.assertEqual(worker.cpu_limit({'cpuCores':10}),4.5)
                self.assertEqual(worker.render_env({'cpuCores':4})['VANTA_FFMPEG_THREADS'],'3')
                run.return_value.stdout='12, 11000, 16000\n10, 1000, 16000\n'
                sample=worker.device_report()
                self.assertNotIn('gpus',sample)
                self.assertNotIn('cpuCores',sample)
                (root/'cpu.stat').write_text('usage_usec 8000000')
                run.return_value.stdout='22, 11111, 16000'
                sample=worker.device_report()
                self.assertEqual(sample['cpuCores'],3.5)
                self.assertEqual(sample['gpus'][0]['use'],22)
                self.assertEqual(sample['ramMiB'],2234)
                run.side_effect=worker.subprocess.TimeoutExpired('nvidia-smi',1.5)
                self.assertNotIn('gpus',worker.device_report())

    def test_visible_devices(self):
        node = {'class_type': 'VantaRifeEncode', 'inputs': {'segments': ['p', 0], 'frames': 144}}
        manifest = {'graph': {'490': node}, 'gpuCount': 2}
        for raw, first, second in [('', '0', '1'), ('4,7', '4', '7'), ('GPU-a,GPU-b', 'GPU-a', 'GPU-b')]:
            with patch.dict(os.environ, {'CUDA_VISIBLE_DEVICES': raw}):
                env = worker.render_env(manifest)
                self.assertEqual(env['CUDA_VISIBLE_DEVICES'], first)
                self.assertEqual(env['VANTA_RIFE_GPU'], second)
                self.assertEqual(worker.json.loads(env['VANTA_RIFE_CONFIG']), {'frames': 144})
                self.assertNotIn('VANTA_RIFE_GPU', worker.render_env({}))
        with patch.dict(os.environ, {'CUDA_VISIBLE_DEVICES': '3'}):
            self.assertRaises(RuntimeError, worker.render_env, manifest)


class RenderProcessTest(unittest.TestCase):
    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.work = Path(tmp.name)
        for patcher in (patch.object(worker, 'WORK', self.work), patch.object(worker, 'memory_dirs', return_value=[self.work])):
            patcher.start()
            self.addCleanup(patcher.stop)

    def test_tight_container_or_offer_avoids_pinning_without_changing_vram_reservation(self):
        small = {'memoryProfile': True, 'compact16': True, 'hostRamGiB': 30.2}
        large = dict(small, hostRamGiB=128)
        with patch.object(os, 'sysconf', side_effect=lambda k: 2**25 if k == 'SC_PHYS_PAGES' else 4096):
            self.assertEqual(worker.memory_flags({}), [])
            flags = ['--cache-none', '--reserve-vram', '2']
            limited = flags + ['--disable-pinned-memory']
            self.assertEqual(worker.memory_flags(small), limited)
            self.assertEqual(worker.memory_flags(large), flags)
            (self.work / 'memory.max').write_text(str(32 * 1024**3))
            self.assertEqual(worker.memory_flags(large), limited)
            (self.work / 'memory.max').write_text('max')
            self.assertEqual(worker.memory_flags(large), flags)
            (self.work / 'memory.limit_in_bytes').write_text(str(32 * 1024**3))
            self.assertEqual(worker.memory_flags(large), limited)

    def test_oom_attribution_requires_new_evidence_and_relevant_exit(self):
        counter = self.work / 'memory.events'
        counter.write_text('oom 6\noom_kill 5\n')
        old = worker.oom_snapshot()
        self.assertIn('belum diketahui', str(worker.process_error(-9, old)))
        counter.write_text('oom 7\noom_kill 6\n')
        self.assertIn('RAM habis', str(worker.process_error(-9, old)))
        self.assertIn('RAM habis', str(worker.process_error(137, old)))
        self.assertIn('SIGSEGV', str(worker.process_error(-11, old)))
        self.assertIn('belum diketahui', str(worker.process_error(137, None)))
        self.assertNotIn('RAM habis', str(worker.process_error(1, old)))
        (self.work / 'comfy.log').write_text("SECRET DefaultCPUAllocator: can't allocate memory")
        self.assertIn('alokasi RAM gagal', str(worker.process_error(1, old)))

    def test_direct_e_keeps_only_context_and_rife_and_has_no_relay_rescale(self):
        manifest={'spec':{'directE':True,'photoGrid':True,'width':1080,'height':1920},
                  'graph':{'490':{'class_type':'VantaRifeEncode','inputs':{}}},'memoryProfile':'disk'}
        self.assertEqual({Path(name).name for name in worker.node_repos(manifest)},
                         {'H3-Motion-Context','ComfyUI-VFI'})
        self.assertIn('H3-Motion-Context',worker.memory_flags(manifest))
        self.assertNotIn('h3-relay',worker.memory_flags(manifest))
        with patch.dict(os.environ,{'VANTA_RELAY_EXPORT':'1080x1920','VANTA_PHOTO_CROP':'1080x1920'}):
            env=worker.render_env(manifest)
            self.assertNotIn('VANTA_RELAY_EXPORT',env)
            self.assertNotIn('VANTA_PHOTO_CROP',env)

    def test_openjutsu_uses_advanced_loop_and_only_reads_the_verified_export(self):
        bundle = Path(__file__).resolve().parents[1] / 'vast/openjutsu'
        files = {k:(bundle/k).read_text() for k in ['__init__.py', 'engine.py', 'media.py', 'advanced.api.json']}
        manifest = {'spec':{'revision':'openjutsu-advanced-standard.1+vast-rife60.1'},
                    'openjutsu':{'repos':worker.json.loads((bundle/'sources.json').read_text()), 'files':files},
                    'gpuCount':1,'memoryProfile':'disk','graph':worker.json.loads(files['advanced.api.json'])}
        manifest['openjutsu']['repos'] = {key:manifest['openjutsu']['repos'][key] for key in ['swap','loop','prompt','kj','vfi']}
        with patch.object(worker,'COMFY',self.work/'ComfyUI'):
            worker.install_oj(manifest)
            self.assertEqual((worker.COMFY/'custom_nodes/openjutsu_rife60/media.py').read_text(), files['media.py'])
            flags=worker.memory_flags(manifest)
            for dep in ['ComfyUI-VFI','openjutsu_rife60','comfyui-h3-oneclick-swap','ComfyUI-MiniMaxH3-Context-Loop']:
                self.assertIn(dep,flags)
            self.assertNotIn('h3-relay',flags)
            self.assertNotIn('vanta_compact',flags)
            Path(worker.render_env(manifest)['VANTA_OJ_PLAN']).write_text('3')
            final=worker.COMFY/'output/OpenJutsu60/final.mp4'
            final.parent.mkdir(parents=True)
            final.write_bytes(b'fixture')
            proc,ws=Mock(),Mock()
            proc.poll.return_value=None
            def packet(kind,node,**kw):
                return worker.json.dumps({'type':kind,'data':dict(prompt_id='oj',node=node,**kw)})
            ws.recv.side_effect=[packet('executing','73'),packet('executing','81.0.0.73',display_node='73'),
                                 packet('progress','81.0.0.73',value=6,max=6),packet('executing','84'),
                                 packet('progress','84',value=7200,max=7200),packet('executing',None)]
            output={'type':'output','subfolder':'OpenJutsu60','filename':'final.mp4'}
            success={'oj':{'status':{'status_str':'success'},'outputs':{'84':{'images':[output]}}}}
            with patch.dict(sys.modules,{'websocket':Mock(WebSocketTimeoutException=TimeoutError,WebSocketException=ConnectionError)}), \
                    patch.object(worker.time,'monotonic',side_effect=range(10,500,10)), \
                    patch.object(worker,'local',side_effect=[{},success]),patch.object(worker,'event') as emit:
                self.assertEqual(worker.await_output('oj',manifest['graph'],'client',proc,ws,relay_segments=2),final)
            self.assertEqual([c.args[0] for c in emit.call_args_list],['render','render','render','rife','rife'])
            second=emit.call_args_list[2].kwargs['progress']
            self.assertEqual((second['segment'],second['segments'],second['value']),(2,3,6))
            self.assertEqual(emit.call_args_list[-1].kwargs['progress']['value'],7200)

    def test_relay_loops_use_scoped_nodes_and_distinct_progress(self):
        graph = {'sample': {'class_type':'SamplerCustomAdvanced'},'plan':{'class_type':'H3RelayWindowPlan'}}
        manifest={'spec':{'width':1080,'height':1972},'memoryProfile':'disk','graph':graph}
        self.assertIn('h3-relay',worker.memory_flags(manifest))
        self.assertNotIn('ComfyUI/custom_nodes/H3-Motion-Context', worker.node_repos(manifest))
        self.assertNotIn('ComfyUI/custom_nodes/h3-relay', worker.node_repos({}))
        self.assertEqual(worker.render_env(manifest)['VANTA_RELAY_EXPORT'],'1080x1972')
        bound={**manifest,'spec':{'photoGrid':True,'width':2160,'height':3840},'graph':{
              **graph,'prepare':{'class_type':'VantaPhotoRelaySource'},
              '490':{'class_type':'VantaRifeEncode','inputs':{}}}}
        for cards in (1,2):
            with patch.dict(os.environ,{'VANTA_RELAY_EXPORT':'1080x1920','CUDA_VISIBLE_DEVICES':'0,1'}):
                env=worker.render_env({**bound,'gpuCount':cards})
                self.assertEqual(env['VANTA_PHOTO_CROP'],'2160x3840')
                self.assertNotIn('VANTA_RELAY_EXPORT',env)
        with self.assertRaises(RuntimeError):
            worker.render_env({**bound,'graph':graph})
        proc, ws = Mock(), Mock()
        proc.poll.return_value = None
        def packet(k,node,**kw):
            return worker.json.dumps({'type':k,'data':dict(prompt_id='abc',node=node,**kw)})
        ws.recv.side_effect=[
            packet('executing','start.0.sample',display_node='sample'),
            packet('progress','start.0.sample',value=8,max=8),
            packet('executing','start.1.sample',display_node='sample'),
            packet('progress','start.1.sample',value=8,max=8),
            StopIteration()
        ]
        with patch.dict(sys.modules,{'websocket':Mock(WebSocketTimeoutException=TimeoutError,WebSocketException=ConnectionError)}),patch.object(worker,'local',return_value={}),patch.object(worker,'event') as emit:
            with self.assertRaises(StopIteration):
                worker.await_output('abc',graph,'client',proc,ws,relay_segments=2)
            data=[c.kwargs['progress'] for c in emit.call_args_list]
            self.assertEqual([(p['segment'],p['segments']) for p in data],[(1,2),(1,2),(2,2),(2,2)])

    def test_exited_process_in_sampler_preserves_node_but_never_exposes_log(self):
        with patch.dict(os.environ, {'VANTA_JOB_TOKEN': 'SECRET', 'VANTA_JOB_URL': 'PRIVATE'}):
            env = worker.render_env({})
            self.assertNotIn('VANTA_JOB_TOKEN', env)
            self.assertNotIn('VANTA_JOB_URL', env)
        with (self.work / 'comfy.log').open('wb') as log:
            proc = worker.subprocess.Popen([sys.executable, '-c', 'print("SECRET CUDA out of memory"); raise SystemExit(7)'],
                                           env=env, stdout=log)
        self.assertEqual(proc.wait(timeout=10), 7)
        self.assertNotIn('SECRET', str(worker.process_error(7, None, 'SECRET')))
        with patch.dict(sys.modules, {'websocket': Mock()}), patch.object(worker, 'local', return_value={}), \
                patch.object(worker, 'event'), patch.object(proc, 'poll', side_effect=[None, 7]):
            ws = Mock()
            ws.recv.return_value = worker.json.dumps({'type':'executing', 'data':{'node':'1011','prompt_id':'test'}})
            with self.assertRaisesRegex(RuntimeError, 'kode 7, node 1011.*VRAM') as error:
                worker.await_output('test', {'1011':{'class_type':'SamplerCustomAdvanced'}}, 'client', proc, ws)
            self.assertNotIn('SECRET', str(error.exception))


class OpenJutsuWorkerTest(unittest.TestCase):
    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.work = Path(tmp.name)
        self.folder = self.work / 'ComfyUI/input'
        self.folder.mkdir(parents=True)
        self.manifest = {'spec': {'revision': worker.OJ_CURRENT, 'openJutsu': True, 'resolution': '1080p'},
                         'gpuCount': 1, 'photo': {'sha256': 'a'}, 'video': {'sha256': 'b'},
                         'models': [{'url': 'unused', 'path': 'unused', 'sha256': 'c'}]}
        for key, val in [('WORK', self.work), ('COMFY', self.folder.parent), ('_stats', {}),
                         ('_oj', None), ('_resources', None)]:
            p = patch.object(worker, key, val)
            p.start()
            self.addCleanup(p.stop)
        worker._oj = worker.OjMeasurements()

    def test_cuda_failure_stops_before_reference_or_model_downloads(self):
        for failure, message in (
                (worker.subprocess.CalledProcessError(10, 'probe'), 'tidak tersedia'),
                (worker.subprocess.CalledProcessError(11, 'probe'), 'Compute Capability 8.0'),
                (worker.subprocess.CalledProcessError(12, 'probe'), 'komputasi CUDA'),
                (worker.subprocess.TimeoutExpired('probe', 60), '60 detik')):
            with self.subTest(message=message), patch.object(worker, 'download') as download, \
                    patch.object(worker, 'ensure_tools') as install, patch.object(worker, 'event'), \
                    patch.object(worker, 'start_stage') as start, patch.object(worker, 'run', side_effect=failure):
                with self.assertRaisesRegex(RuntimeError, message):
                    worker.setup(self.manifest)
                start.assert_called_once_with('cuda')
                self.assertEqual(worker._oj.stage, 'hardware')
                install.assert_not_called()
                download.assert_not_called()

    def test_bad_input_prevents_public_downloads(self):
        with patch.object(worker, 'download') as download, patch.object(worker, 'ensure_tools'), \
                patch.object(worker, 'run'), patch.object(worker, 'inspect_oj', side_effect=ValueError('bad video')), \
                patch.object(worker, 'start_stage'), patch.object(worker, 'event'):
            with self.assertRaisesRegex(ValueError, 'bad video'):
                worker.setup(self.manifest)
        self.assertEqual([(c.args[1].name,c.args[3]) for c in download.call_args_list],
                         [('photo.png',True),('guide.mp4',True)])
        worker._oj.failed('bad video')
        values = worker._oj.snapshot()['ojMetrics']
        self.assertEqual(values['failureCode'], 'validation')
        self.assertTrue(values['inputMs'] > 0 and values['probeMs'] > 0)
        self.assertNotIn('modelMs', values)

    def test_sampler_observations_are_cumulative_and_reconnect_is_partial(self):
        obs = worker._oj
        with patch.object(worker.time,'monotonic', side_effect=[2,5,6,7,9,12]):
            obs.executing('SAM3_VideoTrack')
            obs.executing('SamplerCustomAdvanced')
            obs.step(1)
            obs.step(2)
            obs.executing('SamplerCustomAdvanced')
            obs.gap()
            obs.executing('OJRife60Export')
        obs.observe_resources({'ramMiB':4200,'freeDiskMiB':1000,'gpus':[{'use':90,'usedMiB':20000}]})
        obs.observe_resources({'ramMiB':4000,'freeDiskMiB':800,'gpus':[{'use':80,'usedMiB':22500}]})
        worker._stats['bytes'] = 25_000_000
        obs.model_start = 1
        obs.update(modelMs=2000)
        with patch.object(http, 'post') as post:
            worker.event('failed', 'CUDA out of memory')
        values = post.call_args.kwargs['json']['ojMetrics']
        self.assertEqual(values, obs.snapshot()['ojMetrics'])
        self.assertEqual(values['failureCode'], 'vram')
        self.assertEqual((values['samSegmentsMs'],values['h3SegmentsMs'],values['h3StepsMs']),
                         ([3000],[4000],[1000,1000]))
        self.assertTrue(values['samplesPartial'])
        self.assertEqual((values['peakRamMiB'],values['diskUsedMiB'],values['peakVramMiB'],
                          values['peakGpuPercent'],values['downloadMbps']),(4200,200,22500,90,100))

    def test_plan_confirmation_is_required_before_transfer(self):
        output = self.work / 'render.mp4'
        output.write_bytes(b'fixture')
        with patch.object(worker,'fetch_manifest',return_value=self.manifest), patch.object(worker,'setup'), \
                patch.object(worker,'device_report',return_value={}), patch.object(worker,'sample_memory'), \
                patch.object(worker,'render',return_value=output),patch.object(http,'post'), \
                patch.object(worker,'deliver') as deliver:
            with self.assertRaisesRegex(RuntimeError, 'Rencana OpenJutsu'):
                worker.run_job()
            deliver.assert_not_called()
        self.assertFalse((self.work / 'final.mp4').exists())
        worker._oj.report_path.write_text('{"ojInput":{"frames":12,"h3Segments":1}}')
        with patch.object(http,'post',side_effect=[Reply(503,[]), Reply(204,[])]) as post, \
                patch.object(worker.time,'sleep'):
            worker.confirm_oj_input()
            self.assertEqual(post.call_count,2)
            self.assertEqual(post.call_args.kwargs['json']['ojInput']['frames'],12)
            self.assertTrue(post.call_args.kwargs['json']['ojMetrics']['samplesPartial'])
        with patch.object(http,'post',return_value=Reply(400,[])) as post:
            with self.assertRaises(RuntimeError):
                worker.confirm_oj_input()
            self.assertEqual(post.call_count,1)

    def test_header_limits_audio_rotation_and_disk(self):
        guide = self.folder / 'guide.mp4'
        guide.write_bytes(b'mov')
        def inspect(duration='120', size=(1920,1080), free=150*10**9):
            video = dict(codec_type='video',width=size[0],height=size[1],side_data_list=[{'rotation':90}],
                         avg_frame_rate='30000/1001')
            header = {'streams':[video, {'codec_type':'audio'}],'format':{'duration':duration}}
            with patch.object(worker,'photo_dimensions',return_value=(96,64)), \
                    patch.object(worker.shutil,'disk_usage',return_value=Mock(free=free)), \
                    patch.object(worker.subprocess,'run',return_value=Mock(stdout=worker.json.dumps(header))) as run:
                worker.inspect_oj(self.manifest)
                cmd = run.call_args.args[0]
                self.assertNotIn('-count_frames',cmd)
                self.assertEqual(cmd[cmd.index('-f') + 1], 'matroska' if guide.read_bytes()[:4] == bytes.fromhex('1a45dfa3') else 'mov')
        inspect()
        guide.write_bytes(bytes.fromhex('1a45dfa3'))
        inspect()
        m = worker._oj.snapshot()['ojMetrics']
        self.assertEqual((m['duration'],m['sourceWidth'],m['sourceHeight'],m['hasAudio']),(120,1080,1920,True))
        self.assertNotIn('sourceFrames',m)
        self.assertAlmostEqual(m['sourceFps'],30000/1001)
        for duration in ('120.0001','0.2499'):
            with self.assertRaisesRegex(ValueError,'Durasi'):
                inspect(duration)
        with self.assertRaisesRegex(ValueError,'Dimensi'):
            inspect(size=(64,63))
        with self.assertRaisesRegex(ValueError,'Rasio'):
            inspect(size=(4096,64))
        with self.assertRaisesRegex(ValueError,'disk'):
            inspect(size=(3840,2160))

    def test_webm_uses_video_duration_instead_of_audio_padding(self):
        (self.folder / 'guide.mp4').write_bytes(bytes.fromhex('1a45dfa3'))
        track = dict(codec_type='video', width=96, height=64, start_time='0.007',
                     tags={'DURATION':'00:02:00.007000000', 'private':'not copied'})
        header = {'streams':[{'codec_type':'audio'}, track], 'format':{'duration':'120.015'}}
        with patch.object(worker, 'photo_dimensions', return_value=(96,64)), \
                patch.object(worker.shutil, 'disk_usage', return_value=Mock(free=140*10**9)), \
                patch.object(worker.subprocess, 'run', side_effect=lambda *a, **kw: Mock(stdout=worker.json.dumps(header))):
            worker.inspect_oj(self.manifest)
            probe = worker.json.loads((self.work / 'oj-probe.json').read_text())
            self.assertEqual(probe['streams'][1]['duration'], '120')
            self.assertNotIn('private', str(probe))
            self.assertEqual(worker._oj.snapshot()['ojMetrics']['duration'], 120)
            for tag in ('00:02:00.008000000', 'not a duration'):
                track['tags']['DURATION'] = tag
                with self.assertRaisesRegex(ValueError, 'Durasi'):
                    worker.inspect_oj(self.manifest)

    @unittest.skipUnless(all(worker.shutil.which(n) for n in ('ffmpeg', 'ffprobe')) and
                         all(worker.importlib.util.find_spec(n) for n in ('numpy','PIL')),
                         'requires FFmpeg, Pillow and NumPy')
    def test_media_preflight_single_decode_and_60fps_export_without_gpu(self):
        from PIL import Image
        from vast.openjutsu import engine, media
        photo, guide = self.folder / 'photo.png', self.folder / 'guide.mp4'
        exif = Image.Exif()
        exif[274] = 6
        Image.new('RGB',(96,64)).save(photo,'JPEG',exif=exif)
        self.assertEqual(worker.photo_dimensions(photo),(64,96))
        worker.run(['ffmpeg','-nostdin','-v','error','-f','lavfi','-i','color=red:size=96x64:rate=24',
                    '-t','0.5','-threads','1',guide])
        with patch.object(worker.shutil,'disk_usage',return_value=Mock(free=150*10**9)):
            worker.inspect_oj(self.manifest)
        env = worker.render_env(self.manifest)
        header = worker.json.loads(Path(env['VANTA_OJ_PROBE']).read_text())
        with patch.object(media.sp,'check_output',side_effect=AssertionError('redundant probe')):
            src = media.Source(guide,self.work,metadata=header)
        self.addCleanup(src.close)
        self.assertEqual((src.count,src.target,src.info.audio),(12,30,False))
        self.assertEqual(src.pcm().shape,(1,2,src.samples))
        photo_tensor = Mock(shape=(1,96,64,3))
        photo_tensor.detach().cpu().contiguous().numpy().tobytes.return_value = b'photo'
        planner = Mock()
        planner.return_value.build.return_value = ('{"shots":[{"length":22}]}',1632,1088,'id','','','')
        with patch.dict(os.environ,env),patch.object(engine,'catalog',return_value={'H3AdvancedSwapPlan':planner}):
            engine._publish(decodeMs=100)
            engine.OJPlan120().build(src,photo_tensor,roles='')
        snapshot = worker._oj.snapshot()
        self.assertEqual(snapshot['ojMetrics']['decodeMs'],100)
        self.assertEqual(snapshot['ojInput'],dict(sourceWidth=96,sourceHeight=64,photoWidth=64,photoHeight=96,
                          sourceFps=24,sourceFrames=12,duration=.5,hasAudio=False,frames=12,outputFrames=30,
                          width=1632,height=1088,h3Segments=1,h3ModelFrames=22,h3Padding=10,peakFrames=22))
        timing = {}
        final = media.export(src,guide,self.work / 'output.mp4',lambda a,b,t:a,timings=timing)
        self.assertEqual((final.rate,final.count,final.audio),(60,30,False))
        self.assertGreaterEqual(timing['exportMs'],timing['rifeMs'] + timing['encodeMs'])
        Image.new('RGB',(63,64)).save(photo)
        with self.assertRaisesRegex(ValueError,'foto'):
            worker.inspect_oj(self.manifest)


class DownloadTest(unittest.TestCase):
    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.dest = Path(tmp.name) / 'weights.bin'
        self.digest = hashlib.sha256(b'abcdef').hexdigest()
        self.url = 'https://huggingface.co/org/repo/resolve/' + 'a' * 40 + '/weights.bin'
        self.enter_patch(patch.dict(os.environ, {'HF_HUB_CACHE': str(Path(tmp.name) / 'hub')}))
        self.enter_patch(patch.object(worker.time, 'sleep'))
        http.get.reset_mock()

    def enter_patch(self, patcher):
        patcher.start()
        self.addCleanup(patcher.stop)

    def test_rejects_false_mp4_receipts(self):
        html = Mock(status_code=200)
        html.json.side_effect = ValueError('not JSON')
        self.assertIsNone(worker.read_receipt(html, self.digest, 6))
        for code, sha, length, received in [(202, self.digest, 6, True), (200, 'f'*64, 6, True),
                                           (200, self.digest, 5, True), (200, self.digest, 6, 1)]:
            reply = Mock(status_code=code)
            reply.json.return_value = dict(received=received, sha256=sha, bytes=length)
            self.assertIsNone(worker.read_receipt(reply, self.digest, 6))

    def test_lost_final_response_resumes_without_resending(self):
        self.dest.write_bytes(b'abcdef')
        before = Mock(status_code=200)
        before.json.return_value = dict(received=False, offset=3, sha256=self.digest)
        after = Mock(status_code=200)
        after.json.return_value = dict(received=True, bytes=6, sha256=self.digest)
        http.get.side_effect = [before, after]
        http.put.reset_mock()
        http.put.side_effect = ConnectionError()
        worker.deliver(self.dest)
        self.assertEqual(http.put.call_count, 1)
        self.assertEqual(http.put.call_args.kwargs['data'], b'def')
        self.assertEqual(http.put.call_args.kwargs['headers']['Content-Range'], 'bytes 3-5/6')
        self.assertFalse(http.put.call_args.kwargs['allow_redirects'])

    def test_resume(self):
        http.get.side_effect = [Reply(200, [b'abc', ConnectionError()]), Reply(206, [b'def'], 'bytes 3-5/6')]
        worker.download(self.url, self.dest, self.digest)
        self.assertEqual('bytes=3-', http.get.call_args.kwargs['headers']['Range'])
        self.assertEqual(self.dest.read_bytes(), b'abcdef')

    def test_restart_when_server_ignores_range(self):
        http.get.side_effect = [Reply(200, [b'abc', ConnectionError()]), Reply(200, [b'abcdef'])]
        worker.download(self.url, self.dest, self.digest)
        self.assertEqual(self.dest.read_bytes(), b'abcdef')

    def test_corrupt_data_is_never_published(self):
        http.get.side_effect = [Reply(200, [b'incorrect']) for _ in range(3)]
        with self.assertRaises(ValueError):
            worker.download(self.url, self.dest, self.digest)
        self.assertFalse(self.dest.exists())

    def test_setup_overlaps_install_and_weights_without_counting_private_media(self):
        work = self.dest.parent
        ready, inputs = threading.Event(), threading.Event()
        manifest = {'models': [{'path': f'model{i}.bin', 'url': self.url, 'sha256': self.digest} for i in range(6)],
                    'photo': {'sha256': 'photo'}, 'video': {'sha256': 'video'}, 'gpuCount': 2}
        self.enter_patch(patch.object(worker, 'WORK', work))
        self.enter_patch(patch.object(worker, 'COMFY', work / 'ComfyUI'))
        for key in ('clone', 'event', 'run', 'start_stage'):
            self.enter_patch(patch.object(worker, key))
        self.enter_patch(patch.object(worker, '_stats', {}))

        def install(_manifest):
            self.assertTrue(ready.wait(4))

        def download(url, dest, digest, private=False, track=False):
            dest.parent.mkdir(parents=True, exist_ok=True)
            if private:
                self.assertFalse(track)
                inputs.set()
                return
            self.assertTrue(track)
            if dest.name == 'rife.zip':
                with zipfile.ZipFile(dest, 'w') as z:
                    z.writestr('src/flownet.pkl', b'weights')
                return False
            self.assertTrue(inputs.wait(3))
            ready.set()
            return True

        self.enter_patch(patch.object(worker, 'prepare_tools', install))
        self.enter_patch(patch.object(worker, 'download', download))
        worker.setup(manifest)
        metrics = worker.stats()
        self.assertGreater(metrics.pop('modelMs'), 0)
        self.assertGreater(metrics.pop('installMs'), 0)
        self.assertEqual(metrics, {'bytes': 0, 'done': 7, 'total': 7, 'cached': 6, 'runtimeKind': 'standard'})
        self.assertEqual((worker.COMFY / 'models/rife/flownet.pkl').read_bytes(), b'weights')
        self.assertEqual([c.args[0] for c in worker.start_stage.call_args_list], ['packages', 'cuda', 'models'])

    def model(self):
        self.enter_patch(patch.object(worker, 'PROBE', 2))
        self.enter_patch(patch.object(worker, 'MIN_PARALLEL', 5))
        self.enter_patch(patch.object(worker, '_stats', {'bytes': 0}))
        self.dest = self.dest.parent / 'diffusion_models' / 'test.safetensors'
        self.data = b'abcdefghijklmnopqrstuvwxyz'
        self.digest = hashlib.sha256(self.data).hexdigest()

    def response(self, url, headers, **kwargs):
        self.assertNotIn('Authorization', headers)
        self.assertEqual(self.url, url)
        if 'Range' not in headers:
            return Reply(200, [self.data])
        left, right = headers['Range'][6:].split('-')
        a, b = int(left), int(right) if right else len(self.data)-1
        return Reply(206, [self.data[a:b+1]], f'bytes {a}-{b}/{len(self.data)}')

    def test_ranges_overlap_and_reassemble_in_file_order(self):
        self.model()
        ready = threading.Barrier(3, timeout=5)

        def fetch(url, **kwargs):
            if not kwargs['headers']['Range'].startswith('bytes=0-'):
                ready.wait()
            return self.response(url, **kwargs)

        http.get.side_effect = fetch
        worker.download(self.url, self.dest, self.digest, track=True)
        self.assertEqual(self.dest.read_bytes(), self.data)
        self.assertEqual(worker.stats(), {'bytes': len(self.data), 'parallel': 1})
        self.assertEqual(http.get.call_count, 4)

    def test_resume_a_broken_range_only(self):
        self.model()
        calls = []

        def fetch(url, headers, **kwargs):
            calls.append(headers['Range'])
            if headers['Range'] == 'bytes=10-17':
                return Reply(206, [self.data[10:13], ConnectionError()], 'bytes 10-17/26')
            return self.response(url, headers, **kwargs)

        http.get.side_effect = fetch
        worker.download(self.url, self.dest, self.digest, track=True)
        self.assertIn('bytes=13-17', calls)
        self.assertEqual(worker.stats(), {'bytes': len(self.data), 'parallel': 1})
        self.assertEqual(self.dest.read_bytes(), self.data)

    def test_bad_ranges_or_corrupt_content_resume_safely(self):
        self.model()
        for mode in ['ignore', 'invalid', 'wrong', 'oversize']:
            self.dest.unlink(missing_ok=True)

            def fetch(url, headers, **kwargs):
                part = headers.get('Range', '')
                if part == 'bytes=0-1' and mode == 'ignore':
                    return Reply(200, [self.data])
                if part == 'bytes=2-9':
                    if mode == 'invalid':
                        return Reply(206, [self.data[2:10]], 'bytes 3-10/26')
                    return Reply(206, [b'x'*(8 if mode == 'wrong' else 12)], 'bytes 2-9/26')
                return self.response(url, headers, **kwargs)

            http.get.side_effect = fetch
            worker.download(self.url, self.dest, self.digest, track=True)
            self.assertEqual(self.dest.read_bytes(), self.data)
            self.assertNotIn('parallel', worker.stats())

    def test_private_files_skip_ranges_and_never_enter_weight_cache(self):
        self.model()
        http.get.side_effect = [Reply(200, [self.data])]
        worker.download(self.url, self.dest, self.digest, private=True)
        http.get.assert_called_once()
        self.assertNotIn('Range', http.get.call_args.kwargs['headers'])
        self.assertEqual(worker.stats(), {'bytes': 0})

    def test_prepared_wheel_chain_rejects_mismatch_and_falls_back(self):
        self.enter_patch(patch.object(worker, 'WORK', self.dest.parent))
        self.enter_patch(patch.object(worker.importlib.metadata, 'version', return_value='2.9.1'))
        self.enter_patch(patch.object(worker, 'run'))
        url = 'https://files.pythonhosted.org/packages/ff/af/aaaaa/test-1.0-py3-none-any.whl'
        lock = {'python': list(sys.version_info[:2]), 'repos': {k:list(v) for k,v in worker.REPOS.items()},
                'base': dict.fromkeys(['torch', 'torchvision', 'torchaudio'], '2.9.1'), 'wheels': [[url,self.digest]]}
        self.assertIsNone(worker.prepared_wheels(dict(lock, python=[3, 4])))
        self.assertIsNone(worker.prepared_wheels(dict(lock, repos={})))
        self.assertIsNone(worker.prepared_wheels(dict(lock, wheels=[['https://untrusted/test.whl', self.digest]])))
        http.get.assert_not_called()
        http.get.side_effect = [Reply(200, [b'bad']), Reply(200, [b'abcdef'])]
        self.assertIsNone(worker.prepared_wheels(lock))
        paths = worker.prepared_wheels(lock)
        self.assertEqual(paths[0].read_bytes(), b'abcdef')
        self.assertFalse(http.get.call_args.kwargs['allow_redirects'])
        self.assertEqual(worker.install_packages(lock, paths), 'prepared')
        self.assertIn('--no-index', worker.run.call_args_list[0].args[0])
        worker.run.side_effect = [worker.subprocess.CalledProcessError(1, 'pip'), None, None]
        self.assertEqual(worker.install_packages(lock, paths), 'fallback')
        self.assertIn('websocket-client', worker.run.call_args.args[0])

    def test_cross_revision_cache_requires_exact_checksum(self):
        blob = worker.cached_weight(self.url).parents[2] / 'blobs' / self.digest
        blob.parent.mkdir(parents=True)
        blob.write_bytes(b'abcdef')
        self.assertTrue(worker.download(self.url, self.dest, self.digest))
        http.get.assert_not_called()
        self.dest.unlink()
        blob.write_bytes(b'bad')
        http.get.side_effect = [Reply(200, [b'abcdef'])]
        self.assertFalse(worker.download(self.url, self.dest, self.digest))
        self.assertEqual(self.dest.read_bytes(), b'abcdef')

    def test_verified_cached_weight_requires_no_download(self):
        cached = worker.cached_weight(self.url)
        cached.parent.mkdir(parents=True)
        cached.write_bytes(b'abcdef')
        worker.download(self.url, self.dest, self.digest)
        http.get.assert_not_called()
        self.assertEqual(self.dest.read_bytes(), b'abcdef')


if __name__ == '__main__':
    unittest.main()
