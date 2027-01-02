"""Run one authorized Vanta video job. ComfyUI is only reachable on this machine's loopback."""
import concurrent.futures
import errno
import gzip
import hashlib
import importlib.metadata
import json
import os
from pathlib import Path
import platform
import re
import shutil
import signal
import stat
import subprocess
import sys
import tarfile
import tempfile
import threading
import time
import uuid
import zipfile
import zlib
from urllib.parse import urlsplit

import requests

WORK = Path('/workspace/vanta-e3')
COMFY = WORK / 'ComfyUI'
LOCAL = 'http://127.0.0.1:8188'
REMOTE = os.environ.get('VANTA_JOB_URL', '')
TOKEN = os.environ.get('VANTA_JOB_TOKEN', '')
REPOS = {
    'ComfyUI': ('Comfy-Org/ComfyUI', 'c21722a1c0b596629d055ac5f55490f42859ecdb'),
    'ComfyUI/custom_nodes/VideoHelperSuite': ('Kosinkadink/ComfyUI-VideoHelperSuite', '775ae691ecbab6a6d09a2c186f95d130cf8a10d3'),
    'ComfyUI/custom_nodes/H3-Motion-Context': ('NikoDemon80/ComfyUI-H3-Motion-Context', '96cc4d768499cec1228a932e88690c6b155ba4f7'),
    'ComfyUI/custom_nodes/h3-relay': ('akatz-ai/h3-relay', '160187b67370312146795c2e383a98ec0570a074'),
    'ComfyUI/custom_nodes/ComfyUI-VFI': ('GACLove/ComfyUI-VFI', '6176a430f12cd16003f4664c1e3c6af8e96cc3c6'),
}
RIFE_ARCHIVE = {
    'url': 'https://huggingface.co/hzwer/RIFE/resolve/0e8654b2387b0f4665d67ea88b8e121a3434248c/RIFEv4.26_0921.zip',
    'sha256': '1fa9b9cda3d9b8c3e301359e2595960902f97bf926c08598b0e9957a3f3f760e',
}
HEADERS = {'Authorization': 'Bearer ' + TOKEN}


def run(args, **kwargs):
    return subprocess.run([str(v) for v in args], check=True, **kwargs)


# Only idempotent traffic to the job endpoint may wait out a deployment.
# Never retry a render prompt, rental, invalid configuration or revoked token.
_TRANSIENT = (408, 425, 429, 500, 502, 503, 504)
_RECONNECT = (1, 2, 4, 8, 10, 10, 10, 10, 5)


def retry_callback(attempt, started):
    remaining = 60 - (time.monotonic() - started)
    if attempt >= len(_RECONNECT) or remaining <= 0:
        return False
    time.sleep(min(_RECONNECT[attempt], remaining))
    return True


def event(stage, detail='', strict=False, progress=None):
    payload = {'stage': stage, 'detail': detail[:380], 'progress': progress}
    if _trace is not None:
        if stage == 'transfer':
            _trace.phase = 'transfer'
        if sample := _snapshot(stage == 'failed'):
            payload['progress'] = {**(progress or {}), 'trace': sample}
    started = time.monotonic()
    for attempt in range(len(_RECONNECT) + 1):
        response = None
        try:
            response = requests.post(REMOTE + '/event', json=payload, headers=HEADERS,
                                     timeout=3 if progress else 18, allow_redirects=False)
            response.raise_for_status()
            return response.status_code in (200, 204)
        except requests.RequestException:
            # A missing progress sample must never pause inference. A terminal
            # event can be repeated safely because a closing lease ignores it.
            if (stage == 'failed' and (response is None or response.status_code in _TRANSIENT)
                    and retry_callback(attempt, started)):
                continue
            if strict:
                raise
            return


# One process owns a single job. Report only aggregate public model traffic.
_stats_lock = threading.Lock()
_stats = {}
# A worker process runs exactly one job. Only the setup coordinator sets
# this signal, after it has selected the original failure to report.
_setup_cancel = threading.Event()
# The MDMZ child owns the regular heartbeat only while it prepares the host.
_mdmz_child_active = threading.Event()


def check_setup():
    if _setup_cancel.is_set():
        raise concurrent.futures.CancelledError()


def stats():
    with _stats_lock:
        return dict(_stats)


def start_stage(code):
    check_setup()
    try:
        requests.post(REMOTE + '/startup/' + code, headers=HEADERS, timeout=(3, 5), allow_redirects=False)
    except requests.RequestException:
        pass


_resources = None
_cpu_sample = None


def cpu_limit(manifest):
    # Respect both the advertised share and the container's actual CPU quota.
    limits = [len(os.sched_getaffinity(0)) if hasattr(os, 'sched_getaffinity') else os.cpu_count() or 1]
    share = manifest.get('cpuCores')
    if isinstance(share, (int, float)) and share > 0:
        limits.append(share)
    for group in memory_dirs():
        try:
            quota, period = (group / 'cpu.max').read_text().split()
            if quota != 'max' and int(quota) > 0 and int(period) > 0:
                limits.append(int(quota)/int(period))
        except (ValueError, OSError):
            pass
    return min(limits)


def device_report():
    global _cpu_sample
    if _resources is None:
        return {}
    count, limit = _resources
    metrics = {'cpuLimit': limit}
    try:
        metrics['freeDiskMiB'] = shutil.disk_usage(WORK).free // 2**20
    except OSError:
        pass
    for group in memory_dirs():
        try:
            # Only the container's aggregate usage, never process lists or host IDs.
            current = int((group / 'memory.current').read_text())
            metrics['ramMiB'] = current // 2**20
            counters = dict(line.split() for line in (group / 'cpu.stat').read_text().splitlines())
            now, used = time.monotonic(), int(counters['usage_usec'])
            if _cpu_sample:
                t, prev = _cpu_sample
                if now > t and used >= prev:
                    metrics['cpuCores'] = round((used-prev)/(now-t)/1e6, 2)
            _cpu_sample = now, used
            break
        except (KeyError, OSError, ValueError):
            pass
    try:
        out = subprocess.run(['nvidia-smi', '--query-gpu=utilization.gpu,memory.used,memory.total',
                              '--format=csv,noheader,nounits'], capture_output=True, text=True,
                             check=True, timeout=1.5)
        cards = []
        for line in out.stdout.strip().splitlines():
            use, used, total = map(int, line.split(','))
            cards.append(dict(use=use,usedMiB=used,totalMiB=total))
        if len(cards) == count:
            metrics['gpus'] = cards
    except (OSError, ValueError, subprocess.SubprocessError):
        pass
    return metrics


_memory_stage = 'setup'
_memory_high = {}


def sample_memory(stop):
    # Device-wide samples, not allocator peaks. Keep each card separate.
    # Independent of heartbeat cadence so a slow HTTP request cannot stall it.
    while not stop.is_set():
        stage = _memory_stage
        try:
            result = subprocess.run(['nvidia-smi','--query-gpu=memory.used,memory.total',
                                     '--format=csv,noheader,nounits'], capture_output=True,
                                    text=True, timeout=1.5, check=True)
            readings = [tuple(map(int,row.split(','))) for row in result.stdout.strip().splitlines()]
            if stage == _memory_stage and len(readings) == _resources[0] and all(
                    0 <= used <= total for used,total in readings):
                with _stats_lock:
                    prev = _memory_high.get(stage, [0]*len(readings))
                    _memory_high[stage] = [max(old,new[0]) for old,new in zip(prev,readings)]
        except (OSError, ValueError, subprocess.SubprocessError):
            pass
        if stop.wait(3):
            return


def memory_samples():
    with _stats_lock:
        return dict(_memory_high)


def report_connection(stop):
    # Keep slow model downloads and long GPU kernels distinct from a dead worker.
    while not stop.is_set():
        if _mdmz_child_active.is_set():
            stop.wait(1)
            continue
        try:
            report = stats()
            if _memory_high:
                report["sampledMiB"] = memory_samples()
            try:
                if (usage := device_report()):
                    report['resources'] = usage
            except Exception:
                pass  # Telemetry must never interrupt the lease heartbeat.
            if sample := _snapshot():
                report['trace'] = sample
            r = requests.post(REMOTE + '/heartbeat', headers=HEADERS, json=report, timeout=(5, 8), allow_redirects=False)
            if r.status_code in (401, 403, 410):
                return
        except requests.RequestException:
            pass
        if stop.wait(20):
            return


def hash_file(path):
    digest = hashlib.sha256()
    with path.open('rb') as source:
        for chunk in iter(lambda: source.read(2**20), b''):
            check_setup()
            digest.update(chunk)
    return digest


def cached_weight(url):
    # Only immutable public HF revisions are eligible. Private references stay job-local.
    parsed = urlsplit(url)
    match = re.fullmatch(r'/([^/]+)/([^/]+)/resolve/([0-9a-f]{40})/(.+)', parsed.path)
    if parsed.hostname != 'huggingface.co' or not match:
        return None
    owner, repo, revision, name = match.groups()
    home = Path(os.environ.get('HF_HOME', Path.home() / '.cache/huggingface'))
    hub = Path(os.environ.get('HF_HUB_CACHE', home / 'hub'))
    return hub / ('models--' + owner + '--' + repo) / 'snapshots' / revision / name


def cached_files(url, digest):
    snapshot = cached_weight(url)
    if not snapshot or not re.fullmatch('[0-9a-f]{64}', digest):
        return
    repo = next((p for p in snapshot.parents if p.name.startswith('models--')), None)
    if not repo:
        return
    # A mounted cache may be outside HF_HOME. Never scan user directories.
    for hub in dict.fromkeys((repo.parent, Path('/workspace/.cache/huggingface/hub'),
                              Path.home() / '.cache/huggingface/hub')):
        yield hub / snapshot.relative_to(repo.parent)
        yield hub / repo.name / 'blobs' / digest
    relative = snapshot.relative_to(repo).parts[2:]
    if len(relative) == 2 and relative[0] in {'diffusion_models', 'text_encoders', 'vae', 'loras'}:
        yield Path('/workspace/ComfyUI/models').joinpath(*relative)


def record_transfer(size):
    with _stats_lock:
        _stats['bytes'] = _stats.get('bytes', 0) + size


# Limit ranges to two large public weights, with at most three streams per weight.
# No signed Vanta request, API key or source media enters this path.
PROBE = 4 * 1024**2
MIN_PARALLEL = 512 * 1024**2


def ranged_weight(url, partial, digest):
    """Leave only a contiguous prefix on failure for the resumable downloader."""
    def request(start, end):
        check_setup()
        return requests.get(url, headers={'Accept-Encoding': 'identity', 'Range': f'bytes={start}-{end}'},
                            stream=True, timeout=(8, 30))

    try:
        with request(0, PROBE-1) as r:
            match = re.fullmatch(rf'bytes 0-{PROBE-1}/([0-9]+)', r.headers.get('Content-Range', ''))
            if r.status_code != 206 or not match:
                return False
            size = int(match.group(1))
            if not max(MIN_PARALLEL, PROBE+4) <= size <= 64 * 1024**3:
                return False
            with partial.open('wb') as output:
                for data in r.iter_content(2**20):
                    check_setup()
                    if output.tell() + len(data) > PROBE:
                        raise ValueError('Invalid prefix')
                    output.write(data)
                    record_transfer(len(data))
                if output.tell() != PROBE:
                    raise ValueError('Incomplete prefix')
    except (OSError, ValueError, requests.RequestException):
        partial.unlink(missing_ok=True)
        return False

    cancel = threading.Event()
    bounds = [PROBE + (size - PROBE) * i // 3 for i in range(4)]
    progress = bounds[:-1]

    def part(i):
        end = bounds[i+1] - 1
        for attempt in range(2):
            if cancel.is_set():
                return
            start = progress[i]
            try:
                with request(start, end) as r:
                    if r.status_code != 206 or r.headers.get('Content-Range') != f'bytes {start}-{end}/{size}':
                        cancel.set()
                        return
                    with partial.open('r+b') as out:
                        out.seek(start)
                        for data in r.iter_content(2**20):
                            check_setup()
                            if cancel.is_set():
                                return
                            if out.tell() + len(data) > end+1:
                                raise ValueError('Range overflow')
                            out.write(data)
                            progress[i] = out.tell()
                            record_transfer(len(data))
                    if progress[i] == end+1:
                        return
            except (OSError, ValueError, requests.RequestException):
                if progress[i] == end+1:
                    progress[i] = start
            if attempt:
                cancel.set()

    with concurrent.futures.ThreadPoolExecutor(max_workers=3) as pool:
        list(pool.map(part, range(3)))
    for i, offset in enumerate(progress):
        if offset < bounds[i+1]:
            with partial.open('r+b') as out:
                out.truncate(offset)
            return False
    if partial.stat().st_size != size or hash_file(partial).hexdigest() != digest:
        partial.unlink(missing_ok=True)
        return False
    with _stats_lock:
        _stats['parallel'] = _stats.get('parallel', 0) + 1
    return True


def download(url, dest, digest=None, private=False, track=False):
    check_setup()
    dest.parent.mkdir(parents=True, exist_ok=True)
    if dest.is_file() and digest and hash_file(dest).hexdigest() == digest:
        return True
    if dest.is_symlink():
        dest.unlink()
    if digest and not private:
        for cached in cached_files(url, digest):
            try:
                if cached.is_file() and cached.resolve() != dest and hash_file(cached).hexdigest() == digest:
                    dest.unlink(missing_ok=True)
                    try:
                        os.link(cached.resolve(), dest)
                    except OSError:
                        dest.symlink_to(cached.resolve())
                    return True
            except OSError:
                continue
    partial = dest.with_name(dest.name + '.partial')
    if partial.is_symlink():
        partial.unlink()
    if (track and not private and digest and dest.parent.name in {'diffusion_models', 'text_encoders'}
            and cached_weight(url) and not partial.exists() and ranged_weight(url, partial, digest)):
        partial.replace(dest)
        return False
    started = time.monotonic()
    for attempt in range(len(_RECONNECT) + 1 if private else 3):
        check_setup()
        try:
            headers = dict(HEADERS) if private else {}
            headers['Accept-Encoding'] = 'identity'
            offset = partial.stat().st_size if digest and partial.is_file() else 0
            checksum = hash_file(partial) if offset else hashlib.sha256()
            if offset and checksum.hexdigest() == digest:
                partial.replace(dest)
                return
            if offset:
                headers['Range'] = f'bytes={offset}-'
            with requests.get(url, headers=headers, stream=True, timeout=(20, 90), allow_redirects=not private) as r:
                if private and r.status_code not in (200, 206, 416) and r.status_code not in _TRANSIENT:
                    raise RuntimeError(f'Vanta menolak unduhan berkas (HTTP {r.status_code}).')
                if r.status_code == 416:
                    raise ValueError('Rentang unduhan sudah berubah.')
                r.raise_for_status()
                append = offset > 0 and r.status_code == 206
                if r.status_code == 206 and not re.fullmatch(
                    rf'bytes {offset}-[0-9]+/[0-9]+', r.headers.get('Content-Range', '')
                ):
                    raise ValueError('Rentang unduhan tidak sesuai.')
                if not append:
                    checksum = hashlib.sha256()
                with partial.open('ab' if append else 'wb') as out:
                    for chunk in r.iter_content(2**20):
                        check_setup()
                        out.write(chunk)
                        checksum.update(chunk)
                        if track:
                            record_transfer(len(chunk))
            check_setup()
            if not partial.stat().st_size or (digest and checksum.hexdigest() != digest):
                raise ValueError('Checksum unduhan tidak cocok untuk ' + dest.name)
            partial.replace(dest)
            return
        except (OSError, ValueError, requests.RequestException) as error:
            check_setup()
            if isinstance(error, ValueError):
                partial.unlink(missing_ok=True)
            if private and isinstance(error, requests.RequestException):
                if not retry_callback(attempt, started):
                    raise
            elif attempt >= 2:
                raise
            else:
                time.sleep(2 ** attempt)


# GitHub source archives, checked against the pinned Git checkouts in CI.
ARCHIVES = {
    'c21722a1c0b596629d055ac5f55490f42859ecdb': '09393335936a5e309645c51d247aba44cf6178c309c7c340233a1e53046643fa',
    '775ae691ecbab6a6d09a2c186f95d130cf8a10d3': 'd1b92d0503d7225bff1565a7b53a967c18fcc24cfd34b1000ac5a9e56565b9bb',
    '96cc4d768499cec1228a932e88690c6b155ba4f7': '51ccfb5f453d5c4ee4f1015b88b60e98e732ed8139638afb093e42e72d26955b',
    '160187b67370312146795c2e383a98ec0570a074': '5bfc16d68be1db0e536f207f02010f86840acaac17d7e67f5bc9ea0b20db4b4b',
    '6176a430f12cd16003f4664c1e3c6af8e96cc3c6': '6fc05bf4034700e4fb35ec8daa1d34abf62c9243f59c1b8d08be3ad9d27e645d',
}


class InstallError(RuntimeError):
    """Only fixed stage names and bounded error categories may be sent to Vanta."""
    reported = False


class SourceError(ValueError):
    """Only locally generated categories. Never include network or path text."""


def install_reason(exc):
    if isinstance(exc, SourceError):
        return str(exc)
    if isinstance(exc, subprocess.TimeoutExpired):
        return 'batas waktu terlampaui'
    if isinstance(exc, subprocess.CalledProcessError):
        why = f'kode {exc.returncode}'
        log = (exc.stderr or b'')[-16384:].lower()
        for term, reason in ((b'no space left', 'disk penuh'), (b'could not resolve', 'DNS gagal'),
                             (b'connection reset', 'koneksi terputus'), (b'timed out', 'koneksi habis waktu'),
                             (b'early eof', 'unduhan terputus'), (b'tls', 'gangguan TLS'),
                             (b'error: 429', 'terlalu banyak permintaan'), (b'not our ref', 'revisi tidak tersedia'),
                             (b'failed to connect', 'koneksi gagal'), (b'operation too slow', 'koneksi lambat'),
                             (b'ssl certificate', 'sertifikat TLS'), (b'invalid index-pack', 'paket Git tidak lengkap')):
            if term in log:
                return why + ', ' + reason
        status = re.search(rb'(?:error: |http )([45][0-9]{2})\b', log)
        if status:
            return why + ', HTTP ' + status[1].decode('ascii')
        return why
    if isinstance(exc, (tarfile.TarError, gzip.BadGzipFile, zipfile.BadZipFile, zlib.error)):
        return 'format arsip rusak atau tidak terbaca'
    if isinstance(exc, EOFError):
        return 'arsip terpotong'
    if isinstance(exc, ValueError):
        return 'metadata arsip tidak valid'
    if isinstance(exc, TimeoutError):
        return 'koneksi habis waktu'
    if isinstance(exc, requests.RequestException):
        # A timeout inside requests.iter_content can be wrapped in ConnectionError.
        if any(type(e).__name__ in ('ReadTimeout', 'ReadTimeoutError', 'ConnectTimeout', 'Timeout')
               for e in (exc, exc.__context__, exc.__cause__, *exc.args[:1])):
            return 'koneksi habis waktu'
        if type(exc).__name__ == 'SSLError':
            return 'gangguan TLS'
        if type(exc).__name__ in ('ChunkedEncodingError', 'ContentDecodingError'):
            return 'unduhan terputus'
        return 'koneksi gagal'
    if isinstance(exc, OSError):
        return {errno.ENOSPC: 'disk penuh', errno.EROFS: 'disk hanya baca',
                errno.EACCES: 'akses berkas ditolak', errno.EIO: 'kesalahan I/O disk'
                }.get(exc.errno, 'alat atau berkas tidak tersedia')
    return 'alat atau berkas tidak tersedia'


def install_command(label, args, timeout):
    check_setup()
    try:
        return run(args, timeout=timeout, stderr=subprocess.PIPE)
    except (OSError, subprocess.SubprocessError) as exc:
        raise InstallError(f'{label} gagal ({install_reason(exc)}).') from None


# The backup ZIP is compared file by file with the pinned tarball in CPU CI.
SOURCE_ZIP = {'c21722a1c0b596629d055ac5f55490f42859ecdb': 'ae6bac6d2355ddeca029b2976dcd248c0898bc025b47eae9b4093252ab530375'}
SOURCE_SECONDS = 75
SOURCE_HEDGE = 5
SOURCE_LIMIT = 128 * 2**20


def source_timeout():
    return f'batas waktu unduhan {SOURCE_SECONDS} dtk'


def fetch_source(name, kind, deadline, stop, *, packaged=False):
    # One temporary file per transport. Never send job headers to a public host.
    repo, ref = REPOS[name]
    pin = (ARCHIVES if kind == 'tar.gz' else SOURCE_ZIP).get(ref)
    if not pin:
        raise SourceError('versi arsip belum dikunci')
    data = tempfile.TemporaryFile(dir=WORK)
    try:
        sha = hashlib.sha256()
        options = {}
        timeout = (8, 20)
        if packaged:
            # Only the fixed, authenticated job origin may receive this header.
            # Never follow redirects, including to a different archive host.
            url = REMOTE + '/source-469/' + pin
            options['headers'] = {**HEADERS, 'Accept-Encoding': 'identity'}
            timeout = (6, 12)
        else:
            url = f'https://codeload.github.com/{repo}/{kind}/{ref}'
        check_setup()
        with requests.get(url, stream=True, allow_redirects=False, timeout=timeout, **options) as r:
            if r.status_code != 200:
                raise SourceError(f'HTTP {int(r.status_code)}')
            for chunk in r.iter_content(2**18):
                check_setup()
                if stop.is_set():
                    raise concurrent.futures.CancelledError()
                if time.monotonic() >= deadline:
                    raise SourceError('batas waktu paket Vanta' if packaged else source_timeout())
                if data.tell() + len(chunk) > SOURCE_LIMIT:
                    raise SourceError('ukuran melebihi 128 MiB')
                sha.update(chunk)
                data.write(chunk)
        if time.monotonic() >= deadline:
            raise SourceError('batas waktu paket Vanta' if packaged else source_timeout())
        if not data.tell():
            raise SourceError('unduhan kosong')
        if sha.hexdigest() != pin:
            raise SourceError(f'SHA-256 tidak cocok ({data.tell()} byte)')
        data.seek(0)
        return data
    except BaseException:
        data.close()
        raise


def unpack_source(name, path, data, kind):
    # Only the coordinator can install files. Even a late, successful download
    # never writes to the working tree. Check the whole member list first.
    repo, ref = REPOS[name]
    root = repo.split('/')[1] + '-' + ref
    zipped = kind == 'zip'
    with (zipfile.ZipFile(data) if zipped else tarfile.open(fileobj=data, mode='r:gz')) as archive:
        if zipped:
            if archive.comment != ref.encode('ascii'):
                raise SourceError('revisi ZIP salah')
            items = ((f, f.filename, f.is_dir(), f.external_attr >> 16) for f in archive.infolist())
            reader = archive.open
        else:
            if archive.pax_headers.get('comment') != ref:
                raise SourceError('revisi TAR salah')
            items = ((f, f.name, f.isdir(), f.mode) for f in archive)
            reader = archive.extractfile
        files, seen = [], set()
        base = path.resolve()
        for item, entry, directory, mode in items:
            parts = Path(entry).parts
            if (not parts or parts[0] != root or '..' in parts or '.git' in parts
                    or '\\' in entry or (len(parts) == 1 and not directory)):
                raise SourceError('jalur arsip tidak aman')
            if zipped:
                if stat.S_IFMT(mode) not in (0, stat.S_IFDIR if directory else stat.S_IFREG):
                    raise SourceError('jenis berkas ZIP ditolak')
            elif not (directory or item.isreg()):
                raise SourceError('jenis berkas TAR ditolak')
            if directory:
                continue
            dest = path.joinpath(*parts[1:])
            if dest.is_symlink() or dest.resolve() != base.joinpath(*parts[1:]):
                raise SourceError('tujuan ekstraksi tidak aman')
            if dest in seen:
                raise SourceError('nama berkas ganda')
            seen.add(dest)
            files.append((item, dest, mode))
        if not files:
            raise SourceError('arsip tanpa berkas')
        for item, dest, mode in files:
            check_setup()
            dest.parent.mkdir(parents=True, exist_ok=True)
            with reader(item) as src, dest.open('wb') as out:
                shutil.copyfileobj(src, out)
            dest.chmod(0o755 if mode & 0o111 else 0o644)


def archive_source(name, path):
    with fetch_source(name, 'tar.gz', time.monotonic() + SOURCE_SECONDS, threading.Event()) as data:
        unpack_source(name, path, data, 'tar.gz')


def recover_comfy(path):
    # Both formats share the previous 75-second network window. Start the
    # backup only on a failure or a slow primary, with no wait on the loser.
    deadline = time.monotonic() + SOURCE_SECONDS
    stop = threading.Event()
    pool = concurrent.futures.ThreadPoolExecutor(max_workers=2)
    pending, failures = {}, {}

    def submit(kind):
        pending[pool.submit(fetch_source, 'ComfyUI', kind, deadline, stop)] = kind

    def discard(future):
        if not future.cancelled() and future.exception() is None:
            future.result().close()

    try:
        submit('tar.gz')
        if not concurrent.futures.wait(pending, timeout=min(SOURCE_HEDGE, SOURCE_SECONDS)).done:
            submit('zip')
        while pending:
            check_setup()
            done = concurrent.futures.wait(pending, timeout=max(0, deadline - time.monotonic()),
                                           return_when=concurrent.futures.FIRST_COMPLETED).done
            if not done:
                failures.update((kind, source_timeout()) for kind in pending.values())
                break
            for future in done:
                kind = pending.pop(future)
                try:
                    with future.result() as data:
                        unpack_source('ComfyUI', path, data, kind)
                    return
                except (requests.RequestException, ValueError, OSError, tarfile.TarError, EOFError,
                        zipfile.BadZipFile, zlib.error) as error:
                    if isinstance(error, OSError) and error.errno in (errno.ENOSPC, errno.EACCES, errno.EROFS, errno.EIO):
                        raise
                    failures[kind] = install_reason(error)
                    if kind == 'tar.gz' and not pending and 'zip' not in failures and time.monotonic() < deadline:
                        submit('zip')
        raise SourceError(', '.join(f'{k} {failures[k]}' for k in ('tar.gz', 'zip') if k in failures))
    finally:
        stop.set()
        for future in pending:
            future.add_done_callback(discard)
        pool.shutdown(wait=False, cancel_futures=True)


def install_469_source(name):
    """Only MDMZ 469. The release already contains these exact source trees."""
    check_setup()
    path = WORK / name
    label = path.name
    errors = (requests.RequestException, ValueError, OSError, tarfile.TarError, EOFError, zlib.error)
    try:
        data = fetch_source(name, 'tar.gz', time.monotonic() + 25, threading.Event(), packaged=True)
    except errors as primary:
        check_setup()
        reason = install_reason(primary)
        if ((isinstance(primary, OSError) and primary.errno in (errno.ENOSPC, errno.EACCES, errno.EROFS, errno.EIO))
                or reason in ('HTTP 401', 'HTTP 403', 'HTTP 410')):
            raise InstallError(f'Paket Vanta {label} tidak tersedia ({reason}).') from None
        # The public fallback sees neither the worker token nor the job URL.
        # Use the existing verified archives directly, without two Git stalls.
        start_stage('archive')
        try:
            if name == 'ComfyUI':
                recover_comfy(path)
            else:
                archive_source(name, path)
        except errors as backup:
            raise InstallError(f'Pengambilan {label} gagal dari paket Vanta ({reason}) '
                               f'dan arsip resmi ({install_reason(backup)}).') from None
        return
    # Do not overlay another archive after an extraction or disk error.
    with data:
        try:
            unpack_source(name, path, data, 'tar.gz')
        except errors as error:
            raise InstallError(f'Ekstraksi paket Vanta {label} gagal ({install_reason(error)}).') from None


def clone(name, *, zip_backup=False):
    check_setup()
    repo, ref = REPOS[name]
    label = Path(name).name
    path = WORK / name
    path.mkdir(parents=True, exist_ok=True)
    if (path / '.git').exists():
        rev = subprocess.run(['git', 'rev-parse', 'HEAD'], cwd=path, capture_output=True, text=True)
        if rev.stdout.strip() == ref:
            return
    install_command(f'Inisialisasi Git {label}', ['git', 'init', '-q', path], 20)
    for attempt in range(2):
        check_setup()
        try:
            run(['git', '-C', path, '-c', 'http.version=HTTP/1.1', '-c', 'http.lowSpeedLimit=1024',
                 '-c', 'http.lowSpeedTime=15', 'fetch', '--quiet', '--depth=1', '--no-tags',
                 'https://github.com/' + repo + '.git', ref], timeout=45, stderr=subprocess.PIPE)
            break
        except (subprocess.CalledProcessError, subprocess.TimeoutExpired) as git_error:
            if not attempt:
                time.sleep(1)
                continue
            start_stage('archive')
            try:
                if zip_backup and name == 'ComfyUI':
                    recover_comfy(path)
                else:
                    archive_source(name, path)
                return
            except (requests.RequestException, ValueError, OSError, tarfile.TarError, EOFError, zlib.error) as error:
                raise InstallError(f'Pengambilan {label} gagal melalui Git ({install_reason(git_error)}) '
                                   f'dan arsip ({install_reason(error)}).') from None
    install_command(f'Checkout {label}', ['git', '-C', path, 'checkout', '--quiet', '--detach', ref], 60)


def akatz_single(manifest):
    spec = manifest.get('spec', {})
    return (spec.get('revision') == 'akatz-v1.5-relay-e-single.2+vast-rife60.1'
            and spec.get('eProfile') == 'e-single-1' and spec.get('h3Segments') == 1
            and manifest.get('graph', {}).get('plan', {}).get('class_type') == 'VantaAkatzSinglePlan')


def is_relay(manifest):
    return akatz_single(manifest) or manifest.get('graph', {}).get('plan', {}).get('class_type') == 'H3RelayWindowPlan'


def fl2va(manifest):
    spec = manifest.get('spec', {})
    return (spec.get('eProfile') == 'e-fl2va-1'
            and spec.get('revision') == 'akatz-v1.5-pika-fl2va.1+vast-rife60.1')


def mdmz469(manifest):
    spec = manifest.get('spec', {})
    return (spec.get('eProfile') == 'mdmz-469-v1'
            and spec.get('revision') == 'mdmz-h3-469-v1+vast-rife60.1'
            and spec.get('h3Segments') == 1)


def mdmz(manifest):
    spec = manifest.get('spec', {})
    return mdmz469(manifest) or (spec.get('eProfile') == 'mdmz-v1'
                                and spec.get('revision') == 'mdmz-h3-v1.2+vast-rife60.1'
                                and spec.get('h3Segments') == 1)


def original_e(manifest):
    spec = manifest.get('spec', {})
    return spec.get('directE') is True and spec.get('originalE') is True and not is_relay(manifest)


def visual_e(manifest):
    return original_e(manifest) and manifest['spec'].get('visualProfile') == 'e-visual-1'


def node_repos(manifest):
    # Keep the two H3 layout implementations out of one process.
    allowed = {'h3-relay', 'ComfyUI-VFI'} if is_relay(manifest) or fl2va(manifest) else {'H3-Motion-Context', 'VideoHelperSuite', 'ComfyUI-VFI'}
    # The previous direct version used its own reader. Original E consumes
    # both VHS_LoadVideo and VHS_LoadAudioUpload from the pinned suite.
    if mdmz(manifest):
        allowed = {'VideoHelperSuite', 'ComfyUI-VFI'}
    elif manifest.get('spec', {}).get('directE') and not original_e(manifest):
        allowed.discard('VideoHelperSuite')
    return [name for name in REPOS if name.rsplit('/', 1)[-1] in allowed]


SYSTEM_TOOLS = ('git', 'ffmpeg', 'ffprobe', 'gcc', 'g++')
UBUNTU_KEYRING = Path('/usr/share/keyrings/ubuntu-archive-keyring.gpg')


def ubuntu_suite():
    # Never substitute another distribution or guess the suite from the host.
    try:
        release = platform.freedesktop_os_release()
    except OSError:
        return None
    suite = release.get('VERSION_CODENAME')
    if (release.get('ID') == 'ubuntu' and suite in ('jammy', 'noble')
            and platform.machine() == 'x86_64' and UBUNTU_KEYRING.is_file()):
        return suite
    return None


def apt_command(args, timeout):
    # Do not make a slow mirror serve hundreds of requests in a single queue
    # on recovery. Only use the private, signed Ubuntu package lists here.
    if '--download-only' in args and any(a.startswith('Dir::Etc::sourcelist=') for a in args):
        end = time.monotonic() + timeout
        stage_ubuntu_archives(args, end)
        timeout = end - time.monotonic()
        if timeout <= 0:
            raise subprocess.TimeoutExpired(args, 0)
    # APT resolves the entire transaction again, including any missing files.
    return apt_process(args, timeout)


def stage_ubuntu_archives(args, end):
    dest = Path(next(x.split('=', 1)[1] for x in args if x.startswith('Dir::Cache::archives=')))
    plan = apt_process([*args, '--print-uris', '-o', 'Acquire::ForceHash=SHA256'], min(15, end-time.monotonic()))
    entries = []
    for line in plan.decode('ascii', 'replace').splitlines():
        fields = line.split()
        if len(fields) != 4 or not fields[0].startswith("'"):
            continue
        _, name, size, digest = fields
        match = re.fullmatch(r'([a-z0-9][a-z0-9+.-]*)_([A-Za-z0-9.+:~%-]+)_(?:all|amd64)\.deb', name)
        if not (match and size.isdecimal() and re.fullmatch(r'SHA256:[0-9a-f]{64}', digest)):
            continue
        version = re.sub('%3a', ':', match[2], flags=re.I)
        if '%' not in version:
            entries.append((match[1] + '=' + version, name, int(size), digest[7:]))
    if not entries:
        return

    # APT downloads exact versions from the same authenticated lists. A batch
    # may time out after some transfers. Only move size- and SHA-checked files
    # out of its own staging directory. Never run dpkg from these threads.
    flags = args[:args.index('install')]
    stop = end - 12

    def fetch(chunk):
        if not chunk or time.monotonic() >= stop:
            return 0
        with tempfile.TemporaryDirectory(dir=dest.parent) as tmp:
            try:
                apt_process([*flags, 'download', '-qq', *(p[0] for p in chunk)],
                            stop - time.monotonic(), cwd=tmp)
            except (subprocess.CalledProcessError, subprocess.TimeoutExpired):
                # An incomplete set will be retried by the single download-only pass.
                pass
            count = 0
            for _, name, size, expected in chunk:
                path = Path(tmp) / name
                if not path.is_file() or path.stat().st_size != size:
                    continue
                with path.open('rb') as src:
                    h = hashlib.sha256()
                    for block in iter(lambda: src.read(1024*1024), b''):
                        h.update(block)
                if h.hexdigest() == expected:
                    path.replace(dest/name)
                    count += 1
            return count

    entries.sort(key=lambda p: p[2], reverse=True)
    lanes = min(6, len(entries))
    with concurrent.futures.ThreadPoolExecutor(max_workers=lanes) as pool:
        ready = sum(pool.map(fetch, [entries[i::lanes] for i in range(lanes)]))
    print(f'Ubuntu APT staged {ready}/{len(entries)} packages with verified SHA256', flush=True)


def apt_process(args, timeout, cwd=None):
    # APT can leave acquisition helpers holding the cache open on a timeout.
    # Own only this process group. Do not pass the lease credentials to dpkg.
    env = {k: v for k, v in os.environ.items() if not k.startswith('VANTA_')}
    env.update(DEBIAN_FRONTEND='noninteractive', APT_LISTCHANGES_FRONTEND='none',
               LC_ALL='C', NEEDRESTART_MODE='l')
    local = '--no-download' in args
    with tempfile.TemporaryFile() as output, tempfile.TemporaryFile() as errors:
        with subprocess.Popen(args, cwd=cwd, env=env, stdin=subprocess.DEVNULL, stdout=output,
                              stderr=errors, start_new_session=True) as process:
            end = time.monotonic() + timeout
            idle_end, size = time.monotonic() + 120, 0
            while True:
                try:
                    status = process.wait(timeout=max(0, min(5, end - time.monotonic())))
                    break
                except subprocess.TimeoutExpired:
                    now = time.monotonic()
                    # Observe normal dpkg output. Using fd 1 as APT's progress
                    # descriptor closes stdout for package post-install scripts.
                    # A slow disk can keep working, but a silent installer must
                    # not consume the entire original eight-minute allowance.
                    current = os.fstat(output.fileno()).st_size
                    if current != size:
                        idle_end, size = now + 120, current
                    if now < end and (not local or now < idle_end):
                        continue
                    try:
                        os.killpg(process.pid, signal.SIGKILL)
                    except ProcessLookupError:
                        pass
                    process.wait()
                    raise subprocess.TimeoutExpired(args, timeout) from None
            if not status and '--print-uris' in args:
                output.seek(0)
                return output.read(1024*1024)
            if status:
                errors.seek(max(0, os.fstat(errors.fileno()).st_size - 16384))
                output.seek(max(0, os.fstat(output.fileno()).st_size - 16384))
                raise subprocess.CalledProcessError(status, args, output=output.read(), stderr=errors.read())


def ubuntu_options(root, suite):
    lists, parts, source = root / 'lists', root / 'parts', root / 'ubuntu.list'
    lists.mkdir()
    parts.mkdir()
    source.write_text(''.join(
        f'deb [arch=amd64 signed-by={UBUNTU_KEYRING}] https://{host}.ubuntu.com/ubuntu '
        f'{suite}{suffix} main universe\n'
        for host, suffix in [('archive', ''), ('archive', '-updates'), ('security', '-security')]))
    return ['-o', f'Dir::Etc::sourcelist={source}', '-o', f'Dir::Etc::sourceparts={parts}',
            '-o', f'Dir::State::lists={lists}', '-o', 'Dir::Cache::pkgcache=',
            '-o', 'Dir::Cache::srcpkgcache=']


def system_issue(exc):
    info = (getattr(exc, 'stderr', None) or b'').lower()
    for term, reason in ((b'could not get lock', 'pengelola paket sedang dipakai'),
                         (b'unable to acquire the dpkg', 'pengelola paket sedang dipakai'),
                         (b'not enough free space', 'disk penuh'), (b'no space left', 'disk penuh'),
                         (b'read-only file system', 'disk tidak dapat ditulis'),
                         (b'dpkg was interrupted', 'pemasangan sebelumnya terputus'),
                         (b'i/o error', 'gagal membaca atau menulis data'),
                         (b'hash sum mismatch', 'isi paket tidak cocok'),
                         (b'not signed', 'tanda tangan paket tidak valid')):
        if term in info:
            return reason
    return install_reason(exc)


def install_system_tools(recover):
    apt = ['apt-get', '-o', 'Acquire::Retries=1', '-o', 'Acquire::http::Timeout=15',
           '-o', 'Acquire::https::Timeout=15', '-o', 'Acquire::Languages=none',
           '-o', 'APT::Update::Error-Mode=any', '-o', 'DPkg::Lock::Timeout=15',
           '-o', 'Dpkg::Use-Pty=0', '-o', 'Dpkg::Options::=--force-confdef',
           '-o', 'Dpkg::Options::=--force-confold']
    install = ['install', '-y', '-qq', '--no-install-recommends', '--no-remove',
               'git', 'ffmpeg', 'ca-certificates', 'libgl1', 'gcc', 'g++']
    # Reuse only a private, per-attempt cache for the matching offline install.
    # A failed download cannot have run dpkg. Discard partial files before
    # switching to signed Ubuntu lists, never repeating a real transaction.
    deadline = time.monotonic() + 300
    suite = None
    for attempt in range(2):
        phase = 'Persiapan alat sistem'
        fetching = False
        try:
            with tempfile.TemporaryDirectory(prefix='vanta-apt-', dir='/tmp') as folder:
                root = Path(folder)
                root.chmod(0o755)  # allow _apt to traverse the public package cache
                archives = root / 'archives'
                archives.mkdir()
                command = [*apt, '-o', f'Dir::Cache::archives={archives}']
                if suite:
                    command.extend(ubuntu_options(root, suite))
                    start_stage('apt-retry')
                suffix = ' dari Ubuntu' if suite else ''
                fetching = True
                for code, label, args, limit in (
                    ('apt-index', 'Pembaruan daftar paket', ['update', '-qq'], 100 if suite else 75),
                    ('apt-download', 'Unduhan alat sistem', [*install, '--download-only'], 150 if suite else 105)
                ):
                    phase = label + suffix
                    start_stage(code)
                    remaining = deadline - time.monotonic()
                    if remaining <= 0:
                        raise subprocess.TimeoutExpired(command, 300)
                    apt_command([*command, *args], min(limit, remaining))

                fetching = False
                phase = 'Pemasangan lokal alat sistem'
                start_stage('apt-install')
                apt_command([*command, *install, '--no-download'], 480)
                break
        except (OSError, subprocess.SubprocessError) as exc:
            reason = system_issue(exc)
            retryable = isinstance(exc, subprocess.TimeoutExpired) or (
                isinstance(exc, subprocess.CalledProcessError) and exc.returncode == 100)
            if (attempt == 0 and recover and fetching and retryable and time.monotonic() < deadline
                    and not any(s in reason for s in ('disk', 'sedang dipakai', 'sebelumnya terputus'))):
                suite = ubuntu_suite()
                if suite:
                    continue
            raise InstallError(f'{phase} gagal ({reason}).') from None

    verify_system_tools()


def verify_system_tools():
    start_stage('apt-check')
    for tool in SYSTEM_TOOLS:
        if not shutil.which(tool):
            raise InstallError(f'Alat sistem belum lengkap setelah pemasangan ({tool}).')
        flag = '-version' if tool in ('ffmpeg', 'ffprobe') else '--version'
        install_command(f'Pemeriksaan alat sistem {tool}', [tool, flag], 10)


def prepare_tools(manifest, *, tools_verified=False):
    # Run alongside model downloads. Install tools only when absent.
    if not tools_verified and not all(shutil.which(p) for p in SYSTEM_TOOLS):
        install_system_tools(original_e(manifest) or fl2va(manifest) or akatz_single(manifest) or mdmz(manifest))
    start_stage('source')
    spec = manifest.get('spec', {})
    if mdmz469(manifest):
        install_469_source('ComfyUI')
    elif mdmz(manifest) or (spec.get('revision') in _TRACE_REVISIONS and spec.get('eProfile') == 'e-single-1'
                          and spec.get('h3Segments') == 1):
        clone('ComfyUI', zip_backup=True)
    else:
        clone('ComfyUI')
    start_stage('nodes')
    # Prompt dependency puts this after the last H3 frame and before RIFE allocates its own model.
    handoff = COMFY / 'custom_nodes' / 'vanta_handoff'
    handoff.mkdir(parents=True, exist_ok=True)
    (handoff / '__init__.py').write_text("""from comfy import model_management

class VantaReleaseH3Models:
    @classmethod
    def INPUT_TYPES(cls):
        return {"required": {"images": ("IMAGE",)}}
    RETURN_TYPES = ("IMAGE",)
    FUNCTION = "handoff"
    CATEGORY = "Vanta"
    def handoff(self, images):
        model_management.unload_all_models()
        model_management.soft_empty_cache()
        return (images,)

NODE_CLASS_MAPPINGS = {"VantaReleaseH3Models": VantaReleaseH3Models}
""")

    if manifest.get('memoryProfile'):
        node_dir = COMFY / 'custom_nodes' / 'vanta_compact'
        download(REMOTE + '/compact_nodes.py', node_dir / '__init__.py', private=True)
        if mdmz(manifest):
            download(REMOTE + '/mdmz_nodes.py', COMFY / 'custom_nodes' / 'vanta_mdmz' / '__init__.py', private=True)
            if mdmz469(manifest):
                download(REMOTE + '/mdmz_469.py', COMFY / 'custom_nodes' / 'vanta_mdmz469' / '__init__.py', private=True)
        if visual_e(manifest):
            download(REMOTE + '/e_visual.py', node_dir / 'e_visual.py', private=True)
        mode = guide_mode(manifest)
        if original_e(manifest) or fl2va(manifest) or akatz_single(manifest) or mdmz(manifest):
            download(REMOTE + '/workflow_inputs.py', node_dir / 'workflow_inputs.py', private=True)
            if manifest.get('photo', {}).get('convertToSrgb'):
                download(REMOTE + '/h3-reference-color.py', node_dir / 'reference_color.py', private=True)
        if mode:
            install_guide_nodes(node_dir, mode)
        if manifest.get('spec', {}).get('motionBytes') and not manifest['spec'].get('directE'):
            download(REMOTE + '/motion_nodes.py', node_dir / 'motion_nodes.py', private=True)

def prepared_wheels(lock):
    """Fetch pre-resolved wheels concurrently with OS tools and pinned source code."""
    if not isinstance(lock, dict) or lock.get('python') != list(sys.version_info[:2]):
        return None
    if lock.get('repos') != {key: list(value) for key, value in REPOS.items()}:
        return None
    base = lock.get('base', {})
    if set(base) != {'torch', 'torchvision', 'torchaudio'}:
        return None
    try:
        if any(importlib.metadata.version(k) != v for k, v in base.items()):
            return None
    except importlib.metadata.PackageNotFoundError:
        return None
    wheels = lock.get('wheels')
    if not isinstance(wheels, list) or not wheels or len(wheels) > 256:
        return None
    folder = WORK / 'wheels'
    folder.mkdir(exist_ok=True)
    stopped = threading.Event()

    def fetch(item):
        if stopped.is_set() or _setup_cancel.is_set():
            return None
        try:
            url, digest = item
            if (not re.fullmatch(r'https://files\.pythonhosted\.org/packages/[a-f0-9/]+/[A-Za-z0-9_.+-]+\.whl', url)
                    or not re.fullmatch(r'[0-9a-f]{64}', digest)):
                raise ValueError('Unexpected package metadata')
            path = folder / url.split('/')[-1]
            if path.is_symlink():
                path.unlink()
            if path.is_file() and hash_file(path).hexdigest() == digest:
                return path
            with requests.get(url, stream=True, allow_redirects=False, timeout=(6, 18)) as r:
                if r.status_code != 200:
                    raise ValueError('Package unavailable')
                sha = hashlib.sha256()
                with path.open('wb') as f:
                    for chunk in r.iter_content(2**20):
                        if stopped.is_set() or _setup_cancel.is_set():
                            return None
                        sha.update(chunk)
                        f.write(chunk)
            if sha.hexdigest() != digest:
                path.unlink(missing_ok=True)
                raise ValueError('Package checksum mismatch')
            return path
        except (OSError, ValueError, requests.RequestException):
            stopped.set()
            return None

    with concurrent.futures.ThreadPoolExecutor(max_workers=6) as pool:
        paths = list(pool.map(fetch, wheels))
    return paths if all(paths) else None


def install_packages(lock, paths):
    start_stage('python')
    if paths:
        try:
            run([sys.executable, '-m', 'pip', 'install', '--no-compile', '--no-index', '--no-deps',
                 '--disable-pip-version-check', *paths])
            run([sys.executable, '-c', 'import torch, torchvision, torchaudio, cv2, websocket, safetensors, aiohttp'])
            return 'prepared'
        except (OSError, subprocess.CalledProcessError):
            pass
    pin = WORK / 'torch-constraints.txt'
    pin.write_text('torch==2.9.1\ntorchvision==0.24.1\ntorchaudio==2.9.1\n')
    expected = {'torch': '2.9.1', 'torchvision': '0.24.1', 'torchaudio': '2.9.1'}
    try:
        installed = all(importlib.metadata.version(pkg).split('+')[0] == version
                        for pkg, version in expected.items())
    except importlib.metadata.PackageNotFoundError:
        installed = False
    if not installed:
        run([sys.executable, '-m', 'pip', 'install', '--disable-pip-version-check', '--index-url',
             'https://download.pytorch.org/whl/cu130', *[f'{pkg}=={v}' for pkg, v in expected.items()]])
    requirements = []
    for directory in REPOS:
        f = WORK / directory / 'requirements.txt'
        if f.exists():
            requirements += ['-r', str(f)]
    run([sys.executable, '-m', 'pip', 'install', '--disable-pip-version-check', '-c', pin, *requirements, 'websocket-client'])
    return 'fallback' if lock else 'standard'


class GuideError(RuntimeError):
    """Owner-safe diagnosis. Never include commands, filenames, stderr or credentials."""


# These versions require input-node processing inside the ComfyUI graph.
SCENE_NODE = 'photo-scene-workflow-v1'
MOTION_NODE = 'landmarks-workflow-v1'
GUIDE_MODELS = {
    'pose': ('pose_landmarker/pose_landmarker_full/float16/1/pose_landmarker_full.task',
             '5134a3aad27a58b93da0088d431f366da362b44e3ccfbe3462b3827a839011b1'),
    'parts': ('image_segmenter/selfie_multiclass_256x256/float32/1/selfie_multiclass_256x256.tflite',
              'c6748b1253a99067ef71f7e26ca71096cd449baefa8f101900ea23016507e0e0'),
    'face': ('face_landmarker/face_landmarker/float16/1/face_landmarker.task',
             '64184e229b263107bc2b804c6625db1341ff2bb731874b0bcc2fe6544e0bc9ff'),
    'hands': ('hand_landmarker/hand_landmarker/float16/1/hand_landmarker.task',
              'fbc2a30080c3c557093b5ddfc334698132eb341044ccee322ccf8bcf3607cde1'),
}
# The graph uses ComfyUI's own OpenCV, numpy and Pillow. Add only missing
# tracking libraries to a directory private to these two input nodes.
GUIDE_PACKAGES = (
    'absl-py==2.3.1', 'flatbuffers==25.12.19',
    'matplotlib==3.10.8', 'contourpy==1.3.3', 'cycler==0.12.1', 'fonttools==4.61.1',
    'kiwisolver==1.4.9', 'packaging==25.0', 'pyparsing==3.2.5',
    'python-dateutil==2.9.0.post0', 'six==1.17.0',
)


def guide_mode(manifest):
    spec = manifest.get('spec', {})
    scene, motion = spec.get('sceneGuide'), spec.get('motionGuide')
    if akatz_single(manifest):
        if scene != SCENE_NODE or motion:
            raise GuideError('Latar foto tidak sesuai dengan versi Akatz.')
        return 'akatz-single'
    if scene == SCENE_NODE and not motion and visual_e(manifest) and spec.get('eProfile') == 'e-single-1':
        return 'single'
    if motion == MOTION_NODE and not scene and fl2va(manifest):
        return 'fl2va'
    if scene not in (None, 'photo-scene-v1', 'photo-scene-v2') or motion not in (None, 'landmarks-v1'):
        raise GuideError('Versi panduan tidak sesuai dengan workflow.')


def install_guide_nodes(root, mode):
    # Use one pinned tracker. The E Single reader aligns just the pose
    # tensor at its actual inference size. Leases pin the code at rental.
    # Only fetch node code and dependencies. No media paths or pixel work.
    single = mode in ('single', 'akatz-single')
    for name in ('workflow_guide.py', 'single_scene.py' if single else 'fl2va_guide.py'):
        download(REMOTE + '/' + name, root / name, private=True)
    assets = ('pose', 'parts') if single else ('pose', 'face', 'hands')
    for name in (('parts',) if mode == 'akatz-single' else assets):
        url, sha = GUIDE_MODELS[name]
        download('https://storage.googleapis.com/mediapipe-models/' + url, root / Path(url).name, sha)
    install_command('Pemasangan pustaka node panduan gerak', [
        sys.executable, '-m', 'pip', 'install', '--disable-pip-version-check', '--no-compile',
        '--no-deps', '--only-binary=:all:', '--target', root / 'guide_packages',
        'mediapipe==0.10.32', *GUIDE_PACKAGES], 240)


def prepare_inputs(manifest):
    # Authentication and transfer only. All six modes receive the original
    # media. Only the workflow's readers can transform the job-local copies.
    guide_mode(manifest)
    photo = COMFY / 'input' / 'photo.png'
    download(REMOTE + '/photo', photo, manifest['photo']['sha256'], True)
    download(REMOTE + '/video', photo.with_name('guide.mp4'), manifest['video']['sha256'], True)


def setup(manifest):
    try:
        _setup(manifest)
    finally:
        # All setup pools have drained here, including cancelled readers.
        _setup_cancel.clear()


def mdmz_tools():
    # Finish the single dpkg transaction before any multi-GB writes. A
    # preinstalled executable can still lack a required shared library.
    if all(shutil.which(p) for p in SYSTEM_TOOLS):
        verify_system_tools()
    else:
        install_system_tools(True)


def mdmz_fault(kind, exc):
    """Send categories, never command lines, stderr, URLs or paths."""
    fault = {'kind': kind}
    cause = (exc.__cause__ or exc.__context__ or exc) if isinstance(exc, InstallError) else exc
    if isinstance(cause, subprocess.CalledProcessError):
        code = cause.returncode
        fault['signal' if code < 0 else 'exitCode'] = abs(code)
    http = getattr(getattr(cause, 'response', None), 'status_code', None)
    if isinstance(http, int) and 400 <= http <= 599:
        fault.update(http=http, problem='http')
    elif isinstance(cause, (subprocess.TimeoutExpired, TimeoutError)):
        fault['problem'] = 'timeout'
    elif isinstance(cause, OSError) and cause.errno in (errno.ENOSPC, errno.EROFS, errno.EIO, errno.EACCES):
        fault['problem'] = {errno.ENOSPC:'disk', errno.EROFS:'readonly',
                            errno.EIO:'io', errno.EACCES:'denied'}[cause.errno]
    elif isinstance(cause, ValueError) and 'checksum' in str(cause).lower():
        fault['problem'] = 'checksum'
    elif isinstance(exc, InstallError):
        for term, problem in (('disk penuh','disk'), ('tidak dapat ditulis','readonly'), ('sedang dipakai','lock'),
                              ('sebelumnya terputus','interrupted'), ('belum lengkap','missing'),
                              ('batas waktu','timeout'), ('arsip','archive'), ('koneksi','network')):
            if term in str(exc).lower():
                fault['problem'] = problem
                break
    elif isinstance(cause, requests.RequestException):
        fault['problem'] = 'network'
    return fault


def mdmz_fail(message, fault):
    err = InstallError(message)
    err.fault = fault
    err.reported = event('failed', message, progress={'setupFault': fault}) is True
    return err


def mdmz_setup_child(reply):
    # Manifest in stdin, never in process arguments. Only the parent can
    # create the render marker, start ComfyUI or submit the prompt.
    global _resources
    manifest = json.load(sys.stdin)
    if not mdmz(manifest):
        raise ValueError('Mode persiapan tidak sesuai.')
    _resources = (manifest.get('gpuCount', 1), cpu_limit(manifest))
    stop = threading.Event()

    def report():
        if not stop.wait(20):
            report_connection(stop)

    threading.Thread(target=report, daemon=True).start()
    try:
        setup(manifest)
        result = {'ready': True, 'stats': stats()}
    except InstallError as exc:
        result = {'reported': exc.reported, 'message': str(exc)[:380],
                  'fault': getattr(exc, 'fault', {'kind':'setup'})}
    except Exception as exc:
        result = {'reported': False, 'message': 'Persiapan MDMZ gagal.', 'fault': mdmz_fault('setup', exc)}
    finally:
        stop.set()
    json.dump(result, reply)


def supervise_mdmz(manifest):
    # An exception handler in a killed interpreter cannot report its own
    # exit. Retain one small supervisor. Never retry dpkg or replay a lease.
    before = oom_snapshot()
    _mdmz_child_active.set()
    try:
        with tempfile.TemporaryFile() as receipt:
            fd = receipt.fileno()
            proc = subprocess.run([sys.executable, __file__, '--mdmz-setup', str(fd)],
                                  input=json.dumps(manifest).encode(), pass_fds=(fd,))
            receipt.seek(0)
            data = receipt.read(4096)
    except OSError as exc:
        raise mdmz_fail('Proses persiapan MDMZ tidak dapat dijalankan.', mdmz_fault('process', exc)) from None
    finally:
        _mdmz_child_active.clear()
    code = proc.returncode
    if code:
        fault = {'kind':'process', 'signal' if code < 0 else 'exitCode':abs(code)}
        after = oom_snapshot()
        if before and after and before[0] == after[0] and after[1] > before[1]:
            fault['oomDelta'] = after[1] - before[1]
        raise mdmz_fail('Proses persiapan MDMZ berhenti.', fault)
    try:
        result = json.loads(data)
    except ValueError:
        result = None
    if isinstance(result, dict) and 'reported' in result:
        exc = InstallError(result['message'])
        exc.reported, exc.fault = result['reported'], result['fault']
        raise exc
    final = result.get('stats') if isinstance(result, dict) and result.get('ready') is True else None
    if not (isinstance(final, dict) and final.get('done') == final.get('total') == len(manifest['models'])+1
            and final.get('installMs') and final.get('modelMs')):
        raise mdmz_fail('Konfirmasi persiapan MDMZ tidak lengkap.', {'kind':'process', 'problem':'protocol'})
    with _stats_lock:
        _stats.clear()
        _stats.update(final)


def _setup(manifest):
    event('setup')
    start_stage('packages')
    started = time.monotonic()

    def elapsed():
        return max(1, round((time.monotonic() - started) * 1000))

    with _stats_lock:
        _stats.clear()
        _stats.update(bytes=0, done=0, cached=0, total=len(manifest['models'])+1)

    isolated = mdmz(manifest)
    if isolated:
        try:
            mdmz_tools()
        except Exception as exc:
            msg = str(exc) if isinstance(exc, InstallError) else 'Persiapan alat sistem MDMZ gagal.'
            raise mdmz_fail(msg, mdmz_fault('tools', exc)) from None
    download_started = time.monotonic() if isolated else started

    install_part = 'source'

    def install(sources):
        nonlocal install_part
        lock = manifest.get('packages')
        # The coordinator owns the pool. An exception must reach it before
        # waiting on optional wheels or an unrelated custom node checkout.
        packages = sources.submit(prepared_wheels, lock)
        if isolated:
            prepare_tools(manifest, tools_verified=True)
        else:
            prepare_tools(manifest)
        check_setup()
        loader = install_469_source if mdmz469(manifest) else clone
        for checkout in concurrent.futures.as_completed(
                [sources.submit(loader, name) for name in node_repos(manifest)]):
            checkout.result()
        install_part = 'packages'
        try:
            paths = packages.result()
        except (OSError, ValueError, TypeError, KeyError):
            paths = None
        check_setup()
        try:
            kind = install_packages(lock, paths)
        except (OSError, subprocess.SubprocessError) as exc:
            raise InstallError(f'Pemasangan paket Python gagal ({install_reason(exc)}).') from None
        install_part = 'cuda'
        start_stage('cuda')
        count = manifest.get('gpuCount', 1)
        try:
            run([sys.executable, '-c', 'import torch, sys; assert torch.cuda.is_available() and '
                 'torch.cuda.device_count() >= int(sys.argv[1]), "Jumlah GPU CUDA tidak sesuai dengan pesanan"', str(count)])
        except subprocess.CalledProcessError as exc:
            if isolated:
                raise InstallError('Pemeriksaan GPU atau CUDA gagal.') from exc
            start_stage('hardware')
            raise
        with _stats_lock:
            _stats.update(runtimeKind=kind, installMs=elapsed())
        start_stage('models')

    def weight(url, path, checksum):
        check_setup()
        reused = download(url, path, checksum, track=True)
        check_setup()
        with _stats_lock:
            _stats['done'] += 1
            _stats['cached'] += int(bool(reused))

    def rife_weights():
        archive = WORK / 'rife.zip'
        weight(RIFE_ARCHIVE['url'], archive, RIFE_ARCHIVE['sha256'])
        with zipfile.ZipFile(archive) as z:
            entry = next(k for k in z.namelist() if k.split('/')[-1] == 'flownet.pkl')
            target = COMFY / 'models/rife/flownet.pkl'
            target.parent.mkdir(parents=True, exist_ok=True)
            with z.open(entry) as f, target.open('wb') as out:
                shutil.copyfileobj(f, out)

    # Small authenticated inputs need not queue behind multi-GB weight files.
    with concurrent.futures.ThreadPoolExecutor(max_workers=4) as sources, \
            concurrent.futures.ThreadPoolExecutor(max_workers=4) as pool, \
            concurrent.futures.ThreadPoolExecutor(max_workers=1) as inputs:
        jobs = [pool.submit(install, sources), pool.submit(rife_weights)]
        for m in manifest['models']:
            jobs.append(pool.submit(weight, m['url'], COMFY / 'models' / m['path'], m['sha256']))
        models_pending = set(jobs[1:])
        jobs.append(inputs.submit(prepare_inputs, manifest))
        for j in concurrent.futures.as_completed(jobs):
            try:
                j.result()
                if j in models_pending:
                    models_pending.remove(j)
                    if not models_pending:
                        with _stats_lock:
                            _stats['modelMs'] = (max(1, round((time.monotonic() - download_started) * 1000))
                                                 if isolated else elapsed())
            except Exception as exc:
                # Inform the owner before other downloads finish draining.
                _setup_cancel.set()
                for pending in jobs:
                    pending.cancel()
                stage = ('instalasi dan pemeriksaan GPU' if j is jobs[0] else
                         'persiapan RIFE' if j is jobs[1] else
                         'persiapan referensi' if j is jobs[-1] else 'unduhan model')
                message = (str(exc) if isinstance(exc, (GuideError, InstallError))
                           else f'Gagal saat {stage} ({type(exc).__name__}).')
                if isolated:
                    kind = (install_part if j is jobs[0] else 'rife' if j is jobs[1] else
                            'inputs' if j is jobs[-1] else 'model')
                    fault = mdmz_fault(kind, exc)
                    if kind == 'model':
                        fault['model'] = jobs.index(j) - 1  # one-based manifest position
                    raise mdmz_fail(message, fault) from None
                message += ' Vanta meminta pelepasan GPU.'
                failure = InstallError(message)
                failure.reported = event('failed', message) is True
                # If the notification was lost, __main__ must retry only the safe message.
                raise failure from None


def local(path):
    response = requests.get(LOCAL + path, timeout=15)
    response.raise_for_status()
    return response.json()


def memory_dirs():
    # Private cgroup namespaces expose the container directly at the mount.
    root = Path('/sys/fs/cgroup')
    try:
        for line in Path('/proc/self/cgroup').read_text().splitlines():
            _, controllers, name = line.split(':', 2)
            if '..' in Path(name).parts:
                continue
            if not controllers:
                yield root / name.lstrip('/')
            elif 'memory' in controllers.split(','):
                yield root / 'memory' / name.lstrip('/')
    except (OSError, ValueError):
        pass
    yield root
    yield root / 'memory'


def memory_limits(manifest):
    # A container can see all host RAM in /proc even with a much lower limit.
    limits = []
    ram = manifest.get('hostRamGiB')
    if isinstance(ram, (int, float)) and ram > 0:
        limits.append(ram * 1024**3)
    try:
        physical = os.sysconf('SC_PHYS_PAGES') * os.sysconf('SC_PAGE_SIZE')
        if physical > 0:
            limits.append(physical)
    except (OSError, ValueError):
        pass
    for directory in memory_dirs():
        for name in ('memory.max', 'memory.limit_in_bytes'):
            try:
                limit = int((directory / name).read_text())
                if 0 < limit < 2**60:
                    limits.append(limit)
            except (OSError, ValueError):
                continue
    return limits


def enough_memory(manifest, gib):
    limits = memory_limits(manifest)
    return bool(limits) and min(limits) >= gib * 1024**3


def memory_flags(manifest):
    if not manifest.get('memoryProfile'):
        return []
    compact = manifest.get('compact16')
    flags = ['--cache-none', '--reserve-vram', '2' if compact else '1']
    if is_relay(manifest) or manifest.get('spec', {}).get('directE'):
        # Keep the enabled classes and the repositories installed at startup in sync.
        flags += ['--disable-all-custom-nodes', '--whitelist-custom-nodes',
                  *(Path(name).name for name in node_repos(manifest)), 'vanta_compact']
        if mdmz(manifest):
            flags.append('vanta_mdmz')
            if mdmz469(manifest):
                flags.append('vanta_mdmz469')
    limits = memory_limits(manifest)
    # Leave memory reclaimable on small hosts without changing sampler quality.
    if limits and min(limits) <= 40 * 1024**3:
        flags.append('--disable-pinned-memory')
    return flags


def oom_snapshot():
    # Compare the same counter before and after this specific ComfyUI process.
    for directory in memory_dirs():
        for name in ('memory.events', 'memory.oom_control'):
            path = directory / name
            try:
                for line in path.read_text().splitlines():
                    key, value = line.split()
                    if key == 'oom_kill':
                        return path, int(value)
            except (OSError, ValueError):
                continue
    return None



# One lease runs one prompt. Both v4 and v5 keep tracing and the verified ZIP fallback.
# Keep the same HTTP calls, retry policy, graph, scheduler and memory flags.
_TRACE_REVISION = 'akatz-v1.5-texture-e-single.5+vast-rife60.1'
_TRACE_REVISIONS = (_TRACE_REVISION, 'akatz-v1.5-texture-e-single.4+vast-rife60.1')
_trace = None


def _diagnostic_reason(text, kind=''):
    # Never include exception text, user inputs or raw log lines in the report.
    lower = text[:4096].lower()
    for token, reason in (
            ('cuda out of memory', 'cuda_oom'), ('cuda error: out of memory', 'cuda_oom'),
            ('memori gpu (vram) tidak cukup', 'cuda_log'),
            ('sistem mencatat penghentian proses karena ram', 'ram_kill'),
            ('cannot allocate memory', 'ram'), ('alokasi ram gagal', 'ram'),
            ('no space left on device', 'disk'), ('ruang disk tidak cukup', 'disk'),
            ('susunan mask pelacak', 'mask_layout'), ('susunan kanal mask', 'mask_layout'),
            ('thread pelacak tidak', 'thread'), ('gagal membuat thread', 'thread'),
            ('versi pelacak privat', 'tracker'), ('model pemisah subjek', 'tracker'),
            ('subjek video tidak', 'video_person'), ('subjek foto tidak', 'photo_person'),
            ('foto tidak dapat dibaca', 'photo'), ('latar foto tidak', 'background'),
            ('audio panduan tidak', 'audio'), ('video panduan tidak', 'video'),
            ('frame video sumber kurang', 'short_video'), ('jumlah frame panduan', 'short_video'),
            ('format sumber tidak', 'source'), ('kodek video gagal', 'codec'),
            ('encoder video tidak', 'codec'), ('filter media tidak', 'codec'),
            ('pustaka media tidak', 'library'), ('error while loading shared libraries', 'library'),
            ('sigabrt', 'abort'), ('sigsegv', 'segv'), ('dihentikan paksa', 'killed'),
            ('panduan latar e (', 'guide'), ('penyimpanan mp4', 'encode'),
            ('jumlah frame', 'frames'), ('segmen h3', 'segment'),
            ('mat1 and mat2 shapes', 'tensor'), ('sizes of tensors', 'tensor'),
            ('size of tensor', 'tensor'), ('shape mismatch', 'tensor'),
            ('cuda error', 'cuda'), ('cudnn', 'cuda'), ('belum siap dalam enam menit', 'timeout'),
            ('dua gpu berbeda', 'gpu'), ('rife dua gpu', 'gpu')):
        if token in lower:
            return reason
    return {'MemoryError': 'ram', 'ModuleNotFoundError': 'library', 'ImportError': 'library',
            'FileNotFoundError': 'file', 'PermissionError': 'permission', 'BrokenPipeError': 'pipe',
            'TimeoutError': 'timeout', 'TimeoutExpired': 'timeout', 'ReadTimeout': 'timeout',
            'OutOfMemoryError': 'allocation'}.get(kind.rsplit('.', 1)[-1], 'exception')


def _expected_image(key, graph, spec):
    # Only dimensions guaranteed by #259. H3's native canvas, post-crop
    # canvas and the actual motion timeline have different contracts.
    node = graph[key]
    args = node['inputs']
    kind = node['class_type']
    # MDMZ pads a smaller motion guide after its own aspect-aware resize.
    # Never validate those batches against E's pre-resize driver dimensions.
    if spec.get('eProfile') in ('mdmz-v1', 'mdmz-469-v1') and kind not in ('VAEDecode', 'ImageCrop'):
        return None
    if kind == 'VantaEPhoto':
        return _expected_image(args['image'][0], graph, spec) if args['image'][0] in ('33', '34') else None
    if kind in ('ImageScale', 'ImageCrop'):
        n = 1 if kind == 'ImageScale' else spec.get('h3ModelFrames')
        h, w = args.get('height'), args.get('width')
    elif kind in ('ImagePadForOutpaint', 'VAEDecode'):
        n = 1 if kind == 'ImagePadForOutpaint' else spec.get('h3ModelFrames')
        h, w = spec.get('nativeHeight'), spec.get('nativeWidth')
    elif kind in ('VantaEGuide', 'ImageBatch', 'ImageFromBatch', 'RepeatImageBatch'):
        n = {'VantaEGuide': spec.get('frames'), 'ImageBatch': spec.get('h3ModelFrames'),
             'ImageFromBatch': args.get('length'), 'RepeatImageBatch': args.get('amount')}[kind]
        h, w = spec.get('driverHeight'), spec.get('driverWidth')
    else:
        return None
    if all(type(x) is int and x > 0 for x in (n, h, w)):
        return f'{n}x{h}x{w}x3'


class GraphTrace:
    """Only graph IDs, port names, types, dimensions and fixed categories."""
    def __init__(self, manifest):
        self.spec = manifest['spec']
        self.graph = manifest['graph']
        self.phase = 'startup'
        self.active = None
        self.problem = {}
        self.journal = self.path = None
        self.lock = threading.Lock()
        self.seq = 0
        self.expected = {}
        self.last_step = None

    def open(self, env):
        try:
            import mmap
            with tempfile.NamedTemporaryFile(dir=WORK, prefix='.e-trace-', delete=False) as f:
                self.path = Path(f.name)
                try:
                    os.posix_fallocate(f.fileno(), 0, 65536)
                except (AttributeError, OSError):
                    f.write(bytes(65536))
                    f.flush()
                self.journal = mmap.mmap(f.fileno(), 0)
            env['VANTA_E_TRACE'] = str(self.path)
        except Exception:
            pass  # WebSocket, validation and history are independent fallbacks.

    def close(self):
        try:
            if self.journal is not None:
                self.journal.close()
            if self.path:
                self.path.unlink(missing_ok=True)
        except OSError:
            pass

    def fail(self, reason, node=None, **details):
        if not self.problem:
            self.problem = dict(reason=reason, culprit=node, **details)

    def validation(self, response, catalog):
        try:
            body = response.json()
            errors = body.get('node_errors') or {}
            for node, report in errors.items():
                for item in report.get('errors', []):
                    info = item.get('extra_info') or {}
                    key = info.get('input_name')
                    code = item.get('type')
                    if code == 'exception_during_inner_validation':
                        continue
                    expected = (info.get('input_config') or [None])[0]
                    if not isinstance(expected, str):
                        expected = None
                    self.fail(code if code in ('required_input_missing', 'return_type_mismatch',
                              'bad_linked_input', 'dependency_cycle', 'invalid_input_type',
                              'invalid_dynamic_input', 'custom_validation_failed') else 'validation',
                              node, port=key, expectedType=expected, actualType=info.get('received_type'))
                    return
            # A broken source ID or output slot can prevent node_errors from
            # being populated. Use the installed catalog only on rejection.
            for dest, entry in self.graph.items():
                for port, link in entry['inputs'].items():
                    if isinstance(link, list) and len(link) == 2:
                        src, slot = link
                        if src not in self.graph:
                            self.fail('source_missing', dest, port=port)
                            return
                        outputs = catalog.get(self.graph[src]['class_type'], {}).get('output')
                        if isinstance(outputs, list) and (type(slot) is not int or not 0 <= slot < len(outputs)):
                            self.fail('slot_missing', dest, port=port)
                            return
            extra = (body.get('error') or {}).get('extra_info') or {}
            self.fail('validation', extra.get('node_id') or next(iter(errors), None))
        except Exception:
            self.fail('validation')

    def execution_error(self, failure):
        try:
            node = str(failure.get('node_id') or self.active or '')
            text = str(failure.get('exception_message', ''))[:4096]
            kind = str(failure.get('exception_type', '')).rsplit('.', 1)[-1]
            if not re.fullmatch(r'[A-Za-z]{1,30}Error|TimeoutExpired', kind):
                kind = ''
            code = re.search(r'Panduan latar E \((-?\d+)\)', text)
            frame = re.search(r'\bframe (\d{1,6})/\d+', text)
            line = re.search(r'\bsingle_scene\.py#(\d{1,5})\]', text)
            self.fail(_diagnostic_reason(text, kind), node, exception=kind,
                      guideLine=int(line[1]) if line else None,
                      frame=int(frame[1]) if frame else None, code=int(code[1]) if code else None)
        except Exception:
            self.fail('exception', self.active)

    def snapshot(self, terminal=False):
        with self.lock:
            self.seq += 1
            done, inputs, outputs, location = [], {}, {}, {}
            current = last = failed = None
            step = self.phase
            if self.journal is not None:
                end = self.journal.find(b'\0', 64)
                block = self.journal[64:end if end >= 0 else len(self.journal)]
                for row in block.split(b'\n')[:-1]:
                    try:
                        node, action, data = json.loads(row)
                    except (TypeError, ValueError):
                        break
                    if node not in self.graph:
                        continue
                    if action == 'begin':
                        current, step = node, 'input'
                    elif action == 'input':
                        inputs[node] = data
                        step = 'execute'
                    elif action == 'output':
                        outputs[node] = data
                        step = 'output'
                    elif action == 'ok':
                        done.append(node)
                        last, current, step = node, None, 'between'
                    elif action == 'failure' and not failed:
                        failed = node
                        location = dict(source=data[0], line=data[1])
            fault = dict(self.problem)
            if line := fault.pop('guideLine', None):
                location = dict(source='single_scene.py', line=line)
            culprit = fault.pop('culprit', None) or failed
            if self.phase in ('transfer', 'startup', 'validation', 'result'):
                step = self.phase
            node = culprit or current or (self.active if self.active not in done else None)
            if step == 'transfer':
                node = None
            plan = {k: v['class_type'] for k, v in self.graph.items()}
            links, read = [], 0
            for dest, config in self.graph.items():
                for key, link in config['inputs'].items():
                    if not isinstance(link, list) or len(link) != 2:
                        continue
                    src, slot = link
                    out = outputs.get(src)
                    produced = None
                    if out is not None:
                        produced = out[slot] if type(slot) is int and 0 <= slot < len(out) else 'missing'
                    received = inputs.get(dest, {}).get(key)
                    if received not in (None, 'missing', 'empty'):
                        read += 1
                    if src not in self.expected:
                        self.expected[src] = _expected_image(src, self.graph, self.spec) if src in self.graph else None
                    links.append([src, slot, dest, key, produced, received,
                                  self.expected[src] if slot == 0 else None])
            # Do not let the last successful guide pollute later nodes.
            if self.journal is not None and node in ('1000','1004') and step == 'execute':
                import struct
                op, index, h, w = struct.unpack_from('<16sIII', self.journal, 0)
                op = op.rstrip(b'\0').decode('ascii', 'ignore')
                if op and op != 'complete':
                    fault.update(operation=op, frame=index or fault.get('frame'), maskH=h, maskW=w)
            # Normal traffic carries only the current neighborhood. A failure
            # includes the full graph and all observed link endpoints.
            return dict(v=1, seq=self.seq, phase=step, node=node, kind=plan.get(node),
                        last=last, finished=done, nodeCount=len(plan), edgeCount=len(links),
                        observed=read, step=self.last_step, **location, **fault,
                        edges=links if terminal else [e for e in links if node in (e[0],e[2])],
                        **({'plan':plan} if terminal else {}))


def _snapshot(terminal=False):
    try:
        if _trace is not None:
            return _trace.snapshot(terminal)
    except Exception:
        pass  # A corrupt or unavailable journal must not affect the job.



def process_error(code, before, node=None):
    after = oom_snapshot()
    killed = before and after and before[0] == after[0] and after[1] > before[1]
    # Only send classifications, never the log, node inputs or credentials.
    tail = b''
    try:
        with (WORK / 'comfy.log').open('rb') as log:
            log.seek(max(0, log.seek(0, 2) - 65536))
            tail = log.read().lower()
    except OSError:
        pass
    info = 'kode ' + str(code)
    if node and re.fullmatch(r'[0-9]{1,8}', str(node)):
        info += ', node ' + str(node)
    if code in (-9, 137) and killed:
        reason = 'Sistem mencatat penghentian proses karena RAM habis selama tugas ini.'
    elif b'cuda out of memory' in tail or b'cuda error: out of memory' in tail:
        reason = 'Log melaporkan memori GPU (VRAM) tidak cukup.'
    elif b'defaultcpuallocator: can\'t allocate memory' in tail or b'cannot allocate memory' in tail:
        reason = 'Log melaporkan alokasi RAM gagal.'
    elif code in (-9, 137):
        reason = 'Proses dihentikan paksa. Penyebabnya belum diketahui.'
    elif code in (-11, 139):
        reason = 'Terjadi kesalahan akses memori (SIGSEGV).'
    elif code in (-signal.SIGABRT, 128 + signal.SIGABRT):
        reason = ('Pustaka gagal membuat thread (SIGABRT).' if b'pthread_create failed' in tail
                  else 'Proses menerima SIGABRT. Penyebab spesifik tidak tercatat.')
    else:
        reason = 'Penyebabnya belum diketahui.'
    return RuntimeError('Proses ComfyUI berhenti (' + info + '). ' + reason)


def await_output(prompt_id, graph, client, proc, ws, before=None, relay_segments=None):
    import websocket
    last_phase = None
    last_progress = 0.0
    active_node = None
    samplers = sorted((node for node, config in graph.items() if config['class_type'] == 'SamplerCustomAdvanced'), key=lambda k: int(k) if k.isdigit() else 0)
    segments = {node: {'segment': index, 'segments': len(samplers)} for index, node in enumerate(samplers, 1)}
    relay_nodes = {}
    next_history = 0.0
    while proc.poll() is None:
        try:
            if ws is None:
                ws = websocket.create_connection('ws://127.0.0.1:8188/ws?clientId=' + client, timeout=2)
            msg = ws.recv()
            if isinstance(msg, str):
                packet = json.loads(msg)
                data = packet.get('data', {})
                if _trace is not None and data.get('prompt_id') == prompt_id:
                    if packet.get('type') == 'execution_error':
                        _trace.execution_error(data)
                    elif packet.get('type') == 'execution_interrupted':
                        _trace.fail('interrupted', data.get('node_id'))
                if data.get('prompt_id') == prompt_id and packet.get('type') == 'executing':
                    node = str(data.get('node'))
                    # Native StartLoop expands "sample" into one distinct execution ID per window.
                    display = str(data.get('display_node') or node)
                    if relay_segments and display == 'sample' and node not in relay_nodes:
                        relay_nodes[node] = {'segment': min(len(relay_nodes) + 1, relay_segments), 'segments': relay_segments}
                        segments[node] = relay_nodes[node]
                    active_node = node
                    if _trace is not None:
                        _trace.active = node if node in graph else None
                    kind = graph.get(display, {}).get('class_type')
                    global _memory_stage
                    if kind in ('VantaRifeEncode', 'RIFEInterpolation'):
                        _memory_stage = 'rife'
                    elif kind == 'VAEDecode':
                        _memory_stage = 'decode'
                    elif kind in ('RTDETR_detect','SDPoseKeypointExtractor','VantaMotionMap'):
                        _memory_stage = 'pose'
                    elif kind in ('SamplerCustomAdvanced','MiniMaxH3ReferenceToVideo','H3RelayApplyHistory'):
                        _memory_stage = 'h3'
                    if kind in ['RIFEInterpolation', 'VHS_VideoCombine', 'VantaRifeEncode', 'SamplerCustomAdvanced']:
                        phase = {'RIFEInterpolation': 'rife', 'VantaRifeEncode': 'rife', 'VHS_VideoCombine': 'encode', 'SamplerCustomAdvanced': 'render'}[kind]
                        if phase != last_phase or phase == 'render':
                            event(phase, progress={'reset': True, **segments.get(node, {})})
                            last_phase = phase
                    if data.get('node') is not None:
                        continue
                if data.get('prompt_id') == prompt_id and packet.get('type') == 'progress':
                    node = str(data.get('node') or active_node)
                    if _trace is not None:
                        _trace.last_step = [node, data.get('value'), data.get('max')]
                    phase = {'SamplerCustomAdvanced': 'render', 'RIFEInterpolation': 'rife', 'VantaRifeEncode': 'rife'}.get(graph.get('sample' if node in relay_nodes else node, {}).get('class_type'))
                    if phase and (time.monotonic() - last_progress >= 5 or data.get('value') == data.get('max')):
                        event(phase, progress={'value': data.get('value'), 'max': data.get('max'), **segments.get(node, {})})
                        last_progress = time.monotonic()
        except websocket.WebSocketTimeoutException:
            pass
        except (OSError, websocket.WebSocketException, json.JSONDecodeError):
            if ws:
                ws.close()
            ws = None
            time.sleep(2)
        if time.monotonic() < next_history:
            continue
        next_history = time.monotonic() + 3
        try:
            history = local('/history/' + prompt_id).get(prompt_id)
        except (requests.RequestException, json.JSONDecodeError):
            continue
        if not history:
            continue
        if history.get('status', {}).get('status_str') != 'success':
            msgs = history.get('status', {}).get('messages', [])
            if _trace is not None:
                for name, failure in msgs:
                    if name == 'execution_error':
                        _trace.execution_error(failure)
                    elif name == 'execution_interrupted':
                        _trace.fail('interrupted', failure.get('node_id'))
                _trace.fail('execution', _trace.active)
                raise RuntimeError('Eksekusi MDMZ berhenti.' if _trace.spec.get('eProfile') in ('mdmz-v1', 'mdmz-469-v1')
                                   else 'Eksekusi E Satu Segmen berhenti.')
            failure = next((v for name, v in reversed(msgs) if name == 'execution_error'), {})
            raise RuntimeError('ComfyUI: ' + str(failure.get('node_type', 'eksekusi')) + ' · ' + str(failure.get('exception_message', 'gagal'))[:180])
        for entry in history.get('outputs', {}).get('490', {}).get('gifs', []):
            if entry.get('type') != 'output':
                continue
            root = (COMFY / 'output').resolve()
            path = (root / entry.get('subfolder', '') / entry['filename']).resolve()
            if path.is_relative_to(root) and path.suffix == '.mp4' and path.is_file():
                return path
        if _trace is not None:
            _trace.phase = 'result'
            _trace.fail('no_output', '490')
        raise RuntimeError('MP4 final node 490 tidak ditemukan.')
    exc = process_error(proc.returncode, before, active_node)
    if _trace is not None:
        _trace.fail(_diagnostic_reason(str(exc)), code=proc.returncode, process=True)
    raise exc


def hybrid_graph(manifest, catalog):
    """Only adapt I/O on a disposable execution copy, never on the persisted E plan."""
    graph = manifest['graph']
    spec = manifest.get('spec', {})
    if spec.get('eProfile') == 'e-single-1':
        # Already a single bounded input read and a single output spool.
        return graph
    if (not original_e(manifest) or manifest.get('gpuCount', 1) != 1 or cpu_limit(manifest) < 2
            or not {'VantaEWrite', 'VantaEJoin', 'VantaEVideo'} <= catalog.keys()):
        return graph
    result = graph.copy()
    # Each native crop already excludes the overlap. The final ImageBatch
    # tree only concatenates identically sized RGB images in chronological order.
    seen = set()
    lengths = []

    def branch(link):
        key, slot = link
        if slot != 0 or key in seen:
            raise ValueError('unexpected output link')
        seen.add(key)
        node = graph[key]
        inp = node['inputs']
        if node['class_type'] == 'ImageBatch':
            left = branch(inp['image1'])
            right = branch(inp['image2'])
            result[key] = {'class_type': 'VantaEJoin', 'inputs': {'left': left, 'right': right}}
            return [key, 0]
        if (node['class_type'] != 'ImageCrop' or (inp['width'], inp['height']) != (spec['width'], spec['height'])
                or inp['image'][1] != 0):
            raise ValueError('unexpected crop')
        trimmed = graph[inp['image'][0]]
        if trimmed['class_type'] != 'ImageFromBatch' or graph[trimmed['inputs']['image'][0]]['class_type'] != 'VAEDecode':
            raise ValueError('unexpected batch')
        count = trimmed['inputs']['length']
        lengths.append(count)
        write = 'e_write_' + key
        result[write] = {'class_type': 'VantaEWrite', 'inputs': {'images': link, 'count': count}}
        return [write, 0]

    try:
        output = graph['490']
        final = output['inputs']
        store = graph['vast_part_0']
        args = store['inputs']
        if (output['class_type'] != 'VantaRifeEncode' or final['segments'] != ['vast_part_0', 0]
                or store['class_type'] != 'VantaStoreSegment' or args.get('start_frame') != 0
                or args.get('frame_count') != spec['frames'] or final['frames'] != spec['frames']):
            return graph
        root = branch(args['images'])
        if sum(lengths) != spec['frames'] or len(lengths) != spec['h3Segments']:
            return graph
        if len(lengths) > 1:
            del result['vast_part_0']
            result['490'] = dict(output, inputs=dict(final, segments=root))
        else:
            result = graph.copy()
        # Never duplicate the single uncapped guide on shorter clips.
        videos = [k for k, v in graph.items() if v['class_type'] == 'VHS_LoadVideo']
        if (len(videos) > 1 and len(videos) == len(lengths)
                and all(0 < graph[k]['inputs']['frame_load_cap'] <= 124
                        and graph[k]['inputs']['skip_first_frames'] >= 0
                        and graph[k]['inputs'] == dict(video='guide.mp4', force_rate=24, format='None',
                            custom_width=0, custom_height=0, select_every_nth=1,
                            frame_load_cap=graph[k]['inputs']['frame_load_cap'],
                            skip_first_frames=graph[k]['inputs']['skip_first_frames']) for k in videos)
                and cpu_limit(manifest) >= 3 and enough_memory(manifest, 48)):
            for key in videos:
                result[key] = dict(graph[key], class_type='VantaEVideo')
        return result
    except (KeyError, IndexError, ValueError, TypeError):
        # An older worker/catalog or an unfamiliar delivery graph keeps the original path.
        return graph


def match_e_joins(graph, catalog):
    """Match pinned H3 continuations on the execution copy, before AV separation."""
    kind = 'MiniMaxH3JoinMatch'
    # Manual guards avoid classifying a padded final window as a static shot.
    tuning = dict(strength=0.65, tuning='manual', min_excess=1.5, match_spread=True,
                  min_excess_spread=1.5, match_detail=True, min_excess_detail=1.5)
    result = graph.copy()
    seen = set()

    def inputs(link, expected, port=0):
        key, slot = link
        if slot != port or graph[key]['class_type'] != expected:
            raise ValueError('unexpected E link')
        return graph[key]['inputs']

    def crops(link):
        # Original ImageBatch tree or its hybrid disk equivalent, in output order.
        key, slot = link
        if key in seen or slot != 0:
            raise ValueError('unexpected E branch')
        seen.add(key)
        node = graph[key]
        op, args = node['class_type'], node['inputs']
        if op in ('VantaStoreSegment', 'VantaEWrite'):
            yield from crops(args['images'])
        elif op in ('ImageBatch', 'VantaEJoin'):
            for name in (('image1', 'image2') if op == 'ImageBatch' else ('left', 'right')):
                yield from crops(args[name])
        else:
            yield inputs(inputs(link, 'ImageCrop')['image'], 'ImageFromBatch')

    def wire(key, **changes):
        result[key] = dict(graph[key], inputs={**graph[key]['inputs'], **changes})

    try:
        schema = catalog[kind]['input']
        required = schema['required']
        if (set(required) != set(tuning) | {'samples', 'context_length'}
                or required['samples'][0] != 'LATENT' or required['context_length'][0] != 'INT'
                or schema['optional']['context_latent'][0] != 'LATENT'
                or 'manual' not in required['tuning'][0]
                or any(required[k][0] != ('BOOLEAN' if isinstance(v, bool) else 'FLOAT')
                       for k, v in tuning.items() if k != 'tuning')
                or catalog[kind]['output'][0] != 'LATENT'
                or catalog['MiniMaxH3MotionContext']['output'][1] != 'INT'):
            return graph
        output = inputs(['490', 0], 'VantaRifeEncode')
        remaining = output['frames']
        previous = matched = None
        size = None
        for trim in crops(output['segments']):
            split = inputs(trim['image'], 'VAEDecode')['samples']
            samples = inputs(split, 'LTXVSeparateAVLatent')['av_latent']
            sampler = inputs(samples, 'SamplerCustomAdvanced')
            ref = inputs(sampler['latent_image'], 'MiniMaxH3ReferenceToVideo', 1)
            size = size or (ref['width'], ref['height'])
            skip = 5 if previous else 0
            kept = trim['length']
            if (ref['length'] != 124 or size != (ref['width'], ref['height'])
                    or trim['batch_index'] != skip or not 0 < kept == min(124 - skip, remaining)):
                return graph
            remaining -= kept
            if previous:
                ctx = inputs(sampler['guider'], 'CFGGuider')['positive']
                if graph[ctx[0]]['class_type'] == 'MiniMaxH3AddGuide':
                    ctx = inputs(ctx, 'MiniMaxH3AddGuide')['positive']
                pin = inputs(ctx, 'MiniMaxH3MotionContext')
                if (pin['hold'] != 'pinned' or pin['geiru_drop'] is not False or pin['context_length'] != '5'
                        or pin['context_latent'] != previous or pin['latent'] != sampler['latent_image']):
                    return graph
                if matched != previous:
                    wire(ctx[0], context_latent=matched)
                # H3 samples 124 frames even on padded tails. Join Match measures
                # steps 6 and 11 (through local frame 38), so require all 39.
                if kept + skip >= 39:
                    key = 'e_match_' + samples[0]
                    if key in result:
                        return graph
                    result[key] = dict(class_type=kind, inputs=dict(tuning, samples=samples,
                                       context_latent=matched, context_length=[ctx[0], 1]))
                    matched = [key, 0]
                    wire(split[0], av_latent=matched)
            else:
                matched = samples
            previous = samples
        return result if not remaining and len(result) > len(graph) else graph
    except (KeyError, IndexError, ValueError, TypeError):
        return graph


def visual_graph(manifest, graph, catalog):
    # Operate only on the verified execution copy. No changes to source files,
    # caption input, original E seed nodes, time slices, audio or RIFE.
    if not visual_e(manifest) or not {'VantaEPhoto', 'VantaEGuide'} <= catalog.keys():
        return graph
    updated = graph.copy()
    for key, node in graph.items():
        if node['class_type'] == 'VHS_LoadVideo':
            # Reads without prefetch (also the single, uncapped loader).
            updated[key] = dict(node, class_type='VantaEGuide')
        if node['class_type'] == 'ImagePadForOutpaint':
            # Work in the actual reference/anchor grid, before neutral padding.
            image = node['inputs']['image']
            if graph[image[0]]['class_type'] not in ('LoadImage', 'ImageScale'):
                continue
            label = 'e_photo_' + key
            updated[label] = dict(class_type='VantaEPhoto', inputs=dict(image=image))
            updated[key] = dict(node, inputs=dict(node['inputs'], image=[label, 0]))
    if manifest['spec'].get('eProfile') == 'e-single-1':
        return updated
    return match_e_joins(updated, catalog)


def visual_counts(graph):
    """Only aggregate execution-graph counts, never media, prompts or user data."""
    kinds = [node['class_type'] for node in graph.values()]
    return {'photo': kinds.count('VantaEPhoto'),
            'guide': kinds.count('VantaEGuide') + kinds.count('VantaEVideo'),
            'joins': kinds.count('MiniMaxH3JoinMatch')}


def render_env(manifest):
    env = os.environ.copy()
    env.pop('VANTA_E_TRACE', None)
    env.pop('VANTA_E_SINGLE_V5', None)
    env.pop('VANTA_JOB_TOKEN', None)
    env.pop('VANTA_JOB_URL', None)
    env.pop('VANTA_RELAY_EXPORT', None)
    env.pop('VANTA_PHOTO_CROP', None)
    env.pop('VANTA_ORIGINAL_E', None)
    env.pop('VANTA_FL2VA', None)
    env.pop('VANTA_WORKFLOW_GUIDE', None)
    env.pop('VANTA_NODE_INPUTS', None)
    mode = guide_mode(manifest)
    if mode == 'single' and manifest['spec'].get('revision') == _TRACE_REVISION:
        env['VANTA_E_SINGLE_V5'] = '1'
    if original_e(manifest) or fl2va(manifest) or akatz_single(manifest) or mdmz(manifest):
        spec = manifest['spec']
        keys = ('frames', 'hasAudio', 'driverContentWidth', 'driverContentHeight',
                'driverWidth', 'driverHeight', 'photoWidth', 'photoHeight')
        inputs = {k: spec.get(k) for k in keys}
        inputs.update(mode='mdmz' if mdmz(manifest) else mode or 'video',
                      convertToSrgb=bool(manifest.get('photo', {}).get('convertToSrgb')))
        if mdmz469(manifest):
            inputs['sampler469'] = True
        env['VANTA_NODE_INPUTS'] = json.dumps(inputs)
    if mode:
        keys = ('frames', 'hasAudio', 'driverContentWidth', 'driverContentHeight', 'driverWidth', 'driverHeight')
        env['VANTA_WORKFLOW_GUIDE'] = json.dumps(dict(mode=mode, **{k: manifest['spec'][k] for k in keys}))
    if fl2va(manifest):
        env['VANTA_FL2VA'] = '1'
    env.pop('VANTA_E_VISUAL', None)
    if visual_e(manifest):
        env['VANTA_E_VISUAL'] = '1'
    env.pop('VANTA_E_READAHEAD', None)
    env.pop('VANTA_E_AAC', None)
    if original_e(manifest):
        env['VANTA_ORIGINAL_E'] = '1'
    # Single Akatz already crops to the photo before the E output spool.
    if is_relay(manifest) and not akatz_single(manifest):
        spec = manifest['spec']
        if bool(spec.get('photoGrid')) != (manifest['graph'].get('prepare',{}).get('class_type')=='VantaPhotoRelaySource'):
            raise RuntimeError('Versi persiapan foto dan ekspor tidak sesuai.')
        key = 'VANTA_PHOTO_CROP' if spec.get('photoGrid') else 'VANTA_RELAY_EXPORT'
        env[key] = f"{spec['width']}x{spec['height']}"
    env.pop('VANTA_RIFE_GPU', None)
    env.pop('VANTA_RIFE_CONFIG', None)
    # Preserve CPU time for H3 while the second card is interpolating.
    share = cpu_limit(manifest)
    if original_e(manifest) and manifest.get('gpuCount', 1) == 1 and share >= 2:
        if enough_memory(manifest, 24):
            env['VANTA_E_READAHEAD'] = '1'
    env['VANTA_FFMPEG_THREADS'] = str(max(1, min(16, int(share * (.5 if manifest.get('gpuCount') == 2 else .8)))))
    if manifest.get('gpuCount', 1) == 2:
        # Keep the CUDA names provided by the container (ordinals or UUIDs).
        visible = env.get('CUDA_VISIBLE_DEVICES', '').strip()
        devices = ['0', '1'] if visible in ('', 'all') else [d.strip() for d in visible.split(',') if d.strip()]
        if len(devices) < 2 or devices[0] == devices[1]:
            raise RuntimeError('Dua GPU berbeda diperlukan untuk penawaran ini.')
        node = manifest['graph']['490']
        if node['class_type'] != 'VantaRifeEncode':
            raise RuntimeError('Konfigurasi RIFE dua GPU tidak tersedia.')
        settings = {k:v for k,v in node['inputs'].items() if k != 'segments'}
        env.update(CUDA_VISIBLE_DEVICES=devices[0], VANTA_RIFE_GPU=devices[1], VANTA_RIFE_CONFIG=json.dumps(settings))
    return env


def render(manifest):
    global _trace
    spec = manifest.get('spec', {})
    if mdmz(manifest) or (spec.get('revision') in _TRACE_REVISIONS and spec.get('eProfile') == 'e-single-1'
                          and spec.get('h3Segments') == 1):
        _trace = GraphTrace(manifest)
    start_stage('comfy')
    graph = manifest['graph']
    before = oom_snapshot()
    env = render_env(manifest)
    if _trace is not None:
        _trace.open(env)
    with (WORK / 'comfy.log').open('wb') as log:
        proc = subprocess.Popen([sys.executable, 'main.py', *memory_flags(manifest), '--listen', '127.0.0.1', '--port', '8188',
                                 '--disable-auto-launch', '--preview-method', 'none'], cwd=COMFY, stdout=log, stderr=log, env=env)
    try:
        for _ in range(180):
            if proc.poll() is not None:
                exc = process_error(proc.returncode, before)
                if _trace is not None:
                    _trace.fail(_diagnostic_reason(str(exc)), code=proc.returncode, process=True)
                raise exc
            try:
                catalog = local('/object_info')
                break
            except (requests.RequestException, ValueError):
                time.sleep(2)
        else:
            raise RuntimeError('ComfyUI belum siap dalam enam menit.')
        missing = {n['class_type'] for n in graph.values()} - catalog.keys()
        if mdmz(manifest):
            if mdmz469(manifest) and graph.get('469', {}).get('class_type') != 'VantaMdmz469':
                raise RuntimeError('Versi node 469 MDMZ tidak sesuai.')
            for dep, node in [('VHS_LoadVideo', '970'), ('RIFEInterpolation', '490')] + (
                    [('SamplerCustomAdvanced', '469')] if mdmz469(manifest) else []):
                if dep not in catalog:
                    if _trace is not None:
                        _trace.phase = 'validation'
                        _trace.fail('node_missing', node)
                    raise RuntimeError('Node belum terpasang: ' + dep)
        if missing:
            if _trace is not None:
                _trace.phase = 'validation'
                _trace.fail('node_missing', next(k for k, v in graph.items() if v['class_type'] in missing))
            raise RuntimeError('Node belum terpasang: ' + ', '.join(sorted(missing)))
        graph = hybrid_graph(manifest, catalog)
        graph = visual_graph(manifest, graph, catalog)
        if _trace is not None:
            _trace.graph = graph
            _trace.phase = 'validation'
        start_stage('ready')
        if visual_e(manifest):
            event('render', progress={'visualNodes': visual_counts(graph)})
        else:
            event('render')
        client = str(uuid.uuid4())
        # Subscribe before enqueueing so even a fast transition to RIFE is observed.
        import websocket
        try:
            ws = websocket.create_connection('ws://127.0.0.1:8188/ws?clientId=' + client, timeout=2)
        except (OSError, websocket.WebSocketException):
            ws = None
        request = {'client_id': client, 'prompt': graph}
        if is_relay(manifest):
            # Preserve the official API graph. Do not also encode the stock
            # 24 FPS file or write a redundant full-resolution mask preview.
            request['partial_execution_targets'] = ['490']
        resp = requests.post(LOCAL + '/prompt', json=request, timeout=120)
        if _trace is not None and (not resp.ok or resp.json().get('node_errors')):
            _trace.validation(resp, catalog)
            raise RuntimeError('Validasi graf MDMZ gagal.' if mdmz(manifest) else 'Validasi graf E Satu Segmen gagal.')
        if not resp.ok:
            issues = resp.json().get('node_errors', {})
            detail = ', '.join(str(i) + ' ' + str(node.get('class_type', '')) + ' ' +
                               str(next(iter(node.get('errors', [])), {}).get('details', '')) for i, node in issues.items())
            raise RuntimeError('Validasi graf ComfyUI: ' + detail[:250])
        if (is_relay(manifest) or manifest.get('spec',{}).get('directE')) and resp.json().get('node_errors'):
            raise RuntimeError('Validasi graf H3 gagal.')
        if _trace is not None:
            _trace.phase = 'run'
        # Only the progress reader needs the stock sampler name. Keep the
        # executed graph and diagnostics on the actual class at node 469.
        progress_graph = graph
        if mdmz469(manifest):
            progress_graph = {**graph, '469': {**graph['469'], 'class_type': 'SamplerCustomAdvanced'}}
        return await_output(resp.json()['prompt_id'], progress_graph, client, proc, ws, before,
                            manifest.get('spec', {}).get('h3Segments'))
    finally:
        proc.terminate()
        try:
            proc.wait(timeout=15)
        except subprocess.TimeoutExpired:
            proc.kill()
            proc.wait()


def read_receipt(response, sha, size):
    if response.status_code not in (200, 202):
        return None
    try:
        body = response.json()
    except ValueError:
        return None
    if not isinstance(body, dict):
        return None
    if (response.status_code == 200 and body.get('received') is True and
            body.get('sha256') == sha and body.get('bytes') == size):
        return 'confirmed'
    offset = body.get('offset')
    if (body.get('received') is False and type(offset) is int and 0 <= offset <= size and
            (body.get('sha256') == sha or (offset == 0 and body.get('sha256') is None))):
        return offset
    return None


def shape_counts():
    """Aggregate only frame counts. Diagnostics must never block the MP4."""
    try:
        with (WORK / 'comfy.log').open('rb') as f:
            f.seek(max(0, f.seek(0, 2) - 2**20))
            tail = f.read()
    except OSError:
        return None
    counts = [0, 0, 0]
    for row in re.findall(rb'VANTA_SHAPE_COUNTS (\d{1,3}) (\d{1,3}) (\d{1,3})[ \t]*[\r\n]', tail):
        n, usable, changed = map(int, row)
        if 0 <= changed <= usable <= n <= 124:
            counts[0] += n
            counts[1] += usable
            counts[2] += changed
    return counts if 0 < counts[0] <= 3592 else None


def outfit_count(frames):
    # The node logs an aggregate count only. Missing telemetry never blocks export.
    try:
        with (WORK / 'comfy.log').open('rb') as f:
            f.seek(max(0, f.seek(0, 2) - 2**20))
            values = re.findall(rb'VANTA_OUTFIT_FRAMES (\d{1,4})[ \t]*[\r\n]', f.read())
        if len(values) == 1 and int(values[0]) <= frames:
            return int(values[0])
    except OSError:
        pass


def deliver(path, guide_counts=None, outfit_frames=None):
    if outfit_frames is not None:
        report = {'outfitFrames': outfit_frames}
        if _memory_high:
            report['sampledMiB'] = memory_samples()
        event('transfer', progress=report)
    elif guide_counts:
        report = {'shapeCounts': guide_counts}
        if _memory_high:
            report['sampledMiB'] = memory_samples()
        event('transfer', progress=report)
    elif _memory_high:
        event('transfer', progress={'sampledMiB': memory_samples()})
    else:
        event('transfer')
    h = hashlib.sha256()
    size = path.stat().st_size
    if not size:
        raise ValueError('MP4 kosong.')
    with path.open('rb') as f:
        for chunk in iter(lambda: f.read(2**20), b''):
            h.update(chunk)
    sha = h.hexdigest()
    offset = None
    attempts = 0
    highest = 0
    while attempts < 12:
        try:
            # Recover the last flushed byte after a restart or a lost response.
            if offset is None or offset == size:
                r = requests.get(REMOTE + '/receipt', headers=HEADERS, timeout=(10, 25), allow_redirects=False)
                status = read_receipt(r, sha, size)
                if status == 'confirmed':
                    return
                if status is None or status == size:
                    raise requests.RequestException('Menunggu bukti penerimaan MP4.')
                offset = status
            with path.open('rb') as f:
                f.seek(offset)
                part = f.read(8 * 1024**2)
            end = offset + len(part)
            headers = {**HEADERS, 'Content-Type': 'video/mp4', 'X-Content-SHA256': sha,
                       'Content-Range': f'bytes {offset}-{end - 1}/{size}',
                       'X-Part-SHA256': hashlib.sha256(part).hexdigest()}
            r = requests.put(REMOTE + '/result', data=part, headers=headers,
                             timeout=(20, 120), allow_redirects=False)
            status = read_receipt(r, sha, size)
            if status == 'confirmed':
                return
            if r.status_code in (400, 401, 410, 413, 422):
                raise ValueError('Vanta menolak MP4 (' + str(r.status_code) + ').')
            if status == end and end > highest:
                highest = offset = end
                attempts = 0
                continue
        except requests.RequestException:
            pass
        offset = None
        time.sleep(min(30, 2 ** attempts))
        attempts += 1
    raise RuntimeError('Vanta belum mengonfirmasi MP4 setelah percobaan ulang.')


def main():
    stop = threading.Event()
    thread = threading.Thread(target=report_connection, args=(stop,), daemon=True)
    thread.start()
    try:
        run_job()
    finally:
        stop.set()


def fetch_manifest():
    # Only retry a read on the current lease. Never replay a prompt or a
    # rental. A revoked token or an invalid workflow must stop immediately.
    started = time.monotonic()
    for attempt in range(len(_RECONNECT) + 1):
        try:
            resp = requests.get(REMOTE + '/manifest', headers=HEADERS, timeout=(5, 12), allow_redirects=False)
            if resp.status_code == 200:
                return resp.json()
            if resp.status_code not in _TRANSIENT:
                raise RuntimeError(f'Vanta menolak konfigurasi render (HTTP {resp.status_code}).')
        except (requests.RequestException, ValueError):
            pass
        if not retry_callback(attempt, started):
            break
    raise RuntimeError('Konfigurasi render belum dapat dibaca dari Vanta.')


def run_job():
    global _resources
    WORK.mkdir(parents=True, exist_ok=True)
    marker = WORK / 'render-started'
    final = WORK / 'final.mp4'
    manifest = None
    if not final.is_file():
        if marker.exists():
            raise RuntimeError('Worker sempat terputus saat render. GPU akan dilepas.')
        manifest = fetch_manifest()
        _resources = (manifest.get('gpuCount', 1), cpu_limit(manifest))
        if mdmz(manifest):
            supervise_mdmz(manifest)
        else:
            setup(manifest)
        requests_stats = stats()
        if requests_stats:
            try:
                requests.post(REMOTE + '/heartbeat', headers=HEADERS, json=requests_stats, timeout=(3, 5), allow_redirects=False)
            except requests.RequestException:
                pass
        marker.touch()
        if manifest.get('spec',{}).get('native1080') or mdmz(manifest):
            stop_sample = threading.Event()
            threading.Thread(target=sample_memory,args=(stop_sample,),daemon=True).start()
            try:
                render(manifest).replace(final)
            finally:
                stop_sample.set()
        else:
            render(manifest).replace(final)
    if manifest and manifest.get('spec', {}).get('eProfile') in ('e-shape-motion-1', 'e-motion-trial-1'):
        return deliver(final, guide_counts=shape_counts())
    if manifest and guide_mode(manifest) == 'single':
        return deliver(final, outfit_frames=outfit_count(manifest['spec']['frames']))
    deliver(final)


if __name__ == '__main__':
    if len(sys.argv) == 3 and sys.argv[1] == '--mdmz-setup':
        with os.fdopen(int(sys.argv[2]), 'w') as reply:
            mdmz_setup_child(reply)
        sys.exit(0)
    try:
        main()
    except Exception as exc:
        if _trace is not None:
            _trace.fail(_diagnostic_reason(str(exc), type(exc).__name__), exception=type(exc).__name__)
            title = 'MDMZ' if _trace.spec.get('eProfile') in ('mdmz-v1', 'mdmz-469-v1') else 'E Satu Segmen'
            event('failed', title + ' terhenti. Periksa catatan diagnosis di History.')
        elif isinstance(exc, InstallError) and hasattr(exc, 'fault'):
            if not exc.reported:
                event('failed', str(exc), progress={'setupFault': exc.fault})
        elif not (isinstance(exc, InstallError) and exc.reported):
            event('failed', str(exc).replace(TOKEN, '[redacted]') if TOKEN else str(exc))
        sys.exit(1)
    finally:
        if _trace is not None:
            _trace.close()
