"""Build the original single-segment scene inside the workflow."""
from contextlib import ExitStack
import json
import os
from pathlib import Path
import subprocess

import cv2 as cv
import numpy as np


# The guide runs in a separate interpreter. Leave a breadcrumb even if
# native code aborts before Python can report a traceback. These writes
# touch only a fixed shared memory slot, with no I/O or locks per frame.
def _guide_slot():
    if os.environ.get('VANTA_E_TRACE'):
        try:
            import mmap
            with open(os.environ['VANTA_E_TRACE'], 'r+b') as f:
                return mmap.mmap(f.fileno(), 64)
        except Exception:
            pass


_slot = _guide_slot()


def _mark(operation, index=None, h=0, w=0):
    if _slot is not None:
        try:
            import struct
            struct.pack_into('<16sIII', _slot, 0, operation, 0 if index is None else index+1, h, w)
        except Exception:
            pass


def reduced(image):
    h, w = image.shape[:2]
    scale = min(1., 640 / max(w, h))
    return image if scale == 1 else cv.resize(image, (max(1, round(w*scale)), max(1, round(h*scale))),
                                              interpolation=cv.INTER_AREA)


def repair_masks(prob, binary, missing, repair, fg, points, radius, pose_width):
    """Keep detached color patches out of the guide without changing camera tracking."""
    h = prob.shape[0]
    anchors = binary | missing
    for point in points:
        if point.visibility > .45:
            cv.circle(anchors, (int(point.x*pose_width), int(point.y*h)), radius, 1, -1)
    # The dilation that chose repair candidates can bridge empty background.
    # Keep entire components linked to the silhouette, bones or visible joints.
    count, labels = cv.connectedComponents(anchors | repair.astype(np.uint8))
    attached = np.zeros(count, bool)
    attached[labels[anchors != 0]] = True
    detached = repair & ~attached[labels]
    camera = prob
    if detached.any():
        camera = prob.copy()
        camera[repair] = np.maximum(camera[repair], fg[repair])
        repair = repair & ~detached
    prob[repair] = np.maximum(prob[repair], fg[repair])
    return prob, camera


def person_models(stack, root, *, photo_only=False):
    import mediapipe as mp
    from mediapipe.tasks.python import BaseOptions, vision

    if not photo_only:
        # Only the isolated E reader uses the pinned, private pose tracker.
        vendor = (root / 'guide_packages').resolve()
        if (mp.__version__ != '0.10.32' or
                not Path(mp.__file__).resolve().is_relative_to(vendor)):
            raise ValueError('tracker_version')
    parts = stack.enter_context(vision.ImageSegmenter.create_from_model_path(
        str(root / 'selfie_multiclass_256x256.tflite')))
    if list(parts.labels) != ['background', 'hair', 'body-skin', 'face-skin', 'clothes', 'others']:
        raise ValueError('wrong_labels')
    # Keep the isolated reader and row alignment for all revisions. Only
    # v5 uses #256's identical silhouette for camera and composition again.
    original_mask = os.environ.get('VANTA_E_SINGLE_V5') == '1'
    body = None if photo_only else stack.enter_context(vision.PoseLandmarker.create_from_options(vision.PoseLandmarkerOptions(
        base_options=BaseOptions(model_asset_path=str(root / 'pose_landmarker_full.task')),
        running_mode=vision.RunningMode.VIDEO, output_segmentation_masks=True)))

    def plane(item, height, width, index):
        # MediaPipe 0.10.32 can abort the interpreter in numpy_view on
        # strided float masks. Check the actual layout before that call.
        _mark(b'layout', index, height, width)
        if (item.height, item.width) != (height, width) or not item.is_contiguous():
            raise ValueError('mask_layout')
        _mark(b'numpy_view', index, height, width)
        return item.numpy_view().reshape(height, width)

    def mask(rgb, index=None):
        h, w = rgb.shape[:2]
        image = mp.Image(image_format=mp.ImageFormat.SRGB, data=rgb)
        def semantic():
            _mark(b'segmentation', index, h, w)
            result = parts.segment(image)
            masks = result.confidence_masks
            # Use only actual skin and clothing for body recovery. Hair or
            # miscellaneous regions in a dark room are easily misidentified.
            channels = [plane(item, h, w, index) for item in masks]
            _mark(b'mask', index, h, w)
            return 1. - channels[0], channels[2] + channels[3] + channels[4]

        if index is None:
            return semantic()[0]
        # The pose model aligns float32 mask rows to 16 bytes. Extend
        # only its input to a multiple of four, never the guide or photo.
        extra = (-w) % 4
        pose_image = image
        if extra:
            padded = cv.copyMakeBorder(rgb, 0, 0, 0, extra, cv.BORDER_REPLICATE)
            pose_image = mp.Image(image_format=mp.ImageFormat.SRGB, data=padded)
        _mark(b'pose', index, h, w+extra)
        pose = body.detect_for_video(pose_image, index * 1000 // 24)
        if not pose.segmentation_masks:
            return semantic()[0]
        pose_width = w + extra
        prob = plane(pose.segmentation_masks[0], h, pose_width, index)[:, :w].copy()
        _mark(b'mask', index, h, w)
        # Only perform a second segmentation when the silhouette misses
        # tracked body landmarks or has a break wide enough to cut a limb.
        radius = max(2, round(min(h,w)*.045))
        kernel = cv.getStructuringElement(cv.MORPH_ELLIPSE, (2*radius+1,)*2)
        binary = (prob > .45).astype(np.uint8)
        holes = (cv.morphologyEx(binary,cv.MORPH_CLOSE,kernel) > binary)
        points = pose.pose_landmarks[0]
        bones = [(11,13),(12,14),(13,15),(14,16),(15,19),(16,20),(23,25),(24,26),(25,27),(26,28)]
        missing = np.zeros_like(binary)
        for a,b in bones:
            pa,pb = points[a],points[b]
            if min(pa.visibility,pb.visibility) > .45:
                # Normalized x coordinates refer to the pose input. OpenCV
                # clips any line extending past the original right edge.
                cv.line(missing, (int(pa.x*pose_width),int(pa.y*h)),
                        (int(pb.x*pose_width),int(pb.y*h)), 1, 2)
        if np.any((missing != 0) & (binary == 0)) or np.count_nonzero(holes) > .001*h*w:
            fg, detail = semantic()
            near = cv.dilate(binary | missing, kernel)
            repair = (near != 0) & (detail > .6)
            if not original_mask:
                return repair_masks(prob, binary, missing, repair, fg, points, radius, pose_width)
            prob[repair] = np.maximum(prob[repair], fg[repair])
        return prob
    return mask


def shadow_mask(grid, remove):
    """Limit shadow removal to a flat, nearly neutral wall and a darker,
    low-texture patch that directly follows the person's outline."""
    wall = remove == 0
    rgb = cv.GaussianBlur(grid, (7,7), 1.5)
    y = cv.cvtColor(rgb, cv.COLOR_RGB2GRAY)
    spread = np.ptp(rgb, axis=2)
    texture = cv.absdiff(y, cv.GaussianBlur(y, (0,0), 3.))
    if np.mean((spread[wall] < 24) & (texture[wall] < 6)) < .9:
        return remove
    light = np.percentile(y[wall], 65)
    dark = (wall & (y < .8*light) & (y > .35*light) & (spread < 24)).astype(np.uint8)
    n, labels, stats, _ = cv.connectedComponentsWithStats(dark)
    dist = cv.distanceTransform(1-remove, cv.DIST_L2, 3)
    shade = np.zeros_like(remove)
    for k in range(1,n):
        if not .005*y.size < stats[k,cv.CC_STAT_AREA] < .35*wall.sum():
            continue
        region = labels == k
        if (np.count_nonzero(dist[region] <= 2) >= .1*min(y.shape)
                and np.percentile(dist[region],95) < .27*min(y.shape)
                and np.percentile(texture[region],95) < 5):
            shade[region] = 1
    return remove | cv.dilate(shade, np.ones((7,7),np.uint8))


def clean_plate(photo, prob, w, h):
    _mark(b'background')
    # Expand the removal mask to include the soft outline and stray hair.
    # Fill the unknown interior ONCE by normalized multiscale interpolation
    # from visible background. No image of the person stays on the plate.
    if not np.any(prob > .65):
        raise ValueError('photo_person')
    radius = max(2, round(min(prob.shape) * .017))
    remove = cv.dilate((prob > .26).astype(np.uint8), np.ones((2*radius+1,)*2, np.uint8))
    if np.mean(remove == 0) < .01:
        raise ValueError('photo_scene')
    H, W = photo.shape[:2]
    # Match different aspect ratios by center crop on the guide only.
    if W * h > H * w:
        cw, ch = max(1, round(H*w/h)), H
    else:
        cw, ch = W, max(1, round(W*h/w))
    x, y = (W-cw)//2, (H-ch)//2
    plate = cv.resize(photo[y:y+ch, x:x+cw], (w,h), interpolation=cv.INTER_AREA)
    grid = cv.resize(photo, (prob.shape[1], prob.shape[0]), interpolation=cv.INTER_AREA)
    remove = shadow_mask(grid, remove)
    keep = (1. - remove.astype(np.float32))[..., None]
    levels = [np.concatenate((grid * keep, keep), axis=2)]
    while max(levels[-1].shape[:2]) > 1:
        levels.append(cv.pyrDown(levels[-1]))
    base = levels[-1]
    fill = base[:, :, :3] / np.maximum(base[:, :, 3:], 1.e-8)
    for level in reversed(levels[:-1]):
        fill = cv.resize(fill, level.shape[1::-1], interpolation=cv.INTER_LINEAR)
        fill = level[:, :, :3] + fill * (1 - level[:, :, 3:])
    # Resample only guide pixels under the removed subject, leaving the rest
    # at the motion copy's native detail. Do not stretch the main photo.
    mx = (np.arange(w, dtype=np.float32)+.5)*(cw/w)+x
    my = (np.arange(h, dtype=np.float32)+.5)*(ch/h)+y
    xx, yy = np.meshgrid(mx*(grid.shape[1]/W)-.5, my*(grid.shape[0]/H)-.5)
    hole = cv.remap(remove, xx, yy, cv.INTER_NEAREST, borderMode=cv.BORDER_REPLICATE).astype(bool)
    filled = cv.remap(fill, xx, yy, cv.INTER_LINEAR, borderMode=cv.BORDER_REPLICATE)
    plate[hole] = np.clip(np.rint(filled[hole]), 0, 255).astype(np.uint8)
    return plate


def track_camera(prev, current):
    # Estimate a similarity transform only from distributed, stationary
    # scene features. A moving body or a single corner is not a camera pan.
    a, outside = prev
    b, new_outside = current
    pts = cv.goodFeaturesToTrack(a, 160, .01, 7, mask=outside)
    if pts is None or len(pts) < 8:
        return None
    nxt, ok, err = cv.calcOpticalFlowPyrLK(a, b, pts, None)
    back, found, _ = cv.calcOpticalFlowPyrLK(b, a, nxt, None)
    x, y = np.rint(nxt[:,0]).astype(int).T
    h, w = a.shape
    valid = ((ok.ravel() == 1) & (found.ravel() == 1) & (err.ravel() < 18) &
             (np.linalg.norm(pts[:,0] - back[:,0], axis=1) < 1.0) &
             (x >= 0) & (y >= 0) & (x < w) & (y < h) &
             (new_outside[y.clip(0,h-1), x.clip(0,w-1)] != 0))
    if valid.sum() < 8:
        return None
    m, good = cv.estimateAffinePartial2D(pts[valid], nxt[valid], method=cv.RANSAC, ransacReprojThreshold=1.4)
    if m is None or good.sum() < 8 or good.mean() < .7:
        return None
    anchors = pts[valid][good.ravel() > 0]
    if (cv.contourArea(cv.convexHull(anchors)) < .08*w*h
            or np.any(np.ptp(anchors[:,0],axis=0) < np.array([w,h])*.32)):
        return None
    return np.vstack([m, [0,0,1]])


class Camera:
    def __init__(self):
        self.key = self.last = None
        self.origin = self.matrix = np.eye(3)

    def update(self, rgb, prob):
        h, w = prob.shape
        outside = cv.erode((prob < .2).astype(np.uint8), np.ones((19,19),np.uint8))
        current = (cv.cvtColor(rgb, cv.COLOR_RGB2GRAY), outside)
        if self.key is None:
            self.key = current
        else:
            # Track against the same key until it leaves the view. Avoid
            # accumulating small independent errors in static recordings.
            step = track_camera(self.key, current)
            if step is not None:
                self.matrix = step @ self.origin
                # Re-anchor for sustained pans and zooms. A weak or missing
                # estimate never moves the scene or discards the key.
                if (np.hypot(*step[:2,2]) > min(w,h)*.04
                        or abs(np.linalg.norm(step[0,:2])-1) > .04 or abs(step[1,0]) > .04):
                    self.key, self.origin = current, self.matrix
            elif self.last is not self.key:
                step = track_camera(self.last, current)
                if step is not None and np.linalg.norm(step[:2,2]) > 1.0:
                    self.matrix = step @ self.matrix
                    self.key, self.origin = current, self.matrix
        self.last = current
        m = self.matrix
        corners = np.array([[0,0,1], [w,0,1], [w,h,1], [0,h,1]])
        if np.max(np.abs(corners @ (m - np.eye(3)).T)) < 1.:
            return np.eye(3)
        return m


def composite(plate, frame, prob, matrix):
    h, w = frame.shape[:2]
    # Retain the actual motion, expression and clothing edges. Only the
    # uncertain boundary is mixed. No temporal averaging of moving pixels.
    alpha = np.clip((prob - .28) / .44, 0., 1.)
    alpha = cv.GaussianBlur(alpha, (3,3), .65)
    if alpha.shape != (h,w):
        alpha = cv.resize(alpha, (w,h))
    if not np.array_equal(matrix, np.eye(3)):
        scale = np.diag([w/prob.shape[1], h/prob.shape[0], 1.])
        warp = scale @ matrix @ np.linalg.inv(scale)
        plate = cv.warpAffine(plate, warp[:2], (w,h), borderMode=cv.BORDER_REPLICATE)
    return cv.blendLinear(frame, plate, alpha, 1.-alpha)


def verify(path, width, height, count, audio):
    streams = json.loads(subprocess.check_output([
        'ffprobe','-v','error','-protocol_whitelist','file','-show_streams','-of','json',path]))['streams']
    v = streams[0]
    if (len(streams) != 1+int(audio) or v['codec_name'] != 'h264' or v['pix_fmt'] != 'yuv420p'
            or (v['width'],v['height']) != (width,height) or v['sample_aspect_ratio'] != '1:1'
            or v['r_frame_rate'] != '24/1' or v['avg_frame_rate'] != '24/1'
            or int(v['nb_frames']) != count or float(v['start_time']) != 0):
        raise ValueError('invalid_scene_video')
    if audio:
        a = streams[1]
        if (a['codec_name'] != 'aac' or a.get('channels') not in (1, 2) or float(a['start_time']) != 0
                or abs(float(a['duration'])-count/24) >= 1/24):
            raise ValueError('invalid_scene_audio')


def build(photo, video, output, w, h, count, audio, root, models=person_models):
    cv.setNumThreads(2)
    width, height = ((n+31)//32*32 for n in (w,h))
    # Same frame clock, aspect, margin and H.264 settings as prepare_e_guide.
    common = ['ffmpeg','-v','error','-nostdin','-filter_threads','1','-threads','2']
    decode = common + ['-protocol_whitelist','file','-i',video,'-map','0:v:0','-an',
                       '-vf',f'setpts=PTS-STARTPTS,fps=fps=24:round=near:eof_action=round,scale={w}:{h}:flags=lanczos,setsar=1',
                       '-frames:v',str(count),'-threads:v','1','-pix_fmt','rgb24','-f','rawvideo','pipe:1']
    enc = common + ['-f','rawvideo','-pix_fmt','rgb24','-s',f'{w}x{h}','-r','24','-i','pipe:0']
    if audio:
        enc += ['-protocol_whitelist','file','-threads','1','-i',video]
    enc += ['-map','0:v:0','-map_metadata','-1','-map_chapters','-1',
            '-vf',f'format=yuv420p,setsar=1,pad={width}:{height}:(ow-iw)/2:(oh-ih)/2:color=black',
            '-c:v','libx264','-threads:v','2','-preset','fast','-crf','12',
            '-maxrate','24M','-bufsize','48M','-pix_fmt','yuv420p']
    if audio:
        # The pinned VHS reader can interpret only mono and stereo.
        enc += ['-map','1:a:0','-af', 'asetpts=PTS-STARTPTS,aformat=channel_layouts=mono|stereo,'
                f'apad=whole_dur={count/24},atrim=end={count/24}',
                '-c:a','aac','-b:a','192k']
    camera = Camera()
    tracked = moving = 0
    with ExitStack() as stack:
        _mark(b'tracker')
        mask = models(stack, root)
        _mark(b'photo')
        original = cv.imread(str(photo), cv.IMREAD_COLOR)
        if original is None:
            raise ValueError('photo_decode')
        original = cv.cvtColor(original, cv.COLOR_BGR2RGB)
        plate = clean_plate(original, mask(reduced(original)), w, h)
        del original
        # A deliberate early rejection closes the pipe with frames pending.
        # Convert FFmpeg failures to the bounded exceptions below.
        reader = stack.enter_context(subprocess.Popen(decode, stdout=subprocess.PIPE))
        writer = stack.enter_context(subprocess.Popen(enc + ['-movflags','+faststart',output], stdin=subprocess.PIPE))
        buf = bytearray(w*h*3)
        rgb = np.frombuffer(buf, np.uint8).reshape(h,w,3)
        for i in range(count):
            _mark(b'decode', i, h, w)
            if reader.stdout.readinto(buf) != len(buf):
                raise ValueError('short_decode')
            small = reduced(rgb)
            _mark(b'mask', i, *small.shape[:2])
            detected = mask(small, i)
            prob, camera_prob = detected if isinstance(detected, tuple) else (detected, detected)
            if not np.isfinite(prob).all() or np.mean(prob > .72) < .001:
                raise ValueError('video_person')
            tracked += 1
            _mark(b'camera', i)
            matrix = camera.update(small, camera_prob)
            moving += int(not np.array_equal(matrix, np.eye(3)))
            _mark(b'composite', i)
            writer.stdin.write(composite(plate, rgb, prob, matrix).tobytes())
        _mark(b'encode')
        writer.stdin.close()
        if reader.wait() or writer.wait():
            raise ValueError('guide_codec')
    _mark(b'verify')
    verify(output,width,height,count,audio)
    _mark(b'complete')
    return dict(frames=count, tracked=tracked, moving=moving, width=width, height=height, audio=audio)
