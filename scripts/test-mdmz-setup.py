"""MDMZ pre-render checks. Real child process, no provider, GPU, apt or network."""
import errno
import json
import os
from pathlib import Path
import subprocess
import sys
import tempfile
import unittest
from unittest.mock import Mock, patch
import zipfile

ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT))
with patch.dict(sys.modules, requests=Mock(RequestException=ConnectionError)):
    from vast import worker


def manifest():
    return {'spec': {'revision':'mdmz-h3-v1.2+vast-rife60.1', 'eProfile':'mdmz-v1', 'h3Segments':1},
            'models':[{'path':'file.bin', 'url':'fixture', 'sha256':'x'}]}


class SetupTest(unittest.TestCase):
    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.root = Path(tmp.name)
        self.mock('WORK', self.root)
        self.mock('COMFY', self.root/'ComfyUI')
        self.mock('_stats', {})
        self.send = self.mock('event', Mock(return_value=True))
        self.stage = self.mock('start_stage', Mock())

    def mock(self, name, value):
        p = patch.object(worker, name, value)
        self.addCleanup(p.stop)
        return p.start()

    def child(self, case):
        # Execute the shipped copy. Stub HTTP in this isolated interpreter,
        # and give it a PATH containing only our synthetic apt executable.
        (self.root/'requests.py').write_text("""
import json,os,signal
class RequestException(Exception): pass
class Reply:
    status_code = 204
    def raise_for_status(self): pass
def post(url, **kw):
    with open(os.environ['EVENTS'], 'a') as out:
        print(json.dumps([url, kw.get('json')]),file=out)
    if url.endswith('/apt-install'):
        if os.environ['CASE']=='kill':
            os.kill(os.getpid(),signal.SIGKILL)
        if os.environ['CASE']=='empty':
            os._exit(0)
        if os.environ['CASE']=='exit':
            os._exit(23)
    return Reply()
""")
        apt = self.root/'apt-get'
        apt.write_text('#!'+sys.executable+'\n'+"""
import sys
if '--no-download' in sys.argv:
    print('PRIVATE no space left on device', file=sys.stderr)
    sys.exit(100)
""")
        apt.chmod(0o700)
        with patch.dict(os.environ, PATH=str(self.root), PYTHONPATH=str(self.root),
                        VANTA_JOB_URL='https://fixture.invalid', VANTA_JOB_TOKEN='PRIVATE',
                        EVENTS=str(self.root/'events'),CASE=case,PYTHONDONTWRITEBYTECODE='1'):
            with self.assertRaises(worker.InstallError) as error:
                worker.supervise_mdmz(manifest())
        self.assertFalse(worker._mdmz_child_active.is_set())
        entries = [json.loads(line) for line in (self.root/'events').read_text().splitlines()]
        self.assertEqual([url.split('/')[-1] for url,_ in entries if '/startup/' in url],
                         ['packages','apt-index','apt-download','apt-install'])
        self.assertNotIn('PRIVATE',str(entries))
        return error.exception,entries

    def test_signal_does_not_imply_oom(self):
        self.mock('oom_snapshot', Mock(return_value=('events',4)))
        exc,_ = self.child('kill')
        self.assertEqual(exc.fault, {'kind':'process','signal':9})
        self.send.assert_called_once_with('failed',str(exc),progress={'setupFault':exc.fault})

    def test_oom_requires_counter_increase(self):
        self.mock('oom_snapshot', Mock(side_effect=[('events',4),('events',5)]))
        exc,_ = self.child('kill')
        self.assertEqual(exc.fault['oomDelta'],1)

    def test_unexpected_exit(self):
        self.mock('oom_snapshot', Mock(return_value=None))
        exc,_ = self.child('exit')
        self.assertEqual(exc.fault, {'kind':'process','exitCode':23})

    def test_exit_zero_without_receipt_is_not_ready(self):
        exc,_ = self.child('empty')
        self.assertEqual(exc.fault['problem'],'protocol')

    def test_installer_error_is_specific_and_reported_once(self):
        exc,events = self.child('disk')
        self.send.assert_not_called()
        self.assertTrue(exc.reported)
        self.assertEqual(exc.fault,{'kind':'tools','exitCode':100,'problem':'disk'})
        self.assertEqual(events[-1][1]['progress']['setupFault'],exc.fault)
        self.assertIn('disk penuh',str(exc))

    def test_tools_fail_before_any_large_transfer(self):
        self.mock('mdmz_tools',Mock(side_effect=OSError(errno.EROFS,'PRIVATE')))
        downloads = self.mock('download',Mock())
        wheels = self.mock('prepared_wheels',Mock())
        with self.assertRaises(worker.InstallError) as error:
            worker.setup(manifest())
        downloads.assert_not_called()
        wheels.assert_not_called()
        self.assertEqual(error.exception.fault,{'kind':'tools','problem':'readonly'})
        self.assertNotIn('PRIVATE',str(error.exception))

    def test_verified_tools_once_then_normal_parallel_setup(self):
        tools = self.mock('install_system_tools',Mock())
        actions = []
        def fetch(url,dest,digest,track=False):
            self.assertTrue(track)
            self.assertEqual(actions,['ready'])
            if dest.name=='rife.zip':
                with zipfile.ZipFile(dest,'w') as z:
                    z.writestr('src/flownet.pkl',b'ok')
        self.mock('download',fetch)
        self.mock('prepare_inputs',Mock())
        self.mock('clone',Mock())
        self.mock('run',Mock())
        self.mock('prepare_tools',Mock())
        self.mock('install_packages',Mock(return_value='prepared'))
        tools.side_effect=lambda recover: actions.append('ready')
        with patch.object(worker.shutil,'which',return_value=None):
            worker.setup(manifest())
        tools.assert_called_once_with(True)
        self.assertEqual(worker.stats()['done'],2)
        self.assertEqual(worker.stats()['runtimeKind'],'prepared')

    def test_tools_present_are_checked_and_no_apt_is_spawned(self):
        verify=self.mock('install_command',Mock())
        apt=self.mock('apt_command',Mock())
        with patch.object(worker.shutil,'which',return_value='/bin/tool'):
            worker.mdmz_tools()
        self.assertEqual([c.args[1][0] for c in verify.call_args_list],list(worker.SYSTEM_TOOLS))
        apt.assert_not_called()

    def test_child_and_parent_exchange_real_completion_receipt(self):
        # Exercise the child entrypoint, file descriptors and full completion
        # check, replacing only commands, HTTP and external artifacts.
        stub = self.root/'local.py'
        stub.write_text("""
import os,sys,zipfile
from pathlib import Path
from unittest.mock import Mock
sys.path.insert(0,os.environ['SOURCE'])
sys.modules['requests']=Mock(RequestException=ConnectionError)
from vast import worker
worker.WORK=Path(__file__).parent
worker.COMFY=worker.WORK/'ComfyUI'
worker.event=worker.start_stage=worker.run=worker.clone=worker.prepare_inputs=Mock()
worker.install_packages=Mock(return_value='prepared')
worker.shutil.which=Mock(return_value='/bin/tool')
def fetch(url,dest,*a,**kw):
    if dest.name=='rife.zip':
        with zipfile.ZipFile(dest,'w') as z:
            z.writestr('src/flownet.pkl',b'ok')
    return True
worker.download=fetch
assert sys.argv[1]=='--mdmz-setup'
with os.fdopen(int(sys.argv[2]),'w') as reply:
    worker.mdmz_setup_child(reply)
""")
        self.mock('__file__', str(stub))
        with patch.dict(os.environ,SOURCE=str(ROOT),PYTHONDONTWRITEBYTECODE='1'):
            worker.supervise_mdmz(manifest())
        self.assertEqual(worker.stats()['done'],2)
        self.assertEqual(worker.stats()['cached'],2)
        self.assertEqual(worker.stats()['runtimeKind'],'prepared')
        self.assertEqual((self.root/'ComfyUI/models/rife/flownet.pkl').read_bytes(),b'ok')

    def test_model_failure_has_index_not_url(self):
        self.mock('mdmz_tools',Mock())
        self.mock('prepare_inputs',Mock())
        self.mock('prepare_tools',Mock())
        self.mock('clone',Mock())
        self.mock('run',Mock())
        self.mock('install_packages',Mock(return_value='prepared'))
        def fetch(url,dest,digest,track=False):
            if dest.name=='rife.zip':
                with zipfile.ZipFile(dest,'w') as z:
                    z.writestr('src/flownet.pkl',b'ok')
            else:
                raise ValueError('Checksum PRIVATE')
        self.mock('download',fetch)
        with self.assertRaises(worker.InstallError) as error:
            worker.setup(manifest())
        self.assertEqual(error.exception.fault,{'kind':'model','model':1,'problem':'checksum'})
        self.assertNotIn('PRIVATE',str(self.send.call_args))

    def test_parent_accepts_complete_receipt_only_once(self):
        job=manifest()
        def completed(args, *, input, pass_fds):
            self.assertTrue(worker._mdmz_child_active.is_set())
            self.assertEqual(json.loads(input),job)
            self.assertNotIn('fixture',' '.join(args))
            os.write(pass_fds[0],b'{"ready":true,"stats":{"installMs":10,"modelMs":11,"done":2,"total":2}}')
            return subprocess.CompletedProcess(args,0)
        with patch.object(worker.subprocess,'run',side_effect=completed) as run:
            worker.supervise_mdmz(job)
        run.assert_called_once()
        self.assertFalse(worker._mdmz_child_active.is_set())
        self.assertEqual(worker.stats()['done'],2)

    def test_failed_setup_never_enters_render_or_restarts_it(self):
        render=self.mock('render',Mock())
        launch=self.mock('supervise_mdmz',Mock(side_effect=worker.InstallError('failed')))
        original=self.mock('setup',Mock(side_effect=worker.InstallError('failed')))
        job=manifest()
        self.mock('fetch_manifest',Mock(return_value=job))
        for profile in ['mdmz-v1','e-single-1']:
            job['spec']['eProfile']=profile
            with self.assertRaises(worker.InstallError):
                worker.run_job()
        launch.assert_called_once()
        original.assert_called_once()
        render.assert_not_called()
        self.assertFalse((self.root/'render-started').exists())


if __name__=='__main__':
    unittest.main()
