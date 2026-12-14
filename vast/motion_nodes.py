"""Photo-led H3 control. No source colors, silhouettes or face crops in the maps."""
import math
from pathlib import Path

import numpy as np

# SDPose whole-body format from the pinned ComfyUI nodes_sdpose.py.
FIELDS = (('pose', 18), ('foot', 6), ('face', 68), ('hand_right', 21), ('hand_left', 21))
CONF = .30
EPS = 1e-5


def landmarks(frame):
    people = frame['people']
    result = np.zeros((134, 3), np.float32)
    if not people:
        return result
    offset = 0
    for name, count in FIELDS:
        raw = people[0].get(name + '_keypoints_2d')
        if raw is not None:
            # Last two face entries repeat the eyes on the body map.
            result[offset:offset+count] = np.asarray(raw, np.float32).reshape(-1, 3)[:count]
        offset += count
    result[~np.isfinite(result).all(axis=1) | (result[:, :2] < 0).any(axis=1)] = 0
    if result[1, 2] < CONF and min(result[2, 2], result[5, 2]) >= CONF:
        result[1] = (result[2]+result[5])/2
    # Resolve right/left by wrist, independent of the crop's handedness.
    if min(result[i, 2] for i in (4, 7, 92, 113)) >= CONF:
        cost = lambda i, j: np.linalg.norm(result[i, :2]-result[j, :2])
        if cost(4, 113)+cost(7, 92) < cost(4, 92)+cost(7, 113):
            result[92:] = np.concatenate((result[113:], result[92:113]))
    return result


def _background(frame, boxes):
    import cv2
    h, w = frame.shape[:2]
    gray = cv2.cvtColor(np.clip(frame.numpy()*255, 0, 255).astype(np.uint8), cv2.COLOR_RGB2GRAY)
    mask = np.zeros_like(gray)
    # No subject box means no trustworthy background measurement. Reject
    # stationary letterbox borders and don't follow a moving arm as a pan.
    if boxes:
        mask[gray > 7] = 255
        mask = cv2.erode(mask, np.ones((7, 7), np.uint8))
        for b in boxes:
            x, y, bw, bh = (b[k] for k in ('x', 'y', 'width', 'height'))
            cv2.rectangle(mask, (int(x-.05*bw), int(y-.04*bh)),
                          (int(x+1.05*bw), int(y+1.04*bh)), 0, -1)
    return gray, mask


def camera_track(analysis, boxes):
    """Cumulative similarity transforms from sparse, background-only tracks."""
    import cv2
    n, h, w = analysis.shape[:3]
    track = np.repeat(np.eye(3)[None], n, axis=0)
    prev, mask = _background(analysis[0], boxes[0])
    for t in range(1, n):
        cur, valid = _background(analysis[t], boxes[t])
        track[t] = track[t-1]
        points = cv2.goodFeaturesToTrack(prev, 160, .015, max(5, min(w, h)//75), mask=mask)
        if points is not None and len(points) >= 8:
            dest, status, error = cv2.calcOpticalFlowPyrLK(prev, cur, points, None, winSize=(21, 21), maxLevel=3)
            if dest is not None:
                a, b = points[:, 0], dest[:, 0]
                x, y = np.nan_to_num(b).round().astype(int).T
                ok = ((status[:, 0] == 1) & (error[:, 0] < 24) &
                      (x >= 0) & (x < w) & (y >= 0) & (y < h) &
                      (valid[y.clip(0,h-1),x.clip(0,w-1)] > 0))
                if ok.sum() >= 8:
                    m, inliers = cv2.estimateAffinePartial2D(a[ok], b[ok], method=cv2.RANSAC,
                                                              ransacReprojThreshold=1.75)
                    if m is not None and inliers.mean() >= .65:
                        spread = np.ptp(a[ok][inliers.ravel().astype(bool)], axis=0)
                        scale = np.linalg.norm(m[:, 0])
                        candidate = np.vstack((m, [0, 0, 1])) @ track[t-1]
                        if (max(spread/[w,h]) > .18 and .88 < scale < 1.14 and
                                np.linalg.norm(m[:, 2]) < .25*max(w,h) and
                                .15 < np.linalg.norm(candidate[:2, 0]) < 6):
                            track[t] = candidate
        prev, mask = cur, valid
    return track


def _complete(points):
    """Bridge only brief dropouts. Never substitute an RGB frame for a missed pose."""
    for joint in range(points.shape[1]):
        p = points[:, joint]
        good = np.flatnonzero(p[:, 2] >= CONF)
        if len(good) < 2:
            continue
        for i in np.flatnonzero((np.diff(good) > 1) & (np.diff(good) <= 5)):
            a, b = good[i:i+2]
            p[a+1:b] = np.linspace(p[a], p[b], b-a+1)[1:-1]


def _span(pts, a, b):
    v = pts[..., b, :2]-pts[..., a, :2]
    ok = np.minimum(pts[..., a, 2], pts[..., b, 2]) >= CONF
    return np.where(ok, np.linalg.norm(v, axis=-1), 0.)


def _typical(length):
    valid = length[length > 1.]
    return float(np.percentile(valid, 80)) if valid.size else 0.


def _face_axes(points):
    # Canonical frame centred between eyes, with translation, scale and roll removed.
    eyes = points[..., 14:16, :2]
    x = eyes[..., 1, :]-eyes[..., 0, :]
    size = np.maximum(np.linalg.norm(x, axis=-1), 1.)
    u = x/size[..., None]
    rotation = np.stack((u, np.stack((-u[..., 1], u[..., 0]), axis=-1)), axis=-2)
    center = eyes.mean(axis=-2)
    local = ((points[..., 24:92, :2]-center[..., None, :]) @ rotation.swapaxes(-1,-2))/size[..., None,None]
    return local, center, rotation, size


def _expressions(photo, source, out, head_scale):
    """Keep the portrait's face outline. Transfer changes in local expression.
    Do not smooth eyelids or lips across frames, even on a single-frame wink.
    """
    face, _, _, ref_size = _face_axes(photo)
    seq, _, rot, size = _face_axes(source)
    valid_head = _span(source, 14, 15) > 2
    if _span(photo, 14, 15) <= 2:
        # No reliable facial geometry in the still: retain head pose only.
        out[:, 24:92, 2] = 0
        return
    visible = (source[:, 24:92, 2] >= CONF) & valid_head[:, None]
    certain = (photo[24:92, 2] >= CONF)
    target = np.broadcast_to(face, seq.shape).copy()
    for j in range(17, 68):
        use = visible[:, j] & certain[j]
        if use.any():
            neutral = np.median(seq[use, j], axis=0)
            target[use, j] += np.clip(seq[use, j]-neutral, -.42, .42)
    # Express absolute aperture in units of *photo* eye or mouth width.
    # This also handles a portrait whose mouth was already open.
    for left, right, pairs in (
            (36,39,((37,41),(38,40))), (42,45,((43,47),(44,46))),
            (60,64,((61,67),(62,66),(63,65)))):
        width = np.linalg.norm(seq[:, right]-seq[:, left], axis=-1)
        ref_width = np.linalg.norm(face[right]-face[left])
        for top, bottom in pairs:
            ids = [top,bottom,left,right]
            ok = visible[:, ids].all(axis=1) & certain[ids].all() & (width > .04)
            center = .5*(target[ok, top, 1]+target[ok, bottom, 1])
            gap = (seq[ok, bottom, 1]-seq[ok, top, 1])/width[ok]
            half = np.clip(gap, 0., 1.3)*ref_width*.5
            target[ok, top, 1], target[ok, bottom, 1] = center-half, center+half
    pivot = out[:, 14:16, :2].mean(axis=1)
    radius = np.clip(size*head_scale, ref_size*.2, ref_size*5)
    out[:, 24:92, :2] = (target @ rot)*radius[:,None,None]+pivot[:,None,:]
    out[:, 24:92, 2] *= visible & certain


def retarget(photo, source, camera, canvas, analysis):
    """Map the complete timeline once so calibration never changes at a join."""
    source = source.copy()
    _complete(source)
    if not np.any(source[:, :18, 2] >= CONF) or np.max(photo[:18, 2]) < CONF:
        raise ValueError('Pose tidak terbaca. Pastikan subjek terlihat di foto dan video.')
    # A common, measured scale anchor is required. Missing bones may borrow
    # their opposite side; do not carry over individual limb lengths blindly.
    zoom = np.linalg.norm(camera[:, :2, 0], axis=1)
    def length(a,b):
        return _typical(_span(source,a,b)/zoom)
    def photo_length(a,b):
        return float(_span(photo,a,b))
    for a,b in [(2,5),(14,15),(8,11),(1,0),(2,8),(5,11)]:
        ref, src = photo_length(a,b), length(a,b)
        if min(ref,src) > 2:
            scale = ref/src
            break
    else:
        raise ValueError('Tidak ditemukan titik tubuh yang sama pada foto dan video.')
    # A neck is preferred for upper-body framing. Fall back to the most
    # consistently tracked visible joint. Integrate global camera motion once.
    candidates = [j for j in (1,0,2,5,8,11,14,15) if photo[j,2] >= CONF]
    root = max(candidates, key=lambda j: int((source[:,j,2] >= CONF).sum()))
    good = np.flatnonzero(source[:,root,2] >= CONF)
    if not len(good):
        raise ValueError('Subjek video tidak dapat dilacak.')
    centers = np.stack([np.interp(np.arange(len(source)), good, source[good,root,j]) for j in (0,1)], axis=1)
    src_origin = centers[good[0]]
    axes = camera[:,:2,:2]
    offset = camera[:,:2,2]
    frame_scale = np.asarray(canvas)/analysis
    initial = photo[root,:2]/frame_scale
    camera_root = ((axes @ initial)+offset)*frame_scale
    displacement = centers-((axes @ src_origin)+offset)
    root_xy = camera_root+displacement*scale
    out = source.copy()
    out[:,:,:2] = root_xy[:,None,:]+(source[:,:,:2]-centers[:,None,:])*scale

    def ratio(a,b,mirror=None,default=scale):
        base, extent = photo_length(a,b), length(a,b)
        if base <= 2 and mirror:
            base = photo_length(*mirror)
        if min(base,extent) <= 2:
            return default
        return float(np.clip(base/extent,scale*.35,scale*2.8))

    def attach(a,b,factor):
        ok = np.minimum(source[:,a,2],source[:,b,2]) >= CONF
        out[ok,b,:2] = out[ok,a,:2]+(source[ok,b,:2]-source[ok,a,:2])*factor

    shoulder_scale = ratio(2,5)
    hip_scale = ratio(8,11)
    head_scale = ratio(14,15)
    for a,b in [(1,2),(1,5)]:
        attach(a,b,shoulder_scale)
    attach(1,0,ratio(1,0))
    for j in range(14,18):
        attach(0,j,head_scale)
    for a,b,c,d in [(2,3,5,6),(5,6,2,3),(3,4,6,7),(6,7,3,4),
                    (1,8,1,11),(1,11,1,8),(8,9,11,12),(11,12,8,9),
                    (9,10,12,13),(12,13,9,10)]:
        attach(a,b,ratio(a,b,(c,d)))
        if b == 11:
            both = np.minimum(source[:,8,2],source[:,11,2]) >= CONF
            mid = .5*(out[both,8,:2]+out[both,11,:2])
            half = (source[both,11,:2]-source[both,8,:2])*hip_scale*.5
            out[both,8,:2], out[both,11,:2] = mid-half, mid+half
    for wrist,start,count in [(4,92,21),(7,113,21),(13,18,3),(10,21,3)]:
        factor = ratio(start,start+(9 if count==21 else 1))
        for j in range(start,start+count):
            attach(wrist,j,factor)
    _expressions(photo, source, out, head_scale)
    # Offscreen or low-confidence joints are omitted by the renderer.
    out[:,:,:2] = np.clip(out[:,:,:2], -np.asarray(canvas), np.asarray(canvas)*2)
    return out


def _pupil_offset(gray, eye):
    """A direction cue in eye-local units. Reject blinks, glare and tiny crops."""
    import cv2
    if np.min(eye[:, 2]) < CONF:
        return None
    xy = eye[:, :2]
    u = xy[3]-xy[0]
    length = np.linalg.norm(u)
    if length < 10:
        return None
    u = u/length
    v = np.array([-u[1],u[0]])
    height = (xy[4:6].mean(axis=0)-xy[1:3].mean(axis=0)) @ v
    if height < max(3, .12*length):
        return None
    lo = np.maximum(np.floor(xy.min(axis=0)).astype(int), 0)
    hi = np.minimum(np.ceil(xy.max(axis=0)).astype(int)+1, gray.shape[::-1])
    if np.min(hi-lo) < 3:
        return None
    crop = gray[lo[1]:hi[1], lo[0]:hi[0]]
    mask = np.zeros(crop.shape, np.uint8)
    cv2.fillConvexPoly(mask,np.rint(xy-lo).astype(np.int32),1)
    y,x = np.nonzero(mask)
    if len(x) < 18:
        return None
    values = crop[y,x]
    light, dark = np.percentile(values,[65,15])
    if light-dark < 10:
        return None
    relative = np.stack([x,y],axis=1)+lo-xy.mean(axis=0)
    weights = np.maximum(0,light-values)**2
    center = np.average(relative,axis=0,weights=weights)
    return np.clip([center@u/length,center@v/height],-.3,.3)


def _gaze(gray, raw, mapped):
    # Keep only a pair of normalized displacements. The rasterizer draws the
    # two eye markers from the same palette as every other pose point.
    for joint, start in ((14,60),(15,66)):
        eye = mapped[start:start+6]
        if np.min(eye[:,2]) < CONF:
            continue
        direction = _pupil_offset(gray,raw[start:start+6])
        if direction is None:
            continue
        horizontal = eye[3,:2]-eye[0,:2]
        vertical = eye[4:6,:2].mean(axis=0)-eye[1:3,:2].mean(axis=0)
        mapped[joint,:2] = eye[:,:2].mean(axis=0)+direction[0]*horizontal+direction[1]*vertical


def project_portrait(portrait, photo_width, photo_height, width, height):
    # The portrait is padded to its own 32px grid, independently of the H3
    # canvas. Transform coordinates only. Keep the image pixels untouched.
    center = np.array([photo_width/2 + (-photo_width % 32)//2,
                       photo_height/2 + (-photo_height % 32)//2])
    target = np.array([width/2 + (-width % 32)//2, height/2 + (-height % 32)//2])
    visible = portrait[:, 2] > 0
    scale = min(width / photo_width, height / photo_height)
    mapped = portrait.copy()
    mapped[visible,:2] = (portrait[visible,:2]-center)*scale + target
    return mapped


class VantaMotionMap:
    """The image output is drawn from coordinates on black, never from driver pixels."""
    @classmethod
    def INPUT_TYPES(cls):
        return {'required': {'photo': ('POSE_KEYPOINT',), 'poses': ('POSE_KEYPOINT',),
                             'analysis': ('IMAGE',), 'boxes': ('BOUNDING_BOX',)},
                'optional': {key: ('INT', {'min':64, 'max':8192}) for key in
                             ('photo_width','photo_height','width','height')}}
    RETURN_TYPES = ('IMAGE', 'VANTA_CAMERA')
    FUNCTION = 'map_poses'
    CATEGORY = 'Vanta'

    def map_poses(self, photo, poses, analysis, boxes, photo_width=None, photo_height=None,
                  width=None, height=None):
        from comfy_extras.pose.keypoint_draw import KeypointDraw
        from . import _file_frames
        n, ah, aw, _ = analysis.shape
        if len(photo) != 1 or len(poses) != n or len(boxes) != n or any(
                (p['canvas_width'],p['canvas_height']) != (aw,ah) for p in poses):
            raise ValueError('Jumlah atau dimensi pose tidak cocok dengan video gerak.')
        w, h = photo[0]['canvas_width'], photo[0]['canvas_height']
        portrait = landmarks(photo[0])
        if width is not None:
            if (w,h) != (photo_width+(-photo_width)%32, photo_height+(-photo_height)%32):
                raise ValueError('Kanvas pose foto berubah.')
            portrait = project_portrait(portrait, photo_width, photo_height, width, height)
            w, h = width+(-width)%32, height+(-height)%32
        camera = camera_track(analysis,boxes)
        raw = np.stack([landmarks(p) for p in poses])
        points = retarget(portrait,raw,
                          camera,(w,h),(aw,ah))
        drawer = KeypointDraw()
        maps = _file_frames('vanta-motion-',n,h,w)
        Path(maps.untyped_storage().filename).unlink()
        radius = max(1,round(min(w,h)/256))
        blank = np.zeros((h,w,3), np.uint8)
        for i,p in enumerate(points):
            gray = analysis[i].numpy() @ np.array([76.,150.,29.], np.float32)
            _gaze(gray,raw[i],p)
            blank.fill(0)
            image = drawer.draw_wholebody_keypoints(
                blank, p[:,:2].copy(), p[:,2], threshold=CONF,
                stick_width=radius,face_point_size=max(1,radius//2),marker_radius=radius,
                hand_stick_width=max(1,radius//2),hand_marker_radius=radius)
            np.multiply(image, 1/255, out=maps[i].numpy(), dtype=np.float32)
        return maps, (camera,aw,ah)


class VantaMotionPrompt:
    @classmethod
    def INPUT_TYPES(cls):
        return {'required':{'camera':('VANTA_CAMERA',),'window':('H3_RELAY_WINDOW',)}}
    RETURN_TYPES = ('STRING',)
    FUNCTION = 'describe'
    CATEGORY = 'Vanta'

    def describe(self, camera, window):
        matrices, w, h = camera
        start, end = window['source_start'], window['source_end_exclusive']
        # Retain changes of direction within a window. Padded model frames have
        # no source camera observations, and never extend the motion timeline.
        center = np.array([w/2,h/2,1.])
        moves = []
        for t in range(start,end-1,24):
            last = min(end-1,t+24)
            m = matrices[last] @ np.linalg.inv(matrices[t])
            dx,dy = ((m @ center)-center)[:2]/[w,h]
            zoom = np.linalg.norm(m[:2,0])
            roll = math.degrees(math.atan2(m[1,0],m[0,0]))
            parts = []
            if abs(dx) > .015:
                parts.append('pan left' if dx > 0 else 'pan right')
            if abs(dy) > .015:
                parts.append('tilt up' if dy > 0 else 'tilt down')
            if abs(zoom-1) > .025:
                parts.append('zoom in' if zoom > 1 else 'zoom out')
            if abs(roll) > 2:
                parts.append('roll counterclockwise' if roll > 0 else 'roll clockwise')
            if parts:
                moves.append(f'{(t-start)/24:.1f} to {(last-start)/24:.1f}s '+', '.join(parts))
        motion = 'Camera movement in this shot: '+'. '.join(moves)+'.' if moves else 'Keep the camera steady.'
        return ('Animate the person in <Picture 1>. Keep the face, hair, body build and proportions, '
                'skin detail, clothes, accessories, setting and light of <Picture 1> throughout. '
                'Follow the pose control at each instant, including hands, head turns, eye blinks, '
                'eyebrows, smile and mouth movement. Preserve natural skin and fabric texture. '+motion,)


NODE_CLASS_MAPPINGS = {'VantaMotionMap':VantaMotionMap, 'VantaMotionPrompt':VantaMotionPrompt}
