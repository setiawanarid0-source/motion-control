"""Build FL2VA's performance reference on the leased worker CPU. Never copy camera pixels.

Only the point trajectories and a background transform cross the boundary
between tracking and drawing. The original audio is kept on the same clock.
"""
import json
import subprocess
import sys
from contextlib import ExitStack
from pathlib import Path

import cv2 as cv
import numpy as np


def camera(old, frame, mask):
    """Estimate camera motion using only tracked background corners."""
    if old is None:
        return np.eye(3)
    prev, outside = old
    points = cv.goodFeaturesToTrack(prev, 100, .012, 10, mask=outside)
    if points is None or len(points) < 8:
        return np.eye(3)
    now, found, error = cv.calcOpticalFlowPyrLK(prev, frame, points, None)
    x, y = np.rint(now[:, 0]).astype(int).T
    h, w = mask.shape
    ok = ((found.ravel() == 1) & (error.ravel() < 18) & (x >= 0) & (x < w) &
          (y >= 0) & (y < h) & (mask[y.clip(0, h-1), x.clip(0, w-1)] > 0))
    if ok.sum() >= 8:
        m, inliers = cv.estimateAffinePartial2D(points[ok], now[ok], ransacReprojThreshold=1.5)
        if (m is not None and inliers.mean() >= .65 and .94 < np.linalg.norm(m[0, :2]) < 1.06
                and abs(m[1, 0]) < .09 and np.linalg.norm(m[:, 2]) < max(w, h) * .16):
            # Suppress subpixel estimator noise from a locked-off camera.
            if np.linalg.norm(m @ [w/2, h/2, 1] - [w/2, h/2]) > .45 or abs(m[0,0]-1) > .002:
                return np.vstack((m, [0, 0, 1]))
    return np.eye(3)


def track(video, w, h, count, models):
    import mediapipe as mp
    from mediapipe.tasks.python import BaseOptions, vision as v

    def options(name):
        return dict(base_options=BaseOptions(model_asset_path=str(models / name)),
                    running_mode=v.RunningMode.VIDEO)

    def xyz(points):
        return np.array([(p.x*w, p.y*h, p.z*w) for p in points], np.float32)

    # Match the existing staging and H3 reader, including the VFR tail cap.
    cmd = ['ffmpeg', '-v', 'error', '-nostdin', '-protocol_whitelist', 'file',
           '-threads', '2', '-filter_threads', '1', '-i', video, '-map', '0:v:0', '-an',
           '-vf', f'setpts=PTS-STARTPTS,fps=fps=24:round=near:eof_action=round,scale={w}:{h},setsar=1',
           '-frames:v', str(count), '-threads:v', '1', '-pix_fmt', 'rgb24', '-f', 'rawvideo', 'pipe:1']
    poses, faces, hands, cameras = [], [], [], []
    old, matrix = None, np.eye(3)
    with ExitStack() as stack:
        body = stack.enter_context(v.PoseLandmarker.create_from_options(v.PoseLandmarkerOptions(
            **options('pose_landmarker_full.task'), min_pose_detection_confidence=.4,
            min_pose_presence_confidence=.4, output_segmentation_masks=True)))
        face = stack.enter_context(v.FaceLandmarker.create_from_options(v.FaceLandmarkerOptions(
            **options('face_landmarker.task'), min_face_detection_confidence=.4)))
        hand = stack.enter_context(v.HandLandmarker.create_from_options(v.HandLandmarkerOptions(
            **options('hand_landmarker.task'), num_hands=2, min_hand_detection_confidence=.4,
            min_hand_presence_confidence=.4)))
        proc = stack.enter_context(subprocess.Popen(cmd, stdout=subprocess.PIPE))
        buf = bytearray(w*h*3)
        rgb = np.frombuffer(buf, np.uint8).reshape(h, w, 3)
        for i in range(count):
            if proc.stdout.readinto(buf) != len(buf):
                raise ValueError('short_decode')
            image = mp.Image(image_format=mp.ImageFormat.SRGB, data=rgb)
            ts = i*1000//24
            person = body.detect_for_video(image, ts)
            mesh = face.detect_for_video(image, ts).face_landmarks
            palms = hand.detect_for_video(image, ts).hand_landmarks
            gray = cv.cvtColor(rgb, cv.COLOR_RGB2GRAY)
            mask = np.zeros_like(gray)
            if person.pose_landmarks:
                p = person.pose_landmarks[0]
                poses.append(np.column_stack((xyz(p), np.array([pt.visibility for pt in p], np.float32))))
                mask = cv.erode((person.segmentation_masks[0].numpy_view() < .1).astype(np.uint8),
                                np.ones((11, 11), np.uint8))
            else:
                poses.append(None)
            matrix = camera(old, gray, mask) @ matrix
            old = (gray, mask)
            cameras.append(matrix)
            faces.append(xyz(mesh[0]) if mesh else None)
            hands.append([xyz(p) for p in palms])
        if proc.wait():
            raise ValueError('decode')
    return poses, faces, hands, cameras


def fill_gaps(track, limit=6):
    """Interpolate brief detection gaps only. Never substitute the RGB frame."""
    result = list(track)
    prev = -1
    for i, value in enumerate(track):
        if value is not None:
            if prev >= 0 and 1 < i - prev <= limit + 1:
                for k in range(prev + 1, i):
                    result[k] = track[prev] + (value - track[prev]) * ((k - prev) / (i - prev))
            prev = i
    return result


def xy(point):
    return tuple(np.rint(point[:2]).astype(int))


def stroke(img, pts, color, width):
    cv.polylines(img, [np.rint(np.array(pts)[:, :2]).astype(np.int32)], False,
                 color, max(1, round(width)), cv.LINE_AA)


def solid(img, pts, color):
    cv.fillConvexPoly(img, cv.convexHull(np.rint(np.array(pts)[:, :2]).astype(np.int32)), color, cv.LINE_AA)


def limb(img, a, b, radius, light):
    for r, c in ((1, light-45), (.88, light-18), (.64, light-5), (.36, light)):
        stroke(img, [a, b], c, radius*2*r)


def expression(img, f):
    # Use a generic head. Only projected movement of the eyelids, pupils,
    # brows, lips and nose is needed, never hair, glasses or skin texture.
    center = (f[10]+f[152])*.5
    r = max(3., np.linalg.norm(f[10]-f[152])*.56)
    axis = f[152]-f[10]
    angle = float(np.degrees(np.arctan2(-axis[0], axis[1])))
    for ratio, light in ((1., 137), (.94, 169), (.82, 189), (.66, 195)):
        cv.ellipse(img, xy(center), (round(.77*r*ratio), round(r*ratio)), angle, 0, 360, light, -1, cv.LINE_AA)
    for eyes, brow, pupil in (([33,160,159,158,133,153,145,144], [70,63,105,66,107], 468),
                              ([362,385,386,387,263,373,374,380], [336,296,334,293,300], 473)):
        stroke(img, f[brow], 88, .038*r)
        solid(img, f[eyes], 231)
        if np.linalg.norm(f[eyes[2], :2]-f[eyes[6], :2]) > .035*r:
            cv.circle(img, xy(f[pupil]), max(1, round(.048*r)), 58, -1, cv.LINE_AA)
        stroke(img, f[eyes[:5]], 67, .025*r)
    stroke(img, f[[129,2,358]], 137, .028*r)
    solid(img, f[[61,37,0,267,291,314,17,84]], 113)
    solid(img, f[[78,82,13,312,308,317,14,87]], 46)


def fingers(img, palm, span, light):
    solid(img, palm[[0,1,2,5,9,13,17]], light-7)
    width = max(2, min(.105*span, np.linalg.norm(palm[5]-palm[17])*.26))
    for n in range(1, 21, 4):
        stroke(img, palm[n:n+4], light-55, width+2)
        stroke(img, palm[n:n+4], light, width)


def draw(canvas, p, f, palms):
    """Draw a neutral articulated volume from coordinates alone."""
    img = canvas.copy()
    if p is None:
        if f is not None:
            expression(img, f)
        for palm in palms:
            fingers(img, palm, min(img.shape)*.5, 178)
        return img
    q = p[:, :2]
    shoulder, hip = q[11:13].mean(0), q[23:25].mean(0)
    span = max(4., np.linalg.norm(p[11,:3]-p[12,:3]), .45*np.linalg.norm(hip-shoulder))
    span = min(span, max(img.shape)*1.4)
    # Preserve depth ordering when an arm crosses the body.
    free = list(palms)
    arms = []
    for side in (0, 1):
        joint = 11 + side
        wrist = q[joint+4]
        palm = min(free, key=lambda x: np.linalg.norm(x[0,:2]-wrist), default=None)
        if palm is not None and np.linalg.norm(palm[0,:2]-wrist) < .55*span:
            wrist = palm[0, :2]
            free = [h for h in free if h is not palm]
        else:
            palm = None
        depth = p[joint+4,2] - p[joint,2]
        arms.append((depth,joint,wrist,palm))

    def arm(depth, j, wrist, palm):
        light = 185 if depth < 0 else 155
        limb(img, q[j], q[j+2], .118*span, light-8)
        limb(img, q[j+2], wrist, .09*span, light)
        if palm is not None:
            fingers(img, palm, span, light+14)
        else:
            tip = q[[j+6, j+8, j+10]].mean(0)
            limb(img, wrist, tip, .086*span, light+6)

    for a in arms:
        if a[0] >= 0:
            arm(*a)
    for j in (23, 24):
        limb(img, q[j], q[j+2], .184*span, 133)
        limb(img, q[j+2], q[j+4], .12*span, 151)
        limb(img, q[j+6], q[j+8], .08*span, 151)
    # Broad shoulder / rib cage / waist / pelvis volumes, without a
    # silhouette derived from the actor's hair, wardrobe or accessories.
    u = (q[11] - q[12]) / max(1, np.linalg.norm(q[11] - q[12]))
    v = (q[23] - q[24]) / max(1, np.linalg.norm(q[23] - q[24]))
    chest = shoulder*.76 + hip*.24
    waist = shoulder*.28 + hip*.72
    for radius, light in ((.17,113), (.13,134), (.08,147), (.035,152)):
        for a, b, da, db in ((shoulder,chest,.39*u,.405*u), (chest,waist,.405*u,.28*v),
                             (waist,hip,.28*v,.345*v)):
            corners = np.array([a-span*da, a+span*da, b+span*db, b-span*db])
            solid(img, corners, light)
            cv.polylines(img,[corners.round().astype(np.int32)], True, light, max(1, round(radius*span*2)),cv.LINE_AA)
    head = (f[10,:2]+f[152,:2])*.5 if f is not None else q[7:9].mean(0)
    limb(img, shoulder, head, .135*span, 159)
    # Compare to the nose as well as the shoulder. Wrists behind the
    # head can be in front of the shoulder even while the face is clear.
    front = []
    for a in sorted(arms, key=lambda item: -item[0]):
        depth, j, wrist, palm = a
        if depth < 0:
            beside = abs(wrist[0]-head[0]) > .32*span and abs(wrist[1]-head[1]) < .33*span
            raised = abs(q[j+2,0]-head[0]) > .76*span and q[j+2,1] < shoulder[1]+.25*span
            if p[j+4,2] > p[0,2] or (beside and raised and p[j+4,2] > p[0,2]-.65*span):
                arm(*a)
            else:
                front.append(a)
    if f is not None:
        expression(img, f)
    else:
        cv.circle(img, xy(head), max(1,round(.31*span)), 171, -1, cv.LINE_AA)
    for a in front:
        arm(*a)
    return img


def build(video, output, w, h, count, audio, models):
    cv.setNumThreads(2)
    poses, faces, hands, cameras = track(video, w, h, count, models)
    stats = dict(frames=count, body=sum(p is not None for p in poses),
                 face=sum(f is not None for f in faces), hands=sum(map(bool, hands)))
    poses, faces = fill_gaps(poses), fill_gaps(faces)
    # Let the owner know before renting if tracking would supply an empty video.
    if not any(p is not None or f is not None for p, f in zip(poses, faces)):
        raise ValueError('no_track')
    # The guide has its own neutral background. Motion of the camera is
    # carried by a broad soft pattern, not by edges or colors from the room.
    y, x = np.ogrid[:h, :w]
    bg = np.uint8(62 + 14*np.sin(9*x/w) + 9*np.cos(7*y/h))
    cmd = ['ffmpeg', '-v', 'error', '-nostdin', '-filter_threads', '1',
           '-f', 'rawvideo', '-pix_fmt', 'gray', '-s', f'{w}x{h}', '-r', '24', '-i', 'pipe:0']
    if audio:
        cmd += ['-protocol_whitelist', 'file', '-threads', '1', '-i', video]
    cmd += ['-map', '0:v:0', '-map_metadata', '-1', '-map_chapters', '-1',
            '-c:v', 'libx264', '-threads:v', '2', '-preset', 'veryfast', '-crf', '12', '-pix_fmt', 'yuv420p']
    if audio:
        cmd += ['-map', '1:a:0', '-af', 'aresample=48000,asetpts=PTS-STARTPTS,apad,atrim=end_sample=' + str(count*2000),
                '-ar', '48000', '-ac', '2', '-c:a', 'alac']
    with subprocess.Popen(cmd + [output], stdin=subprocess.PIPE) as proc:
        for i in range(count):
            canvas = cv.warpAffine(bg, cameras[i][:2], (w,h), borderMode=cv.BORDER_REFLECT)
            img = draw(canvas, poses[i], faces[i], hands[i])
            proc.stdin.write(cv.GaussianBlur(img, (3,3), .65).tobytes())
        proc.stdin.close()
        if proc.wait():
            raise ValueError('encode')
    info = json.loads(subprocess.check_output(['ffprobe', '-v', 'error', '-show_streams',
                       '-of', 'json', output]))['streams']
    if (len(info) != 1 + int(audio) or info[0]['codec_type'] != 'video'
            or (info[0]['width'], info[0]['height']) != (w,h)
            or int(info[0]['nb_frames']) != count or info[0]['r_frame_rate'] != '24/1'
            or (audio and (info[1]['codec_type'] != 'audio' or int(info[1]['duration_ts']) != count*2000))):
        raise ValueError('invalid_guide')
    return stats


if __name__ == '__main__':
    video, output, width, height, count, audio, models = sys.argv[1:]
    print(json.dumps(build(video, output, int(width), int(height), int(count), audio == '1', Path(models))))
