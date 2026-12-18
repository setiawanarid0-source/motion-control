"""Install and verify the two local E60 models when building the Vanta image."""

import runpy
import shutil
import time
from pathlib import Path
from urllib.request import urlopen

base = Path(__file__).resolve().parent
verify = runpy.run_path(str(base / "rh-e60-torso.py"))["model"]
root = "https://storage.googleapis.com/mediapipe-models/"


def install(folder, name):
    for attempt in range(3):
        try:
            with urlopen(root + folder + name, timeout=60) as response:
                with (base / name).open("wb") as output:
                    shutil.copyfileobj(response, output)
            return verify(base, name)
        except (OSError, ValueError):
            if attempt == 2:
                raise
            time.sleep(2 ** attempt)


install("pose_landmarker/pose_landmarker_lite/float16/1/", "pose_landmarker_lite.task")
install("image_segmenter/selfie_multiclass_256x256/float32/1/", "selfie_multiclass_256x256.tflite")
print('E60 model checksums verified')
