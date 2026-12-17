"""Install CPU body and hand tracking at image build time, never during a lease."""
import hashlib
import shutil
import time
from pathlib import Path
from urllib.request import urlopen

from mediapipe.tasks.python import vision

root = 'https://storage.googleapis.com/mediapipe-models/'
for name, version, sha, detector in [
    ('pose_landmarker', 'pose_landmarker_full', '5134a3aad27a58b93da0088d431f366da362b44e3ccfbe3462b3827a839011b1', vision.PoseLandmarker),
    ('hand_landmarker', 'hand_landmarker', 'fbc2a30080c3c557093b5ddfc334698132eb341044ccee322ccf8bcf3607cde1', vision.HandLandmarker)
]:
    path = Path(__file__).with_name(version + '.task')
    for attempt in range(3):
        try:
            with urlopen(f'{root}{name}/{version}/float16/1/{path.name}', timeout=60) as response:
                with path.open('wb') as output:
                    shutil.copyfileobj(response, output)
            if hashlib.sha256(path.read_bytes()).hexdigest() != sha:
                raise ValueError('Model checksum mismatch')
            break
        except (OSError, ValueError):
            if attempt == 2:
                raise
            time.sleep(2**attempt)
    with detector.create_from_model_path(str(path)):
        print('Verified', path.name)
