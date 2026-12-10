"""Prepare the primary Turbo8 motion guide; the final H3 frames never enter this process."""
import json
import os
import subprocess
import sys
from pathlib import Path

import cv2
import mediapipe as mp
import numpy as np
from mediapipe.tasks import python as tasks
from mediapipe.tasks.python import vision
from mediapipe.tasks.python.vision.face_landmarker import FaceLandmarksConnections as Mesh


def indices(connections):
    return sorted({i for edge in connections for i in (edge.start, edge.end)})


LIPS = indices(Mesh.FACE_LANDMARKS_LIPS)
OVAL = [edge.start for edge in Mesh.FACE_LANDMARKS_FACE_OVAL]
STABLE = [33, 133, 362, 263, 168, 6, 197, 195, 5, 4, 127, 356]
SUPPORT = [4, 6, 8, 9, 50, 101, 117, 123, 132, 147, 187, 195, 205, 207, 216,
           234, 280, 330, 346, 352, 361, 376, 411, 425, 427, 436, 454]
POINTS = sorted(set(indices(Mesh.FACE_LANDMARKS_CONTOURS + Mesh.FACE_LANDMARKS_NOSE) + SUPPORT))


def detector(model, mode):
    options = vision.FaceLandmarkerOptions(
        base_options=tasks.BaseOptions(model_asset_path=model, delegate=tasks.BaseOptions.Delegate.CPU),
        running_mode=mode, num_faces=2)
    return vision.FaceLandmarker.create_from_options(options)


def face_points(frame, engine, frame_number=None):
    height, width = frame.shape[:2]
    scale = min(1, 640 / max(width, height))
    small = cv2.resize(frame, (max(1, round(width * scale)), max(1, round(height * scale))), interpolation=cv2.INTER_AREA)
    image = mp.Image(image_format=mp.ImageFormat.SRGB, data=cv2.cvtColor(small, cv2.COLOR_BGR2RGB))
    result = engine.detect(image) if frame_number is None else engine.detect_for_video(image, round(frame_number * 1000 / 24))
    if len(result.face_landmarks) != 1:
        return None
    points = np.float32([[p.x * width, p.y * height] for p in result.face_landmarks[0]])
    if not np.isfinite(points).all() or np.linalg.norm(points[263] - points[33]) < 12:
        return None
    return points


def similarity(source, target):
    """Least-squares orientation-preserving similarity for row vectors."""
    first = source - source.mean(0)
    second = target - target.mean(0)
    power = max(float(np.sum(first * first)), 1e-6)
    cos = np.sum(first * second) / power
    sin = np.sum(first[:, 0] * second[:, 1] - first[:, 1] * second[:, 0]) / power
    matrix = np.float32([[cos, sin], [-sin, cos]])
    return matrix, target.mean(0) - source.mean(0) @ matrix


def topology(points):
    # Subdiv needs a positive containing rectangle, including when an oval extends outside the photo.
    positions = points - np.floor(points.min(0)) + 2
    width, height = np.ceil(positions.max(0) + 2).astype(int)
    subdiv = cv2.Subdiv2D((0, 0, int(width), int(height)))
    for x, y in positions:
        subdiv.insert((float(x), float(y)))
    triangles = []
    for triangle in subdiv.getTriangleList().reshape(-1, 3, 2):
        distances = np.sum((positions[None] - triangle[:, None]) ** 2, axis=2)
        nearest = distances.argmin(axis=1)
        if len(set(nearest)) == 3 and distances[np.arange(3), nearest].max() < 0.01:
            triangles.append(nearest)
    return triangles


class Retarget:
    def __init__(self, photo_points, opening):
        self.opening = opening
        matrix, offset = similarity(photo_points[STABLE], opening[STABLE])
        fitted_photo = photo_points @ matrix + offset
        self.shape_delta = fitted_photo - opening
        self.lip_matrix, self.lip_offset = similarity(opening[LIPS], fitted_photo[LIPS])

    def positions(self, live):
        matrix, translation = similarity(self.opening[STABLE], live[STABLE])
        destination = live + self.shape_delta @ matrix
        # Transfer the moving mouth in its own coordinate system; preserve its opening and corner motion.
        local_lips = (live[LIPS] - translation) @ np.linalg.inv(matrix)
        destination[LIPS] = (local_lips @ self.lip_matrix + self.lip_offset) @ matrix + translation
        return destination


def raster_maps(destination, photo_points, live_points, triangles, height, width):
    maps = np.zeros((height, width, 2), np.float32)
    live_maps = np.zeros_like(maps)
    valid = np.zeros((height, width), np.uint8)
    for triangle in triangles:
        target = destination[triangle]
        x, y, tw, th = cv2.boundingRect(target)
        left, top, right, bottom = max(0, x), max(0, y), min(width, x + tw), min(height, y + th)
        if right <= left or bottom <= top or abs(cv2.contourArea(target)) < 0.3:
            continue
        mask = np.zeros((bottom - top, right - left), np.uint8)
        corners = np.rint((target - (left, top)) * 16).astype(np.int32)
        cv2.fillConvexPoly(mask, corners, 1, shift=4)
        ys, xs = np.nonzero(mask)
        ys += top
        xs += left
        valid[ys, xs] = 1
        for output, source in ((maps, photo_points), (live_maps, live_points)):
            affine = cv2.getAffineTransform(target, source[triangle])
            output[ys, xs, 0] = affine[0, 0] * xs + affine[0, 1] * ys + affine[0, 2]
            output[ys, xs, 1] = affine[1, 0] * xs + affine[1, 1] * ys + affine[1, 2]
    return maps, live_maps, valid


def blend(frame, photo, reference, live, full, triangles):
    height, width = frame.shape[:2]
    region = full[POINTS]
    origin = np.maximum(0, np.floor(region.min(0) - 2)).astype(int)
    end = np.minimum((width, height), np.ceil(region.max(0) + 3)).astype(int)
    rw, rh = end - origin
    if min(rw, rh) < 10:
        return False
    # Limit allocations on unusually large source images; only the inside of the face is processed.
    if rw * rh > 1024 * 1024:
        scale = min(1, 1024 / max(rw, rh))
        inner = frame[origin[1]:end[1], origin[0]:end[0]]
        small = cv2.resize(inner, (round(rw * scale), round(rh * scale)), interpolation=cv2.INTER_AREA)
        before = small.copy()
        ok = blend(small, photo, reference, (live-origin)*scale, (full-origin)*scale, triangles)
        if ok:
            difference = cv2.resize(small.astype(np.int16) - before, (rw, rh), interpolation=cv2.INTER_LINEAR)
            inner[:] = np.clip(inner.astype(np.int16) + difference, 0, 255).astype(np.uint8)
        return ok
    target = np.float32(region - origin)
    photo_map, live_map, valid = raster_maps(target, reference[POINTS], live[POINTS], triangles, rh, rw)
    hull = np.zeros_like(valid)
    cv2.fillPoly(hull, [np.rint((full[OVAL] - origin) * 16).astype(np.int32)], 1, shift=4)
    valid &= hull
    if not valid.any():
        return False
    feather = max(3, rw * 0.035)
    alpha = np.minimum(1, cv2.distanceTransform(valid, cv2.DIST_L2, 3) / feather)
    alpha *= alpha * (3 - 2 * alpha)
    def sample(image, uv):
        return cv2.remap(image, uv, None, cv2.INTER_LINEAR, borderMode=cv2.BORDER_REPLICATE).astype(np.float32)
    face = sample(photo, photo_map)
    performance = sample(frame, live_map)
    eye_axis = full[263] - full[33]
    eye_width = max(1, np.linalg.norm(eye_axis))
    horizontal = eye_axis / eye_width
    vertical = np.array([-horizontal[1], horizontal[0]])
    yy, xx = np.ogrid[:rh, :rw]
    def along(point, axis):
        center = point - origin
        return (xx - center[0]) * axis[0] + (yy - center[1]) * axis[1]
    mouth = (full[13] + full[14]) / 2
    mouth_width = max(1, np.linalg.norm(full[291] - full[61]))
    distance = np.hypot(along(mouth, horizontal) / (0.77 * mouth_width),
                        along(mouth, vertical) / (0.45 * mouth_width))
    lip_weight = np.clip((1.2 - distance) / 0.42, 0, 1)
    skin = (valid > 0) & (lip_weight < 0.1)
    if skin.any():
        performance += np.median(face[skin] - performance[skin], axis=0)
    face += (np.clip(performance, 0, 255) - face) * lip_weight[:, :, None]
    base = frame[origin[1]:end[1], origin[0]:end[0]]
    forehead = np.clip(-along((full[65] + full[295]) / 2, vertical) / (0.24 * eye_width), 0, 1)
    luma = cv2.cvtColor(base, cv2.COLOR_BGR2GRAY).astype(np.float32)
    samples = luma[(valid > 0) & (forehead < 0.2)]
    if samples.size:
        # Dark strands in front of a moving forehead remain part of the driving scene.
        hair = np.clip((luma / max(1, np.median(samples)) - 0.32) / 0.47, 0, 1)
        alpha *= 1 - forehead + forehead * hair
    base[:] = np.rint(base + (face - base) * alpha[:, :, None]).clip(0, 255).astype(np.uint8)
    return True


def prepare(photo_path, video_path, output, model):
    cv2.setNumThreads(2)
    photo = cv2.imread(photo_path)
    if photo is None:
        raise ValueError('Foto tidak dapat dibaca.')
    with detector(model, vision.RunningMode.IMAGE) as engine:
        reference = face_points(photo, engine)
    if reference is None:
        raise ValueError('Foto perlu menampilkan satu wajah yang terlihat jelas.')
    triangles = topology(reference[POINTS])
    video = cv2.VideoCapture(video_path)
    encoder = None
    frames = applied = skipped = 0
    retarget = previous = None
    try:
        width, height = (int(video.get(prop)) for prop in (cv2.CAP_PROP_FRAME_WIDTH, cv2.CAP_PROP_FRAME_HEIGHT))
        if not video.isOpened() or abs(video.get(cv2.CAP_PROP_FPS) - 24) > .001:
            raise ValueError('Video panduan 24 FPS tidak dapat dibaca.')
        args = ['ffmpeg', '-hide_banner', '-loglevel', 'error', '-y', '-f', 'rawvideo', '-pix_fmt', 'bgr24',
                '-s', f'{width}x{height}', '-r', '24', '-i', 'pipe:0', '-i', video_path, '-map', '0:v:0',
                '-map', '1:a:0?', '-c:v', 'libx264', '-threads', '2', '-preset', 'veryfast', '-crf', '12',
                '-pix_fmt', 'yuv420p', '-c:a', 'copy', '-movflags', '+faststart', output]
        encoder = subprocess.Popen(args, stdin=subprocess.PIPE)
        with detector(model, vision.RunningMode.VIDEO) as engine:
            while True:
                ok, frame = video.read()
                if not ok:
                    break
                live = face_points(frame, engine, frames)
                if live is not None:
                    # Re-anchor after a lost face or a sudden cut instead of warping across subjects.
                    if previous is None or np.linalg.norm(live[4] - previous[4]) > np.linalg.norm(previous[263] - previous[33]):
                        retarget = Retarget(reference, live)
                    applied += int(blend(frame, photo, reference, live, retarget.positions(live), triangles))
                else:
                    skipped += 1
                previous = live
                encoder.stdin.write(frame.tobytes())
                frames += 1
        encoder.stdin.close()
        if encoder.wait() != 0:
            raise ValueError('Video panduan wajah gagal ditulis.')
        if not applied:
            raise ValueError('Video perlu menampilkan satu wajah yang dapat dilacak.')
        return {'frames': frames, 'guidedFrames': applied, 'missingOrAmbiguous': skipped}
    finally:
        video.release()
        if encoder and encoder.poll() is None:
            encoder.kill()
            encoder.communicate()


if __name__ == '__main__':
    try:
        print(json.dumps(prepare(*sys.argv[1:4], os.environ.get('VANTA_FACE_MODEL', '/opt/vanta-face/face_landmarker.task'))))
    except Exception as error:
        Path(sys.argv[3]).unlink(missing_ok=True)
        print(f'Panduan wajah Turbo8 gagal: {error}', file=sys.stderr)
        sys.exit(1)
