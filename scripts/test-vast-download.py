"""Exercise the production downloader without network or third-party dependencies."""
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
        ready = threading.Event()
        manifest = {'models': [{'path': 'model.bin', 'url': self.url, 'sha256': self.digest}],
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
                return
            self.assertTrue(track)
            if dest.name == 'rife.zip':
                with zipfile.ZipFile(dest, 'w') as z:
                    z.writestr('src/flownet.pkl', b'weights')
                return False
            ready.set()
            return True

        self.enter_patch(patch.object(worker, 'prepare_tools', install))
        self.enter_patch(patch.object(worker, 'download', download))
        worker.setup(manifest)
        self.assertEqual(worker.stats(), {'bytes': 0, 'done': 2, 'total': 2, 'cached': 1})
        self.assertEqual((worker.COMFY / 'models/rife/flownet.pkl').read_bytes(), b'weights')
        self.assertEqual([c.args[0] for c in worker.start_stage.call_args_list], ['packages', 'cuda', 'models'])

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
