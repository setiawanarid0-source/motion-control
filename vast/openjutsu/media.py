"""Streaming media I/O. No dependency on a running ComfyUI server."""
from __future__ import annotations

from dataclasses import dataclass
from fractions import Fraction as F
import hashlib
import json
import os
from pathlib import Path
import shutil
import subprocess as sp
import tempfile
import time
import uuid

import numpy as np

SOURCE_FPS = 24
TARGET_FPS = 60
AUDIO_RATE = 48000
MAX_SECONDS = 120
PAD = 16  # One less than the 17-frame increment of H3.


def _thread_budget():
    # The worker computes this once per process from CPU affinity, quota and share.
    try:
        return max(1, min(16, int(os.environ.get("VANTA_FFMPEG_THREADS", "4"))))
    except ValueError:
        return 4


# FFmpeg's automatic sizing can see the entire host. Limit each pool separately
# so decoding and format conversion stay small while x264 runs alongside RIFE.
THREADS = _thread_budget()
FF = ("ffmpeg", "-nostdin", "-loglevel", "error", "-y", "-filter_threads", str(min(THREADS, 3)))
LOCAL = ("-protocol_whitelist", "file", "-threads", str(min(THREADS, 3)))
RAW_THREADS = str(min(THREADS, 2))


def nearest(seconds, rate):
    return int(F(seconds) * rate + F(1, 2))


def _q(value, default=None):
    return F(value) if value not in (None, "", "N/A", "0/0") else default


@dataclass(frozen=True)
class Info:
    width: int
    height: int
    duration: F | None
    rate: F | None
    count: int | None
    audio: bool
    audio_delay: F
    audio_duration: F | None


def probe(path, data=None):
    if data is None:
        data = json.loads(sp.check_output([
            "ffprobe", "-v", "error", *LOCAL, "-show_streams",
            "-print_format", "json", str(path)
        ]))
    streams = data["streams"]
    video = next((v for v in streams if v["codec_type"] == "video"
                  and not v.get("disposition", {}).get("attached_pic", 0)), None)
    if not video:
        raise ValueError("Video tidak ditemukan.")
    sound = next((v for v in streams if v["codec_type"] == "audio"), None)
    w, h = int(video["width"]), int(video["height"])
    rotation = next((s["rotation"] for s in video.get("side_data_list", []) if "rotation" in s),
                    video.get("tags", {}).get("rotate", 0))
    if round(float(rotation)) % 180 == 90:
        w, h = h, w
    duration = _q(video.get("duration"))
    ticks = _q(video.get("duration_ts"))
    if ticks and video.get("time_base"):
        duration = ticks * F(video["time_base"])
    delay = _q(sound.get("start_time"), F(0)) - _q(video.get("start_time"), F(0)) if sound else F(0)
    count = _q(video.get("nb_frames"))
    return Info(w, h, duration, _q(video.get("avg_frame_rate")), int(count) if count else None,
                sound is not None, delay, _q(sound.get("duration")) if sound else None)


def audio_filter(info, samples):
    delta = nearest(abs(info.audio_delay), AUDIO_RATE)
    chain = ["aresample=48000", "asetpts=N/SR/TB"]
    if delta:
        chain.append(f"adelay={delta}S:all=1" if info.audio_delay > 0 else f"atrim=start_sample={delta}")
    chain += ["apad", f"atrim=end_sample={samples}", "asetpts=N/SR/TB"]
    return ",".join(chain)


def stamp(path):
    stat = path.stat()
    return stat.st_size, stat.st_mtime_ns, stat.st_ino


def digest(path):
    with open(path, "rb") as f:
        return hashlib.file_digest(f, "sha256").hexdigest()


def check_limit(info):
    if info.duration is not None and info.duration > MAX_SECONDS:
        raise ValueError("Durasi video melebihi 120 detik. Pilih masukan sampai 2 menit.")
    if info.duration is not None and info.duration <= 0:
        raise ValueError("Durasi video tidak valid.")


class Frames:
    """Adapter for D3voz plan_clips, run_hash and H3SourceSlice. Read only the requested window."""
    def __init__(self, pixels):
        self.pixels = pixels
        self.shape = pixels.shape

    def __getitem__(self, index):
        import torch
        part = self.pixels[index]
        # find_shots slices the downsampled view in batches of 64.
        if (isinstance(index, tuple) and len(index) == 3 and index[0] == slice(None)
                and all(isinstance(x, slice) and x.step == 4 for x in index[1:])):
            return Frames(part)
        return torch.from_numpy(np.array(part, copy=True, order="C")).float().div_(255.0)


class Source:
    """One disk-backed 24 fps source shared across all loop iterations."""
    def __init__(self, path, workdir, metadata=None):
        self.path = Path(path).resolve(strict=True)
        self.stamp = stamp(self.path)
        demuxer = (metadata or {}).get('demuxer')
        self.local = (*LOCAL, '-f', demuxer) if demuxer in ('mov', 'matroska') else LOCAL
        self.info = info = probe(self.path, metadata)
        check_limit(info)
        self.key = digest(self.path)
        self.temp = tempfile.TemporaryDirectory(prefix="oj60_", dir=workdir)
        self.cache = Path(self.temp.name) / "frames.rgb"
        size = info.width * info.height * 3
        needed = (nearest(info.duration or MAX_SECONDS, 24) + 1 + PAD) * size
        if shutil.disk_usage(self.temp.name).free < needed + 512 * 1024**2:
            raise RuntimeError(f"Ruang temp kurang. Cache RGB perlu sekitar {needed / 1e9:.2f} GB di luar checkpoint H3.")
        sp.run([*FF, *self.local, "-i", str(self.path), "-map", "0:V:0", "-an",
                "-vf", "setpts=PTS-STARTPTS,fps=fps=24:round=near:eof_action=round,format=rgb24",
                "-frames:v", str(MAX_SECONDS * SOURCE_FPS + 1), "-threads:v", RAW_THREADS, "-f", "rawvideo",
                str(self.cache)], check=True)
        self.count, extra = divmod(self.cache.stat().st_size, size)
        if extra or self.count < 1:
            raise ValueError("Tidak dapat membaca frame lengkap dari video.")
        if self.count > MAX_SECONDS * SOURCE_FPS:
            raise ValueError("Video melebihi 120 detik.")
        if info.duration and abs(info.duration * SOURCE_FPS - self.count) > 1:
            raise ValueError("Durasi dan hasil dekode berbeda lebih dari satu frame. Periksa timestamp video.")
        self.duration = info.duration or F(self.count, SOURCE_FPS)
        if metadata is not None and (self.count < 6 or self.duration < F(1, 4)):
            raise ValueError("Durasi video OpenJutsu minimal 0,25 detik.")
        self.target = max(1, nearest(self.duration, TARGET_FPS))
        self.length = self.count + PAD
        with self.cache.open("r+b") as f:
            f.seek(-size, 2)
            last = f.read(size)
            for _ in range(PAD):
                f.write(last)
        self.samples = self.length * (AUDIO_RATE // SOURCE_FPS)
        if stamp(self.path) != self.stamp:
            raise RuntimeError("Video sumber berubah saat dibaca.")

    @property
    def frames(self):
        shape = (self.length, self.info.height, self.info.width, 3)
        return Frames(np.memmap(self.cache, mode="r", dtype=np.uint8, shape=shape))

    def pcm(self):
        if not self.info.audio:
            return np.zeros((1, 2, self.samples), dtype=np.float32)
        data = sp.check_output([*FF, *self.local, "-i", str(self.path), "-map", "0:a:0", "-vn",
                                "-af", audio_filter(self.info, self.samples), "-ac", "2", "-ar", "48000",
                                "-f", "f32le", "-"])
        return np.frombuffer(data, dtype="<f4").reshape(self.samples, 2).T.copy()[None]

    def close(self):
        self.temp.cleanup()


def validate_shots(plan, count):
    shots = json.loads(plan)["shots"]
    n = 0
    for shot in shots:
        length = int(shot["length"])
        context = int(shot.get("context_length", 0))
        if length < 5 or (length - 5) % 17 or not 0 <= context < length or context > n:
            raise ValueError("Panjang atau overlap segmen H3 tidak valid.")
        n += length - context
    if not count <= n <= count + PAD:
        raise ValueError(f"Cakupan H3 {n} frame untuk {count} frame masukan. Render dibatalkan.")
    return n


def coordinates(n, m):
    """Absolute source times. At 24 to 60 the fractions cycle through 0, .4, .8, .2, .6."""
    for j in range(m):
        left, rem = divmod(j * SOURCE_FPS, TARGET_FPS)
        yield (left, rem / TARGET_FPS) if left < n - 1 else (n - 1, 0.0)


def _read_frame(pipe, w, h):
    buf = pipe.read(w * h * 3)
    if len(buf) != w * h * 3:
        raise ValueError("Hasil gabungan H3 terpotong. Ekspor dihentikan.")
    return np.frombuffer(buf, dtype=np.uint8).reshape(h, w, 3)


def _frames(pipe, w, h, n, m, interpolate, progress):
    a, b = None, _read_frame(pipe, w, h)
    idx = -1
    for j, (left, t) in enumerate(coordinates(n, m)):
        if idx != left:
            idx = left
            a = b
            b = _read_frame(pipe, w, h) if idx + 1 < n else a
            # Never create a morph across a very large discontinuity.
            cut = np.abs(a[::8, ::8].astype(np.int16) - b[::8, ::8]).mean() > 75
        if t == 0 or cut:
            frame = a if t < .5 else b
        else:
            frame = interpolate(a, b, t)
        if frame.shape != (h, w, 3) or frame.dtype != np.uint8:
            raise ValueError("Frame interpolasi tidak valid.")
        yield frame
        if j % 12 == 0 or j == m - 1:
            progress(j + 1, m)


def export(source, assembled, output, interpolate, progress=lambda i, n: None, timings=None):
    """Consume the whole assembled timeline once. Only a pair of decoded frames is needed."""
    # Encoding happens concurrently. Only the pipe write and drain time is additive
    # to the synchronous RIFE calls. exportMs includes both plus decoding and checks.
    started = time.monotonic_ns()
    rife_ns = encode_ns = 0

    def record():
        if timings is not None:
            timings.update(rifeMs=rife_ns // 1_000_000, encodeMs=encode_ns // 1_000_000,
                           exportMs=(time.monotonic_ns() - started) // 1_000_000)

    def predict(a, b, t):
        nonlocal rife_ns
        begin = time.monotonic_ns()
        try:
            return interpolate(a, b, t)
        finally:
            rife_ns += time.monotonic_ns() - begin

    if stamp(source.path) != source.stamp or digest(source.path) != source.key:
        raise ValueError("File video asli telah berubah selama pemrosesan.")
    info = probe(assembled)
    if info.rate != SOURCE_FPS:
        raise ValueError(f"Hasil H3 harus 24 FPS. Terbaca {info.rate}.")
    if info.count is not None and not source.count <= info.count <= source.length:
        raise ValueError(f"Hasil H3 berisi {info.count} frame. Diharapkan {source.count} sampai {source.length}.")
    w, h, n, m = info.width, info.height, source.count, source.target
    target = Path(output)
    target.parent.mkdir(parents=True, exist_ok=True)
    part = target.with_name("." + uuid.uuid4().hex + ".partial.mp4")
    # The Vast image has FFmpeg 4.4, before the per-stream -fps_mode option.
    # This decoder has a single stream and must deliver each H3 frame once.
    reader_args = [*FF, *LOCAL, "-i", str(assembled), "-map", "0:V:0", "-an",
                   "-frames:v", str(n), "-vsync", "passthrough", "-pix_fmt", "rgb24",
                   "-threads:v", RAW_THREADS, "-f", "rawvideo", "pipe:1"]
    writer_args = [*FF, "-f", "rawvideo", "-pixel_format", "rgb24", "-video_size", f"{w}x{h}",
                   "-framerate", "60", "-threads", "1", "-i", "pipe:0"]
    if source.info.audio:
        writer_args += [*source.local, "-i", str(source.path), "-map", "0:v:0", "-map", "1:a:0",
                        "-af", audio_filter(source.info, m * 800), "-c:a", "aac", "-b:a", "256k", "-ar", "48000"]
    else:
        writer_args += ["-map", "0:v:0", "-an"]
    writer_args += ["-map_metadata", "-1", "-c:v", "libx264", "-crf", "16", "-preset", "fast",
                    "-threads:v", str(THREADS), "-pix_fmt", "yuv420p", "-movflags", "+faststart", str(part)]
    decoder = encoder = None
    try:
        decoder = sp.Popen(reader_args, stdout=sp.PIPE)
        encoder = sp.Popen(writer_args, stdin=sp.PIPE)
        for image in _frames(decoder.stdout, w, h, n, m, predict, progress):
            begin = time.monotonic_ns()
            try:
                encoder.stdin.write(image.tobytes())
            finally:
                encode_ns += time.monotonic_ns() - begin
                record()
        decoder.stdout.close()
        begin = time.monotonic_ns()
        try:
            encoder.stdin.close()
            status = encoder.wait()
        finally:
            encode_ns += time.monotonic_ns() - begin
        if decoder.wait() or status:
            raise RuntimeError("FFmpeg gagal menyelesaikan ekspor.")
        final = probe(part)
        if (final.rate != TARGET_FPS or final.count != m or final.duration != F(m, TARGET_FPS)
                or final.audio != source.info.audio or (final.width, final.height) != (w, h)):
            raise RuntimeError("Verifikasi FPS, jumlah frame, durasi, audio atau resolusi MP4 gagal.")
        if final.audio and (final.audio_duration is None or abs(final.audio_duration - final.duration) > F(1, 30)
                            or abs(final.audio_delay) > F(1, 30)):
            raise RuntimeError("Sinkronisasi audio MP4 di luar toleransi.")
        part.replace(target)
        return final
    finally:
        record()
        for proc in (decoder, encoder):
            if proc is not None:
                if proc.poll() is None:
                    proc.kill()
                proc.wait()
                for file in (proc.stdin, proc.stdout):
                    if file:
                        file.close()
        part.unlink(missing_ok=True)
