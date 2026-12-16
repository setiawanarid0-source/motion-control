"""Offline tests for OpenJutsu model transfers. Only the HTTP transport is mocked."""
import hashlib
import json
import os
import sys
import tempfile
import threading
import unittest
from concurrent.futures import ThreadPoolExecutor
from pathlib import Path
from unittest.mock import Mock, patch

ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT))
http = Mock(RequestException=ConnectionError)
sys.modules['requests'] = http
from vast import worker


def reply(code, *chunks, span=''):
    response = Mock(status_code=code, headers={'Content-Range': span})
    response.__enter__ = Mock(return_value=response)
    response.__exit__ = Mock(return_value=False)

    def stream(_):
        for chunk in chunks:
            if isinstance(chunk, Exception):
                raise chunk
            yield chunk

    response.iter_content.side_effect = stream
    return response


class Weights(unittest.TestCase):
    models = json.loads((ROOT / 'vast/openjutsu/models.json').read_text())
    data = b'abcdefghijklmnopqrstuvwxyz'
    sha = hashlib.sha256(data).hexdigest()
    url = next(m['url'] for m in models if m['path'].startswith('diffusion_models/'))

    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        home = Path(tmp.name)
        self.dest = home / 'models/diffusion_models/test.safetensors'
        for p in [patch.dict(os.environ, {'HF_HUB_CACHE': str(home / 'hub')}),
                  patch.multiple(worker, COMFY=home, _oj=Mock(down_mbps=1000, model_start=None), _resources=(1, 8),
                                 PROBE=2, MIN_PARALLEL=6, _stats={'bytes': 0}),
                  patch.object(worker.time, 'sleep'), patch.object(http, 'get', side_effect=self.fetch)]:
            p.start()
            self.addCleanup(p.stop)

    def fetch(self, url, headers, **kwargs):
        self.assertNotIn('Authorization', headers)
        if 'Range' not in headers:
            return reply(200, self.data)
        a, b = headers['Range'][6:].split('-')
        left, right = int(a), int(b) if b else len(self.data)-1
        return reply(206, self.data[left:right+1], span=f'bytes {left}-{right}/{len(self.data)}')

    def run_weight(self):
        worker.download(self.url, self.dest, self.sha, track=True)
        self.assertEqual(self.dest.read_bytes(), self.data)
        self.assertFalse(self.dest.with_name(self.dest.name+'.partial').exists())

    def test_manifest_is_cacheable_only_with_trusted_sha_and_origin(self):
        for m in self.models:
            dest = worker.COMFY / 'models' / m['path']
            candidates = list(worker.cached_files(m['url'], m['sha256'], dest))
            self.assertTrue(any(c.name == m['sha256'] for c in candidates))
            self.assertIn(Path('/workspace/ComfyUI/models') / m['path'], candidates)
            self.assertTrue(all('main' not in c.parts for c in candidates))
        for url in (self.url+'?secret=1', self.url.replace('https:', 'http:'),
                    self.url.replace('/main/', '/../'), self.url.replace('/main/', '/main/../../'),
                    self.url.replace('huggingface.co', 'huggingface.co.test')):
            self.assertIsNone(worker.cached_weight(url, self.sha))
        for bad in (None, 'bad', 'z'*64):
            self.assertIsNone(worker.cached_weight(self.url, bad))
        with patch.object(worker, '_oj', None):
            self.assertIsNone(worker.cached_weight(self.url, self.sha))

    def test_content_addressed_cache_requires_actual_checksum(self):
        blob = next(worker.cached_files(self.url, self.sha))
        blob.parent.mkdir(parents=True)
        blob.write_bytes(self.data)
        self.run_weight()
        http.get.assert_not_called()
        self.dest.unlink()
        blob.write_bytes(b'incorrect')
        self.run_weight()
        self.assertTrue(http.get.called)

    def test_streams_scale_with_body_rate_and_cpu_quota(self):
        with patch.object(worker, 'PROBE', 4 * 1024**2):
            self.assertEqual([worker._range_streams(t) for t in (.05, .2, .5)], [2, 3, 4])
            with patch.object(worker, '_resources', (1, 1.5)):
                self.assertEqual(worker._range_streams(.5), 2)
            worker._oj.down_mbps = None
            self.assertEqual(worker._range_streams(.5), 2)

    def test_four_streams_hash_completed_ranges_while_last_is_still_downloading(self):
        barrier = threading.Barrier(4, timeout=5)
        hashed = threading.Event()
        checksum = hashlib.sha256()
        wrapper = Mock(wraps=checksum)

        def update(data):
            checksum.update(data)
            hashed.set()

        def fetch(url, headers, **kwargs):
            if headers['Range'] in ('bytes=2-4', 'bytes=5-7', 'bytes=8-10', 'bytes=11-13'):
                barrier.wait()
            if headers['Range'] == 'bytes=23-25':
                self.assertTrue(hashed.wait(5))
            return self.fetch(url, headers, **kwargs)

        wrapper.update.side_effect = update
        http.get.side_effect = fetch
        with patch.object(worker, 'RANGE_TARGET', 3), patch.object(worker, '_range_streams', return_value=4), \
                patch.object(worker.hashlib, 'sha256', return_value=wrapper):
            self.run_weight()
        self.assertEqual(worker.stats(), {'bytes': len(self.data), 'parallel': 1})
        self.assertEqual(http.get.call_count, 9)

    def test_third_transfer_does_not_wait_for_two_parallel_files(self):
        ready, release = threading.Barrier(3, timeout=5), threading.Event()

        def fetch(url, headers, **kwargs):
            if headers.get('Range') == 'bytes=0-1':
                ready.wait()
                self.assertTrue(release.wait(5))
            return self.fetch(url, headers, **kwargs)

        http.get.side_effect = fetch
        with ThreadPoolExecutor(max_workers=2) as pool:
            tasks = [pool.submit(worker.download, self.url, self.dest.with_name(name), self.sha, track=True)
                     for name in ('one', 'two')]
            try:
                ready.wait()
                self.run_weight()
                self.assertNotIn('Range', http.get.call_args.kwargs['headers'])
            finally:
                release.set()
            for task in tasks:
                task.result()
        self.assertEqual(worker.stats(), {'bytes': 3*len(self.data), 'parallel': 2})

    def test_broken_probe_resumes_only_the_contiguous_prefix(self):
        http.get.side_effect = [reply(206, b'a', ConnectionError(), span='bytes 0-1/26'),
                                reply(206, self.data[1:], span='bytes 1-25/26')]
        self.run_weight()
        self.assertEqual(http.get.call_args.kwargs['headers']['Range'], 'bytes=1-')
        self.assertEqual(worker.stats(), {'bytes': len(self.data)})

    def test_temporary_server_error_retries_only_the_failed_range(self):
        for span in ('bytes=0-1', 'bytes=2-13', 'bytes=14-25'):
            with self.subTest(span=span):
                self.dest.unlink(missing_ok=True)
                calls = []

                def fetch(url, headers, **kwargs):
                    current = headers.get('Range')
                    calls.append(current)
                    if current == span and calls.count(span) == 1:
                        return reply(503)
                    return self.fetch(url, headers, **kwargs)

                http.get.side_effect = fetch
                with patch.object(worker, '_range_streams', return_value=2), patch.object(worker, '_stats', {}):
                    self.run_weight()
                    self.assertCountEqual(calls, ['bytes=0-1', 'bytes=2-13', 'bytes=14-25', span])
                    self.assertEqual(worker.stats(), {'bytes': len(self.data), 'parallel': 1})

    def test_repeated_range_error_falls_back_to_verified_prefix(self):
        calls = []

        def fetch(url, headers, **kwargs):
            span = headers.get('Range')
            calls.append(span)
            if span == 'bytes=14-25':
                response = reply(503)
                response.headers['Retry-After'] = '2'
                return response
            return self.fetch(url, headers, **kwargs)

        http.get.side_effect = fetch
        with patch.object(worker, '_range_streams', return_value=2):
            self.run_weight()
        self.assertEqual(calls.count('bytes=14-25'), 2)
        worker.time.sleep.assert_called_once_with(2)
        # Either only the probe or also the first writer has finished.
        self.assertIn(calls[-1], ('bytes=2-', 'bytes=14-'))
        self.assertNotIn('parallel', worker.stats())

    def test_range_mismatch_discards_sparse_tail_then_resumes(self):
        def fetch(url, headers, **kwargs):
            if headers.get('Range') == 'bytes=2-13':
                return reply(206, self.data[3:15], span='bytes 3-14/26')
            return self.fetch(url, headers, **kwargs)

        http.get.side_effect = fetch
        with patch.object(worker, '_range_streams', return_value=2):
            self.run_weight()
        self.assertEqual(http.get.call_args.kwargs['headers']['Range'], 'bytes=2-')
        self.assertNotIn('parallel', worker.stats())

    def test_corrupt_ranges_and_fallback_never_published(self):
        self.data = b'X'*26
        with self.assertRaisesRegex(ValueError, 'Checksum'):
            worker.download(self.url, self.dest, self.sha, track=True)
        self.assertFalse(self.dest.exists())
        self.assertNotIn('parallel', worker.stats())


if __name__ == '__main__':
    unittest.main()
