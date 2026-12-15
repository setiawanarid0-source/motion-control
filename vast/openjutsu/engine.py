"""Run the OpenJutsu Standard graph using the installed ComfyUI node implementations."""
from __future__ import annotations

import gc
import hashlib
import os
import json
from pathlib import Path
import shutil
import time
import uuid

from . import media

TEMPLATE = Path(__file__).with_name("advanced.api.json")
MODELS = {"unet_name": "diffusion_models", "lora_name": "loras", "clip_name": "text_encoders",
          "vae_name": "vae", "ckpt_name": "checkpoints"}
EXTERNAL = {"H3AdvancedSwapPlan", "H3SourceSlice", "RIFEInterpolation"}
RESOLUTIONS = ["1080p", "736p", "480p"]
CATEGORY = "OpenJutsu/Advanced RIFE60"


def _publish(**updates):
    """Atomically share the measured timeline with the local single-job worker."""
    if destination := os.environ.get("VANTA_OJ_REPORT"):
        file = Path(destination)
        data = json.loads(file.read_text()) if file.exists() else {}
        pending = file.with_suffix(".tmp")
        pending.write_text(json.dumps({**data, **updates}))
        pending.replace(file)


def catalog():
    from nodes import NODE_CLASS_MAPPINGS
    return NODE_CLASS_MAPPINGS


def template():
    return json.loads(TEMPLATE.read_text(encoding="utf8"))


def weight_file():
    import folder_paths
    return Path(folder_paths.models_dir) / "rife" / "flownet.pkl"


def preflight(g):
    import folder_paths
    import torch
    errors = []
    classes = catalog()
    missing = ({node["class_type"] for node in g.values()} | EXTERNAL) - classes.keys()
    if missing:
        errors.append("Node belum ada " + ", ".join(sorted(missing)))
    if not missing and not hasattr(classes["RIFEInterpolation"], "_get_or_load_model"):
        errors.append("Pasang GACLove/ComfyUI-VFI sesuai versi paket ini.")
    for k, node in g.items():
        for key, name in node["inputs"].items():
            if key in MODELS and not folder_paths.get_full_path(MODELS[key], name):
                errors.append(f"Model belum ada di {MODELS[key]}/{name}")
    if not weight_file().is_file() or not weight_file().stat().st_size:
        errors.append("Pasang RIFE v4.26 di models/rife/flownet.pkl.")
    if not torch.cuda.is_available():
        errors.append("CUDA tidak tersedia.")
    for program in ("ffmpeg", "ffprobe"):
        if not shutil.which(program):
            errors.append(program + " belum terpasang.")
    if errors:
        raise RuntimeError("\n".join(errors))


def expand(g, links, role, resolution, seed):
    from comfy_execution.graph_utils import GraphBuilder, add_graph_prefix, is_link
    if resolution not in RESOLUTIONS:
        raise ValueError("Resolusi tidak didukung.")
    g["20"]["inputs"].update(roles=" ".join(role.split()), resolution=resolution, seed=seed)
    # Keep the stock loaders and final output node outside the expansion. The native
    # H3 recursive loop must never clone the outer exporter as a per-scene preview.
    for key in ("2", "14", "83", "84"):
        del g[key]
    prefix = GraphBuilder.alloc_prefix()
    graph, outputs = add_graph_prefix(g, (["82", 0], ["15", 0]), prefix)
    external = {prefix + "2": links["photo"], prefix + "14": links["video"]}
    for node in graph.values():
        for name, value in node["inputs"].items():
            if is_link(value) and value[0] in external:
                node["inputs"][name] = external[value[0]]
    return {"expand": graph, "result": outputs}


class Fresh:
    CATEGORY = CATEGORY

    @classmethod
    def IS_CHANGED(cls, **kwargs):
        return float("nan")


class OJAdvanced120(Fresh):
    @classmethod
    def INPUT_TYPES(cls):
        return {"required": {
            "photo": ("IMAGE",), "video": ("VIDEO",),
            "role": ("STRING", {"default": "", "multiline": False,
                                "tooltip": "Kosong untuk otomatis. Jika ramai, contoh the dancer in front - white shirt."}),
            "resolution": (RESOLUTIONS, {"default": "1080p"}),
            "seed": ("INT", {"default": 0, "min": 0, "max": 4294967295, "control_after_generate": False})},
            "hidden": {"dynprompt": "DYNPROMPT", "unique_id": "UNIQUE_ID"}}

    RETURN_TYPES = ("STRING", "OJ_SOURCE")
    RETURN_NAMES = ("video_path", "source")
    FUNCTION = "build"

    def build(self, photo, video, role, resolution, seed, dynprompt, unique_id):
        if photo.shape[0] != 1:
            raise ValueError("Gunakan satu foto karakter.")
        g = template()
        preflight(g)
        links = dynprompt.get_node(unique_id)["inputs"]
        return expand(g, links, role, resolution, seed)


class OJRead120(Fresh):
    @classmethod
    def INPUT_TYPES(cls):
        return {"required": {"video": ("VIDEO",)}}

    RETURN_TYPES = ("OJ_SOURCE", "AUDIO", "IMAGE")
    RETURN_NAMES = ("source", "audio", "role_samples")
    FUNCTION = "read"

    def read(self, video):
        import folder_paths
        import torch
        preflight(template())
        raw = video.get_stream_source()
        if not isinstance(raw, (str, Path)) or video.get_active_trim_window() != (0.0, 0.0):
            raise ValueError("Pakai Load Video langsung dari file lokal yang utuh.")
        if getattr(video, "get_active_crop_rect", lambda: None)() is not None:
            raise ValueError("Pilih video tanpa crop di Load Video.")
        path = Path(raw).resolve(strict=True)
        if not path.is_relative_to(Path(folder_paths.get_input_directory()).resolve()):
            raise ValueError("Video harus berada di folder input ComfyUI.")
        cache = Path(folder_paths.get_temp_directory())
        cache.mkdir(parents=True, exist_ok=True)
        probe_path = os.environ.get("VANTA_OJ_PROBE")
        metadata = json.loads(Path(probe_path).read_text()) if probe_path else None
        started = time.monotonic()
        try:
            source = media.Source(path, cache, metadata=metadata)
            picks = list(range(24, source.count, 48))[:20] or [0]
            audio = {"sample_rate": media.AUDIO_RATE, "waveform": torch.from_numpy(source.pcm())}
        finally:
            _publish(decodeMs=max(1, round((time.monotonic() - started) * 1000)))
        print(f"[OJ60] {float(source.duration):.4f} s → {source.count} frame H3 → {source.target} frame MP4")
        return source, audio, source.frames[picks]


class OJPlan120:
    CATEGORY = CATEGORY

    @classmethod
    def INPUT_TYPES(cls):
        return {"required": {
            "source_frames": ("OJ_SOURCE",), "picture_1": ("IMAGE",),
            "clip_seconds": ("INT", {"default": 6, "min": 6, "max": 6}),
            "overlap_frames": ("INT", {"default": 39, "min": 39, "max": 39}),
            "resolution": (RESOLUTIONS,), "steps": ("INT", {"default": 6, "min": 1, "max": 100}),
            "seed": ("INT", {"default": 0, "min": 0, "max": 4294967295}),
            "roles": ("STRING", {"default": ""}),
            "picture_1_text": ("STRING", {"forceInput": True}), "video_people": ("STRING", {"forceInput": True})}}

    RETURN_TYPES = ("STRING", "INT", "INT", "STRING", "STRING", "STRING", "STRING")
    RETURN_NAMES = ("plan_json", "width", "height", "run_name", "shot_prompt", "people", "subject_prompts")
    FUNCTION = "build"

    def build(self, source_frames, picture_1, **settings):
        if picture_1.shape[0] != 1:
            raise ValueError("Masukkan satu foto.")
        settings["roles"] = " ".join(settings["roles"].split())
        real = catalog()["H3AdvancedSwapPlan"]()
        result = list(real.build(source_frames=source_frames.frames, picture_1=picture_1, **settings))
        cover = media.validate_shots(result[0], source_frames.count)
        photo_key = hashlib.sha256(picture_1.detach().cpu().contiguous().numpy().tobytes()).hexdigest()
        identifier = source_frames.key + photo_key + str(result[3]) + json.dumps(settings, sort_keys=True)
        result[3] = "oj60v1_" + hashlib.sha256(identifier.encode()).hexdigest()[:20]
        lengths = [int(shot["length"]) for shot in json.loads(result[0])["shots"]]
        print(f"[OJ60] {len(lengths)} segmen. Cakupan {cover} / {source_frames.count}.")
        if indicator := os.environ.get("VANTA_OJ_PLAN"):
            Path(indicator).write_text(str(len(lengths)))
        if os.environ.get("VANTA_OJ_REPORT"):
            _publish(ojInput=dict(
                sourceWidth=source_frames.info.width, sourceHeight=source_frames.info.height,
                duration=float(source_frames.duration), hasAudio=source_frames.info.audio,
                frames=source_frames.count, outputFrames=source_frames.target,
                width=int(result[1]), height=int(result[2]), h3Segments=len(lengths),
                h3ModelFrames=sum(lengths), h3Padding=cover-source_frames.count,
                peakFrames=max(lengths)))
        return tuple(result)


class OJWindow120:
    CATEGORY = CATEGORY

    @classmethod
    def INPUT_TYPES(cls):
        return {"required": {"source": ("OJ_SOURCE",), "state": ("H3_CHAIN_STATE",)}}

    RETURN_TYPES = ("IMAGE",)
    FUNCTION = "window"

    def window(self, source, state):
        shot = state["plan"]["shots"][int(state["index"]) - 1]
        start, count = int(shot["generation_start_frame"]), int(shot["raw_frames"])
        if start < 0 or count < 1 or start + count > source.length:
            raise ValueError("Jendela H3 melebihi frame yang tersedia.")
        return (source.frames[start:start + count],)


class OJSourceSlice:
    CATEGORY = CATEGORY

    @classmethod
    def INPUT_TYPES(cls):
        return {"required": {"state": ("H3_CHAIN_STATE",), "latent": ("LATENT",), "audio_vae": ("VAE",),
                             "source_frames": ("OJ_SOURCE",), "source_audio": ("AUDIO",),
                             "source_fps": ("FLOAT", {"default": 24.0}), "crop": (["center", "disabled"],)}}

    RETURN_TYPES = ("IMAGE", "AUDIO")
    FUNCTION = "slice"

    def slice(self, source_frames, **kwargs):
        return catalog()["H3SourceSlice"]().slice(source_frames=source_frames.frames, **kwargs)


class OJCollect:
    CATEGORY = CATEGORY

    @classmethod
    def INPUT_TYPES(cls):
        return {"required": {"video_path": ("STRING", {"forceInput": True}), "source": ("OJ_SOURCE",)}}

    RETURN_TYPES = ("OJ_READY",)
    RETURN_NAMES = ("job",)
    FUNCTION = "collect"

    def collect(self, video_path, source):
        import folder_paths
        path = Path(video_path).resolve(strict=True)
        root = Path(folder_paths.get_output_directory()).resolve()
        if path.suffix.lower() != ".mp4" or not path.is_relative_to(root):
            raise ValueError("Hasil H3 harus MP4 di folder output ComfyUI.")
        info = media.probe(path)
        if info.rate != 24 or info.count is None or not source.count <= info.count <= source.length:
            raise ValueError(f"Periksa keluaran H3. Terbaca {info.count} frame pada {info.rate} FPS.")
        print(f"[OJ60] H3 selesai. Pangkas {info.count - source.count} frame ekstra sebelum RIFE.")
        return ((str(path), source),)


class RifePair:
    def __init__(self):
        import torch
        self.torch = torch
        if not torch.cuda.is_available():
            raise RuntimeError("RIFE memerlukan CUDA dalam paket ini.")
        # Pin the exact file verified by the installer even when another copy
        # exists in the VFI extension's train_log directory.
        self.wrapper = catalog()["RIFEInterpolation"]()._get_or_load_model(str(weight_file().resolve()), use_fp16=True)
        self.a = self.b = self.ta = self.tb = None

    def _tensor(self, arr):
        h, w = arr.shape[:2]
        x = self.torch.from_numpy(arr.copy()).to(self.wrapper.device, dtype=self.torch.float16)
        x = x.permute(2, 0, 1).unsqueeze(0).div_(255)
        return self.torch.nn.functional.pad(x, (0, -w % 128, 0, -h % 128))

    def __call__(self, a, b, t):
        if a is not self.a:
            self.ta = self.tb if a is self.b else self._tensor(a)
            self.a = a
        if b is not self.b:
            self.b, self.tb = b, self._tensor(b)
        h, w = a.shape[:2]
        with self.torch.autocast(device_type="cuda", dtype=self.torch.float16):
            result = self.wrapper.model.inference(self.ta, self.tb, timestep=float(t), scale=1.0)
        rgb = result[0, :3, :h, :w].permute(1, 2, 0).float()
        return rgb.clamp_(0, 1).mul_(255).round_().to(self.torch.uint8).cpu().numpy()


class OJRife60Export(Fresh):
    @classmethod
    def INPUT_TYPES(cls):
        return {"required": {"job": ("OJ_READY",)}}

    RETURN_TYPES = ()
    FUNCTION = "save"
    OUTPUT_NODE = True

    def save(self, job):
        import folder_paths
        import torch
        import comfy.model_management as mm
        from comfy.utils import ProgressBar
        path, source = job
        name = "OpenJutsu_Advanced_60fps_" + uuid.uuid4().hex[:12] + ".mp4"
        sub = "OpenJutsu60"
        dest = Path(folder_paths.get_output_directory()) / sub / name
        progress = ProgressBar(source.target)
        timings = {}
        next_report = 0.0

        def update(i, n):
            nonlocal next_report
            mm.throw_exception_if_processing_interrupted()
            if time.monotonic() >= next_report:
                _publish(**timings)
                next_report = time.monotonic() + 5
            progress.update_absolute(i, n)

        try:
            mm.unload_all_models()
            gc.collect()
            mm.soft_empty_cache()
            with torch.inference_mode():
                result = media.export(source, path, dest, RifePair(), update, timings)
            print(f"[OJ60] {result.count} frame, {result.rate} FPS, {float(result.duration):.4f} s. {name}")
        finally:
            source.close()
            _publish(**timings)
        return {"ui": {"images": [{"filename": name, "subfolder": sub, "type": "output"}],
                       "animated": (True,)}, "result": ()}
