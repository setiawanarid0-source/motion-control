"""No network, trained weights, sampler or GPU. Known texture and occlusion ground truth."""
from contextlib import nullcontext, redirect_stdout
import io
import json
import os
from pathlib import Path
import runpy
import sys
import tempfile
from types import SimpleNamespace
import unittest
from unittest.mock import Mock, patch

import cv2 as cv
import numpy as np
from PIL import Image

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
from vast import compact_nodes as compact, fabric_lock as fabric

cv.setNumThreads(1)
VERSION = 'photo-fabric-v1'


def swatches():
    y, x = np.indices((384, 288))
    a = (x > 44) & (x < 226) & (y > 42) & (y < 175)
    b = (x > 59) & (x < 220) & (y > 204) & (y < 346)
    flat = np.full((*x.shape, 3), 190, np.uint8)
    flat[a] = [35, 53, 60]
    flat[b] = [148, 103, 85]
    # Independent motifs, directions, and an unrelated generated texture.
    photo, result = flat.copy(), flat.copy()
    for mask, pattern in [(a, .84*x + .14*y), (b, .81*y - .05*x)]:
        photo[mask] = flat[mask] + (11*np.sin(pattern[mask]))[:, None]
    result[a|b] = flat[a|b] + (9*np.cos(.98*y - .15*x)[a|b])[:, None]
    return photo, result, a, b


def segment(rgb):
    return (rgb[:, :, 2] < 135).astype(np.float32)


def error(actual, expected, mask):
    return cv.absdiff(actual, expected)[mask].mean()


class ClothTest(unittest.TestCase):
    def test_two_motifs_translate_under_occlusion_and_return(self):
        photo, raw, a, b = swatches()
        tracker = fabric.FabricLock(photo, segment)
        y, x = np.indices(a.shape)
        for i in (0, 1, 3, 5, 6, 10, 13, 9, 4, 0):
            def move(array):
                return cv.warpAffine(array, np.float32([[1,0,2*i],[0,1,i]]), (288,384),
                                     borderMode=cv.BORDER_REPLICATE)
            expected, frame = move(photo), move(raw)
            occluded = np.zeros_like(a)
            if i in (5, 6):
                occluded = (x >= 110) & (x < 180) & (y > 90) & (y < 260)
                frame[occluded] = [214, 173, 150]
            before = frame.copy()
            out = tracker.apply(frame)
            keep = (segment(frame) == 0) | occluded
            np.testing.assert_array_equal(frame, before)
            np.testing.assert_array_equal(out[keep], before[keep])
            for region in (a, b):
                m = move(region.astype(np.uint8)).astype(bool) & ~occluded
                self.assertLess(error(out, expected, m), .35 * error(frame, expected, m))

    def test_bent_rotated_and_independently_moving_fabric(self):
        photo, raw, a, _ = swatches()
        y, x = np.indices(a.shape).astype(np.float32)
        for case in ('bend', 'rotation', 'separate', 'scale'):
            tracker = fabric.FabricLock(photo, segment)
            for t in (.4, .95, -.56):
                if case == 'bend':
                    u, v = x + 10*t*np.sin(.049*y), y + 2*t*np.cos(.026*x)
                elif case == 'rotation':
                    co, si = np.cos(t*.31), np.sin(t*.31)
                    u, v = (x-144)*co-(y-192)*si+144, (x-144)*si+(y-192)*co+192
                elif case == 'separate':
                    u, v = x + np.where(y < 190, 17*t, -21*t), y-7*t
                else:
                    u, v = 144+(x-144)*(1.-.1*t), 192+(y-192)*(1.-.06*t)

                def move(img):
                    return cv.remap(img, u.astype(np.float32), v.astype(np.float32),
                                    cv.INTER_LINEAR, borderMode=cv.BORDER_REPLICATE)
                frame, expected = move(raw), move(photo)
                out = tracker.apply(frame)
                active = segment(frame) > 0
                np.testing.assert_array_equal(out[~active], frame[~active])
                for region in (y < 190, y >= 190):
                    m = active & region
                    self.assertLess(error(out, expected, m), .65*error(frame, expected, m), (case,t))

    def test_no_confidence_no_transfer_and_no_previous_frame_leak(self):
        photo, raw, a, b = swatches()
        model = Mock(side_effect=segment)
        tracker = fabric.FabricLock(photo, model)
        self.assertLess(error(tracker.apply(raw), photo, a|b), error(raw, photo, a|b))
        empty = np.full_like(raw, 210)
        np.testing.assert_array_equal(tracker.apply(empty), empty)
        self.assertIsNone(tracker.prev)
        np.testing.assert_array_equal(tracker.apply(photo), photo)
        self.assertEqual(model.call_count, 4)
        np.testing.assert_array_equal(fabric.FabricLock(empty, segment).apply(raw), raw)
        bad = raw.copy()
        bad[a] = [227, 210, 128]  # marked as cloth but incompatible colour
        np.testing.assert_array_equal(tracker.apply(bad)[a], bad[a])

    def test_every_protected_class_blocks_even_an_inconsistent_confident_cloth_label(self):
        scores = np.zeros((6, 4, 5), np.float32)
        scores[4] = .95
        for column, other in enumerate((0, 1, 2, 3, 5)):
            scores[other, 0, column] = .9
        scores[4, 1] = .35
        np.testing.assert_array_equal(fabric._weight(scores)[:2], 0.)
        np.testing.assert_array_equal(fabric._weight(scores)[2:], 1.)

    def test_fully_visible_texture_is_taken_from_photo_and_not_a_sharpened_video(self):
        photo, raw, a, b = swatches()
        changed = photo.copy()
        changed[a] = 2*np.int16([35, 53, 60]) - photo[a]
        first = fabric.FabricLock(photo, segment).apply(raw)
        second = fabric.FabricLock(changed, segment).apply(raw)
        self.assertLess(error(first, photo, a), error(second, photo, a)*.4)
        self.assertLess(error(second, changed, a), error(first, changed, a)*.4)
        np.testing.assert_array_equal(first[b], second[b])

    def test_low_contrast_motifs_are_not_plain_even_if_lost_in_motion(self):
        ref, _, _, _ = swatches()
        self.assertFalse(fabric.FabricLock(ref, segment).ref.plain)

    def test_partial_plain_cloth_survives_a_hand_without_colouring_it(self):
        ref, _, a, b = swatches()
        ref[a] = (30, 27, 26)
        ref[b] = (46, 37, 38)
        shot = ref.copy()
        shot[a] -= 14
        shot[b] -= 13
        lock = fabric.FabricLock(ref, segment)
        y, x = np.indices(a.shape)
        for offset in (0, 12, -6):
            hand = (y > 65+offset + x//6) & (y < 112+offset + x//6)
            raw = shot.copy()
            raw[hand] = [197, 163, 155]
            before = raw.copy()
            out = lock.apply(raw)
            np.testing.assert_array_equal(raw, before)
            np.testing.assert_array_equal(out[~(a|b) | hand], raw[~(a|b) | hand])
            for region in (a & (y < 65+offset+x//6), a & (y >= 112+offset+x//6), b):
                self.assertLess(error(out,ref,region), .42*error(raw,ref,region))

    def test_no_recolour_of_unrelated_or_patterned_piece(self):
        ref, result, a, b = swatches()
        ref[a] = 8
        ref[b] = [70,100,93]
        y, x = np.indices(a.shape)
        ref[b & ((x//6)%2 == 1)] = [20,45,18]
        lock = fabric.FabricLock(ref,segment)
        self.assertEqual(set(lock.ref.plain), {1})
        result[a] = [100,90,110]
        out = lock.apply(result)
        np.testing.assert_array_equal(out[a], result[a])
        np.testing.assert_array_equal(lock.apply(ref), ref)
        np.testing.assert_array_equal(lock.apply(result)[~(a|b)], result[~(a|b)])


class DetailTest(unittest.TestCase):
    @staticmethod
    def shot(faded=False, shift=0, hide=False):
        image = np.full((1440,1080,3), (181,149,125), np.uint8)
        image[850:1100,240+shift:840+shift] = (18,15,17)
        for x in (300+shift,780+shift):
            if not faded:
                image[562:850,x-5:x+5] = (21,18,20)
                continue
            image[562:850,x-9:x+9] = (169,131,110)
            for y in range(568,850,12):
                for dx in (-5,5):
                    image[y:y+2,x+dx:x+dx+2] = (77,51,44)
        if hide:
            image[500:697,235+shift:345+shift] = (184,141,125)
        return image

    def test_follow_seams_not_a_fixed_photo_position(self):
        ref = self.shot()
        tracker = fabric._NarrowBands(ref,ref.copy())
        self.assertIsNotNone(tracker.bands)
        self.assertIs(tracker.correct(ref,ref),ref)
        for shift in (-35,-22,0,40):
            shot = self.shot(True,shift,hide=True)
            before = shot.copy()
            out = tracker.correct(shot,shot)
            np.testing.assert_array_equal(shot,before)
            self.assertLess(out[762,300+shift].max(),32)
            self.assertLess(out[680,780+shift].max(),32)
            np.testing.assert_array_equal(out[:697,:500],shot[:697,:500])
            allowed = np.zeros(shot.shape[:2],bool)
            for x in (300+shift,780+shift):
                allowed[552:851,x-16:x+16] = True
            self.assertFalse(np.any(cv.absdiff(out,shot)[~allowed]))
        hidden = self.shot(True)
        hidden[510:850] = (180,140,115)
        self.assertIs(tracker.correct(hidden,hidden),hidden)
        self.assertIs(tracker.correct(ref,ref),ref)

    def test_no_invention_or_inherited_tracker(self):
        ref = self.shot()
        faded = self.shot(True)
        for photo,first in [(faded,ref),(ref,faded),(self.shot(shift=100),ref),
                            (np.zeros_like(ref),ref)]:
            self.assertIs(fabric._NarrowBands(photo,first).correct(faded,faded),faded)
        blank = faded.copy()
        blank[560:850] = (155,135,110)
        self.assertIs(fabric._NarrowBands(ref,ref).correct(blank,blank),blank)

    def test_perforated_trim_needs_reference_and_current_evidence(self):
        ref = np.full((1440,1080,3), (181,149,125), np.uint8)
        ref[1100:,160:900] = [16,15,13]
        raw = ref.copy()
        raw[1077:1100,235:810] = (193,163,141)
        for x in range(236,800,11):
            raw[1084:1086,x:x+2] = [98,78,69]
            raw[1091:1093,x:x+2] = [98,78,69]
        # Another object interrupts the visible boundary.
        raw[1050:,465:555] = (208,165,142)
        def surface(image):
            return fabric.Surface(image, (image[:,:,2]<40).astype(np.float32))
        photo, target = surface(ref), surface(raw)
        hem = fabric._Hem(ref, photo, ref, photo)
        self.assertTrue(hem.active)
        clean = hem.correct(raw, target, raw)
        np.testing.assert_array_equal(clean[:,465:555],raw[:,465:555])
        np.testing.assert_array_equal(clean[:1050],raw[:1050])
        np.testing.assert_array_equal(clean[1100:],raw[1100:])
        def difference(img):
            return abs(int(img[1084,346,0]) - int(img[1084,350,0]))
        self.assertLess(difference(clean), difference(raw)/2)
        self.assertGreater(int(clean[1084,346,0]),124)
        # Actual matching print on the photo or initial pose must survive.
        self.assertFalse(fabric._Hem(raw,target,ref,photo).active)
        self.assertFalse(fabric._Hem(ref,photo,raw,target).active)
        self.assertIs(hem.correct(ref,photo,ref),ref)
        self.assertIs(hem.correct(raw, surface(np.full_like(raw,220)), raw),raw)


class ExportTest(unittest.TestCase):
    def test_optional_port_and_wrong_mode(self):
        values = iter([b'unchanged'])
        self.assertIs(compact.fabric_stream(values, None, 1, 1, None), values)
        for mode, version in [('fl2va', VERSION), ('video', VERSION), ('single', 'unknown')]:
            with patch.dict(os.environ, VANTA_WORKFLOW_GUIDE=json.dumps(dict(mode=mode))):
                self.assertRaises(ValueError, compact.fabric_stream, values, Path('guide.mp4'), 1, 1, version)

    def test_single_and_dual_rife_execute_the_same_filter_with_or_without_sound(self):
        # Replace only the RIFE model, video writer, and mask operator.
        # Drive both real export entry points, including script-mode imports.
        with tempfile.TemporaryDirectory() as directory, patch.object(sys, 'path', sys.path.copy()):
            root = Path(directory)
            folders = SimpleNamespace(get_input_directory=lambda:directory, get_output_directory=lambda:directory)
            rife = Mock()
            mocks = {
                'folder_paths':folders, 'comfy':Mock(), 'comfy.utils':Mock(),
                'nodes':SimpleNamespace(NODE_CLASS_MAPPINGS={'RIFEInterpolation':rife}),
                'torch':SimpleNamespace(cuda=SimpleNamespace(device_count=lambda:1)),
                'rife':Mock(), 'rife.rife_comfyui_wrapper':Mock(), 'fabric_lock':fabric,
            }
            for audio in (False, True):
                cfg = dict(frames=2, output_frames=5, model_name='flownet.pkl',
                           batch_size=1, crf=12, audio=audio, fabric_lock=VERSION)
                guide = root/'guide.mp4'
                source = [str(root/'block'), 2, 384, 288]
                outputs = []

                def write(output, stream, width, height, count, duration, sound, crf):
                    self.assertEqual((width, height, count, sound), (288,384,5,guide if audio else None))
                    outputs.append(list(stream))

                def correct(stream, photo, width, height):
                    self.assertEqual((photo, width, height), (root/'photo.png', 288,384))
                    return (v+100 for v in stream)

                with patch.dict(sys.modules, mocks), patch.dict(os.environ,
                        VANTA_WORKFLOW_GUIDE='{"mode":"single"}', VANTA_RIFE_CONFIG=json.dumps(cfg)), \
                        patch.object(fabric, 'frames', side_effect=correct) as transform, \
                        patch.object(compact, 'encode_mp4', write), patch.object(compact, 'pixels', return_value=range(5)):
                    compact.VantaRifeEncode().encode(segments=[source], **cfg)
                    dual = runpy.run_path(compact.__file__)['run_rife']
                    with patch.dict(dual.__globals__, pixels=lambda *args:range(5), encode_mp4=write), \
                            patch.object(sys, 'stdin', io.StringIO(json.dumps(source))):
                        dual(root/'output', root/'progress', guide, root)
                    self.assertEqual(transform.call_count, 2)
                    self.assertEqual(outputs, [list(range(100,105))]*2)

    def test_real_export_iterator_checks_each_rife_frame_including_last_and_releases_resources(self):
        photo, raw, a, b = swatches()
        hidden = np.full_like(raw, 230)
        model = Mock(labels=['background', 'hair', 'body-skin', 'face-skin', 'clothes', 'others'])
        def parts(rgb):
            m = segment(rgb)
            zero = np.zeros_like(m)
            return SimpleNamespace(confidence_masks=[
                SimpleNamespace(numpy_view=lambda v=v: v) for v in [1-m,zero,zero,zero,m,zero]])
        model.segment.side_effect = parts
        mp = SimpleNamespace(ImageFormat=SimpleNamespace(SRGB=0), Image=lambda **kw: kw['data'])
        vision = Mock()
        vision.ImageSegmenter.create_from_model_path.return_value = nullcontext(model)
        row = [raw, hidden, raw, raw, raw]
        with tempfile.TemporaryDirectory() as folder, patch.dict(sys.modules, {
                'mediapipe':mp,'mediapipe.tasks.python':SimpleNamespace(vision=vision)}), \
                patch.dict(os.environ, VANTA_WORKFLOW_GUIDE='{"mode":"single"}'), \
                patch.object(sys, 'path', sys.path.copy()), redirect_stdout(io.StringIO()) as log:
            Image.fromarray(photo).save(Path(folder)/'photo.png')
            threads = cv.getNumThreads()
            result = list(compact.fabric_stream((frame.tobytes() for frame in row),
                                               Path(folder)/'guide.mp4', 288, 384, VERSION))
            self.assertEqual(threads, cv.getNumThreads())
            self.assertEqual(len(result), len(row))
            self.assertEqual(model.segment.call_count, len(row)+1)
            self.assertEqual(result[1], hidden.tobytes())
            for i in (0,2,3,4):
                out = np.frombuffer(result[i], np.uint8).reshape(raw.shape)
                self.assertLess(error(out, photo, a|b), .30*error(raw, photo, a|b))
            self.assertIn('VANTA_FABRIC_FRAMES 5 4', log.getvalue())


if __name__ == '__main__':
    unittest.main()
