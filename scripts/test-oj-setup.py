"""Exercise the OpenJutsu start sequence offline without a lease or CUDA."""
import json
import sys
import tempfile
import threading
import unittest
import zipfile
from pathlib import Path
from unittest.mock import Mock, patch

ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT))
with patch.dict(sys.modules, requests=Mock(RequestException=ConnectionError)):
    from vast import worker


class Start(unittest.TestCase):
    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        home = Path(tmp.name)
        self.manifest = {'spec': {'revision': worker.OJ_CURRENT, 'resolution': '1080p'}, 'gpuCount': 1,
                         'photo': {'sha256': 'p'}, 'video': {'sha256': 'v'},
                         'models': json.loads((ROOT / 'vast/openjutsu/models.json').read_text())}
        self.tools, self.input, self.models = (threading.Event() for _ in range(3))
        self.transfers = []
        for p in [patch.multiple(worker, WORK=home, COMFY=home/'ComfyUI', _stats={}),
                  patch.object(worker, '_oj', None), patch.object(worker.shutil, 'which', return_value=None),
                  patch.object(worker, 'download', self.download), patch.object(worker, 'oj_repos', return_value={}),
                  patch.object(worker, 'install_packages', return_value='prepared'),
                  patch.object(worker, 'prepared_wheels', return_value=[home/'av-test.whl']),
                  patch.object(worker, 'ensure_tools', self.ensure),
                  patch.multiple(worker, **{n: unittest.mock.DEFAULT for n in
                        ('check_oj_cuda','start_stage','prepare_tools','install_oj_packages',
                         'inspect_oj','early_oj_capacity','event')})]:
            p.start()
            self.addCleanup(p.stop)
        worker._oj = worker.OjMeasurements()
        worker.early_oj_capacity.return_value = 150*10**9

    def ensure(self, oj):
        self.assertTrue(oj)
        self.tools.set()
        self.assertTrue(self.input.wait(4))
        self.assertTrue(self.models.wait(4), 'model downloads waited for all system packages')

    def download(self, url, dest, digest, private=False, track=False):
        self.assertNotEqual(private, track)
        if private:
            self.assertTrue(self.tools.wait(4))
            if dest.name == 'guide.mp4':
                self.input.set()
            return
        self.assertTrue(self.input.is_set())
        self.transfers.append(dest.name)
        if len(self.transfers) >= 2:
            self.models.set()
        worker.record_transfer(1024)
        if dest.name == 'rife.zip':
            with zipfile.ZipFile(dest, 'w') as archive:
                archive.writestr('a/flownet.pkl', b'model')

    def test_overlap_and_final_probe(self):
        worker.setup(self.manifest)
        worker.inspect_oj.assert_called_once_with(self.manifest, 150*10**9)
        worker.prepare_tools.assert_called_once_with(self.manifest, tools_ready=True)
        worker.prepared_wheels.assert_called_once()
        stats = worker.stats()
        self.assertEqual((stats['done'], stats['bytes'], stats['total']), (8, 8192, 8))
        self.assertEqual(len(set(self.transfers)), 8)
        phases = [x.args[0] for x in worker.start_stage.call_args_list]
        self.assertEqual(phases[:4], ['cuda', 'ojinputs', 'ojtools', 'ojparallel'])
        measurements = worker._oj.snapshot()['ojMetrics']
        for name in ('toolsMs','modelDelayMs','inputMs','earlyProbeMs','firstByteMs','probeMs','installMs','modelMs'):
            self.assertGreater(measurements[name], 0, name)
        self.assertEqual(measurements['modelBytes'], 8192)
        worker.event.assert_called_once_with('setup')

    def test_verified_reader_does_not_wait_for_remaining_wheels(self):
        def slow_wheels(lock, ready):
            ready.set_result(Path('av-verified.whl'))
            self.assertTrue(self.models.wait(4))
            return [Path('av-verified.whl'), Path('other.whl')]
        worker.prepared_wheels.side_effect=slow_wheels
        worker.setup(self.manifest)
        worker.early_oj_capacity.assert_called_once_with(self.manifest, [Path('av-verified.whl')])

    def test_dependency_error_is_reported_before_a_slow_reference_finishes(self):
        sent = threading.Event()
        calls = []
        def blocked(*args, **kwargs):
            calls.append(args[1].name)
            self.input.set()
            if not sent.wait(3):
                calls.append('timeout')
        def fail(**kwargs):
            self.assertTrue(self.input.wait(3))
            raise RuntimeError('system tools')
        worker.event.side_effect = lambda stage,*args: sent.set() if stage == 'failed' else None
        with patch.object(worker,'ensure_tools',fail), patch.object(worker,'download',blocked):
            with self.assertRaisesRegex(RuntimeError,'system tools'):
                worker.setup(self.manifest)
        self.assertEqual(calls, ['photo.png'])
        self.assertEqual(worker._oj.snapshot()['ojMetrics']['failureCode'], 'packages')

    def test_no_fast_probe_waits_for_full_validation(self):
        worker.early_oj_capacity.return_value = None
        self.models.set()
        worker.inspect_oj.side_effect = ValueError('invalid input')
        with self.assertRaisesRegex(ValueError, 'invalid input'):
            worker.setup(self.manifest)
        self.assertEqual(self.transfers, [])
        self.assertEqual(worker._oj.snapshot()['ojMetrics']['failureCode'], 'validation')
        self.assertEqual(worker.event.call_args.args[0], 'failed')

    def test_failed_final_probe_blocks_render(self):
        worker.inspect_oj.side_effect = ValueError('invalid video')
        with self.assertRaisesRegex(ValueError, 'invalid video'):
            worker.setup(self.manifest)
        worker.install_oj_packages.assert_not_called()
        self.assertEqual(worker._oj.snapshot()['ojMetrics']['failureCode'], 'validation')
        self.assertEqual(worker.event.call_args.args[0], 'failed')

    def test_small_disk_blocks_downloads(self):
        def capacity(*args):
            try:
                return worker.check_oj_capacity(self.manifest, 1280, 720, 30, 5*10**9)
            finally:
                self.models.set()
        worker.early_oj_capacity.side_effect=capacity
        with self.assertRaisesRegex(ValueError, 'disk'):
            worker.setup(self.manifest)
        self.assertEqual(self.transfers, [])
        self.assertEqual(worker._oj.snapshot()['ojMetrics']['failureCode'], 'disk')

    def test_absent_cache_or_unreadable_wheel_uses_normal_probe(self):
        fn = original_probe
        folder=worker.COMFY/'input'
        folder.mkdir(parents=True)
        guide=folder/'guide.mp4'
        guide.write_bytes(b'\0\0\0 ftypisom')
        self.assertIsNone(fn(self.manifest, None))
        self.assertIsNone(fn(self.manifest, [worker.WORK/'av-missing.whl']))
        guide.write_bytes(bytes.fromhex('1a45dfa3'))
        with patch.object(worker.subprocess, 'run') as run:
            self.assertIsNone(fn(self.manifest, [worker.WORK/'av-test.whl']))
            run.assert_not_called()


original_probe = worker.early_oj_capacity

if __name__ == '__main__':
    unittest.main()
