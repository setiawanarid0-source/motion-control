"""Run one authorized Vanta video job. ComfyUI is only reachable on this machine's loopback."""
import concurrent.futures
from fractions import Fraction
import hashlib
import importlib.metadata
import importlib.util
import json
import os
from pathlib import Path
import re
import shutil
import subprocess
import sys
import threading
import time
import uuid
import zipfile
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
OJ_LEGACY = 'openjutsu-advanced-standard.1+vast-rife60.1'
OJ_CURRENT = 'openjutsu-advanced-standard.1+vast-rife60.2'
_oj = None  # One worker per lease, populated only for the new Vast-only input path.


def run(args, **kwargs):
    return subprocess.run([str(v) for v in args], check=True, **kwargs)


def event(stage, detail='', strict=False, progress=None):
    payload = {'stage': stage, 'detail': detail[:380], 'progress': progress}
    if _oj is not None:
        if stage == 'failed':
            _oj.failed(detail)
        payload['ojMetrics'] = _oj.snapshot().get('ojMetrics', {})
    try:
        r = requests.post(REMOTE + '/event', json=payload, headers=HEADERS,
                          timeout=3 if progress else 18, allow_redirects=False)
        r.raise_for_status()
    except requests.RequestException:
        if strict:
            raise


# One process owns a single job. Report only aggregate public model traffic.
_stats_lock = threading.Lock()
_stats = {}


def stats():
    with _stats_lock:
        return dict(_stats)


def start_stage(code):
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
            if _oj is not None:
                usage = device_report()
                _oj.observe_resources(usage)
                readings = [(g['usedMiB'],g['totalMiB']) for g in usage.get('gpus',[])]
            else:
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
        try:
            report = stats()
            if _memory_high:
                report["sampledMiB"] = memory_samples()
            try:
                if (usage := device_report()):
                    report['resources'] = usage
                    if _oj is not None:
                        _oj.observe_resources(usage)
                if _oj is not None:
                    report.update(_oj.snapshot())
            except Exception:
                pass  # Telemetry must never interrupt the lease heartbeat.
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
            digest.update(chunk)
    return digest


def cached_weight(url, digest=None):
    # OpenJutsu's public weights use /main/ but their contents are pinned by
    # the server's SHA-256 manifest. Never trust a branch name for integrity.
    parsed = urlsplit(url)
    match = re.fullmatch(r'/([^/]+)/([^/]+)/resolve/([0-9a-f]{40})/(.+)', parsed.path)
    if _oj is not None:
        if (parsed.scheme != 'https' or parsed.netloc != 'huggingface.co' or parsed.query or
                parsed.fragment or not re.fullmatch('[0-9a-f]{64}', digest or '')):
            return None
        match = re.fullmatch(r'/([\w-]+)/([\w.-]+)/resolve/(main|[0-9a-f]{40})/([\w./-]+)', parsed.path)
        if not match or any(p in ('', '.', '..') for p in parsed.path[1:].split('/')):
            return None
    if parsed.hostname != 'huggingface.co' or not match:
        return None
    owner, repo, revision, name = match.groups()
    home = Path(os.environ.get('HF_HOME', Path.home() / '.cache/huggingface'))
    hub = Path(os.environ.get('HF_HUB_CACHE', home / 'hub'))
    return hub / ('models--' + owner + '--' + repo) / 'snapshots' / revision / name


def cached_files(url, digest, dest=None):
    snapshot = cached_weight(url, digest)
    if not snapshot or not re.fullmatch('[0-9a-f]{64}', digest):
        return
    repo = next((p for p in snapshot.parents if p.name.startswith('models--')), None)
    if not repo:
        return
    # A mounted cache may be outside HF_HOME. Never scan user directories.
    for hub in dict.fromkeys((repo.parent, Path('/workspace/.cache/huggingface/hub'),
                              Path.home() / '.cache/huggingface/hub')):
        # For /main/, look up the content-addressed blob directly, never a
        # mutable HF ref. Pinned revisions can also reuse an exact snapshot.
        if _oj is None or snapshot.relative_to(repo).parts[1] != 'main':
            yield hub / snapshot.relative_to(repo.parent)
        yield hub / repo.name / 'blobs' / digest
    relative = snapshot.relative_to(repo).parts[2:]
    if _oj is not None and dest is not None and dest.is_relative_to(COMFY / 'models'):
        # Several HF files live at repo root but belong in a model subfolder.
        relative = dest.relative_to(COMFY / 'models').parts
    if len(relative) == 2 and (relative[0] in {'diffusion_models', 'text_encoders', 'vae', 'loras'}
                               or (_oj is not None and relative[0] == 'checkpoints')):
        yield Path('/workspace/ComfyUI/models').joinpath(*relative)


def record_transfer(size):
    with _stats_lock:
        if not _stats.get('bytes') and size and _oj is not None and _oj.model_start is not None:
            _stats['firstByteMs'] = ms_since(_oj.model_start)
        _stats['bytes'] = _stats.get('bytes', 0) + size


# Limit concurrent OpenJutsu range transfers. Other files start immediately
# on one stream instead of waiting behind multi-GB downloads.
_oj_range_slots = threading.BoundedSemaphore(2)
# No signed Vanta request, API key or source media enters this path.
PROBE = 4 * 1024**2
MIN_PARALLEL = 512 * 1024**2
RANGE_TARGET = 1024**3


def _range_streams(seconds):
    if _oj is None:
        return 3
    down = getattr(_oj, 'down_mbps', None)
    if not isinstance(down, (int, float)) or not 0 < down <= 1_000_000 or seconds <= 0:
        return 2
    # Budget half the advertised link per large model. Only add connections
    # when a single stream of actual payload is well below that share.
    rate = PROBE * 8 / 1_000_000 / seconds
    if rate >= down / 4 or (_resources and _resources[1] < 2):
        return 2
    return 4 if rate < down / 8 and _resources and _resources[1] >= 4 else 3


def ranged_weight(url, partial, digest):
    """Leave only a contiguous prefix on failure for the resumable downloader."""
    cancel = threading.Event()

    def request(start, end, retry=True):
        headers = {'Accept-Encoding': 'identity', 'Range': f'bytes={start}-{end}'}
        response = requests.get(url, headers=headers, stream=True, timeout=(8, 30))
        # A transient server error on one OpenJutsu range should not discard
        # later pieces. Retry once before falling back to the normal download.
        if _oj is not None and retry and response.status_code in (408, 429, 500, 502, 503, 504):
            delay = response.headers.get('Retry-After', '1').strip()
            if re.fullmatch(r'[0-9]{1,2}', delay) and int(delay) <= 10:
                response.close()
                time.sleep(max(1, int(delay)))
                if not cancel.is_set():
                    return requests.get(url, headers=headers, stream=True, timeout=(8, 30))
        return response

    try:
        with request(0, PROBE-1) as r:
            match = re.fullmatch(rf'bytes 0-{PROBE-1}/([0-9]+)', r.headers.get('Content-Range', ''))
            if r.status_code != 206 or not match:
                return False
            size = int(match.group(1))
            if not max(MIN_PARALLEL, PROBE+4) <= size <= 64 * 1024**3:
                return False
            with partial.open('wb') as output:
                started = time.monotonic()
                for data in r.iter_content(2**20):
                    if output.tell() + len(data) > PROBE:
                        raise ValueError('Invalid prefix')
                    output.write(data)
                    record_transfer(len(data))
                if output.tell() != PROBE:
                    raise ValueError('Incomplete prefix')
                streams = _range_streams(time.monotonic()-started)
    except (OSError, ValueError, requests.RequestException):
        # Only validated zero-based prefix bytes could have been written.
        # OpenJutsu can resume here through the normal SHA-checked downloader.
        if _oj is None:
            partial.unlink(missing_ok=True)
        return False

    # Several bounded ranges per stream let the next free worker take the
    # next piece and allow SHA verification to overlap the remaining network I/O.
    pieces = streams
    if _oj is not None:
        pieces = max(streams, min(4 * streams, (size - PROBE) // RANGE_TARGET))
    bounds = [PROBE + (size - PROBE) * i // pieces for i in range(pieces+1)]
    progress = bounds[:-1]

    def part(i):
        end = bounds[i+1] - 1
        for attempt in range(2):
            if cancel.is_set():
                return
            start = progress[i]
            try:
                with request(start, end, retry=not attempt) as r:
                    if r.status_code != 206 or r.headers.get('Content-Range') != f'bytes {start}-{end}/{size}':
                        cancel.set()
                        return
                    with partial.open('r+b') as out:
                        out.seek(start)
                        for data in r.iter_content(2**20):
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

    checksum = None
    with concurrent.futures.ThreadPoolExecutor(max_workers=streams) as pool:
        finished = pool.map(part, range(pieces))
        if _oj is None:
            list(finished)
        else:
            checksum = hashlib.sha256()
            # map yields in file order, after each writer has closed. Avoid
            # read-ahead into holes occupied by later, still-pending ranges.
            with partial.open('rb', buffering=0) as src:
                for i, _ in enumerate(finished):
                    if progress[i] != bounds[i+1]:
                        cancel.set()
                        break
                    while src.tell() < bounds[i+1]:
                        chunk = src.read(min(2**20, bounds[i+1] - src.tell()))
                        if not chunk:
                            cancel.set()
                            break
                        checksum.update(chunk)
                    if cancel.is_set():
                        break
    for i, offset in enumerate(progress):
        if offset < bounds[i+1]:
            with partial.open('r+b') as out:
                out.truncate(offset)
            return False
    if partial.stat().st_size != size or (checksum or hash_file(partial)).hexdigest() != digest:
        partial.unlink(missing_ok=True)
        return False
    with _stats_lock:
        _stats['parallel'] = _stats.get('parallel', 0) + 1
    return True


def download(url, dest, digest=None, private=False, track=False):
    dest.parent.mkdir(parents=True, exist_ok=True)
    if dest.is_file() and digest and hash_file(dest).hexdigest() == digest:
        return True
    if dest.is_symlink():
        dest.unlink()
    if digest and not private:
        for cached in cached_files(url, digest, dest):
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
            and cached_weight(url, digest) and not partial.exists()):
        slots = _oj_range_slots if _oj is not None else None
        if slots is None or slots.acquire(blocking=False):
            try:
                if ranged_weight(url, partial, digest):
                    partial.replace(dest)
                    return False
            finally:
                if slots is not None:
                    slots.release()
    for attempt in range(3):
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
            with requests.get(url, headers=headers, stream=True, timeout=(20, 90)) as r:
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
                        out.write(chunk)
                        checksum.update(chunk)
                        if track:
                            record_transfer(len(chunk))
            if not partial.stat().st_size or (digest and checksum.hexdigest() != digest):
                raise ValueError('Checksum unduhan tidak cocok untuk ' + dest.name)
            partial.replace(dest)
            return
        except (OSError, ValueError, requests.RequestException) as error:
            if isinstance(error, ValueError):
                partial.unlink(missing_ok=True)
            if attempt == 2:
                raise
            time.sleep(2 ** attempt)


def clone(name, source=None):
    repo, ref = source or REPOS[name]
    path = WORK / name
    path.mkdir(parents=True, exist_ok=True)
    if (path / '.git').exists():
        rev = subprocess.run(['git', 'rev-parse', 'HEAD'], cwd=path, capture_output=True, text=True)
        if rev.stdout.strip() == ref:
            return
    run(['git', 'init', '-q', path])
    for attempt in range(3):
        try:
            run(['git', '-C', path, 'fetch', '--quiet', '--depth=1', 'https://github.com/' + repo + '.git', ref],
                timeout=90)
            break
        except (subprocess.CalledProcessError, subprocess.TimeoutExpired):
            if attempt == 2:
                raise
            time.sleep(2 ** attempt)
    run(['git', '-C', path, 'checkout', '--quiet', '--detach', ref])


def is_relay(manifest):
    return manifest.get('graph', {}).get('plan', {}).get('class_type') == 'H3RelayWindowPlan'


def is_oj(manifest):
    return manifest.get('spec', {}).get('revision') in (OJ_LEGACY, OJ_CURRENT)


def ms_since(start, end=None):
    return max(1, round(((time.monotonic() if end is None else end) - start) * 1000))


class OjMeasurements:
    """One job, cumulative snapshots. No filenames, prompts or machine secrets cross the boundary."""
    def __init__(self):
        self.lock = threading.Lock()
        self.values = {}
        self.stage = 'input'
        self.last_step = self.model_start = self.first_free = None
        self.active = None
        self.report_path = WORK / 'oj-report.json'
        self.report_path.unlink(missing_ok=True)

    def update(self, **values):
        with self.lock:
            self.values.update(values)

    def observe_resources(self, usage):
        with self.lock:
            v = self.values
            def peak(key, val):
                if val is not None:
                    v[key] = max(v.get(key, 0), val)
            peak('peakRamMiB', usage.get('ramMiB'))
            peak('peakCpuCores', usage.get('cpuCores'))
            for gpu in usage.get('gpus', []):
                peak('peakVramMiB', gpu.get('usedMiB'))
                peak('peakGpuPercent', gpu.get('use'))
            if (free := usage.get('freeDiskMiB')) is not None:
                if self.first_free is None:
                    self.first_free = free
                v['minFreeDiskMiB'] = min(v.get('minFreeDiskMiB', free), free)
                peak('diskUsedMiB', self.first_free - v['minFreeDiskMiB'])

    def executing(self, kind):
        now = time.monotonic()
        with self.lock:
            if self.active:
                stage, start = self.active
                elapsed = ms_since(start, now)
                self.values.setdefault(stage+'SegmentsMs', []).append(elapsed)
                self.values[stage+'Ms'] = self.values.get(stage+'Ms', 0) + elapsed
            self.stage = {'SAM3_VideoTrack':'sam', 'SamplerCustomAdvanced':'h3',
                          'OJRife60Export':'rife'}.get(kind, 'render')
            self.active = (self.stage, now) if self.stage in ('sam', 'h3') else None
            self.last_step = (0, now) if self.stage == 'h3' else None

    def step(self, value):
        with self.lock:
            if self.last_step and type(value) is int:
                number, start = self.last_step
                if value > number:
                    now = time.monotonic()
                    if value == number+1:
                        self.values.setdefault('h3StepsMs', []).append(ms_since(start, now))
                    else:
                        self.values['samplesPartial'] = True
                    self.last_step = value, now

    def gap(self):
        # A reconnect can hide entire nodes. Do not assign the missing time to the last sampler.
        with self.lock:
            self.values['samplesPartial'] = True
            self.active = self.last_step = None

    def failed(self, detail):
        code = self.stage
        message = detail.lower()
        if 'no space left' in message:
            code = 'disk'
        elif 'vram' in message or ('cuda' in message and 'out of memory' in message):
            code = 'vram'
        elif any(term in message for term in ('oom','cannot allocate memory','batas ram','ram habis','alokasi ram gagal')):
            code = 'ram'
        with self.lock:
            self.values.setdefault('failureCode', code)
            if self.active:
                self.values['samplesPartial'] = True

    def snapshot(self):
        with self.lock:
            values = {k:(list(v) if isinstance(v, list) else v) for k,v in self.values.items()}
            if self.model_start is not None:
                values.setdefault('modelMs', ms_since(self.model_start))
                current = stats()
                values['modelBytes'] = current.get('bytes', 0)
                if current.get('firstByteMs'):
                    values['firstByteMs'] = current['firstByteMs']
                if values['modelBytes']:
                    values['downloadMbps'] = round(values['modelBytes'] * .008 / values['modelMs'], 3)
        report = {'ojMetrics': values}
        try:
            # Atomic private sidecar from ComfyUI. The child receives no job credential.
            if self.report_path.stat().st_size > 8192:
                return report
            data = json.loads(self.report_path.read_text())
            values.update({k:data[k] for k in ('decodeMs','rifeMs','encodeMs','exportMs') if k in data})
            if data.get('ojInput'):
                report['ojInput'] = {**{k:values[k] for k in ('photoWidth','photoHeight','sourceFps','sourceFrames')
                                          if k in values}, **data['ojInput']}
        except (OSError, ValueError, TypeError, AttributeError):
            pass
        return report


def confirm_oj_input():
    # The final MP4 must not be released without the exact decoded plan used to make it.
    report = _oj.snapshot()
    if not report.get('ojInput'):
        raise RuntimeError('Rencana OpenJutsu tidak tersedia untuk pemeriksaan hasil.')
    expected = report['ojInput'].get('h3Segments')
    metrics = report['ojMetrics']
    if expected and any(len(metrics.get(key, [])) != expected for key in ('samSegmentsMs','h3SegmentsMs')):
        # ComfyUI history can report completion even when WebSocket updates were lost.
        _oj.gap()
        metrics['samplesPartial'] = True
    for attempt in range(3):
        try:
            r = requests.post(REMOTE + '/heartbeat', headers=HEADERS, json=report,
                              timeout=(5, 12), allow_redirects=False)
            if 200 <= r.status_code < 300:
                return
            if r.status_code not in (408, 429, 500, 502, 503, 504):
                break
        except requests.RequestException:
            pass
        if attempt < 2:
            time.sleep(2**attempt)
    raise RuntimeError('Vanta belum mengonfirmasi rencana OpenJutsu.')


def photo_dimensions(file):
    from PIL import Image
    try:
        with Image.open(file, formats=['PNG', 'JPEG', 'WEBP']) as image:
            w, h = image.size
            if not (64 <= w <= 8192 and 64 <= h <= 8192 and w*h <= 32_000_000 and getattr(image,'n_frames',1) == 1):
                raise ValueError('Ukuran foto tidak sesuai.')
            if image.getexif().get(274) in (5,6,7,8):
                w, h = h, w
            image.load()
            return w, h
    except Exception as exc:
        raise ValueError('Gunakan satu foto JPG, PNG, atau WebP 64–8192 piksel, maksimal 32 MP.') from exc


def inspect_oj(manifest, initial_free=None):
    """Validate both references before model downloads. Do not count/decode video frames here."""
    folder = COMFY / 'input'
    photo_w, photo_h = photo_dimensions(folder/'photo.png')
    _oj.update(photoWidth=photo_w, photoHeight=photo_h)
    video = folder/'guide.mp4'
    try:
        # The production image ships FFmpeg 4.4. Pin the input demuxer for
        # both the probe and the decoder. All references have a .mp4 path,
        # even when the bytes are a WebM file with an EBML header.
        with video.open('rb') as stream:
            demuxer = 'matroska' if stream.read(4) == bytes.fromhex('1a45dfa3') else 'mov'
        result = subprocess.run(['ffprobe', '-v', 'error', '-protocol_whitelist', 'file',
            '-f', demuxer, '-show_streams', '-show_format', '-of', 'json', str(video)],
            stdin=subprocess.DEVNULL, capture_output=True, timeout=35, check=True)
        raw = json.loads(result.stdout)
        fields = ('codec_type', 'width', 'height', 'avg_frame_rate', 'r_frame_rate', 'nb_frames',
                  'duration', 'duration_ts', 'time_base', 'start_time')
        streams = []
        for item in raw['streams']:
            stream_info = {k: item[k] for k in fields if k in item}
            stream_info['disposition'] = {'attached_pic': item.get('disposition', {}).get('attached_pic', 0)}
            stream_info['tags'] = {'rotate': item.get('tags', {}).get('rotate', 0)}
            stream_info['side_data_list'] = [{'rotation': row['rotation']}
                                             for row in item.get('side_data_list', []) if 'rotation' in row]
            streams.append(stream_info)
        metadata = {'streams': streams, 'demuxer': demuxer, 'format': {'duration': raw['format'].get('duration')}}
        index = next(i for i, s in enumerate(streams) if s['codec_type']=='video'
                     and not s['disposition']['attached_pic'])
        v = streams[index]
        w,h = int(v['width']),int(v['height'])
        rotation = next((s['rotation'] for s in v.get('side_data_list',[]) if 'rotation' in s),v.get('tags',{}).get('rotate',0))
        if round(float(rotation)) % 180 == 90:
            w,h = h,w
        def ratio(value):
            return Fraction(value) if value not in (None,'','N/A','0/0') else None
        ticks,base = ratio(v.get('duration_ts')),ratio(v.get('time_base'))
        duration = ticks*base if ticks and base else ratio(v.get('duration'))
        if duration is None and demuxer == 'matroska':
            # WebM often has only a video end timestamp in its track tags.
            # Opus padding can push the container past 120 s even for exactly
            # 120 s of video. Keep the numeric track duration for the decoder.
            track = raw['streams'][index]
            end = re.fullmatch(r'(\d{1,4}):([0-5]\d):([0-5]\d(?:\.\d{1,9})?)',
                               str(track.get('tags', {}).get('DURATION', '')))
            if end:
                hours, minutes, seconds = end.groups()
                duration = int(hours)*3600 + int(minutes)*60 + Fraction(seconds) - (ratio(v.get('start_time')) or 0)
                v['duration'] = str(duration)
        known = duration if duration is not None else ratio(metadata['format'].get('duration'))
        fps = ratio(v.get('avg_frame_rate')) or ratio(v.get('r_frame_rate'))
        count = ratio(v.get('nb_frames'))
    except (StopIteration, KeyError, TypeError, ArithmeticError, ValueError, OSError, subprocess.SubprocessError) as exc:
        raise ValueError('Tidak dapat membaca video. Gunakan MP4, MOV, atau WebM yang valid.') from exc
    _oj.update(sourceWidth=w,sourceHeight=h,hasAudio=any(s['codec_type']=='audio' for s in streams))
    if fps and 0 < fps < 1_000_000:
        _oj.update(sourceFps=float(fps))
    if count and count > 0:
        _oj.update(sourceFrames=int(count))
    if known is not None:
        if not Fraction(1,4) <= known <= 120:
            raise ValueError('Durasi video OpenJutsu harus 0,25 sampai 120 detik. Video tidak dipotong otomatis.')
        _oj.update(duration=float(known))
    check_oj_capacity(manifest, w, h, known, initial_free)
    # Reuse the full probe, including rotation and audio offsets, in OJRead120.
    (WORK/'oj-probe.json').write_text(json.dumps(metadata))


def check_oj_capacity(manifest, w, h, known, initial_free=None):
    if not (64 <= w <= 8192 and 64 <= h <= 8192):
        raise ValueError('Dimensi sumber harus 64–8192 piksel per sisi.')
    scale = int(manifest['spec']['resolution'][:-1])/min(w,h)
    ow,oh = (32*round(n*scale/32) for n in (w,h))
    if max(ow,oh) > 4096:
        raise ValueError('Rasio video terlalu lebar atau tinggi. Pilih resolusi lebih kecil.')
    # Match the reservation basis, including the uncropped source cache and model checkpoints.
    frames = min(2880, int((known or 120)*24)+1)
    segments = 1 + max(0,(frames-141+101)//102)
    needed = 82*10**9 + w*h*3*(frames+16) + ow*oh*4*frames + segments*128*1024**2
    # A second check may run after some of the reserved model space is in use.
    free = shutil.disk_usage(WORK).free if initial_free is None else initial_free
    if free < needed:
        _oj.stage = 'disk'
        raise ValueError('Ruang disk tidak cukup untuk model dan video. Perlu sekitar %d GB.' % ((needed+10**9-1)//10**9))
    return free


# If installing FFmpeg takes minutes, use the PyAV wheel already verified by
# prepared_wheels to inspect an unambiguous MP4/MOV header first. No decoding,
# extra package download or environment change. Never replace the final ffprobe.
_OJ_EARLY_PROBE = """
import json, sys, tempfile, zipfile
with tempfile.TemporaryDirectory(dir=sys.argv[3]) as tmp:
    with zipfile.ZipFile(sys.argv[1]) as wheel:
        wheel.extractall(tmp, members=[n for n in wheel.namelist() if n.startswith(('av/', 'av.libs/'))])
    sys.path.insert(0, tmp)
    import av
    with open(sys.argv[2], 'rb') as f, av.open(f, format='mov', options={
            'protocol_whitelist':'file', 'enable_drefs':'0', 'use_absolute_path':'0'}) as media:
        video, = media.streams.video
        if int(getattr(video.disposition, 'value', video.disposition)) & 1024 or not video.duration or not video.time_base:
            raise ValueError('Need full probe')
        print(json.dumps([video.width, video.height, str(video.duration * video.time_base)]))
"""


def early_oj_capacity(manifest, paths):
    """Return the checked disk budget, or None to wait for the usual probe."""
    wheel = next((p for p in paths or () if p.name.startswith('av-')), None)
    if wheel is None or importlib.util.find_spec('PIL') is None:
        return None
    guide = COMFY / 'input/guide.mp4'
    with guide.open('rb') as f:
        if f.read(8)[4:] != b'ftyp':
            return None
    try:
        result = subprocess.run([sys.executable, '-I', '-B', '-c', _OJ_EARLY_PROBE, wheel, guide, WORK],
                                stdin=subprocess.DEVNULL, capture_output=True, check=True,
                                env={'PATH':os.defpath}, timeout=15)
        w, h, duration = json.loads(result.stdout)
        duration = Fraction(duration)
        if not Fraction(1, 4) <= duration <= 120:
            return None
    except (OSError, ValueError, ArithmeticError, TypeError, subprocess.SubprocessError):
        return None
    photo_dimensions(COMFY / 'input/photo.png')
    return check_oj_capacity(manifest, w, h, duration)


def oj_repos(manifest):
    expected = {'swap': 'D3voz/comfyui-h3-oneclick-swap',
                'loop': 'ethanfel/ComfyUI-MiniMaxH3-Context-Loop',
                'prompt': 'Adudeguyman/ComfyUI-Fantastic-MiniMaxH3-PromptBuilder',
                'kj': 'kijai/ComfyUI-KJNodes', 'vfi': 'GACLove/ComfyUI-VFI'}
    result = {}
    for key, name in expected.items():
        repo, ref = manifest['openjutsu']['repos'][key]
        if repo != name or not re.fullmatch('[0-9a-f]{40}', ref):
            raise ValueError('Versi dependensi OpenJutsu tidak valid.')
        result['ComfyUI/custom_nodes/' + name.split('/')[1]] = (name, ref)
    return result


def install_oj(manifest):
    if manifest.get('gpuCount') != 1:
        raise ValueError('OpenJutsu memerlukan satu GPU.')
    payload = manifest['openjutsu']['files']
    node_dir = COMFY / 'custom_nodes' / 'openjutsu_rife60'
    node_dir.mkdir(parents=True, exist_ok=True)
    for filename in ('__init__.py', 'engine.py', 'media.py', 'advanced.api.json'):
        (node_dir / filename).write_text(payload[filename], encoding='utf8')
    (WORK / 'oj-segments').unlink(missing_ok=True)


def node_repos(manifest):
    if is_oj(manifest):
        return list(oj_repos(manifest))
    # Keep the two H3 layout implementations out of one process.
    allowed = {'h3-relay', 'ComfyUI-VFI'} if is_relay(manifest) else {'H3-Motion-Context', 'VideoHelperSuite', 'ComfyUI-VFI'}
    if manifest.get('spec',{}).get('directE'):
        allowed.discard('VideoHelperSuite')
    return [name for name in REPOS if name.rsplit('/', 1)[-1] in allowed]


def _oj_apt(packages):
    """Reuse a populated package index, refreshing it at most once."""
    if not packages:
        return
    apt = ['apt-get', '-qq', '-o', 'Acquire::Languages=none', '-o', 'Acquire::Retries=1',
           '-o', 'Acquire::http::Timeout=20', '-o', 'Acquire::https::Timeout=20']
    env = dict(os.environ, DEBIAN_FRONTEND='noninteractive')
    install = [*apt, 'install', '-y', '--no-install-recommends', *packages]
    if any(Path('/var/lib/apt/lists').glob('*_Packages*')):
        try:
            run(install, env=env, timeout=300)
            return
        except subprocess.CalledProcessError:
            pass  # Cached index can refer to packages removed by the mirror.
    run([*apt, 'update'], env=env, timeout=150)
    run(install, env=env, timeout=300)


def _oj_runtime_tools():
    # OpenCV loads libGL. CUDA kernels can require a native compiler at runtime.
    import ctypes
    missing = [p for p in ('gcc', 'g++') if not shutil.which(p)]
    try:
        ctypes.CDLL('libGL.so.1')
    except OSError:
        missing.append('libgl1')
    return missing


def ensure_tools(oj=False):
    if oj:
        missing = []
        if not shutil.which('git'):
            missing.append('git')
        if not (shutil.which('ffmpeg') and shutil.which('ffprobe')):
            missing.append('ffmpeg')
        if not Path('/etc/ssl/certs/ca-certificates.crt').is_file():
            missing.append('ca-certificates')
        # Avoid blocking input checks for compiler-only installs. When apt is
        # already necessary, get everything in a single transaction.
        if importlib.util.find_spec('PIL') is None:
            _install_pip('Pillow', oj=True, timeout=90)
            importlib.invalidate_caches()
        if missing:
            _oj_apt(missing + _oj_runtime_tools())
    elif not all(shutil.which(p) for p in ['git', 'ffmpeg', 'ffprobe', 'gcc', 'g++']):
        run(['apt-get', 'update', '-qq'])
        run(['apt-get', 'install', '-y', '-qq', '--no-install-recommends', 'git', 'ffmpeg', 'ca-certificates', 'libgl1', 'gcc', 'g++'])


def prepare_tools(manifest, tools_ready=False):
    if not tools_ready:
        ensure_tools()
    clone('ComfyUI')
    if is_oj(manifest):
        install_oj(manifest)
        return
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
        if manifest.get('spec', {}).get('motionBytes') and not manifest['spec'].get('directE'):
            download(REMOTE + '/motion_nodes.py', node_dir / 'motion_nodes.py', private=True)

def prepared_wheels(lock, av_ready=None):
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
        if stopped.is_set():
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
            # One temporary network failure should not send the entire locked
            # package set through pip's online dependency resolver.
            for attempt in range(2):
                try:
                    with requests.get(url, stream=True, allow_redirects=False, timeout=(6, 18)) as r:
                        if r.status_code != 200:
                            if 500 <= r.status_code < 600:
                                raise ConnectionError('Package server unavailable')
                            raise ValueError('Package unavailable')
                        sha = hashlib.sha256()
                        with path.open('wb') as f:
                            for chunk in r.iter_content(2**20):
                                if stopped.is_set():
                                    return None
                                sha.update(chunk)
                                f.write(chunk)
                    break
                except (ConnectionError, requests.RequestException):
                    if _oj is None or attempt or stopped.wait(0.5):
                        raise
            if sha.hexdigest() != digest:
                path.unlink(missing_ok=True)
                raise ValueError('Package checksum mismatch')
            return path
        except (OSError, ValueError, requests.RequestException):
            stopped.set()
            return None

    with concurrent.futures.ThreadPoolExecutor(max_workers=6) as pool:
        # Publish the verified reader as soon as it is usable. Do not block
        # early input checks on the slowest of the other wheels.
        if av_ready is not None:
            wheels = sorted(wheels, key=lambda item: '/av-' not in item[0])
        paths = []
        for path in pool.map(fetch, wheels):
            if av_ready is not None and path and path.name.startswith('av-') and not av_ready.done():
                av_ready.set_result(path)
            paths.append(path)
    return paths if all(paths) else None


def _install_pip(*args, oj=False, timeout=300):
    cmd = [sys.executable, '-m', 'pip', 'install', '--disable-pip-version-check']
    if oj:
        run([*cmd, '--no-input', '--retries', '2', '--timeout', '20', *args], timeout=timeout)
    else:
        run([*cmd, *args])


def install_packages(lock, paths):
    oj = _oj is not None
    if oj:
        _oj_apt(_oj_runtime_tools())
    if paths:
        try:
            _install_pip('--no-compile', '--no-index', '--no-deps', *paths, oj=oj)
            run([sys.executable, '-c', 'import torch, torchvision, torchaudio, cv2, websocket, safetensors, aiohttp'],
                timeout=90 if oj else None)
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
        _install_pip('--index-url', 'https://download.pytorch.org/whl/cu130',
                     *[f'{pkg}=={v}' for pkg, v in expected.items()], oj=oj, timeout=600)
    requirements = []
    for directory in REPOS:
        f = WORK / directory / 'requirements.txt'
        if f.exists():
            requirements += ['-r', str(f)]
    _install_pip('-c', pin, *requirements, 'websocket-client', oj=oj)
    return 'fallback' if lock else 'standard'


def install_oj_packages(manifest):
    # The shared Comfy lock does not include KJNodes dependencies.
    # Preserve the CUDA packages already installed by the base runtime.
    constraints = WORK / 'oj-constraints.txt'
    constraints.write_text(''.join(f'{pkg}=={importlib.metadata.version(pkg)}\n'
                                   for pkg in ('torch', 'torchvision', 'torchaudio', 'numpy')))
    requirements = [WORK / repo / 'requirements.txt' for repo in oj_repos(manifest)]
    args = [flag for f in requirements if f.is_file() for flag in ('-r', str(f))]
    if args:
        _install_pip('-c', constraints, *args, oj=True)


def check_oj_cuda():
    """Smoke-test the image's PyTorch in a disposable process before fetching any assets."""
    probe = """
import torch
if not torch.cuda.is_available() or torch.cuda.device_count() < 1:
    raise SystemExit(10)
if torch.cuda.get_device_capability(0) < (8, 0):
    raise SystemExit(11)
x = torch.ones((16, 16), device='cuda:0', dtype=torch.bfloat16)
if (x @ x)[0, 0].item() != 16:
    raise SystemExit(12)
"""
    try:
        run([sys.executable, '-c', probe], timeout=60)
    except subprocess.TimeoutExpired as exc:
        raise RuntimeError('Pemeriksaan GPU OpenJutsu tidak selesai dalam 60 detik.') from exc
    except subprocess.CalledProcessError as exc:
        message = {
            10: 'GPU CUDA tidak tersedia untuk OpenJutsu.',
            11: 'GPU di mesin ini di bawah batas Compute Capability 8.0 yang ditetapkan Vanta.',
        }.get(exc.returncode, 'Uji komputasi CUDA dengan PyTorch gagal di mesin ini.')
        raise RuntimeError(message) from exc


def setup(manifest):
    event('setup')
    started = time.monotonic()

    def elapsed():
        return max(1, round((time.monotonic() - started) * 1000))

    with _stats_lock:
        _stats.clear()
        _stats.update(bytes=0, done=0, cached=0, total=len(manifest['models'])+1)

    if is_oj(manifest):
        if _oj is not None:
            _oj.stage = 'hardware'
        start_stage('cuda')
        check_oj_cuda()
    with concurrent.futures.ThreadPoolExecutor(max_workers=5 if _oj is not None else 4) as pool:
        try:
            setup_files(manifest, pool, elapsed)
        except Exception as exc:
            # Don't wait for another (possibly very slow) download before
            # informing Vanta. A failed event enters the existing release path.
            if _oj is not None:
                _oj.failed(str(exc))
                event('failed', str(exc).replace(TOKEN, '[redacted]') if TOKEN else str(exc))
            pool.shutdown(wait=False, cancel_futures=True)
            raise


def setup_files(manifest, pool, elapsed):
    references = [('photo', 'photo.png'), ('video', 'guide.mp4')]
    lock = manifest.get('packages')
    initial_free = None
    av_ready = None

    def tools():
        begin = time.monotonic()
        try:
            ensure_tools(oj=True)
        finally:
            _oj.update(toolsMs=ms_since(begin))

    def inputs():
        begin = time.monotonic()
        try:
            for key, filename in references:
                if tools_ready.done() and tools_ready.exception():
                    return
                download(REMOTE + '/' + key, COMFY / 'input' / filename, manifest[key]['sha256'], True)
        finally:
            _oj.update(inputMs=ms_since(begin))

    def probe():
        _oj.stage = 'validation'
        begin = time.monotonic()
        try:
            inspect_oj(manifest, initial_free)
        finally:
            _oj.update(probeMs=ms_since(begin))
        _oj.stage = 'packages'

    def wheels():
        try:
            return prepared_wheels(lock, av_ready) if av_ready is not None else prepared_wheels(lock)
        except (OSError, ValueError, TypeError, KeyError):
            return None

    if _oj is not None:
        # CUDA has passed. Overlap OS tools, the pinned wheel cache and the
        # reference transfer. Inputs never compete with the large models.
        _oj.stage = 'input'
        if not shutil.which('ffprobe') or importlib.util.find_spec('PIL') is None:
            av_ready = concurrent.futures.Future()
        tools_ready = pool.submit(tools)
        media_ready = pool.submit(inputs)
        packages = pool.submit(wheels)
        start_stage('ojinputs')
        concurrent.futures.wait([tools_ready, media_ready], return_when=concurrent.futures.FIRST_COMPLETED)
        if tools_ready.done() and tools_ready.exception():
            _oj.stage = 'packages'
            tools_ready.result()
        media_ready.result()
        _oj.stage = 'validation'
        if av_ready is not None:
            if not tools_ready.done():
                start_stage('ojtools')
            concurrent.futures.wait([tools_ready, packages, av_ready], return_when=concurrent.futures.FIRST_COMPLETED)
            if not tools_ready.done():
                begin = time.monotonic()
                paths = [av_ready.result()] if av_ready.done() else packages.result()
                initial_free = early_oj_capacity(manifest, paths)
                _oj.update(earlyProbeMs=ms_since(begin))
            if initial_free is None:
                _oj.stage = 'packages'
                tools_ready.result()
        if initial_free is None:
            probe()
        _oj.stage = 'packages'
        _oj.update(modelDelayMs=elapsed())
        _oj.model_start = time.monotonic()
    else:
        start_stage('packages')

    def install():
        if _oj is not None:
            tools_ready.result()
            if initial_free is not None:
                probe()
        with concurrent.futures.ThreadPoolExecutor(max_workers=4) as installers:
            pending = packages if _oj is not None else installers.submit(wheels)
            if _oj is not None:
                prepare_tools(manifest, tools_ready=True)
            else:
                prepare_tools(manifest)
            if is_oj(manifest):
                repos = oj_repos(manifest)
                list(installers.map(clone, repos.keys(), repos.values()))
            else:
                list(installers.map(clone, node_repos(manifest)))
            paths = pending.result()
        kind = install_packages(lock, paths)
        if is_oj(manifest):
            install_oj_packages(manifest)
        else:
            start_stage('cuda')
            count = manifest.get('gpuCount', 1)
            try:
                run([sys.executable, '-c', 'import torch, sys; assert torch.cuda.is_available() and '
                     'torch.cuda.device_count() >= int(sys.argv[1]), "Jumlah GPU CUDA tidak sesuai dengan pesanan"', str(count)])
            except subprocess.CalledProcessError:
                start_stage('hardware')
                raise
        with _stats_lock:
            _stats.update(runtimeKind=kind, installMs=elapsed())
        if _oj is not None:
            _oj.update(installMs=elapsed())
            _oj.stage = 'models'
        else:
            start_stage('models')

    def weight(url, path, checksum):
        reused = download(url, path, checksum, track=True)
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

    # Start the longest transfers first. Keep two slots for other files
    # while installation and the two main transfers are in flight.
    models = manifest['models']
    if _oj is not None:
        def priority(model):
            name = model['path']
            if name.startswith('diffusion_models/'):
                return 0
            if name.startswith('text_encoders/qwen3vl_32b'):
                return 1
            return 2 if name.startswith('checkpoints/') else 3
        models = sorted(models, key=priority)

    def submit(model):
        return pool.submit(weight, model['url'], COMFY / 'models' / model['path'], model['sha256'])

    installation = pool.submit(install)
    with concurrent.futures.ThreadPoolExecutor(max_workers=1) as private:
        jobs = [installation]
        if _oj is not None:
            jobs.extend(map(submit, models))
            jobs.append(pool.submit(rife_weights))
            start_stage('ojparallel')
        else:
            jobs.append(pool.submit(rife_weights))
            jobs.extend(map(submit, models))
        models_pending = set(jobs[1:])
        if _oj is None:
            for key, filename in references:
                jobs.append(private.submit(download, REMOTE + '/' + key, COMFY / 'input' / filename, manifest[key]['sha256'], True))
        for job in concurrent.futures.as_completed(jobs):
            try:
                job.result()
            except Exception as exc:
                for pending in jobs:
                    pending.cancel()
                if _oj is not None:
                    if job in models_pending:
                        _oj.stage = 'models'
                    else:
                        _oj.update(installMs=elapsed())
                        if _oj.stage in ('validation', 'disk'):
                            raise
                    stage = 'unduhan atau verifikasi model' if job in models_pending else 'instalasi program'
                    raise RuntimeError(f'Gagal saat {stage} ({type(exc).__name__}). Vanta meminta pelepasan GPU.') from exc
                stage = ('instalasi dan pemeriksaan GPU' if job is installation else
                         'persiapan RIFE' if job is jobs[1] else
                         'unduhan model' if job in models_pending else 'unduhan referensi')
                event('failed', f'Gagal saat {stage} ({type(exc).__name__}). Vanta meminta pelepasan GPU.')
                raise
            if job is installation and _oj is not None and models_pending:
                start_stage('models')
            if job in models_pending:
                models_pending.remove(job)
                if not models_pending:
                    duration = ms_since(_oj.model_start) if _oj is not None else elapsed()
                    if _oj is not None:
                        _oj.update(modelMs=duration)
                        if not installation.done():
                            start_stage('ojinstall')
                    with _stats_lock:
                        _stats['modelMs'] = duration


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


def memory_flags(manifest):
    if not manifest.get('memoryProfile'):
        return []
    if is_oj(manifest):
        # Leave the source and model loaders available across recursive iterations.
        return ['--cache-ram', '12', '16', '--reserve-vram', '1', '--disable-all-custom-nodes',
                '--whitelist-custom-nodes', 'openjutsu_rife60', *[Path(x).name for x in oj_repos(manifest)]]
    compact = manifest.get('compact16')
    flags = ['--cache-none', '--reserve-vram', '2' if compact else '1']
    if is_relay(manifest):
        flags += ['--disable-all-custom-nodes', '--whitelist-custom-nodes', 'h3-relay', 'ComfyUI-VFI', 'vanta_compact']
    elif manifest.get('spec',{}).get('directE'):
        flags += ['--disable-all-custom-nodes', '--whitelist-custom-nodes', 'H3-Motion-Context', 'ComfyUI-VFI', 'vanta_compact']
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
    oj = graph.get('84', {}).get('class_type') == 'OJRife60Export'
    oj_samplers = {}
    next_history = 0.0
    while proc.poll() is None:
        try:
            if ws is None:
                ws = websocket.create_connection('ws://127.0.0.1:8188/ws?clientId=' + client, timeout=2)
            msg = ws.recv()
            if isinstance(msg, str):
                packet = json.loads(msg)
                data = packet.get('data', {})
                if data.get('prompt_id') == prompt_id and packet.get('type') == 'executing':
                    node = str(data.get('node'))
                    # Native StartLoop expands "sample" into one distinct execution ID per window.
                    display = str(data.get('display_node') or node)
                    if relay_segments and display == 'sample' and node not in relay_nodes:
                        relay_nodes[node] = {'segment': min(len(relay_nodes) + 1, relay_segments), 'segments': relay_segments}
                        segments[node] = relay_nodes[node]
                    active_node = node
                    kind = graph.get(display, {}).get('class_type')
                    if oj and _oj is not None:
                        kind = kind or graph.get(node.split('.')[-1], {}).get('class_type')
                        _oj.executing(kind)
                    if oj and kind == 'SamplerCustomAdvanced':
                        # The D3voz planner can change the no-cut estimate at hard cuts.
                        try:
                            count = int((WORK / 'oj-segments').read_text())
                        except (OSError, ValueError):
                            count = relay_segments or 1
                        idx = oj_samplers.setdefault(node, len(oj_samplers) + 1)
                        segments[node] = {'segment': idx, 'segments': max(idx, count)}
                    global _memory_stage
                    if kind in ('VantaRifeEncode', 'RIFEInterpolation', 'OJRife60Export'):
                        _memory_stage = 'rife'
                    elif kind == 'VAEDecode':
                        _memory_stage = 'decode'
                    elif kind in ('RTDETR_detect','SDPoseKeypointExtractor','VantaMotionMap','SAM3_VideoTrack'):
                        _memory_stage = 'pose'
                    elif kind in ('SamplerCustomAdvanced','MiniMaxH3ReferenceToVideo','H3RelayApplyHistory'):
                        _memory_stage = 'h3'
                    if kind in ['RIFEInterpolation', 'OJRife60Export', 'VHS_VideoCombine', 'VantaRifeEncode', 'SamplerCustomAdvanced']:
                        phase = {'RIFEInterpolation': 'rife', 'OJRife60Export': 'rife', 'VantaRifeEncode': 'rife', 'VHS_VideoCombine': 'encode', 'SamplerCustomAdvanced': 'render'}[kind]
                        if phase != last_phase or phase == 'render':
                            event(phase, progress={'reset': True, **segments.get(node, {})})
                            last_phase = phase
                    if data.get('node') is not None:
                        continue
                if data.get('prompt_id') == prompt_id and packet.get('type') == 'progress':
                    node = str(data.get('node') or active_node)
                    phase = {'SamplerCustomAdvanced': 'render', 'RIFEInterpolation': 'rife', 'OJRife60Export': 'rife', 'VantaRifeEncode': 'rife'}.get(graph.get('73' if node in oj_samplers else 'sample' if node in relay_nodes else node, {}).get('class_type'))
                    if phase == 'render' and _oj is not None:
                        _oj.step(data.get('value'))
                    if phase and (time.monotonic() - last_progress >= 5 or data.get('value') == data.get('max')):
                        event(phase, progress={'value': data.get('value'), 'max': data.get('max'), **segments.get(node, {})})
                        last_progress = time.monotonic()
        except websocket.WebSocketTimeoutException:
            pass
        except (OSError, websocket.WebSocketException, json.JSONDecodeError):
            if _oj is not None:
                _oj.gap()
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
            failure = next((v for name, v in reversed(msgs) if name == 'execution_error'), {})
            raise RuntimeError('ComfyUI: ' + str(failure.get('node_type', 'eksekusi')) + ' · ' + str(failure.get('exception_message', 'gagal'))[:180])
        result_node, output_key = ('84', 'images') if oj else ('490', 'gifs')
        for entry in history.get('outputs', {}).get(result_node, {}).get(output_key, []):
            if entry.get('type') != 'output':
                continue
            root = (COMFY / 'output').resolve()
            path = (root / entry.get('subfolder', '') / entry['filename']).resolve()
            if path.is_relative_to(root) and path.suffix == '.mp4' and path.is_file():
                return path
        raise RuntimeError(f'MP4 final node {result_node} tidak ditemukan.')
    raise process_error(proc.returncode, before, active_node)


def render_env(manifest):
    env = os.environ.copy()
    env.pop('VANTA_JOB_TOKEN', None)
    env.pop('VANTA_JOB_URL', None)
    env.pop('VANTA_OJ_REPORT', None)
    env.pop('VANTA_OJ_PROBE', None)
    if is_oj(manifest):
        env['VANTA_OJ_PLAN'] = str(WORK / 'oj-segments')
        if manifest['spec']['revision'] == OJ_CURRENT:
            env['VANTA_OJ_REPORT'] = str(WORK / 'oj-report.json')
            env['VANTA_OJ_PROBE'] = str(WORK / 'oj-probe.json')
    env.pop('VANTA_RELAY_EXPORT', None)
    env.pop('VANTA_PHOTO_CROP', None)
    if is_relay(manifest):
        spec = manifest['spec']
        if bool(spec.get('photoGrid')) != (manifest['graph'].get('prepare',{}).get('class_type')=='VantaPhotoRelaySource'):
            raise RuntimeError('Versi persiapan foto dan ekspor tidak sesuai.')
        key = 'VANTA_PHOTO_CROP' if spec.get('photoGrid') else 'VANTA_RELAY_EXPORT'
        env[key] = f"{spec['width']}x{spec['height']}"
    env.pop('VANTA_RIFE_GPU', None)
    env.pop('VANTA_RIFE_CONFIG', None)
    # Preserve CPU time for H3 while the second card is interpolating.
    share = cpu_limit(manifest)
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
    if _oj is not None:
        _oj.stage = 'comfy'
    start_stage('comfy')
    graph = manifest['graph']
    before = oom_snapshot()
    with (WORK / 'comfy.log').open('wb') as log:
        proc = subprocess.Popen([sys.executable, 'main.py', *memory_flags(manifest), '--listen', '127.0.0.1', '--port', '8188',
                                 '--disable-auto-launch', '--preview-method', 'none'], cwd=COMFY, stdout=log, stderr=log, env=render_env(manifest))
    try:
        for _ in range(180):
            if proc.poll() is not None:
                raise process_error(proc.returncode, before)
            try:
                catalog = local('/object_info')
                break
            except (requests.RequestException, ValueError):
                time.sleep(2)
        else:
            raise RuntimeError('ComfyUI belum siap dalam enam menit.')
        missing = {n['class_type'] for n in graph.values()} - catalog.keys()
        if is_oj(manifest):
            missing |= {'H3AdvancedSwapPlan', 'H3SourceSlice', 'RIFEInterpolation'} - catalog.keys()
        if missing:
            raise RuntimeError('Node belum terpasang: ' + ', '.join(sorted(missing)))
        start_stage('ready')
        if _oj is not None:
            _oj.stage = 'render'
        event('render')
        client = str(uuid.uuid4())
        # Subscribe before enqueueing so even a fast transition to RIFE is observed.
        import websocket
        try:
            ws = websocket.create_connection('ws://127.0.0.1:8188/ws?clientId=' + client, timeout=2)
        except (OSError, websocket.WebSocketException):
            if _oj is not None:
                _oj.gap()
            ws = None
        request = {'client_id': client, 'prompt': graph}
        if is_oj(manifest):
            request['partial_execution_targets'] = ['84']
        elif is_relay(manifest):
            # Preserve the official API graph. Do not also encode the stock
            # 24 FPS file or write a redundant full-resolution mask preview.
            request['partial_execution_targets'] = ['490']
        resp = requests.post(LOCAL + '/prompt', json=request, timeout=120)
        if not resp.ok:
            issues = resp.json().get('node_errors', {})
            detail = ', '.join(str(i) + ' ' + str(node.get('class_type', '')) + ' ' +
                               str(next(iter(node.get('errors', [])), {}).get('details', '')) for i, node in issues.items())
            raise RuntimeError('Validasi graf ComfyUI: ' + detail[:250])
        if (is_oj(manifest) or is_relay(manifest) or manifest.get('spec',{}).get('directE')) and resp.json().get('node_errors'):
            raise RuntimeError('Validasi graf H3 gagal.')
        return await_output(resp.json()['prompt_id'], graph, client, proc, ws, before,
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


def deliver(path):
    if _memory_high:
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
    for attempt in range(3):
        try:
            resp = requests.get(REMOTE + '/manifest', headers=HEADERS, timeout=(5, 12), allow_redirects=False)
            if resp.status_code == 200:
                return resp.json()
            if resp.status_code not in (408, 429, 500, 502, 503, 504):
                raise RuntimeError(f'Vanta menolak konfigurasi render (HTTP {resp.status_code}).')
        except (requests.RequestException, ValueError):
            pass
        if attempt < 2:
            time.sleep(2 ** attempt)
    raise RuntimeError('Konfigurasi render belum dapat dibaca dari Vanta.')


def run_job():
    global _resources, _oj
    WORK.mkdir(parents=True, exist_ok=True)
    marker = WORK / 'render-started'
    final = WORK / 'final.mp4'
    if not final.is_file():
        if marker.exists():
            raise RuntimeError('Worker sempat terputus saat render. GPU akan dilepas.')
        manifest = fetch_manifest()
        _resources = (manifest.get('gpuCount', 1), cpu_limit(manifest))
        if manifest.get('spec', {}).get('revision') == OJ_CURRENT:
            _oj = OjMeasurements()
            _oj.down_mbps = manifest.get('downMbps')
            _oj.observe_resources(device_report())
        setup(manifest)
        requests_stats = stats()
        if _oj is not None:
            requests_stats.update(_oj.snapshot())
        if requests_stats:
            try:
                requests.post(REMOTE + '/heartbeat', headers=HEADERS, json=requests_stats, timeout=(3, 5), allow_redirects=False)
            except requests.RequestException:
                pass
        marker.touch()
        if _oj is not None or manifest.get('spec',{}).get('native1080'):
            stop_sample = threading.Event()
            threading.Thread(target=sample_memory,args=(stop_sample,),daemon=True).start()
            try:
                output = render(manifest)
            finally:
                stop_sample.set()
        else:
            output = render(manifest)
        if _oj is not None:
            _oj.stage = 'transfer'
            confirm_oj_input()
        output.replace(final)
    deliver(final)


if __name__ == '__main__':
    try:
        main()
    except Exception as exc:
        event('failed', str(exc).replace(TOKEN, '[redacted]') if TOKEN else str(exc))
        sys.exit(1)
