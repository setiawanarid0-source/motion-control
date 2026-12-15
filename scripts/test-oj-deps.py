"""Offline regression checks for the OpenJutsu dependency path. No package installer is run."""
import hashlib
from pathlib import Path
import subprocess
import sys
import tempfile
import unittest
from unittest.mock import MagicMock, Mock, patch

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
http = Mock(RequestException=ConnectionError)
with patch.dict(sys.modules, requests=http):
    from vast import worker


class Dependencies(unittest.TestCase):
    def setUp(self):
        temp = tempfile.TemporaryDirectory()
        self.addCleanup(temp.cleanup)
        self.work = Path(temp.name)
        for obj, name, value in (
            (worker, 'WORK', self.work), (worker, '_oj', Mock()), (worker, 'run', Mock()),
            (worker.shutil, 'which', Mock(return_value='/bin/ok')),
            (worker.importlib.util, 'find_spec', Mock(return_value=True)),
        ):
            p = patch.object(obj, name, value)
            p.start()
            self.addCleanup(p.stop)

    def test_ready_machine_skips_apt_and_pillow_and_rechecks(self):
        with patch.object(Path, 'is_file', return_value=True), patch.object(worker, 'clone'), \
             patch.object(worker, 'install_oj'):
            worker.ensure_tools(oj=True)
            with patch.object(worker, 'ensure_tools') as check:
                worker.prepare_tools({'spec': {'revision': worker.OJ_CURRENT}}, tools_ready=True)
                check.assert_not_called()
        worker.run.assert_not_called()

    def test_missing_only_compilers_or_gl_does_not_block_input_checks(self):
        worker.shutil.which.side_effect = lambda tool: tool not in {'gcc', 'g++'}
        with patch.object(Path, 'is_file', return_value=True), patch('ctypes.CDLL', side_effect=OSError), \
             patch.object(Path, 'glob', return_value=['packages']):
            worker.ensure_tools(oj=True)
            worker.run.assert_not_called()
            self.assertEqual(worker.install_packages({}, ['wheel.whl']), 'prepared')
        commands = [c.args[0] for c in worker.run.call_args_list]
        self.assertEqual(commands[0][-3:], ['gcc', 'g++', 'libgl1'])
        self.assertIn('--no-index', commands[1])
        self.assertTrue(all(c.kwargs['timeout'] > 0 for c in worker.run.call_args_list))

    def test_cached_index_installs_only_missing_tools_no_update(self):
        worker.shutil.which.side_effect = lambda tool: tool != 'ffprobe'
        with patch.object(Path, 'is_file', return_value=True), patch('ctypes.CDLL'), \
             patch.object(Path, 'glob', return_value=['index']):
            worker.ensure_tools(oj=True)
        worker.run.assert_called_once()
        args = worker.run.call_args.args[0]
        self.assertEqual(args[args.index('--no-install-recommends')+1:], ['ffmpeg'])

    def test_stale_index_refreshes_once_and_preserves_errors(self):
        failure = subprocess.CalledProcessError(100, 'apt-get')
        worker.run.side_effect = [failure, None, failure]
        with patch.object(Path, 'glob', return_value=['stale']), self.assertRaises(subprocess.CalledProcessError):
            worker._oj_apt(['git'])
        calls = worker.run.call_args_list
        self.assertEqual([c.args[0][-1] for c in calls], ['git', 'update', 'git'])
        self.assertTrue(all(c.kwargs['timeout'] > 0 for c in calls))

    def test_cold_tools_install_once_and_timeout_does_not_loop(self):
        worker.shutil.which.return_value = None
        with patch.object(Path, 'is_file', return_value=False), patch('ctypes.CDLL', side_effect=OSError), \
             patch.object(Path, 'glob', return_value=[]):
            worker.ensure_tools(oj=True)
        update, install = worker.run.call_args_list
        self.assertEqual(update.args[0][-1], 'update')
        self.assertEqual(set(install.args[0][-6:]), {'ffmpeg', 'git', 'ca-certificates', 'libgl1', 'gcc', 'g++'})
        worker.run.reset_mock()
        worker.run.side_effect = subprocess.TimeoutExpired('apt-get', 300)
        with patch.object(Path, 'glob', return_value=['index']), self.assertRaises(subprocess.TimeoutExpired):
            worker._oj_apt(['git'])
        worker.run.assert_called_once()

    def test_transient_wheel_error_keeps_verified_fast_path(self):
        body = b'verified wheel'
        url = 'https://files.pythonhosted.org/packages/a1/b2/test-1.0-py3-none-any.whl'
        lock = {'python': list(sys.version_info[:2]), 'repos': {k: list(v) for k,v in worker.REPOS.items()},
                'base': dict.fromkeys(('torch', 'torchvision', 'torchaudio'), '2.9.1'),
                'wheels': [[url, hashlib.sha256(body).hexdigest()]]}
        good = MagicMock()
        good.__enter__.return_value.status_code = 200
        good.__enter__.return_value.iter_content.return_value = [body]
        with patch.object(worker.importlib.metadata, 'version', return_value='2.9.1'), \
             patch.object(http, 'get', side_effect=[ConnectionError(), good]) as request:
            paths = worker.prepared_wheels(lock)
            self.assertEqual(paths[0].read_bytes(), body)
            self.assertEqual(worker.prepared_wheels(lock), paths)
            self.assertEqual(request.call_count, 2)
            self.assertFalse(request.call_args.kwargs['allow_redirects'])


if __name__ == '__main__':
    unittest.main()
