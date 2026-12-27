"""Check E inputs, Comfy registration and the RIFE handoff locally without a GPU."""
import hashlib
import json
import io
import tarfile
import os
from pathlib import Path
import runpy
import subprocess
import sys
import tempfile
import unittest
from unittest.mock import Mock, patch

ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT))
with patch.dict(sys.modules, requests=Mock()):
    from vast import worker, workflow_inputs


def manifest():
    return {
        'spec': {'directE': True, 'originalE': True},
        'memoryProfile': True,
        'graph': {'490': {'class_type': 'VantaRifeEncode', 'inputs': {
            'frames': 360, 'output_frames': 900, 'audio': True, 'crf': 12, 'batch_size': 2,
            'model_name': 'flownet.pkl', 'segments': ['vast_part_0', 0]}}}
    }


def catalog(job):
    with patch.dict(os.environ, worker.render_env(job), clear=True):
        return runpy.run_path(str(ROOT / 'vast/compact_nodes.py'))['NODE_CLASS_MAPPINGS']


class JobTest(unittest.TestCase):
    def test_shape_telemetry_only_reports_bounded_counts(self):
        with tempfile.TemporaryDirectory() as folder, patch.object(worker, 'WORK', Path(folder)):
            self.assertIsNone(worker.shape_counts())
            path = Path(folder) / 'comfy.log'
            path.write_bytes(b'VANTA_SHAPE_COUNTS 124 122 117\nVANTA_SHAPE_COUNTS 51 51 49\r\n'
                             b'VANTA_SHAPE_COUNTS 1 3 2\nVANTA_SHAPE_COUNTS 2 2 2x\n')
            self.assertEqual(worker.shape_counts(), [175, 173, 166])

    def test_new_and_legacy_class_selection(self):
        job = manifest()
        for original in (True, False):
            job['spec']['originalE'] = original
            plugins = [Path(name).name for name in worker.node_repos(job)]
            self.assertEqual('VideoHelperSuite' in plugins, original)
            self.assertIn('H3-Motion-Context', plugins)
            self.assertNotIn('h3-relay', plugins)
            self.assertEqual('VideoHelperSuite' in worker.memory_flags(job), original)
            self.assertEqual('MathExpression|pysssss' in catalog(job), original)
        job['graph']['plan'] = {'class_type': 'H3RelayWindowPlan'}
        job['spec'] = {'width': 960, 'height': 1280}
        self.assertNotIn('VideoHelperSuite', worker.memory_flags(job))
        self.assertIn('h3-relay', worker.memory_flags(job))
        self.assertNotIn('MathExpression|pysssss', catalog(job))

    def test_execution_copy_keeps_the_native_recipe_and_crops(self):
        plans = json.loads(subprocess.check_output(['node', '--input-type=module', '-e', """
            import {texturePlan} from './vast/original-e.js';
            const plans=[];
            for (const frames of [6,124,125,167,206,360,480,504,1440,2880,3592])
                for (const hasAudio of [false,true]) plans.push(texturePlan({
                    photoWidth:1080,photoHeight:1922,sourceWidth:1080,sourceHeight:1920,frames,hasAudio}));
            console.log(JSON.stringify(plans));
        """], cwd=ROOT))
        nodes = catalog(manifest())
        with patch.object(worker, 'cpu_limit', return_value=8), patch.object(worker, 'memory_limits', return_value=[64*1024**3]):
            for job in plans:
                spec = job['spec']
                before = json.dumps(job)
                graph = worker.hybrid_graph(job, nodes)
                self.assertEqual(json.dumps(job), before)
                self.assertIs(worker.hybrid_graph(job, {}), job['graph'])
                self.assertIs(worker.hybrid_graph(dict(job, gpuCount=2), nodes), job['graph'])
                with patch.object(worker, 'cpu_limit', return_value=1):
                    self.assertIs(worker.hybrid_graph(job, nodes), job['graph'])
                if spec['h3Segments'] == 1:
                    self.assertEqual(graph, job['graph'])
                    continue
                def visit(link, old):
                    key, slot = link
                    node = graph[key]
                    inp = node['inputs']
                    if node['class_type'] == 'VantaEJoin':
                        self.assertEqual(link, old)
                        ref = job['graph'][key]['inputs']
                        return visit(inp['left'], ref['image1']) + visit(inp['right'], ref['image2'])
                    self.assertEqual(node['class_type'], 'VantaEWrite')
                    self.assertEqual(inp['images'], old)
                    self.assertEqual(graph[old[0]]['class_type'], 'ImageCrop')
                    return [inp['count']]
                args = graph['490']['inputs']
                sizes = visit(args['segments'], job['graph']['vast_part_0']['inputs']['images'])
                self.assertEqual((sum(sizes),len(sizes)), (spec['frames'],spec['h3Segments']))
                self.assertEqual(dict(args, segments=['vast_part_0',0]), job['graph']['490']['inputs'])
                for key, node in job['graph'].items():
                    if key in ('490', 'vast_part_0'):
                        continue
                    if graph[key]['class_type'] == 'VantaEVideo':
                        self.assertEqual(node, dict(graph[key], class_type='VHS_LoadVideo'))
                    elif graph[key]['class_type'] != 'VantaEJoin':
                        self.assertEqual(graph[key], node)
                if spec['frames'] == 480:
                    self.assertEqual(sizes, [124,119,119,118])
                    self.assertEqual(sum(n['class_type']=='VantaEVideo' for n in graph.values()), 4)
                    with patch.object(worker,'memory_limits',return_value=[128*1024**3, 32*1024**3]):
                        low = worker.hybrid_graph(job, nodes)
                        self.assertEqual(low['1000'], job['graph']['1000'])
                    job['graph']['1000']['inputs']['force_rate'] = 20
                    self.assertEqual(worker.hybrid_graph(job, nodes)['1000']['class_type'], 'VHS_LoadVideo')
                    job['graph']['vast_part_0']['inputs']['start_frame'] = 1
                    self.assertIs(worker.hybrid_graph(job, nodes), job['graph'])

    def test_hybrid_env_is_local_to_single_gpu_e_and_respects_quota(self):
        job = manifest()
        job['spec'].update(hasAudio=True,frames=360)
        keys = {'VANTA_E_READAHEAD','VANTA_E_AAC'}
        with patch.dict(os.environ, dict.fromkeys(keys,'stale'), clear=True), \
                patch.object(worker,'memory_limits',return_value=[64*1024**3]), \
                patch.object(worker,'cpu_limit',return_value=8):
            env = worker.render_env(job)
            self.assertEqual(env['VANTA_E_READAHEAD'],'1')
            self.assertNotIn('VANTA_E_AAC',env)
            self.assertEqual(json.loads(env['VANTA_NODE_INPUTS'])['mode'],'video')
            self.assertFalse(keys & worker.render_env(dict(job,gpuCount=2)).keys())
            with patch.object(worker,'cpu_limit',return_value=1):
                self.assertFalse(keys & worker.render_env(job).keys())
            job['spec']['hasAudio'] = False
            self.assertNotIn('VANTA_E_AAC', worker.render_env(job))
            job['spec']['originalE'] = False
            self.assertFalse(keys & worker.render_env(job).keys())

    def test_sampler_progress_does_not_launch_an_audio_job(self):
        events = [json.dumps(dict(type='executing',data=dict(prompt_id='e',node=k))) for k in ('1','2','3',None)]
        graph = {'1':dict(class_type='VAEDecode'), '2':dict(class_type='SamplerCustomAdvanced'),
                 '3':dict(class_type='SamplerCustomAdvanced')}
        ws = Mock()
        ws.recv.side_effect = events
        proc = Mock()
        proc.poll.return_value = None
        done = {'e':{'status':{'status_str':'success'},'outputs':{'490':{'gifs':[dict(type='output',filename='ok.mp4')]}}}}
        with tempfile.TemporaryDirectory() as tmp, patch.object(worker,'COMFY',Path(tmp)), \
                patch.dict(sys.modules,websocket=Mock()), patch.object(worker,'event'), patch.object(worker,'local',return_value=done):
            (Path(tmp)/'output').mkdir()
            output = Path(tmp)/'output/ok.mp4'
            output.touch()
            with patch.object(worker, 'run') as run, patch.object(worker.threading, 'Thread') as background:
                self.assertEqual(worker.await_output('e',graph,'test',proc,ws), output)
                run.assert_not_called()
                background.assert_not_called()

    def test_only_decimal_int_seeds(self):
        seed = catalog(manifest())['MathExpression|pysssss']()
        self.assertEqual(seed.RETURN_TYPES, ('INT',))
        for n in (0, 7572, 2**32 - 1, 2**64 - 1):
            self.assertEqual(seed.seed(str(n)), (n,))
        for bad in ('', '1+2', '-1', '1e9', '２', str(2**64), None, 1.2):
            self.assertRaises(ValueError, seed.seed, bad)

    def test_one_final_batch_for_both_gpu_layouts(self):
        job = manifest()
        modules = {'folder_paths': Mock(), 'torch': Mock()}
        # The hardware-free substitutes cover only the disk write and RIFE subprocess.
        pipeline = Mock()
        class Frames:
            def __len__(self):
                return 362

            def __getitem__(self, selected):
                return Mock(shape=(len(range(362)[selected]), 1280, 720, 3))

        for count in (1, 2):
            job['gpuCount'] = count
            with patch.dict(os.environ, {'CUDA_VISIBLE_DEVICES': 'GPU-A,GPU-B'}):
                env = worker.render_env(job)
            store = catalog(manifest())['VantaStoreSegment']()
            with patch.dict(os.environ, env, clear=True), patch.dict(sys.modules, modules), \
                    patch.dict(store.store.__globals__, _spool_segment=Mock(return_value='file'), DualRife=Mock(return_value=pipeline)):
                parts, start = store.store(Frames(), next_start=0, start_frame=0, frame_count=360)
                self.assertEqual(start, 0)
                self.assertRaises(ValueError, store.store, Frames(), 0, start_frame=0, frame_count=363)
            if count == 1:
                self.assertEqual(parts, (('file', 360, 1280, 720),))
                self.assertNotIn('VANTA_RIFE_GPU', env)
            else:
                self.assertIs(parts, pipeline)
                pipeline.submit.assert_called_once_with(('file', 360, 1280, 720))
                self.assertEqual((env['CUDA_VISIBLE_DEVICES'], env['VANTA_RIFE_GPU']), ('GPU-A', 'GPU-B'))
                settings = json.loads(env['VANTA_RIFE_CONFIG'])
                self.assertEqual((settings['frames'], settings['output_frames']), (360, 900))
                self.assertNotIn('segments', settings)



class ArchiveTest(unittest.TestCase):
    def fixture(self, root, ref, entry='main.py', link=False):
        data = io.BytesIO()
        with tarfile.open(fileobj=data, mode='w:gz', pax_headers={'comment': ref}) as archive:
            file = tarfile.TarInfo(root + '/' + entry)
            file.size = 3
            if link:
                file.type = tarfile.SYMTYPE
                file.linkname = 'main.py'
                file.size = 0
            archive.addfile(file, io.BytesIO(b'new'))
        return data.getvalue()

    def test_verified_fallback_shares_directory_with_concurrent_inputs(self):
        repo, ref = worker.REPOS['ComfyUI']
        root = 'ComfyUI-' + ref
        body = self.fixture(root, ref)
        reply = Mock(status_code=200)
        reply.iter_content.return_value = [body[:27], body[27:]]
        with tempfile.TemporaryDirectory() as tmp, patch.object(worker, 'WORK', Path(tmp)), \
                patch.dict(worker.ARCHIVES, {ref: hashlib.sha256(body).hexdigest()}), \
                patch.object(worker.requests, 'get') as get:
            get.return_value.__enter__.return_value = reply
            path = Path(tmp) / 'ComfyUI'
            photo = path / 'input' / 'photo.png'
            photo.parent.mkdir(parents=True)
            photo.write_bytes(b'owner data')
            worker.archive_source('ComfyUI', path)
            self.assertEqual((path / 'main.py').read_bytes(), b'new')
            self.assertEqual(photo.read_bytes(), b'owner data')
            self.assertEqual(get.call_args.args[0], f'https://codeload.github.com/{repo}/tar.gz/{ref}')
            self.assertFalse(get.call_args.kwargs['allow_redirects'])
            self.assertNotIn('headers', get.call_args.kwargs)

    def test_corrupt_or_unexpected_source_never_installed(self):
        _, ref = worker.REPOS['ComfyUI']
        root = 'ComfyUI-' + ref
        for kind, body in [
                ('checksum', self.fixture(root, ref)), ('root', self.fixture('other', ref)),
                ('revision', self.fixture(root, 'wrong')), ('link', self.fixture(root, ref, 'f', True)),
                ('escape', self.fixture(root, ref, '../escaped')), ('git', self.fixture(root, ref, '.git/config'))]:
            with self.subTest(kind=kind), tempfile.TemporaryDirectory() as tmp, \
                    patch.object(worker, 'WORK', Path(tmp)), patch.object(worker.requests, 'get') as get, \
                    patch.dict(worker.ARCHIVES, {ref: '0'*64 if kind == 'checksum' else hashlib.sha256(body).hexdigest()}):
                reply = Mock(status_code=200)
                reply.iter_content.return_value = [body]
                get.return_value.__enter__.return_value = reply
                with self.assertRaises(ValueError):
                    worker.archive_source('ComfyUI', Path(tmp) / 'ComfyUI')
                self.assertEqual(list(Path(tmp).iterdir()), [])


class WorkflowGuideTest(unittest.TestCase):
    def setUp(self):
        temp = tempfile.TemporaryDirectory()
        self.addCleanup(temp.cleanup)
        self.root = Path(temp.name)
        self.comfy = self.root / 'ComfyUI'
        self.target = self.comfy / 'input' / 'guide.mp4'
        self.target.parent.mkdir(parents=True)
        self.calls = []
        self.patch('WORK', self.root)
        self.patch('COMFY', self.comfy)
        self.patch('download', Mock(side_effect=self.download))
        self.patch('start_stage', Mock())
        self.patch('install_command', Mock())
        self.patch('event', Mock())

    def patch(self, key, value):
        item = patch.object(worker, key, value)
        self.addCleanup(item.stop)
        return item.start()

    def job(self, mode):
        spec = json.loads((ROOT / 'vast/runtime' / (mode+'-check.json')).read_text())['spec']
        spec.update(frames=24, driverWidth=96, driverHeight=128,
                    driverContentWidth=94, driverContentHeight=122, hasAudio=False)
        return dict(spec=spec, photo={'sha256':'photo-hash'}, video={'sha256':'video-hash'})

    def download(self, url, dest, digest=None, private=False, **kw):
        self.calls.append((dest.name, digest, private))
        dest.parent.mkdir(parents=True, exist_ok=True)
        dest.write_bytes(Path(url).name.encode())

    def test_input_transfer_never_builds_or_converts_a_motion_guide(self):
        from vast import workflow_guide
        for mode in ('single', 'fl2va'):
            job = self.job(mode)
            self.calls.clear()
            with patch.object(workflow_inputs,'prepare_e_guide') as legacy, patch.object(workflow_guide,'prepare') as node:
                worker.prepare_inputs(job)
            legacy.assert_not_called()
            node.assert_not_called()
            self.assertEqual(self.calls, [('photo.png','photo-hash',True),('guide.mp4','video-hash',True)])
            self.assertEqual(self.target.read_bytes(), b'video')
            env = worker.render_env(job)
            self.assertEqual(json.loads(env['VANTA_WORKFLOW_GUIDE'])['mode'],mode)
            self.assertNotIn('VANTA_JOB_TOKEN',env)
        with patch.dict(os.environ, VANTA_WORKFLOW_GUIDE='stale'):
            self.assertNotIn('VANTA_WORKFLOW_GUIDE',worker.render_env(manifest()))

    def test_only_input_nodes_publish_guides_before_decoding(self):
        from vast import workflow_guide, e_visual, compact_nodes
        for mode in ('single','fl2va'):
            job = self.job(mode)
            single = mode == 'single'
            config = worker.render_env(job)['VANTA_WORKFLOW_GUIDE']
            folders = Mock()
            folders.get_input_directory.return_value = str(self.target.parent)
            loader = Mock()
            catalog = Mock(NODE_CLASS_MAPPINGS={'VHS_LoadVideo':loader})
            video = Mock()
            video.get_stream_source.return_value = str(self.target)
            video.get_active_trim_window.return_value = (0,0)

            def build(kind, photo, raw, output, width, height, frames, sound):
                self.assertEqual((kind,width,height,frames,sound),(mode,94,122,24,False))
                self.assertEqual(raw.read_bytes(),b'video')
                self.assertEqual(photo.read_bytes(),b'photo')
                if failure=='exception':
                    raise ValueError('no_track')
                output.write_bytes({'copy':b'video','empty':b''}.get(failure,b'checked'))
                visible = 0 if failure=='tracking' else frames
                return dict(frames=frames, body=visible, face=visible, hands=0, tracked=visible, moving=3,
                            audio=False, width=96, height=128)

            def load(*args, **kwargs):
                self.assertEqual(self.target.read_bytes(),b'checked')
                return (list(range(24)),)

            def read():
                if single:
                    return e_visual.VantaEGuide().read(single_segment=True,video='guide.mp4',
                                                       skip_first_frames=0,frame_load_cap=24)
                return compact_nodes.VantaFL2VADriver().decode(video,94,122,24,False)

            for failure in ('no-config','exception','tracking','empty','copy',None):
                worker.prepare_inputs(job)
                loader.return_value.load_video=Mock(side_effect=load)
                with patch.dict(sys.modules,folder_paths=folders,nodes=catalog), \
                        patch.dict(os.environ,VANTA_WORKFLOW_GUIDE='{}' if failure=='no-config' else config), \
                        patch.object(workflow_guide,'_ready',None), \
                        patch.object(workflow_guide,'_build',side_effect=build) as make, \
                        patch.object(e_visual,'protect_guide',side_effect=lambda a,*rest:a), \
                        patch.object(compact_nodes,'_photo_guide',side_effect=load) as decode:
                    if failure:
                        with self.assertRaises(ValueError):
                            read()
                        self.assertEqual(self.target.read_bytes(),b'video')
                        loader.return_value.load_video.assert_not_called()
                        decode.assert_not_called()
                    else:
                        read()
                        read()
                        make.assert_called_once()
                        self.assertEqual(loader.return_value.load_video.call_count, 2 if single else 0)
                        self.assertEqual(decode.call_count, 0 if single else 2)
                        self.assertEqual(self.target.read_bytes(),b'checked')
                    self.assertFalse(list(self.target.parent.glob('.motion-*')))

    def test_node_install_never_reads_media_and_uses_only_the_required_models(self):
        for mode in ('single','fl2va'):
            self.calls.clear()
            worker.install_guide_nodes(self.root,mode)
            files = [name for name, _, private in self.calls if private]
            self.assertEqual(files,['workflow_guide.py','single_scene.py' if mode=='single' else 'fl2va_guide.py'])
            self.assertEqual(len([x for x in self.calls if not x[2] and len(x[1])==64]),2 if mode=='single' else 3)
            self.assertFalse(self.target.exists())

    def test_single_pose_alignment_never_changes_installed_tracker(self):
        # At the same 480x864 canvas size, the tracker sees widths 358 and 360.
        # A raw width divisible by four can still produce a padded row and vice versa.
        cases = [
            ('single', 478, 854, '0.10.32'),
            ('single', 480, 854, '0.10.32'),
            ('single', 480, 856, '0.10.32'),
            ('single', 482, 858, '0.10.32'),
            ('single', 478, 640, '0.10.32'),
            ('single', 360, 640, '0.10.32'),
            ('single', 854, 478, '0.10.32'),
            ('fl2va', 478, 854, '0.10.32'),
            ('akatz-single', 478, 854, '0.10.32'),
        ]
        with patch.object(worker, 'clone'), patch.object(worker.shutil, 'which', return_value='present'):
            for mode, width, height, version in cases:
                with self.subTest(mode=mode, width=width, height=height):
                    job = json.loads((ROOT / 'vast/runtime' / (mode+'-check.json')).read_text())
                    job['memoryProfile'] = True
                    if mode == 'single':
                        job['spec']['revision'] = worker._TRACE_REVISION
                    job['spec'].update(driverContentWidth=width, driverContentHeight=height,
                                       driverWidth=(width+31)//32*32, driverHeight=(height+31)//32*32)
                    self.assertEqual(worker.guide_mode(job), mode)
                    worker.install_command.reset_mock()
                    worker.prepare_tools(job)
                    worker.install_command.assert_called_once()
                    command = worker.install_command.call_args.args[1]
                    self.assertEqual([p for p in command if str(p).startswith('mediapipe')],
                                     ['mediapipe==' + version])
                    self.assertFalse(self.target.exists())

    def test_only_bounded_node_counts_reach_history(self):
        self.assertIsNone(worker.outfit_count(24))
        for n,expected in [(0,0),(12,12),(24,24),(25,None)]:
            (self.root/'comfy.log').write_text(f'VANTA_OUTFIT_FRAMES {n}\n')
            self.assertEqual(worker.outfit_count(24),expected)

    def test_wrong_guide_never_falls_back_to_camera_or_changes_a_pinned_lease(self):
        for mode, key, old in [('single','sceneGuide','photo-scene-v2'),('fl2va','motionGuide','landmarks-v1')]:
            job = self.job(mode)
            job['spec'][key] = 'unknown'
            with self.assertRaises(worker.GuideError):
                worker.prepare_inputs(job)
            job['spec'][key] = old
            self.assertIsNone(worker.guide_mode(job))
        self.assertFalse(worker.download.called)

    def test_profile_metadata_does_not_decode_and_conversion_precedes_guide(self):
        from PIL import Image, ImageCms
        color = runpy.run_path(str(ROOT / 'scripts/h3-reference-color.py'))['prepare']
        original = self.root / 'upload.png'
        profile = ImageCms.ImageCmsProfile(ImageCms.createProfile('sRGB')).tobytes()
        Image.new('RGB', (94,122), 'blue').save(original, icc_profile=profile)
        with patch.object(Image.Image,'load',side_effect=AssertionError('decoded image')):
            meta = color(original,'--metadata')
        self.assertTrue(meta['profilePresent'])
        self.assertFalse(meta['outputWritten'])
        converted = self.root / 'expected.png'
        color(original,converted)
        manifest = self.job('single')
        manifest['spec'].update(photoWidth=94,photoHeight=122)
        manifest['photo']['convertToSrgb'] = True

        def download(url,dest,*args,**kwargs):
            dest.parent.mkdir(parents=True, exist_ok=True)
            if dest.name=='photo.png':
                dest.write_bytes(original.read_bytes())
            elif dest.name=='h3-reference-color.py':
                dest.write_bytes((ROOT / 'scripts' / dest.name).read_bytes())
            else:
                self.download(url,dest,*args,**kwargs)

        with patch.object(worker,'download',side_effect=download):
            worker.prepare_inputs(manifest)
        photo = self.target.with_name('photo.png')
        self.assertEqual(photo.read_bytes(),original.read_bytes())
        state = workflow_inputs.Inputs(json.loads(worker.render_env(manifest)['VANTA_NODE_INPUTS']), photo.parent)
        with patch.object(workflow_inputs,'__file__',str(self.root/'workflow_inputs.py')):
            (self.root/'reference_color.py').write_bytes((ROOT/'scripts/h3-reference-color.py').read_bytes())
            state.photo()
            stamp = photo.stat().st_ino
            state.photo()
            self.assertEqual(photo.stat().st_ino, stamp)
        with Image.open(photo) as image, Image.open(converted) as expected:
            self.assertEqual(image.tobytes(),expected.tobytes())
            self.assertEqual(image.size,expected.size)
            self.assertTrue(image.info.get('icc_profile'))



class WorkflowReadTest(unittest.TestCase):
    def fixtures(self, mode, audio=True):
        if mode in ('single','fl2va'):
            spec=json.loads((ROOT/'vast/runtime'/(mode+'-check.json')).read_text())['spec']
        else:
            spec={'directE':True,'originalE':True}
            if mode!='original':
                spec['eProfile']=mode
        spec.update(driverWidth=96,driverHeight=128,driverContentWidth=94,
                    driverContentHeight=122,frames=24,photoWidth=94,photoHeight=122,hasAudio=audio)
        return {'spec':spec,'memoryProfile':True,'photo':{'sha256':'p','convertToSrgb':True},'video':{'sha256':'v'}}

    def test_all_modes_download_only_and_bind_readers_without_twisting_graph(self):
        from types import SimpleNamespace
        from vast import workflow_guide, compact_nodes, e_visual
        for mode in ('original','e-photo-motion-1','e-shape-motion-1','e-motion-trial-1','single','fl2va'):
            for audio in (True, False):
                for first in (['photo','audio','video'] if audio and mode!='fl2va' else ['photo','video']):
                    with self.subTest(mode=mode,audio=audio,first=first), tempfile.TemporaryDirectory() as tmp:
                        source=Path(tmp)/'input'
                        source.mkdir()
                        photo=source/'photo.png'
                        video=source/'guide.mp4'
                        job=self.fixtures(mode,audio)
                        def download(url,dest,*a,**kw):
                            dest.write_bytes(b'raw')
                        def convert(raw,out):
                            self.assertEqual(raw.read_bytes(),b'raw')
                            out.write_bytes(b'srgb')
                            return dict(width=94,height=122,convertedToSrgb=True,outputWritten=True)
                        def normalize(path,spec):
                            self.assertEqual(path.read_bytes(),b'raw')
                            path.write_bytes(b'24fps')
                        def build(kind,ref,raw,out,*args):
                            self.assertEqual(kind,mode)
                            if kind=='single':
                                self.assertEqual(ref.read_bytes(),b'srgb')
                            self.assertEqual(raw.read_bytes(),b'raw')
                            out.write_bytes(b'24fps')
                            return dict(frames=24,tracked=24,moving=4,face=2,body=24,hands=0,
                                        width=96,height=128,audio=audio)
                        class Image:
                            FUNCTION='load_image'
                            def load_image(self,image):
                                return (photo.read_bytes(),)
                        class Video:
                            FUNCTION='load_video'
                            def load_video(self,**kw):
                                assert video.read_bytes()==b'24fps'
                                return (list(range(24)),)
                        class Audio:
                            FUNCTION='load_audio'
                            def load_audio(self,**kw):
                                return (video.read_bytes(),)
                        catalog={'LoadImage':Image,'VantaEGuide':e_visual.VantaEGuide}
                        if mode!='fl2va':
                            catalog['VHS_LoadVideo']=Video
                            if audio:
                                catalog['VHS_LoadAudioUpload']=Audio
                        handlers=[]
                        server=SimpleNamespace(PromptServer=SimpleNamespace(instance=SimpleNamespace(
                            add_on_prompt_handler=handlers.append)))
                        folders=SimpleNamespace(get_input_directory=lambda:str(source))
                        modules=dict(server=server,nodes=SimpleNamespace(NODE_CLASS_MAPPINGS=catalog),folder_paths=folders)
                        with patch.dict(sys.modules,modules), patch.object(worker,'COMFY',Path(tmp)), \
                                patch.dict(os.environ,worker.render_env(job),clear=True), \
                                patch.object(worker,'download',side_effect=download), \
                                patch.object(workflow_inputs,'_convert_photo',side_effect=convert) as color, \
                                patch.object(workflow_inputs,'prepare_e_guide',side_effect=normalize) as norm, \
                                patch.object(workflow_guide,'_ready',None), \
                                patch.object(workflow_guide,'_build',side_effect=build) as tracking, \
                                patch.object(e_visual,'protect_guide',side_effect=lambda im,*rest:im), \
                                patch.object(compact_nodes,'_photo_guide',side_effect=lambda *args,**kw:video.read_bytes()):
                            worker.prepare_inputs(job)
                            workflow_inputs.register()
                            req={'prompt':{'30':{'class_type':'LoadImage','inputs':{'image':'photo.png'}}}}
                            original=json.dumps(req)
                            for _ in range(2):
                                self.assertIs(handlers[0](req),req)
                            self.assertEqual(json.dumps(req),original)
                            self.assertEqual(photo.read_bytes(),b'raw')
                            self.assertEqual(video.read_bytes(),b'raw')
                            color.assert_not_called()
                            norm.assert_not_called()
                            tracking.assert_not_called()
                            def read(key):
                                if key=='photo':
                                    self.assertEqual(catalog['LoadImage']().load_image('photo.png'),(b'srgb',))
                                elif key=='audio':
                                    self.assertEqual(catalog['VHS_LoadAudioUpload']().load_audio(audio='guide.mp4'),(b'24fps',))
                                elif mode=='single':
                                    catalog['VantaEGuide']().read(video='guide.mp4',single_segment=True,
                                                                 frame_load_cap=24,skip_first_frames=0)
                                elif mode=='fl2va':
                                    obj=SimpleNamespace(get_stream_source=lambda:str(video),get_active_trim_window=lambda:())
                                    self.assertEqual(compact_nodes.VantaFL2VADriver().decode(obj,94,122,24,audio),(b'24fps',))
                                else:
                                    catalog['VHS_LoadVideo']().load_video(video='guide.mp4')
                            for key in [first,'photo','video','video']+(['audio'] if audio and mode!='fl2va' else []):
                                read(key)
                            color.assert_called_once()
                            self.assertEqual(norm.call_count,int(mode not in ('single','fl2va')))
                            self.assertEqual(tracking.call_count,int(mode in ('single','fl2va')))
                            self.assertEqual(video.read_bytes(),b'24fps')

    def test_no_unprepared_fallback_on_failure_or_changed_file(self):
        class Reader:
            FUNCTION='load_video'
            def load_video(self,**kw):
                return 'decoded'
        with tempfile.TemporaryDirectory() as tmp:
            path=Path(tmp)/'guide.mp4'
            path.write_bytes(b'raw')
            inputs=workflow_inputs.Inputs(dict(mode='video',convertToSrgb=False,hasAudio=False),tmp)
            catalog={'VHS_LoadVideo':Reader}
            inputs.bind(catalog)
            with patch.object(workflow_inputs,'prepare_e_guide',side_effect=ValueError('invalid')):
                with self.assertRaises(ValueError):
                    catalog['VHS_LoadVideo']().load_video()
            with patch.object(workflow_inputs,'prepare_e_guide') as prepare:
                self.assertEqual(catalog['VHS_LoadVideo']().load_video(),'decoded')
                path.write_bytes(b'other')
                with self.assertRaises(workflow_inputs.GuideError):
                    catalog['VHS_LoadVideo']().load_video()
                prepare.assert_called_once()


class GuideTest(unittest.TestCase):
    def setUp(self):
        temp = tempfile.TemporaryDirectory()
        self.addCleanup(temp.cleanup)
        self.path = Path(temp.name) / 'guide.mp4'
        self.spec = dict(driverContentWidth=94, driverContentHeight=122,
                         driverWidth=96, driverHeight=128, hasAudio=False, frames=24)

    def fixture(self, sound=False):
        cmd = ['ffmpeg', '-v', 'error', '-f', 'lavfi', '-i', 'testsrc2=size=94x122:rate=30:duration=1']
        if sound:
            cmd += ['-f', 'lavfi', '-i', 'sine=frequency=500:duration=0.2', '-c:a', 'aac']
        worker.run([*cmd, '-c:v', 'libx264', '-threads', '1', self.path])

    def streams(self):
        return json.loads(worker.run(['ffprobe', '-v', 'error', '-count_frames', '-of', 'json',
                                     '-show_streams', self.path], capture_output=True).stdout)['streams']

    def test_export_audio_matches_old_aac_packets_without_a_separate_job(self):
        from vast.compact_nodes import encode_mp4
        self.fixture(sound=True)
        workflow_inputs.prepare_e_guide(self.path, {**self.spec, 'hasAudio': True})
        root = self.path.parent
        prior, current = root/'prior.m4a', root/'current.mp4'
        worker.run(['ffmpeg','-v','error','-i',self.path,'-map','0:a:0',
                    '-af','atrim=end=1.000000000,asetpts=PTS-STARTPTS','-c:a','aac','-threads:a','1',prior])
        with patch.dict(os.environ,{'VANTA_E_AAC':str(self.path),'VANTA_FFMPEG_THREADS':'1'}):
            encode_mp4(current,[bytes(96*128*3)]*60,96,128,60,1,self.path,12)
        def packets(path):
            return subprocess.check_output(['ffprobe','-v','error','-select_streams','a:0','-show_packets',
                '-show_entries','packet=pts,dts,duration,data_hash','-show_data_hash','sha256','-of','json',str(path)])
        ref = packets(prior)
        self.assertIn(b'SHA256',ref)
        self.assertEqual(ref,packets(current))

    def test_pad_short_audio(self):
        self.fixture(sound=True)
        workflow_inputs.prepare_e_guide(self.path, {**self.spec, 'hasAudio': True})
        video, audio = self.streams()
        self.assertEqual((video['width'], video['height'], video['nb_read_frames']), (96, 128, '24'))
        self.assertEqual(video['r_frame_rate'], '24/1')
        self.assertAlmostEqual(float(audio['duration']), 1, delta=.02)

    def test_trim_picture_and_pad_sound_on_a_fractional_boundary(self):
        self.fixture(sound=True)
        workflow_inputs.prepare_e_guide(self.path, {**self.spec, 'hasAudio': True, 'frames': 17})
        video, audio = self.streams()
        self.assertEqual(video['nb_read_frames'], '17')
        self.assertAlmostEqual(float(audio['duration']), 17/24, delta=.02)
        self.assertEqual(float(audio['start_time']), 0)

    def test_silent_fit_and_no_reencoding_of_ready_guide(self):
        self.fixture()
        spec = {**self.spec, 'driverContentWidth': 64, 'driverContentHeight': 96,
                'driverWidth': 64, 'driverHeight': 96}
        workflow_inputs.prepare_e_guide(self.path, spec)
        video, = self.streams()
        self.assertEqual((video['width'], video['height'], video['nb_read_frames']), (64, 96, '24'))
        with patch.object(workflow_inputs, 'run', wraps=workflow_inputs.run) as run:
            workflow_inputs.prepare_e_guide(self.path, spec)
            self.assertEqual([call.args[0][0] for call in run.call_args_list], ['ffprobe'])

    def test_prepared_scene_keeps_its_margins_and_rejects_unprocessed_input(self):
        self.fixture()
        scene = dict(self.spec, eProfile='e-single-1', sceneGuide='photo-scene-v2')
        with self.assertRaises(workflow_inputs.GuideError):
            workflow_inputs.prepare_e_guide(self.path, scene)
        workflow_inputs.prepare_e_guide(self.path, self.spec)
        before = self.path.read_bytes()
        for version in ('photo-scene-v1','photo-scene-v2'):
            workflow_inputs.prepare_e_guide(self.path, dict(scene,sceneGuide=version))
            self.assertEqual(before, self.path.read_bytes())
        with self.assertRaises(workflow_inputs.GuideError):
            workflow_inputs.prepare_e_guide(self.path, dict(scene, frames=23))

    def test_rotated_phone_input_uses_display_dimensions(self):
        self.fixture()
        rotated = self.path.with_name('rotated.mp4')
        worker.run(['ffmpeg', '-v', 'error', '-i', self.path, '-c', 'copy', '-metadata:s:v:0', 'rotate=90', rotated])
        rotated.replace(self.path)
        workflow_inputs.prepare_e_guide(self.path, {**self.spec, 'driverContentWidth': 122, 'driverContentHeight': 94,
                                           'driverWidth': 128, 'driverHeight': 96})
        video, = self.streams()
        self.assertEqual((video['width'], video['height'], video['nb_read_frames']), (128, 96, '24'))
        self.assertFalse(any(s.get('rotation') for s in video.get('side_data_list', [])))

    def test_fail_closed_on_count_mismatch(self):
        self.fixture()
        source = self.path.read_bytes()
        self.assertRaises(ValueError, workflow_inputs.prepare_e_guide, self.path, {**self.spec, 'frames': 25})
        self.assertEqual(self.path.read_bytes(), source)
        self.assertFalse(self.path.with_name('guide-preparing.mp4').exists())

    def test_legacy_probe_and_audio_first_phone_input(self):
        worker.run(['ffmpeg', '-v', 'error', '-f', 'lavfi', '-i', 'sine=frequency=440:duration=1.04',
                    '-f', 'lavfi', '-i', 'testsrc2=size=94x122:rate=60:duration=1.01666',
                    '-map', '0:a', '-map', '1:v', '-c:v', 'libx264', '-threads', '1', '-c:a', 'aac', self.path])
        with patch.object(workflow_inputs, 'run', wraps=workflow_inputs.run) as run:
            workflow_inputs.prepare_e_guide(self.path, {**self.spec, 'hasAudio': True})
        probes = [call.args[0] for call in run.call_args_list if call.args[0][0] == 'ffprobe']
        self.assertEqual(len(probes), 2)
        for cmd in probes:
            self.assertIn('-show_streams', cmd)
            self.assertIn('-show_format', cmd)
            self.assertNotIn('-show_entries', cmd)
            self.assertEqual(cmd[cmd.index('-protocol_whitelist') + 1], 'file')
        video, audio = self.streams()
        self.assertEqual((video['nb_read_frames'], audio['codec_name']), ('24', 'aac'))

    def test_failed_media_command_names_the_step_but_never_leaks_stderr(self):
        self.fixture()
        original = self.path.read_bytes()
        real_run = worker.run
        for fail_at, detail in [(1, 'Pembacaan video sumber'), (2, 'Konversi video E'), (3, 'Pemeriksaan hasil')]:
            count = 0

            def broken(args, **kwargs):
                nonlocal count
                count += 1
                if count == fail_at:
                    raise subprocess.CalledProcessError(1, args, stderr=b'Unknown encoder PRIVATE_TOKEN')
                return real_run(args, **kwargs)

            with patch.object(workflow_inputs, 'run', side_effect=broken), self.assertRaises(workflow_inputs.GuideError) as error:
                workflow_inputs.prepare_e_guide(self.path, self.spec)
            self.assertIn(detail, str(error.exception))
            self.assertIn('kode 1', str(error.exception))
            self.assertNotIn('PRIVATE_TOKEN', str(error.exception))
            self.assertNotIn(str(self.path), str(error.exception))
            self.assertEqual(original, self.path.read_bytes())
            self.assertFalse(self.path.with_name('guide-preparing.mp4').exists())


class VisualJoinTest(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.plans = json.loads(subprocess.check_output(['node', '--input-type=module', '-e', """
            import {texturePlan} from './vast/original-e.js';
            const plans=[];
            for (const frames of [6,124,125,157,158,243,244,276,277,360,480,504,3592])
                for (const hasAudio of [true,false]) plans.push(texturePlan({
                    photoWidth:768, photoHeight:1366, sourceWidth:478, sourceHeight:854, frames, hasAudio}));
            console.log(JSON.stringify(plans));
        """], cwd=ROOT))

    def setUp(self):
        self.kind = 'MiniMaxH3JoinMatch'
        fields = dict(samples=['LATENT'], strength=['FLOAT'], context_length=['INT'], tuning=[['auto','manual']],
                      min_excess=['FLOAT'], match_spread=['BOOLEAN'], min_excess_spread=['FLOAT'],
                      match_detail=['BOOLEAN'], min_excess_detail=['FLOAT'])
        self.nodes = {self.kind: {'input': {'required': fields,
                                            'optional': {'context_latent': ['LATENT']}}, 'output': ['LATENT']},
                      'MiniMaxH3MotionContext': {'output': ['CONDITIONING', 'INT', 'LATENT', 'INT']}}
        self.settings = dict(strength=0.65, tuning='manual', min_excess=1.5, match_spread=True,
                             min_excess_spread=1.5, match_detail=True, min_excess_detail=1.5)

    def test_match_corrected_history_with_or_without_hybrid(self):
        with patch.object(worker, 'cpu_limit', return_value=8), patch.object(worker, 'memory_limits', return_value=[64*1024**3]):
            for job in self.plans:
                for graph in (job['graph'], worker.hybrid_graph(job, catalog(job))):
                    before = json.dumps(graph)
                    matched = worker.match_e_joins(graph, self.nodes)
                    self.assertEqual(before, json.dumps(graph))
                    remaining = job['spec']['frames'] - 124
                    previous = ['1011', 0]
                    self.assertEqual(matched['1012']['inputs']['av_latent'], previous)
                    count = 0
                    pins = sorted(int(k) for k, n in graph.items() if n['class_type'] == 'MiniMaxH3MotionContext')
                    for pin in pins:
                        ctx = matched[str(pin)]['inputs']
                        self.assertEqual(ctx['context_latent'], previous)
                        split = matched[str(pin+5)]['inputs']['av_latent']
                        samples = [str(pin+4), 0]
                        if remaining >= 34:
                            count += 1
                            self.assertEqual(split[1], 0)
                            self.assertEqual(matched[split[0]], dict(class_type=self.kind, inputs=dict(
                                self.settings, samples=samples, context_latent=previous, context_length=[str(pin), 1])))
                        else:
                            self.assertEqual(split, samples)
                        previous = split
                        remaining -= 119
                    self.assertEqual(len(matched), len(graph) + count)
                    if not count:
                        self.assertIs(matched, graph)
                    for key, node in graph.items():
                        if node['class_type'] not in ('MiniMaxH3MotionContext', 'LTXVSeparateAVLatent'):
                            self.assertEqual(matched[key], node)
                    self.assertIs(worker.match_e_joins(matched, self.nodes), matched)

    def test_unsupported_join_is_atomic_noop(self):
        graph = next(p['graph'] for p in self.plans if p['spec']['frames'] == 480)
        self.assertIs(worker.match_e_joins(graph, {}), graph)
        for node, field, value in [('1087', 'hold', 'masked'), ('1087', 'geiru_drop', True),
                                   ('1087', 'context_latent', ['1011', 0]), ('1087', 'context_length', '22'),
                                   ('1094', 'batch_index', 0), ('1094', 'length', 118),
                                   ('1092', 'av_latent', ['1091', 1]), ('1085', 'width', 64)]:
            changed = json.loads(json.dumps(graph))
            changed[node]['inputs'][field] = value
            before = json.dumps(changed)
            self.assertIs(worker.match_e_joins(changed, self.nodes), changed)
            self.assertEqual(json.dumps(changed), before)
        for name, value in [('context_length', [['5','22']]), ('tuning', [['auto']]), ('strength', ['INT'])]:
            nodes = json.loads(json.dumps(self.nodes))
            nodes[self.kind]['input']['required'][name] = value
            self.assertIs(worker.match_e_joins(graph, nodes), graph)


    def test_original_and_motion_trial_replay_the_four_segment_visual_profile_only(self):
        quotes = json.loads(subprocess.check_output(['node', '--input-type=module', '-e', """
            import {texturePlan,textureQuote,textureDelivery} from './vast/original-e.js';
            const source=texturePlan({photoWidth:1439,photoHeight:2560,sourceWidth:360,sourceHeight:640,
                                      frames:480,hasAudio:true});
            import {motionQuote,motionDelivery} from './vast/e-motion.js';
            const jobs=['original','e-photo-motion-1','e-shape-motion-1'].map(profile=>{
                const {spec,graph}=textureQuote(source,profile);
                return {spec,graph:textureDelivery(graph,spec),memoryProfile:true,gpuCount:1};
            });
            const {spec,graph}=motionQuote(source);
            jobs.push({spec,graph:motionDelivery(graph,spec),memoryProfile:true,gpuCount:1});
            console.log(JSON.stringify(jobs));
        """], cwd=ROOT))
        nodes = dict(catalog(manifest()), VantaEPhoto={}, VantaEGuide={})
        nodes.update(self.nodes)
        with patch.object(worker, 'cpu_limit', return_value=16), patch.object(worker, 'memory_limits', return_value=[64*1024**3]):
            for idx, job in enumerate(quotes):
                hybrid = worker.hybrid_graph(job, nodes)
                active = worker.visual_graph(job, hybrid, nodes)
                self.assertEqual(active['490']['inputs']['output_frames'], 1200)
                if idx in (1, 2):
                    self.assertNotIn('VANTA_E_VISUAL', worker.render_env(job))
                    self.assertIs(active, hybrid)
                    continue
                self.assertEqual(worker.render_env(job)['VANTA_E_VISUAL'], '1')
                self.assertEqual(worker.visual_counts(active), {'photo': 2, 'guide': 4, 'joins': 3})
                self.assertEqual(active['1005']['inputs']['ref_images.ref_image_1'], ['31', 0])
                if idx == 3:
                    self.assertNotIn('86', active)
                    self.assertEqual(sum(n['class_type'] == 'VantaEShapeGuide' for n in active.values()), 4)
                    for key, node in active.items():
                        if node['class_type'] == 'MiniMaxH3ReferenceToVideo':
                            self.assertEqual(node['inputs'], original[key]['inputs'])
                            batch = node['inputs']['ref_videos.ref_video_1'][0]
                            guide = active[batch]['inputs']['image1'][0]
                            self.assertEqual(active[guide]['class_type'], 'VantaEShapeGuide')
                else:
                    original = active

    def test_execution_branches(self):
        nodes = dict(catalog(manifest()), VantaEPhoto={}, VantaEGuide={})
        nodes.update(self.nodes)
        with patch.object(worker, 'cpu_limit', return_value=8), patch.object(worker, 'memory_limits', return_value=[64*1024**3]):
            for job in self.plans:
                visitor = dict(job, spec=dict(job['spec'], visualProfile='e-visual-1'))
                for count in (1, 2):
                    graph = worker.hybrid_graph(dict(visitor, gpuCount=count), nodes)
                    before = json.dumps(graph)
                    self.assertIs(worker.visual_graph(job, graph, nodes), graph)
                    self.assertIs(worker.visual_graph(visitor, graph, {}), graph)
                    result = worker.visual_graph(visitor, graph, nodes)
                    self.assertEqual(json.dumps(graph), before)
                    counts = worker.visual_counts(result)
                    self.assertEqual(counts['photo'], sum(n['class_type']=='ImagePadForOutpaint' for n in graph.values()))
                    self.assertEqual(counts['guide'], sum(n['class_type']=='VHS_LoadVideo' for n in job['graph'].values()))
                    self.assertEqual(counts['joins'], max(0,(job['spec']['frames']-39)//119))
                    self.assertGreater(counts['photo'], 0)
                    self.assertTrue(any(n['class_type'] in ('VantaEGuide', 'VantaEVideo') for n in result.values()))
                    for key, node in graph.items():
                        target = result[key]
                        if node['class_type'] == 'VHS_LoadVideo':
                            self.assertEqual(target, dict(node, class_type='VantaEGuide'))
                        elif node['class_type'] == 'ImagePadForOutpaint':
                            photo, port = target['inputs']['image']
                            self.assertEqual(port, 0)
                            self.assertEqual(result[photo], dict(class_type='VantaEPhoto', inputs={'image': node['inputs']['image']}))
                        elif node['class_type'] not in ('MiniMaxH3MotionContext', 'LTXVSeparateAVLatent'):
                            self.assertEqual(node, target)


def check_motion_guide_filter(prepare_motion_frame):
    """Synthetic numeric controls only. No media files or learned detectors."""
    import numpy as np

    rows, cols = np.indices((336, 200))
    upper = ((rows-90)**2 / 42**2 + (cols-103)**2 / 32**2) < 1
    lower = ((rows-242)**2 / 35**2 + (cols-100)**2 / 48**2) < 1
    band = (rows > 237) & (rows < 262) & (cols > 55) & (cols < 80)
    patch = band & lower
    cool = (np.array([69, 67, 53]) + ((cols+rows)%11 * 3 - 15)[..., None]).astype(np.uint8)
    base = np.full((336, 200, 3), 17, dtype=np.uint8)
    base[upper | lower] = [170, 135, 117]
    marked = base.copy()
    marked[patch] = cool[patch]
    # The driver may be a read-only view into the loader's tensor.
    marked.setflags(write=False)
    original = marked.copy()
    result = prepare_motion_frame(marked)
    assert result.shape == original.shape and result.dtype == original.dtype
    assert np.array_equal(original, marked)
    assert np.array_equal(result, prepare_motion_frame(marked))
    assert np.array_equal(result[~patch], marked[~patch])
    before = np.mean(marked[patch].astype(float)[:,0]-marked[patch].astype(float)[:,1])
    after = np.mean(result[patch].astype(float)[:,0]-result[patch].astype(float)[:,1])
    assert after > before + 4
    assert np.any(prepare_motion_frame(marked[:,::-1]) != marked[:,::-1])
    assert np.any(prepare_motion_frame(np.roll(marked, 20, 1)) != np.roll(marked, 20, 1))

    # Narrow connection between an arm and the lower patch. No changes
    # outside the target, even when a single connected component merges them.
    bridged = original.copy()
    bridged[180:230, :40] = [170, 135, 117]
    bridged[220:225, 35:91] = [170, 135, 117]
    bridged_result = prepare_motion_frame(bridged)
    assert np.any(bridged_result[patch] != bridged[patch])
    assert np.array_equal(bridged_result[~patch], bridged[~patch])

    quiet = [base, np.zeros_like(base), np.full_like(base, 178), marked[:146], marked[:62]]
    for value in ([55,55,55], [79,63,54], [79,79,60], [8,7,6]):
        sample = base.copy()
        sample[patch] = value
        quiet.append(sample)
    for area in (upper, lower):
        sample = marked.copy()
        sample[area] = 17
        quiet.append(sample)
    sample = base.copy()
    sample[upper] = cool[upper]
    quiet.append(sample)
    sample = base.copy()
    detached = np.roll(patch, -40, 1)
    sample[detached] = cool[detached]
    quiet.append(sample)
    sample = np.concatenate((original, original), axis=1)
    quiet.append(sample)
    for sample in quiet:
        assert np.array_equal(sample, prepare_motion_frame(sample))
    sample = marked.copy()
    crossing = (cols > 64) & (cols < 70)
    sample[crossing] = [186,132,135]
    assert np.array_equal(sample[crossing], prepare_motion_frame(sample)[crossing])

    from vast.e_visual import guide_corrections
    raw = np.array([base, marked, base, marked, marked, marked, marked, marked, marked, marked, base])
    raw = raw.astype(np.float32)/255.
    def corrected(frames, offset):
        result = frames.copy()
        for i, mask, values in guide_corrections(result, offset):
            result[i][mask] = values
        return result
    whole = corrected(raw, 115)
    assert np.array_equal(whole[:3], raw[:3])
    assert not np.array_equal(whole[6], raw[6])
    assert np.array_equal(whole[:9], corrected(raw[:9], 115))
    assert np.array_equal(whole[4:], corrected(raw[4:], 119))


class VisualInputsTest(unittest.TestCase):
    def test_legacy_and_new_quotes(self):
        job = manifest()
        with patch.dict(os.environ, VANTA_E_VISUAL='1'):
            self.assertNotIn('VANTA_E_VISUAL', worker.render_env(job))
            job['spec']['visualProfile'] = 'e-visual-1'
            self.assertEqual(worker.render_env(job)['VANTA_E_VISUAL'], '1')
            job['spec']['originalE'] = False
            self.assertNotIn('VANTA_E_VISUAL', worker.render_env(job))

    def test_numeric_controls(self):
        import importlib.util
        if not all(importlib.util.find_spec(name) for name in ('numpy', 'PIL', 'scipy')):
            self.skipTest('CPU image libraries installed in the worker image')
        import numpy as np
        from vast.e_visual import photo_detail, prepare_motion_frame
        check_motion_guide_filter(prepare_motion_frame)
        y, x = np.indices((128, 128))
        base = np.full((128,128,3), 120., dtype=np.float32)
        step = base.copy()
        step[:, 64:] = 30
        for control in (base, step, base + ((y+x)%2)[...,None] * 8):
            np.testing.assert_allclose(photo_detail(control), control, atol=.001)
        wave = (base + 5*np.sin(x[...,None]*.55)).astype(np.float32)
        out = photo_detail(wave)
        self.assertGreater(out.std(), wave.std())
        self.assertLessEqual(np.abs(out-wave).max(), 2.0001)
        self.assertTrue(np.all((out >= wave.min()) & (out <= wave.max())))


class SystemPackageTests(unittest.TestCase):
    def failure(self, code=100, log=b'E: repository failure SECRET'):
        return subprocess.CalledProcessError(code, ['apt-get'], stderr=log)

    def test_recovery_stages_exact_packages_and_rejects_incomplete_or_tampered_files(self):
        with tempfile.TemporaryDirectory() as temp:
            dest = Path(temp)/'cache'
            dest.mkdir()
            files = {'libx_1%3a2.1_amd64.deb': b'good', 'libbad_1.0_all.deb': b'fake',
                     'libcut_1.0_all.deb': b'go'}
            expected = hashlib.sha256(b'good').hexdigest()
            plan = ''.join(f"'https://archive.ubuntu.com/ubuntu/pool/x.deb' {n} 4 SHA256:{expected}\n"
                           for n in [*files, '../unexpected.deb', '-bad_1_all.deb']).encode()
            args = ['apt-get', '-o', 'Dir::Etc::sourcelist=/tmp/example', '-o', 'Dir::Cache::archives='+str(dest),
                    'install', '-y', 'git', '--download-only']
            def fake(cmd, timeout, cwd=None):
                self.assertNotIn('--no-download', cmd)
                if '--print-uris' in cmd:
                    self.assertIn('Acquire::ForceHash=SHA256', cmd)
                    return plan
                if 'download' in cmd:
                    self.assertNotIn('install', cmd)
                    self.assertIn(cmd[-1], ['libx=1:2.1', 'libbad=1.0', 'libcut=1.0'])
                    for name, data in files.items():
                        if cmd[-1].split('=')[0] == name.split('_')[0]:
                            (Path(cwd)/name).write_bytes(data)
                    raise subprocess.TimeoutExpired(cmd, timeout)
                self.assertEqual(cmd, args)
                self.assertEqual([p.name for p in dest.iterdir()], ['libx_1%3a2.1_amd64.deb'])
            with patch.object(worker, 'apt_process', side_effect=fake) as proc:
                worker.apt_command(args, 40)
                self.assertEqual(proc.call_count, 5)
                self.assertEqual(proc.call_args.args[0], args)
                self.assertEqual(list(Path(temp).iterdir()), [dest])

    def test_original_download_has_no_parallel_side_effect(self):
        with patch.object(worker, 'apt_process') as proc:
            args = ['apt-get', 'install', 'git', '--download-only']
            worker.apt_command(args, 70)
            proc.assert_called_once_with(args, 70)

    def test_no_apt_when_tools_present(self):
        with patch.object(worker.shutil, 'which', return_value='/bin/tool'), patch.object(worker, 'apt_command') as apt, \
                patch.object(worker, 'run') as run, patch.object(worker, 'clone'), \
                patch.object(worker, 'start_stage'), tempfile.TemporaryDirectory() as tmp, \
                patch.object(worker, 'COMFY', Path(tmp)):
            worker.prepare_tools({'spec': manifest()['spec']})
            apt.assert_not_called()
            run.assert_not_called()

    def test_normal_path_and_no_second_install_after_dpkg_error(self):
        for error in (None, self.failure(), subprocess.TimeoutExpired('dpkg', 480)):
            with patch.object(worker, 'apt_command', side_effect=[None, None, error]) as apt, \
                    patch.object(worker, 'run') as check, patch.object(worker.shutil, 'which', return_value='tool'), \
                    patch.object(worker, 'start_stage') as stage:
                if error:
                    with self.assertRaisesRegex(worker.InstallError, 'Pemasangan lokal alat sistem gagal'):
                        worker.install_system_tools(True)
                    check.assert_not_called()
                else:
                    worker.install_system_tools(True)
                    self.assertEqual([c.args[0][0] for c in check.call_args_list], list(worker.SYSTEM_TOOLS))
                self.assertEqual(apt.call_count, 3)
                update, fetch, apply = (c.args[0] for c in apt.call_args_list)
                self.assertIn('update', update)
                self.assertIn('--download-only', fetch)
                self.assertIn('--no-download', apply)
                self.assertEqual(fetch[:-1], apply[:-1])
                # fd 1 must stay available to fontconfig and ca-certificates.
                self.assertFalse(any(x.startswith('APT::Status-Fd=') for x in apply))
                self.assertIn('--no-remove', apply)
                self.assertNotIn('apt-retry', [c.args[0] for c in stage.call_args_list])

    def test_signed_recovery_after_update_or_download_for_both_e_modes(self):
        for mode in (manifest()['spec'], dict(revision='akatz-v1.5-pika-fl2va.1+vast-rife60.1', eProfile='e-fl2va-1')):
            for where in (1, 2):
                for failure in (self.failure(), subprocess.TimeoutExpired('apt-get', 90)):
                    self.check_recovery(mode, where, failure)

    def check_recovery(self, mode, where, failure):
        commands, caches, sources = [], [], []

        def install(args, timeout):
            commands.append(args)
            self.assertLessEqual(timeout, 480)
            config = dict(s.split('=', 1) for s in args if '=' in s)
            cache = Path(config['Dir::Cache::archives'])
            self.assertTrue(cache.is_dir())
            caches.append(cache)
            self.assertEqual(config['APT::Update::Error-Mode'], 'any')
            self.assertEqual(config['Dpkg::Use-Pty'], '0')
            self.assertNotIn('--allow-unauthenticated', args)
            if len(commands) <= where:
                self.assertNotIn('--no-download', args)
                if len(commands) == where:
                    (cache / 'bad.deb').touch()
                    raise failure
                return
            self.assertNotEqual(cache, caches[0])
            self.assertFalse(caches[0].exists())
            source = Path(config['Dir::Etc::sourcelist'])
            sources.append(source)
            self.assertTrue(Path(config['Dir::State::lists']).is_dir())
            self.assertFalse(list(Path(config['Dir::Etc::sourceparts']).iterdir()))
            lines = source.read_text().splitlines()
            self.assertEqual(len(lines), 3)
            for line in lines:
                self.assertIn('signed-by=/usr/share/keyrings/ubuntu-archive-keyring.gpg', line)
                self.assertIn('https://', line)
                self.assertIn(' jammy', line)
                self.assertTrue(line.endswith(' main universe'))
                self.assertNotIn('trusted=yes', line)

        with patch.object(worker, 'apt_command', install), patch.object(worker, 'run'), \
                patch.object(worker, 'ubuntu_suite', return_value='jammy'), \
                patch.object(worker, 'start_stage') as stage, patch.object(worker, 'clone') as clone, \
                patch.object(worker.shutil, 'which', side_effect=lambda _: len(commands) >= where + 3), \
                tempfile.TemporaryDirectory() as tmp, patch.object(worker, 'COMFY', Path(tmp)):
            worker.prepare_tools({'spec': mode})
            steps = ['apt-index', 'apt-download']
            self.assertEqual([c.args[0] for c in stage.call_args_list], steps[:where] + ['apt-retry'] +
                             steps + ['apt-install', 'apt-check', 'source', 'nodes'])
            clone.assert_called_once_with('ComfyUI')
        self.assertEqual(len(commands), where + 3)
        self.assertIn('update', commands[-3])
        self.assertIn('--download-only', commands[-2])
        self.assertIn('--no-download', commands[-1])
        self.assertEqual(len(set(sources)), 1)
        self.assertEqual(len(set(caches[-3:])), 1)
        self.assertFalse(sources[0].parent.exists())

    def test_fail_closed_on_unsupported_image_and_nonrecoverable_errors(self):
        for recover, suite, failure in [(False,'jammy',self.failure()), (True,None,self.failure()),
                                        (True,'jammy',self.failure(1)),
                                        (True,'jammy',self.failure(log=b'No space left SECRET')),
                                        (True,'noble',self.failure(log=b'Could not get lock SECRET')),
                                        (True,'jammy',self.failure(log=b'dpkg was interrupted SECRET'))]:
            with patch.object(worker, 'apt_command', side_effect=failure) as run, \
                    patch.object(worker, 'start_stage'), patch.object(worker, 'ubuntu_suite', return_value=suite), \
                    self.assertRaises(worker.InstallError) as err:
                worker.install_system_tools(recover)
            self.assertEqual(run.call_count, 1)
            self.assertNotIn('SECRET', str(err.exception))

    def test_noninteractive_isolated_apt_and_bounded_timeout(self):
        with patch.dict(os.environ, VANTA_JOB_TOKEN='SECRET', VANTA_JOB_URL='SECRET'):
            worker.apt_command([sys.executable, '-c',
                'import sys,os; assert os.getenv("DEBIAN_FRONTEND")=="noninteractive" and '
                'not sys.stdin.read(1) and not os.getenv("VANTA_JOB_TOKEN") and not os.getenv("VANTA_JOB_URL")'], 5)
            with self.assertRaises(subprocess.TimeoutExpired):
                worker.apt_command([sys.executable, '-c', 'import time; time.sleep(20)'], .1)

    def test_exhausted_network_budget_never_starts_dpkg(self):
        with patch.object(worker, 'start_stage'), patch.object(worker, 'apt_command') as cmd, \
                patch.object(worker, 'ubuntu_suite', return_value='jammy'), \
                patch.object(worker.time, 'monotonic', side_effect=[0, 0, 301, 301]), \
                self.assertRaisesRegex(worker.InstallError, 'Unduhan alat sistem gagal'):
            worker.install_system_tools(True)
        self.assertEqual(cmd.call_count, 1)

    def test_bad_tool_is_not_allowed_to_start_comfy(self):
        with patch.object(worker, 'apt_command') as cmd, patch.object(worker, 'start_stage'), \
                patch.object(worker.shutil, 'which', return_value='tool'), \
                patch.object(worker, 'run', side_effect=[None, self.failure(127)]), \
                self.assertRaisesRegex(worker.InstallError, 'Pemeriksaan alat sistem ffmpeg gagal') as err:
            worker.install_system_tools(True)
        self.assertNotIn('SECRET', str(err.exception))
        self.assertEqual(cmd.call_count, 3)

    def test_ubuntu_suite_uses_container_and_requires_keyring(self):
        with patch.object(worker.platform, 'machine', return_value='x86_64'), \
                patch.object(worker.platform, 'freedesktop_os_release') as release, \
                patch.object(worker, 'UBUNTU_KEYRING') as key:
            for distro, name, found in [('ubuntu','jammy',True), ('ubuntu','noble',True),
                                        ('ubuntu','jammy',False), ('debian','jammy',True),
                                        ('ubuntu','bad suite',True)]:
                release.return_value = dict(ID=distro, VERSION_CODENAME=name)
                key.is_file.return_value = found
                self.assertEqual(worker.ubuntu_suite(), name if distro=='ubuntu' and found and name in ('jammy','noble') else None)

    def test_no_loop_and_no_raw_error_or_unverified_success(self):
        for outcome, label in [([self.failure(), self.failure()], 'Pembaruan daftar paket dari Ubuntu'),
                               ([self.failure(), None, self.failure()], 'Unduhan alat sistem dari Ubuntu'),
                               ([self.failure(), None, None, self.failure()], 'Pemasangan lokal alat sistem'),
                               ([self.failure(), None, None, None], 'Alat sistem belum lengkap')]:
            with patch.object(worker, 'apt_command', side_effect=outcome) as run, \
                    patch.object(worker, 'ubuntu_suite', return_value='jammy'), \
                    patch.object(worker, 'start_stage') as stage, \
                    patch.object(worker.shutil, 'which', return_value=None), \
                    self.assertRaisesRegex(worker.InstallError, label) as err:
                worker.install_system_tools(True)
            self.assertNotIn('SECRET', str(err.exception))
            self.assertEqual(run.call_count, len(outcome))
            self.assertEqual([c.args[0] for c in stage.call_args_list].count('apt-retry'), 1)



class NodeDiagnosticsTest(unittest.TestCase):
    def setUp(self):
        self.dir = tempfile.TemporaryDirectory()
        self.addCleanup(self.dir.cleanup)
        job = json.loads((ROOT/'vast/runtime/single-check.json').read_text())
        job['spec']['revision'] = worker._TRACE_REVISION
        job['graph']['e_context'] = dict(class_type='VantaEContext124', inputs=dict(model=['8',0], frames=720))
        job['graph']['1010']['inputs']['model'] = ['e_context', 0]
        self.trace = worker.GraphTrace(job)
        self.trace.graph = worker.visual_graph(job, job['graph'], dict(VantaEPhoto={}, VantaEGuide={}))
        self.env = {}
        with patch.object(worker, 'WORK', Path(self.dir.name)):
            self.trace.open(self.env)
        self.addCleanup(self.trace.close)
        self.assertIsNotNone(self.trace.journal)
        self.trace.phase = 'run'

    def test_only_new_single_gets_v5_visual_and_both_versions_keep_trace(self):
        job = json.loads((ROOT/'vast/runtime/single-check.json').read_text())
        with patch.dict(os.environ, VANTA_E_SINGLE_V5='1'):
            for rev in (3,4,5):
                name = f'akatz-v1.5-texture-e-single.{rev}+vast-rife60.1'
                job['spec']['revision'] = name
                self.assertEqual(name in worker._TRACE_REVISIONS, rev >= 4)
                self.assertEqual(worker.render_env(job).get('VANTA_E_SINGLE_V5'), '1' if rev == 5 else None)
            self.assertNotIn('VANTA_E_SINGLE_V5', worker.render_env(manifest()))

    def test_every_effective_node_output_input_and_edge_without_evaluating_values(self):
        import asyncio
        from types import SimpleNamespace as NS
        graph = self.trace.graph
        payload = object()
        class Opaque:
            def __getattr__(self, name):
                raise AssertionError('tensor read')
            def __str__(self):
                raise AssertionError('stringified input')
        prompt = NS(get_node=graph.__getitem__)
        async def compute(prompt_id, unique_id, obj, input_data_all):
            return ([[Opaque()], [Opaque()]], {}, False, False)
        async def execute(server, dynprompt, caches, current_item):
            data = {k:[Opaque()] for k in graph[current_item]['inputs']}
            data['PRIVATE_INPUT'] = ['SECRET']
            result = await engine.get_output_data('prompt', current_item, None, data)
            self.assertIsInstance(result[0][0][0], Opaque)
            return 1, payload, None
        engine = NS(execute=execute, get_output_data=compute, ExecutionResult=NS(SUCCESS=1, FAILURE=2))
        workflow_inputs.observe_execution(engine, self.trace.journal)
        workflow_inputs.observe_execution(engine, self.trace.journal)
        async def run():
            for key in graph:
                self.assertIs((await engine.execute(None, prompt, None, key))[1], payload)
        asyncio.run(run())
        report = self.trace.snapshot(True)
        self.assertEqual(report['finished'], list(graph))
        self.assertEqual(report['nodeCount'], len(graph))
        expected = {(v[0], v[1], n, k) for n, conf in graph.items() for k,v in conf['inputs'].items() if isinstance(v, list)}
        self.assertEqual(expected, {tuple(row[:4]) for row in report['edges']})
        self.assertEqual(len(expected), report['observed'])
        self.assertTrue(all(row[4:6] == ['+', '+'] for row in report['edges']))
        self.assertTrue({'e_context','e_photo_31','e_photo_32','vast_part_0','490'} <= set(report['finished']))
        self.assertNotRegex(json.dumps(report), 'SECRET|PRIVATE_INPUT|photo.png|guide.mp4')
        self.assertEqual(graph, self.trace.graph)

    def test_validation_pinpoints_destination_port_and_never_includes_details(self):
        for dest, node in self.trace.graph.items():
            for name, link in node['inputs'].items():
                if not isinstance(link,list):
                    continue
                self.trace.problem = {}
                info = dict(input_name=name, input_config=['IMAGE',{'private':'SECRET'}], received_type='LATENT')
                errors = [dict(type='return_type_mismatch', extra_info=info, details='SECRET')]
                self.trace.validation(Mock(json=lambda:dict(node_errors={dest:dict(errors=errors)})), {})
                snapshot = self.trace.snapshot(True)
                self.assertEqual((snapshot['node'], snapshot['port'], snapshot['expectedType']), (dest, name,'IMAGE'))
                self.assertTrue(any(r[:4]==link+[dest,name] for r in snapshot['edges']))
                self.assertNotIn('SECRET', json.dumps(snapshot))

    def test_native_abort_or_guide_failure_and_no_extra_network_calls(self):
        import struct
        row = b'["1004","begin",null]\n["1004","input",{}]\n'
        self.trace.journal[64:64+len(row)] = row
        struct.pack_into('<16sIII', self.trace.journal, 0, b'numpy_view', 13, 640, 358)
        msg = 'Panduan latar E (1): susunan mask pelacak tidak sesuai [baca mask, ValueError, frame 13/720, single_scene.py#83]. SECRET'
        with patch.object(worker,'_trace',self.trace), patch.object(worker,'requests') as http:
            worker.event('render')
            self.assertEqual(http.post.call_count,1)
            self.assertEqual(http.post.call_args.kwargs['json']['progress']['trace']['operation'],'numpy_view')
            self.trace.execution_error(dict(node_id='1004',exception_message=msg,exception_type='RuntimeError'))
            self.trace.execution_error(dict(node_id='490',exception_message='secondary SECRET'))
            worker.event('failed','stopped')
            self.assertEqual(http.post.call_count,2)
            data=http.post.call_args.kwargs['json']
            self.assertNotIn('SECRET',json.dumps(data))
            trace = data['progress']['trace']
            self.assertEqual((trace['node'],trace['source'],trace['line'],trace['frame'],trace['maskW'],
                              trace['reason']), ('1004','single_scene.py',83,13,358,'mask_layout'))
        self.assertEqual(worker._diagnostic_reason('CUDA out of memory'), 'cuda_oom')
        self.assertNotEqual(worker._diagnostic_reason('step 3/8, VRAM 100%'), 'cuda_oom')

    def test_observer_failure_never_changes_result_or_exception(self):
        import asyncio
        from types import SimpleNamespace as NS
        self.trace.journal.close()
        error = ValueError('SECRET')
        async def execute(*args):
            raise error
        async def compute(*args):
            return ([],{},False,False)
        engine=NS(execute=execute,get_output_data=compute)
        workflow_inputs.observe_execution(engine,self.trace.journal)
        with self.assertRaises(ValueError) as caught:
            asyncio.run(engine.execute(None, None, None, '490'))
        self.assertIs(caught.exception,error)
        with patch.object(worker,'_trace',self.trace), patch.object(worker,'requests') as http:
            worker.event('render',progress={'value': 1})
            self.assertEqual(http.post.call_args.kwargs['json']['progress'],{'value':1})
        self.assertNotIn('VANTA_E_TRACE', worker.render_env({}))



if __name__ == '__main__':
    unittest.main()
