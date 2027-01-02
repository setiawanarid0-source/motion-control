"""Exercise the production downloader without network or third-party dependencies."""
import hashlib
import io
import os
import sys
import tarfile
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
            wait.reset_mock()
            with patch.object(http, 'get', return_value=Reply(503, [])) as get:
                self.assertRaises(RuntimeError, worker.fetch_manifest)
                self.assertEqual(get.call_count, 10)
                self.assertLessEqual(sum(c.args[0] for c in wait.call_args_list), 60)
            with patch.object(http, 'get', side_effect=[Reply(502, [])] * 8 + [good]) as get:
                self.assertEqual(worker.fetch_manifest(), {'graph': {}})
                self.assertEqual(get.call_count, 9)
            post.assert_not_called()

    def test_terminal_event_survives_rollout_but_never_delays_render_progress(self):
        unavailable = Mock(status_code=503)
        unavailable.raise_for_status.side_effect = ConnectionError()
        revoked = Mock(status_code=403)
        revoked.raise_for_status.side_effect = ConnectionError()
        with patch.object(worker.time, 'sleep') as wait, patch.object(http, 'post') as post:
            post.side_effect = [ConnectionError(), unavailable, Mock(status_code=200)]
            worker.event('failed', 'test')
            self.assertEqual(post.call_count, 3)
            self.assertTrue(all(c.args[0].endswith('/event') and c.kwargs['json']['stage'] == 'failed'
                                for c in post.call_args_list))
            self.assertEqual(wait.call_count, 2)
            post.reset_mock()
            wait.reset_mock()
            post.side_effect = [revoked, unavailable]
            worker.event('failed')
            worker.event('render', progress={'value': 2})
            self.assertEqual(post.call_count, 2)
            wait.assert_not_called()

    def test_private_reference_resumes_after_server_rollout(self):
        data = b'abcdef'
        with tempfile.TemporaryDirectory() as root, patch.object(worker.time, 'sleep'):
            path = Path(root) / 'file'
            responses = [Reply(200, [data[:3], ConnectionError()])] + [ConnectionError()] * 5
            responses.append(Reply(206, [data[3:]], 'bytes 3-5/6'))
            with patch.object(http, 'get', side_effect=responses) as get:
                worker.download('https://example.invalid/input', path, hashlib.sha256(data).hexdigest(), True)
                self.assertEqual(path.read_bytes(), data)
                self.assertEqual(get.call_args.kwargs['headers']['Range'], 'bytes=3-')
                self.assertFalse(get.call_args.kwargs['allow_redirects'])
            with patch.object(http, 'get', return_value=Reply(403, [])) as get:
                self.assertRaises(RuntimeError, worker.download, 'https://example.invalid/input', path, None, True)
                get.assert_called_once()

    def test_retry_fetch_keeps_pinned_commit_and_only_checks_out_once(self):
        with tempfile.TemporaryDirectory() as temp, patch.object(worker, 'WORK', Path(temp)), \
                patch.object(worker.time, 'sleep'), patch.object(worker, 'run',
                    side_effect=[None, worker.subprocess.CalledProcessError(128, 'git'), None, None]) as run:
            worker.clone('ComfyUI')
            commands = [c.args[0] for c in run.call_args_list]
            self.assertEqual(commands[1], commands[2])
            self.assertEqual(commands[1][-1], worker.REPOS['ComfyUI'][1])
            self.assertEqual(sum('checkout' in cmd for cmd in commands), 1)

    def test_two_failed_fetches_use_archive_once_without_checkout(self):
        repo, ref = worker.REPOS['ComfyUI']
        failed = worker.subprocess.CalledProcessError(128, 'git', stderr=b'PRIVATE_TOKEN')
        with tempfile.TemporaryDirectory() as temp, patch.object(worker, 'WORK', Path(temp)), \
                patch.object(worker.time, 'sleep'), patch.object(worker, 'archive_source') as archive, \
                patch.object(worker, 'run', side_effect=[None, failed, failed]) as run:
            worker.clone('ComfyUI')
            fetches = [call for call in run.call_args_list if 'fetch' in call.args[0]]
            self.assertEqual(len(fetches), 2)
            self.assertEqual(fetches[0].args, fetches[1].args)
            command = fetches[0].args[0]
            self.assertIn(('-c', 'http.version=HTTP/1.1'), zip(command, command[1:]))
            self.assertEqual(command[-2:], ['https://github.com/' + repo + '.git', ref])
            for call in fetches:
                self.assertGreater(call.kwargs['timeout'], 0)
            archive.assert_called_once_with('ComfyUI', Path(temp) / 'ComfyUI')
            self.assertFalse(any('checkout' in call.args[0] for call in run.call_args_list))

    def test_failed_fetch_and_archive_keep_diagnostic_safe(self):
        for failure, reason in [
                (worker.subprocess.CalledProcessError(128, 'git PRIVATE_COMMAND', stderr=b'PRIVATE_TOKEN'), '128'),
                (worker.subprocess.TimeoutExpired('git PRIVATE_COMMAND', 30, stderr=b'PRIVATE_TOKEN'),
                 'timeout|batas waktu|waktu habis|terlalu lama')]:
            for error in (ConnectionError, OSError, ValueError, tarfile.TarError):
                with self.subTest(git=type(failure).__name__, archive=error.__name__), \
                        tempfile.TemporaryDirectory() as temp, patch.object(worker, 'WORK', Path(temp)), \
                        patch.object(worker.time, 'sleep'), patch.object(worker, 'run',
                            side_effect=[None, failure, failure]) as run, \
                        patch.object(worker, 'archive_source', side_effect=error('PRIVATE_ARCHIVE')) as archive:
                    with self.assertRaises(worker.InstallError) as caught:
                        worker.clone('ComfyUI')
                    detail = str(caught.exception)
                    self.assertIn('ComfyUI', detail)
                    self.assertRegex(detail.lower(), reason)
                    self.assertNotIn('PRIVATE', detail)
                    self.assertNotIn(temp, detail)
                    archive.assert_called_once_with('ComfyUI', Path(temp) / 'ComfyUI')
                    self.assertFalse(any('checkout' in call.args[0] for call in run.call_args_list))

    def test_setup_preserves_first_safe_failure_during_original_input_transfer(self):
        with tempfile.TemporaryDirectory() as tmp, patch.object(worker, 'WORK', Path(tmp)), \
                patch.object(worker, 'COMFY', Path(tmp) / 'ComfyUI'), patch.object(worker, 'event') as report, \
                patch.object(worker, 'start_stage'), patch('vast.workflow_inputs.prepare_e_guide') as guide, \
                patch.object(worker, 'prepare_tools', side_effect=worker.InstallError('Pengambilan ComfyUI gagal.')):
            def fixture(url, dest, *args, **kwargs):
                if dest.name == 'rife.zip':
                    with zipfile.ZipFile(dest, 'w') as z:
                        z.writestr('flownet.pkl', b'abc')
            job = {'photo': {'sha256': 'p'}, 'video': {'sha256': 'v'}, 'models': [],
                   'spec': {'directE': True, 'originalE': True}}
            with patch.object(worker, 'download', fixture), self.assertRaises(worker.InstallError) as error:
                worker.setup(job)
            self.assertIn('Pengambilan ComfyUI gagal', str(error.exception))
            self.assertEqual([c.args for c in report.call_args_list],
                             [('setup',), ('failed', str(error.exception))])
            guide.assert_not_called()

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


class SourceRecoveryTest(unittest.TestCase):
    def setUp(self):
        root = tempfile.TemporaryDirectory()
        self.addCleanup(root.cleanup)
        self.path = Path(root.name) / 'ComfyUI'
        self.path.mkdir()
        self.rev = worker.REPOS['ComfyUI'][1]
        self.enter(patch.object(worker, 'WORK', self.path.parent))
        self.enter(patch.object(worker, 'COMFY', self.path))
        self.enter(patch.object(worker, 'start_stage'))
        self.enter(patch.object(worker.time, 'sleep'))
        self.enter(patch.dict(worker.SOURCE_ZIP, {}))
        self.enter(patch.dict(worker.ARCHIVES, {}))

    def enter(self, context):
        result = context.start()
        self.addCleanup(context.stop)
        return result

    def make_zip(self, name='main.py', revision=None, mode=0o100755):
        data = io.BytesIO()
        with zipfile.ZipFile(data, 'w', compression=zipfile.ZIP_DEFLATED) as z:
            z.comment = (revision or self.rev).encode()
            f = zipfile.ZipInfo('ComfyUI-' + self.rev + '/' + name)
            f.external_attr = mode << 16
            z.writestr(f, b'verified')
        body = data.getvalue()
        worker.SOURCE_ZIP[self.rev] = hashlib.sha256(body).hexdigest()
        return body

    def github(self, responses):
        fail = worker.subprocess.CalledProcessError(128, 'PRIVATE_COMMAND', stderr=b'PRIVATE early EOF')
        self.run_git = self.enter(patch.object(worker, 'run', side_effect=[None, fail, fail]))
        return self.enter(patch.object(http, 'get', side_effect=responses))

    def test_single_uses_zip_after_git_128_and_tar_mismatch(self):
        job = {'spec': {'revision': worker._TRACE_REVISION, 'eProfile': 'e-single-1', 'h3Segments': 1}}
        original = self.path / 'input' / 'photo.png'
        original.parent.mkdir()
        original.write_bytes(b'owner data')
        body = self.make_zip()
        get = self.github([Reply(200, [b'truncated']), Reply(200, [body[:41], body[41:]])])
        with patch.object(worker.shutil, 'which', return_value='/bin/tool'):
            worker.prepare_tools(job)
        self.assertEqual([c.args[0] for c in get.call_args_list],
                         [f'https://codeload.github.com/Comfy-Org/ComfyUI/{x}/{self.rev}' for x in ('tar.gz', 'zip')])
        for call in get.call_args_list:
            self.assertFalse(call.kwargs['allow_redirects'])
            self.assertNotIn('headers', call.kwargs)
        self.assertEqual(self.run_git.call_count, 3)
        self.assertEqual(original.read_bytes(), b'owner data')
        self.assertEqual((self.path / 'main.py').read_bytes(), b'verified')
        self.assertEqual((self.path / 'main.py').stat().st_mode & 0o777, 0o755)

    def test_fast_valid_tar_does_not_request_zip(self):
        data = io.BytesIO()
        with tarfile.open(fileobj=data, mode='w:gz', pax_headers={'comment': self.rev}) as tar:
            member = tarfile.TarInfo('ComfyUI-' + self.rev + '/main.py')
            member.size = 4
            tar.addfile(member, io.BytesIO(b'good'))
        body = data.getvalue()
        worker.ARCHIVES[self.rev] = hashlib.sha256(body).hexdigest()
        get = self.github([Reply(200, [body])])
        worker.clone('ComfyUI', zip_backup=True)
        self.assertEqual(get.call_count, 1)
        self.assertEqual((self.path / 'main.py').read_bytes(), b'good')

    def test_mdmz469_installs_all_three_sources_without_git_or_codeload(self):
        job = {'spec': {'revision': 'mdmz-h3-469-v1+vast-rife60.1',
                        'eProfile': 'mdmz-469-v1', 'h3Segments': 1}}
        origin = 'https://vanta.invalid/job'
        sources = ['ComfyUI', *worker.node_repos(job)]
        self.assertEqual(len(sources), 3)
        responses = {}
        for name in sources:
            repo, rev = worker.REPOS[name]
            data = io.BytesIO()
            root = repo.split('/')[-1] + '-' + rev
            with tarfile.open(fileobj=data, mode='w:gz', pax_headers={'comment': rev}) as tar:
                member = tarfile.TarInfo(root + '/source.txt')
                member.size = len(rev)
                tar.addfile(member, io.BytesIO(rev.encode()))
            body = data.getvalue()
            sha = hashlib.sha256(body).hexdigest()
            worker.ARCHIVES[rev] = sha
            responses[origin + '/source-469/' + sha] = Reply(200, [body])

        def private_only(url, **kw):
            self.assertFalse(kw['allow_redirects'])
            self.assertEqual(kw['headers']['Authorization'], 'Bearer fixture')
            return responses.pop(url)

        with patch.object(worker, 'REMOTE', origin), patch.object(worker, 'HEADERS', {'Authorization':'Bearer fixture'}), \
                patch.object(http, 'get', side_effect=private_only), \
                patch.object(worker, 'run', side_effect=AssertionError('unexpected Git')), \
                patch.object(worker, 'clone', side_effect=AssertionError('unexpected clone')):
            worker.prepare_tools(job, tools_verified=True)
            for name in sources[1:]:
                worker.install_469_source(name)
        self.assertFalse(responses)
        for name in sources:
            self.assertEqual((worker.WORK / name / 'source.txt').read_text(), worker.REPOS[name][1])

    def test_mdmz469_corrupt_transfer_uses_verified_zip_without_private_headers(self):
        body = self.make_zip()
        with patch.object(http, 'get', side_effect=[Reply(200, [b'wrong']), Reply(502, []),
                                                   Reply(200, [body])]) as get:
            worker.install_469_source('ComfyUI')
        private, tar, zipped = get.call_args_list
        self.assertIn('/source-469/', private.args[0])
        self.assertIn('headers', private.kwargs)
        for request in (tar, zipped):
            self.assertNotIn('headers', request.kwargs)
            self.assertFalse(request.kwargs['allow_redirects'])
        self.assertEqual((self.path / 'main.py').read_bytes(), b'verified')

    def test_mdmz469_revocation_and_all_sources_down(self):
        for code in (401,403,410):
            with patch.object(http, 'get', return_value=Reply(code, [])) as get:
                with self.assertRaisesRegex(worker.InstallError, 'HTTP '+str(code)):
                    worker.install_469_source('ComfyUI')
                self.assertEqual(get.call_count, 1)
        with patch.object(http, 'get', side_effect=[Reply(503, []), TimeoutError('SECRET'), TimeoutError('SECRET')]):
            with self.assertRaises(worker.InstallError) as error:
                worker.install_469_source('ComfyUI')
        self.assertRegex(str(error.exception), 'ComfyUI.*Vanta.*503.*tar.gz.*habis waktu.*zip.*habis waktu')
        self.assertNotIn('SECRET', str(error.exception))
        self.assertFalse(list(self.path.iterdir()))

    def test_v1_does_not_request_469_archives(self):
        job = {'spec': {'revision': 'mdmz-h3-v1.2+vast-rife60.1','eProfile':'mdmz-v1','h3Segments':1}}
        with patch.object(worker, 'clone') as clone, patch.object(worker, 'install_469_source') as pack:
            worker.prepare_tools(job, tools_verified=True)
        clone.assert_called_once_with('ComfyUI', zip_backup=True)
        pack.assert_not_called()

    def test_untrusted_zip_members_and_revisions_never_installed(self):
        for body, reason in [(self.make_zip('../escape'), 'jalur'), (self.make_zip('.git/config'), 'jalur'),
                             (self.make_zip(mode=0o120777), 'jenis'), (self.make_zip(revision='x'), 'revisi')]:
            worker.SOURCE_ZIP[self.rev] = hashlib.sha256(body).hexdigest()
            with self.subTest(reason), patch.object(http, 'get', side_effect=[Reply(502, []), Reply(200, [body])]):
                with self.assertRaisesRegex(worker.SourceError, 'HTTP 502.*' + reason):
                    worker.recover_comfy(self.path)
            self.assertEqual(list(self.path.iterdir()), [])
            self.assertFalse((worker.WORK / 'escape').exists())

    def test_two_bad_archives_have_separate_safe_reasons(self):
        worker.ARCHIVES[self.rev] = hashlib.sha256(b'bad tar').hexdigest()
        self.github([Reply(200, [b'bad tar']), Reply(200, [b'PRIVATE_ARCHIVE'])])
        with self.assertRaises(worker.InstallError) as error:
            worker.clone('ComfyUI', zip_backup=True)
        detail = str(error.exception)
        self.assertRegex(detail, 'Git .*128, unduhan terputus.*tar.gz format arsip.*zip SHA-256 tidak cocok')
        self.assertNotIn('PRIVATE', detail)
        self.assertLess(len(detail), 320)
        self.assertEqual(list(self.path.iterdir()), [])

    def test_bad_http_empty_size_digest_and_transport_are_distinct(self):
        cases = [(Reply(302, []), 'HTTP 302'), (Reply(200, []), 'kosong'),
                 (Reply(200, [b'abcd']), 'ukuran'), (Reply(200, [b'x']), 'SHA-256'),
                 (ConnectionError('PRIVATE'), 'koneksi gagal')]
        for response, reason in cases:
            with self.subTest(reason), patch.object(worker, 'SOURCE_LIMIT', 3), \
                    patch.object(http, 'get', side_effect=[response, Reply(403, [])]):
                with self.assertRaisesRegex(worker.SourceError, reason+'.*zip HTTP 403'):
                    worker.recover_comfy(self.path)
                self.assertEqual(list(self.path.iterdir()), [])

    def test_hung_primary_cannot_overwrite_winner_or_hold_up_recovery(self):
        waiting, release, finished = threading.Event(), threading.Event(), threading.Event()
        body = self.make_zip()

        def fetch(url, **kw):
            if '/tar.gz/' in url:
                waiting.set()
                release.wait(3)
                finished.set()
                return Reply(200, [b'late'])
            self.assertTrue(waiting.wait(2))
            return Reply(200, [body])
        with patch.object(worker, 'SOURCE_HEDGE', 0.02), patch.object(http, 'get', side_effect=fetch):
            try:
                worker.recover_comfy(self.path)
                self.assertFalse(finished.is_set())
            finally:
                release.set()
                self.assertTrue(finished.wait(2))
        self.assertEqual((self.path / 'main.py').read_bytes(), b'verified')

    def test_stalled_readers_share_one_deadline(self):
        release = threading.Event()
        started = threading.Barrier(2)
        done = [threading.Event(), threading.Event()]

        def slow(url, **kw):
            started.wait(2)
            release.wait(3)
            done[int('/zip/' in url)].set()
            return Reply(200, [b'late'])
        with patch.object(worker, 'SOURCE_SECONDS', 0.35), patch.object(worker, 'SOURCE_HEDGE', 0), \
                patch.object(http, 'get', side_effect=slow):
            try:
                with self.assertRaisesRegex(worker.SourceError, 'tar.gz batas waktu.*zip batas waktu'):
                    worker.recover_comfy(self.path)
                self.assertFalse(any(x.is_set() for x in done))
            finally:
                release.set()
                self.assertTrue(all(x.wait(2) for x in done))
        self.assertEqual(list(self.path.iterdir()), [])

    def test_critical_source_failure_interrupts_packages_and_inflight_model(self):
        for stage in ('ComfyUI', 'node'):
            with self.subTest(stage):
                sent, pending, model = threading.Event(), threading.Event(), threading.Event()
                order = []

                def wheels(lock):
                    pending.set()
                    sent.wait(3)
                    order.append('wheels ended')

                def fail(*args):
                    self.assertTrue(pending.wait(2))
                    self.assertTrue(model.wait(2))
                    raise worker.InstallError('Gagal memasang ' + stage)

                def stream():
                    model.set()
                    sent.wait(3)
                    yield b'model bytes'
                    order.append('kept downloading')

                def report(name, *args):
                    if name == 'failed':
                        order.append(name)
                        sent.set()
                        return True

                def checkout(name):
                    if name == 'slow':
                        sent.wait(3)
                        order.append('other node ended')
                    else:
                        fail()

                with patch.object(worker, 'event', side_effect=report) as events, \
                        patch.object(worker, 'prepared_wheels', wheels), patch.object(worker, 'clone', checkout), \
                        patch.object(worker, 'node_repos', return_value=['slow', 'fault']), \
                        patch.object(worker, 'prepare_tools', fail if stage == 'ComfyUI' else Mock()), \
                        patch.object(worker, 'prepare_inputs'), patch.object(worker, 'install_packages') as pip, \
                        patch.object(http, 'get', side_effect=lambda *a, **k: Reply(200, stream())):
                    job = {'models': [dict(url='fixture', path='w'+str(i), sha256='x') for i in range(6)]}
                    with self.assertRaisesRegex(worker.InstallError, 'Gagal memasang '+stage) as caught:
                        worker.setup(job)
                    self.assertTrue(caught.exception.reported)
                    self.assertEqual(order[0], 'failed')
                    self.assertNotIn('kept downloading', order)
                    self.assertEqual([c.args[0] for c in events.call_args_list], ['setup', 'failed'])
                    self.assertFalse(worker._setup_cancel.is_set())
                    pip.assert_not_called()
                    self.assertFalse((self.path / 'models' / 'w0').exists())


class RenderProcessTest(unittest.TestCase):
    def test_pika_loads_pinned_relay_memory_only_in_its_own_worker(self):
        spec = {'directE': True, 'revision': 'akatz-v1.5-pika-fl2va.1+vast-rife60.1', 'eProfile': 'e-fl2va-1'}
        m = {'spec': spec, 'memoryProfile': 'disk', 'graph': {'1': {'class_type': 'UNETLoader'}}}
        self.assertTrue(worker.fl2va(m))
        self.assertFalse(worker.is_relay(m))
        self.assertFalse(worker.original_e(m))
        self.assertFalse(worker.visual_e(m))
        self.assertEqual({Path(x).name for x in worker.node_repos(m)}, {'h3-relay', 'ComfyUI-VFI'})
        self.assertIn('h3-relay', worker.memory_flags(m))
        self.assertEqual(worker.render_env(m)['VANTA_FL2VA'], '1')
        self.assertNotIn('VANTA_PHOTO_CROP', worker.render_env(m))
        with patch.dict(os.environ, {'VANTA_FL2VA': '1'}):
            self.assertNotIn('VANTA_FL2VA', worker.render_env({'spec': {'directE': True, 'originalE': True}}))
        self.assertIs(worker.hybrid_graph(m, {}), m['graph'])
        self.assertIs(worker.visual_graph(m, m['graph'], {}), m['graph'])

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

    def test_direct_e_market_uses_existing_profiles_without_host_ram_or_core_counts(self):
        for compact, reserve in [(True, '2'), (False, '1')]:
            with self.subTest(compact=compact):
                manifest = {'spec': {'directE': True, 'classMarket': True, 'native1080': True},
                            'memoryProfile': 'disk', 'compact16': compact, 'gpuCount': 1,
                            'hostRamGiB': None, 'cpuCores': None}
                flags = worker.memory_flags(manifest)
                self.assertEqual(flags[flags.index('--reserve-vram') + 1], reserve)
                self.assertIn('vanta_compact', flags)
                self.assertIn('H3-Motion-Context', flags)
                self.assertIn('ComfyUI-VFI', flags)
                env = worker.render_env(manifest)
                self.assertNotIn('VANTA_RIFE_GPU', env)
                self.assertGreaterEqual(int(env['VANTA_FFMPEG_THREADS']), 1)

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
        self.assertEqual([c.args[0] for c in worker.start_stage.call_args_list], ['packages', 'python', 'cuda', 'models'])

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
