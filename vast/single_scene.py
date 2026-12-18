"""Prepare a single continuous RGB guide on Vanta's CPU before any rental.

The worker still receives the original photo for appearance and frame zero.
The clean plate and outfit filtering affect only the motion copy. There is
no edit to decoded H3 output and no second sampler or temporal reset.
"""
from contextlib import ExitStack
import json
from pathlib import Path
import subprocess
import sys

import cv2 as cv
import numpy as np


def reduced(image):
    h, w = image.shape[:2]
    scale = min(1., 640 / max(w, h))
    return image if scale == 1 else cv.resize(image, (max(1, round(w*scale)), max(1, round(h*scale))),
                                              interpolation=cv.INTER_AREA)


def person_models(stack, root):
    import mediapipe as mp
    from mediapipe.tasks.python import BaseOptions, vision

    parts = stack.enter_context(vision.ImageSegmenter.create_from_model_path(
        str(root / 'selfie_multiclass_256x256.tflite')))
    if list(parts.labels) != ['background', 'hair', 'body-skin', 'face-skin', 'clothes', 'others']:
        raise ValueError('wrong_labels')
    body = stack.enter_context(vision.PoseLandmarker.create_from_options(vision.PoseLandmarkerOptions(
        base_options=BaseOptions(model_asset_path=str(root / 'pose_landmarker_full.task')),
        running_mode=vision.RunningMode.VIDEO, output_segmentation_masks=True)))

    def mask(rgb, index=None):
        image = mp.Image(image_format=mp.ImageFormat.SRGB, data=rgb)
        # Keep mask owners alive while using their zero-copy numpy views.
        result = parts.segment(image)
        bg, hair, skin, face, clothes, other = [
            item.numpy_view().reshape(rgb.shape[:2]) for item in result.confidence_masks]
        if index is None:
            return 1. - bg
        pose = body.detect_for_video(image, index * 1000 // 24)
        outfit = outfit_mask(clothes, other, skin, face, hair,
                             pose.pose_landmarks[0] if pose.pose_landmarks else ())
        if not pose.segmentation_masks:
            return 1. - bg, outfit
        prob = pose.segmentation_masks[0].numpy_view().reshape(rgb.shape[:2]).copy()
        # Only repair the silhouette when the main body track misses
        # tracked body landmarks or has a break wide enough to cut a limb.
        h, w = prob.shape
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
                cv.line(missing, (int(pa.x*w),int(pa.y*h)), (int(pb.x*w),int(pb.y*h)), 1, 2)
        if np.any((missing != 0) & (binary == 0)) or np.count_nonzero(holes) > .001*h*w:
            # Retain the original v1 silhouette recovery independently of the outfit.
            fg, detail = 1. - bg, skin + face + clothes
            near = cv.dilate(binary | missing, kernel)
            repair = (near != 0) & (detail > .6)
            prob[repair] = np.maximum(prob[repair], fg[repair])
        return prob, outfit
    return mask


def outfit_mask(clothes, other, skin, face, hair, pose=()):
    """Find all detected clothing, not one garment type or a fixed body crop.

    A local closing bridges small gaps inside patterned fabric. The model's
    auxiliary class can include things other than accessories. Only consider
    confident predictions on the person, and never treat a face as fabric.
    """
    evidence = np.maximum(clothes, np.clip((other - .45) / .55, 0., 1.))
    if not np.any(evidence > .5):
        return np.zeros_like(clothes)
    radius = max(1, round(min(clothes.shape) * .02))
    kernel = cv.getStructuringElement(cv.MORPH_ELLIPSE, (radius * 2 + 1,) * 2)
    # Weak predictions can extend a confident detection, not create one.
    core = cv.dilate((evidence > .5).astype(np.uint8), kernel)
    fabric = np.clip((evidence - .065) / .27, 0., 1.) * core
    fabric = cv.morphologyEx(fabric, cv.MORPH_CLOSE, kernel)
    feather = cv.GaussianBlur(cv.dilate(fabric, kernel), (0,0), max(.7, radius * .55))
    # Blend across garment edges too. Keeping a hard skin/clothing cutout
    # would reproduce the source neckline, cuffs and hem on the guide.
    guarded = skin
    if (pose and min(pose[11].visibility, pose[12].visibility) > .5
            and all(np.isfinite((j.x,j.y)).all() for j in pose)):
        h, w = skin.shape
        # RGB skin at wrists and hands takes priority, even as an arm sweeps
        # across a garment. Do not erase a sleeve or glove based on pose alone.
        guard = np.zeros_like(skin)
        joints = np.array([(round(j.x*w), round(j.y*h)) for j in pose], np.int32)
        span = min(np.linalg.norm(joints[11]-joints[12]), min(w,h))
        for wrist in (15,16):
            if pose[wrist].visibility > .3:
                for target in (wrist-2,wrist+2,wrist+4,wrist+6):
                    cv.line(guard, tuple(joints[wrist]), tuple(joints[target]), 1.,
                            max(2, round(span * (.33 if target < wrist else .48))))
        guarded = skin * cv.GaussianBlur(guard, (0,0), max(1.,radius/2))
        # An accessory or a raised hand can also be classified as "other"
        # directly over the eyes or mouth. Protect the tracked face there.
        if pose[0].visibility > .5:
            head = max(np.linalg.norm(joints[7]-joints[8]), .35*span)
            head_mask = np.zeros_like(skin)
            cv.circle(head_mask, tuple(joints[0]), round(min(.8*head, min(h,w))), 1., -1)
            face = np.maximum(face, cv.GaussianBlur(head_mask, (0,0), max(1.,radius/2)))
    # Occlusion is determined again on each frame. Never carry a fabric mask
    # onto a hand that has just crossed it, or backfill an earlier pose.
    protect = np.maximum(np.maximum(face, hair), guarded)
    return np.clip(feather * 1.2, 0., 1.) * np.clip((.68 - protect) / .46, 0., 1.)


def motion_outfit(frame, prob, outfit):
    """Discard source garment chroma and fine detail before H3, at every
    detected location. Keep coarse moving shading and the original silhouette.
    The full-resolution appearance and pose photo bypass this function.
    """
    h, w = frame.shape[:2]
    weight = outfit * np.clip((prob - .45) / .30, 0., 1.)
    if not np.any(weight > .5):
        return frame
    # Normalize over the subject so source scenery cannot bleed into clothing.
    # Work at fixed relative scale; do not downsample the rest of the frame.
    H, W = prob.shape
    step = max(1, min(H,W) / 25.)
    size = max(1, round(W/step)), max(1, round(H/step))
    gray = cv.cvtColor(frame, cv.COLOR_RGB2GRAY)
    if gray.shape != prob.shape:
        gray = cv.resize(gray, (W,H), interpolation=cv.INTER_AREA)
    inside = np.clip((prob - .40) / .32, 0., 1.)
    signal = np.dstack((gray * inside, inside))
    level, mass = cv.split(cv.GaussianBlur(cv.resize(signal, size, interpolation=cv.INTER_AREA), (7,7), 1.))
    light = cv.resize(level / np.maximum(mass, 1.e-6), (w,h))
    if weight.shape != (h,w):
        weight = cv.resize(weight, (w,h))
    # Preserve the exact RGB bytes outside the selected regions.
    neutral = cv.cvtColor(np.rint(light).clip(0,255).astype(np.uint8), cv.COLOR_GRAY2RGB)
    return cv.blendLinear(frame, neutral, 1.-weight, weight)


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
    # Keep the v1 foreground boundary and camera path. No temporal averaging
    # of moving pixels or changes to the plate based on garment confidence.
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
        if (a['codec_name'] != 'aac' or float(a['start_time']) != 0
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
        enc += ['-map','1:a:0','-af',f'asetpts=PTS-STARTPTS,apad=whole_dur={count/24},atrim=end={count/24}',
                '-c:a','aac','-b:a','192k']
    camera = Camera()
    tracked = moving = filtered = 0
    with ExitStack() as stack:
        mask = models(stack, root)
        original = cv.cvtColor(cv.imread(str(photo), cv.IMREAD_COLOR), cv.COLOR_BGR2RGB)
        plate = clean_plate(original, mask(reduced(original)), w, h)
        del original
        # A deliberate early rejection closes the pipe with frames pending.
        # Convert FFmpeg failures to the bounded exceptions below.
        reader = stack.enter_context(subprocess.Popen(decode, stdout=subprocess.PIPE, stderr=subprocess.DEVNULL))
        writer = stack.enter_context(subprocess.Popen(enc + ['-movflags','+faststart',output], stdin=subprocess.PIPE))
        buf = bytearray(w*h*3)
        rgb = np.frombuffer(buf, np.uint8).reshape(h,w,3)
        for i in range(count):
            if reader.stdout.readinto(buf) != len(buf):
                raise ValueError('short_decode')
            small = reduced(rgb)
            prob, outfit = mask(small, i)
            if not np.isfinite(prob).all() or np.mean(prob > .72) < .001:
                raise ValueError('video_person')
            tracked += 1
            matrix = camera.update(small, prob)
            moving += int(not np.array_equal(matrix, np.eye(3)))
            motion = motion_outfit(rgb, prob, outfit)
            filtered += int(motion is not rgb)
            writer.stdin.write(composite(plate, motion, prob, matrix).tobytes())
        writer.stdin.close()
        if reader.wait() or writer.wait():
            raise ValueError('guide_codec')
    verify(output,width,height,count,audio)
    return dict(frames=count, tracked=tracked, moving=moving, outfitFrames=filtered, width=width, height=height, audio=audio)


if __name__ == '__main__':
    photo, video, output, w, h, count, audio, models = sys.argv[1:]
    print(json.dumps(build(photo, video, output, int(w), int(h), int(count), audio=='1', Path(models))))
