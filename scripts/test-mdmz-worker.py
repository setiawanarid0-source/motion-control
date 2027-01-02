"""CPU-only MDMZ worker tests. No provider calls, models or GPU."""
import json
import os
from pathlib import Path
from types import SimpleNamespace
import subprocess
import sys
import tempfile
import unittest
from unittest.mock import Mock, patch

import numpy as np


ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT))
with patch.dict(sys.modules, requests=Mock()):
    from vast import worker, workflow_inputs, mdmz_nodes as mdmz


def manifest():
    return {'spec': {'revision': 'mdmz-h3-v1.1+vast-rife60.1', 'eProfile': 'mdmz-v1',
                     'directE': True, 'h3Segments': 1, 'frames': 360, 'hasAudio': True,
                     'photoWidth': 720, 'photoHeight': 1280},
            'memoryProfile': True, 'graph': {}, 'photo': {'convertToSrgb': True}}


class MdmzTest(unittest.TestCase):
    def test_isolated_packages_and_lease(self):
        job = manifest()
        with tempfile.TemporaryDirectory() as tmp, patch.object(worker, 'COMFY', Path(tmp)), \
                patch.object(worker, 'clone') as clone, patch.object(worker, 'download') as download, \
                patch.object(worker, 'start_stage'), patch.object(worker, 'install_system_tools'):
            worker.prepare_tools(job)
            clone.assert_called_once_with('ComfyUI', zip_backup=True)
            self.assertEqual({Path(c.args[0]).name for c in download.call_args_list},
                             {'mdmz_nodes.py', 'compact_nodes.py', 'workflow_inputs.py', 'h3-reference-color.py'})
            self.assertTrue(all(c.kwargs['private'] for c in download.call_args_list))
        flags = worker.memory_flags(job)
        self.assertTrue({'vanta_compact','vanta_mdmz','VideoHelperSuite','ComfyUI-VFI'} <= set(flags))
        self.assertFalse({'H3-Motion-Context', 'h3-relay'} & set(flags))
        self.assertFalse(worker.original_e(job) or worker.fl2va(job) or worker.is_relay(job))
        self.assertIs(worker.hybrid_graph(job,{}), job['graph'])
        self.assertIs(worker.visual_graph(job,job['graph'],{}), job['graph'])
        job['spec']['revision'] = 'akatz-v1.5-texture-e-single.5+vast-rife60.1'
        self.assertNotIn('vanta_mdmz', worker.memory_flags(job))

    def test_color_binding_and_trace(self):
        job = manifest()
        env = worker.render_env(job)
        self.assertFalse({'VANTA_ORIGINAL_E', 'VANTA_E_VISUAL', 'VANTA_E_SINGLE_V5',
                          'VANTA_FL2VA', 'VANTA_WORKFLOW_GUIDE', 'VANTA_PHOTO_CROP',
                          'VANTA_RELAY_EXPORT'} & env.keys())
        spec = json.loads(env['VANTA_NODE_INPUTS'])
        self.assertEqual(spec['mode'], 'mdmz')
        self.assertTrue(spec['convertToSrgb'])
        catalog = {'LoadImage': type('Loader', (), {'FUNCTION':'load_image', 'load_image':lambda self: 42})}
        reader = workflow_inputs.Inputs(spec, ROOT)
        with patch.object(reader, 'photo') as photo:
            reader.bind(catalog)
            self.assertEqual(catalog['LoadImage']().load_image(), 42)
            photo.assert_called_once()
        job['graph'] = {'970': {'class_type': 'VantaMdmzVideo', 'inputs': {}},
                        '503': {'class_type': 'SAM3_Detect', 'inputs': {'image': ['970', 0]}}}
        trace = worker.GraphTrace(job)
        trace.phase = 'run'
        trace.execution_error({'node_id': '503', 'exception_message': 'CUDA out of memory private-info'})
        report = trace.snapshot(True)
        self.assertEqual((report['node'], report['kind'], report['reason']), ('503', 'SAM3_Detect', 'cuda_oom'))
        self.assertEqual(report['edges'][0][:4], ['970',0,'503','image'])
        self.assertNotIn('private-info', json.dumps(report))

    def test_release_keeps_joint_latent(self):
        model = Mock()
        latent = {'samples': object()}
        with patch.dict(sys.modules, comfy=SimpleNamespace(model_management=model)):
            self.assertIs(mdmz.UnloadAllModels().release(latent)[0], latent)
        model.unload_all_models.assert_called_once()
        model.soft_empty_cache.assert_called_once()

    def read(self, tmp, count, audio, loader):
        spec = {'mode':'mdmz','frames':count,'hasAudio':audio}
        modules = {'torch': SimpleNamespace(from_numpy=lambda x:x),
                   'nodes': SimpleNamespace(NODE_CLASS_MAPPINGS={'VHS_LoadVideo':lambda:loader}),
                   'folder_paths':SimpleNamespace(get_input_directory=lambda:tmp)}
        with patch.dict(os.environ, VANTA_NODE_INPUTS=json.dumps(spec)), patch.dict(sys.modules, modules):
            return mdmz.VantaMdmzVideo().read('guide.mp4',24.,count,0,1)

    def test_direct_vhs_and_silent_input(self):
        frames = np.zeros((6,64,96,3), dtype=np.float32)
        for audio in [False,True]:
            loader = Mock()
            lazy = object()
            loader.load_video.return_value = frames,6,lazy,{}
            with patch.object(mdmz, '_probe', return_value=(96,64,True,[{'channels':1}] if audio else [])):
                images,n,wave = self.read(ROOT,6,audio,loader)
            self.assertIs(images,frames)
            self.assertEqual(n,6)
            self.assertIs(wave,lazy if audio else None)
            loader.load_video.assert_called_once_with(video='guide.mp4', force_rate=24., frame_load_cap=6,
                skip_first_frames=0,select_every_nth=1,custom_width=0,custom_height=0,format='None')

    def test_real_timestamps_and_rotation(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            def ffmpeg(*args):
                subprocess.run(['ffmpeg','-v','error','-y','-filter_threads','1',*args],check=True)
            help_text = subprocess.check_output(['ffmpeg','-hide_banner','-h','full'],stderr=subprocess.STDOUT)
            rotate = ['-display_rotation:v:0','90'] if b'-display_rotation' in help_text else []
            legacy = [] if rotate else ['-metadata:s:v:0','rotate=90']
            for rate in ('24000/1001','30','60'):
                path = root/'guide.mp4'
                ffmpeg('-f','lavfi','-i',f'testsrc2=size=96x64:rate={rate}:d=1',
                       '-f','lavfi','-i','sine=d=1:r=48000','-c:v','libx264','-threads','1','-c:a','aac',path)
                loader = Mock()
                loader.load_video.return_value = np.zeros((23,64,96,3)),23,None,{}
                images,n,wave = self.read(tmp,24,True,loader)
                self.assertEqual((n,images.shape,wave['sample_rate']),(24,(24,64,96,3),48000))
                self.assertGreater(wave['waveform'].max(),.01)
                self.assertFalse(np.array_equal(images[0],images[-1]))
                path.replace(root/'source.mp4')
                ffmpeg(*rotate,'-i',root/'source.mp4','-c','copy',*legacy,'-an',path)
                images,n,wave = self.read(tmp,24,False,Mock())
                self.assertEqual((n,images.shape,wave),(24,(24,96,64,3),None))


if __name__ == '__main__':
    unittest.main()
