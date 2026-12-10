"""Sample expression timing on the normalized driver without modifying its pixels."""
import os
import sys
from math import hypot

import cv2
import mediapipe as mp
from mediapipe.tasks import python as tasks
from mediapipe.tasks.python import vision


def observation(result, width, height):
    if len(result.face_landmarks) != 1 or len(result.face_blendshapes) != 1:
        return 0
    face = result.face_landmarks[0]
    scores = {s.category_name: s.score for s in result.face_blendshapes[0]}

    def distance(a, b):
        return hypot((face[a].x - face[b].x) * width, (face[a].y - face[b].y) * height)

    eyes = distance(33, 263)
    if eyes < 16:
        return 0
    gap = distance(13, 14) / eyes
    smile = (scores['mouthSmileLeft'] + scores['mouthSmileRight']) / 2
    value = 0
    if smile >= .50:
        value = 4
    elif gap >= .10 and scores['jawOpen'] >= .17:
        value = 2
    elif smile >= .13 and min(scores['mouthSmileLeft'], scores['mouthSmileRight']) >= .05:
        value = 3
    elif gap <= .035 and smile <= .07:
        value = 1
    blink = (scores['eyeBlinkLeft'] + scores['eyeBlinkRight']) / 2
    eye_widths = distance(33, 133), distance(362, 263)
    if min(eye_widths) >= 4:
        opening = (distance(159, 145)/eye_widths[0] + distance(386, 374)/eye_widths[1]) / 2
        if min(scores['eyeBlinkLeft'], scores['eyeBlinkRight']) >= .55 or (opening < .27 and blink >= .23):
            value |= 8
    return value


def main(path):
    os.nice(10)
    cv2.setNumThreads(1)
    capture = cv2.VideoCapture(path)
    model = os.environ.get('VANTA_FACE_LANDMARK_MODEL', '/opt/vanta-face/face_landmarker.task')
    options = vision.FaceLandmarkerOptions(
        base_options=tasks.BaseOptions(model_asset_path=model, delegate=tasks.BaseOptions.Delegate.CPU),
        running_mode=vision.RunningMode.VIDEO, num_faces=2, output_face_blendshapes=True)
    try:
        with vision.FaceLandmarker.create_from_options(options) as engine:
            frame = 0
            while capture.grab():
                if frame % 2 == 0:
                    ok, image = capture.retrieve()
                    if not ok:
                        break
                    h, w = image.shape[:2]
                    scale = min(1, 512 / max(w, h))
                    image = cv2.resize(image, (max(1, round(w*scale)), max(1, round(h*scale))),
                                       interpolation=cv2.INTER_AREA)
                    rgb = cv2.cvtColor(image, cv2.COLOR_BGR2RGB)
                    result = engine.detect_for_video(mp.Image(image_format=mp.ImageFormat.SRGB, data=rgb),
                                                     round(frame * 1000 / 24))
                    print(observation(result, image.shape[1], image.shape[0]), flush=True)
                frame += 1
    finally:
        capture.release()


if __name__ == '__main__':
    main(sys.argv[1])
