"""Offline guide checks. No customer data, model generation or rental calls."""
from contextlib import ExitStack
from pathlib import Path
import subprocess
import sys
import tempfile
import unittest

import cv2 as cv
import numpy as np

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / 'vast'))
import single_scene as scene
from e_visual import StrapColor, strap_frames


class SceneTest(unittest.TestCase):
    def test_foreground_moves_without_carrying_the_source_room(self):
        photo = np.full((128,96,3), 164, np.uint8)
        person = np.zeros(photo.shape[:2], np.float32)
        person[34:,30:66] = 1
        photo[person > 0] = (210,40,20)
        plate = scene.clean_plate(photo,person,96,128)
        # The first pose must not be visible behind later poses.
        self.assertTrue(np.all(plate == 164))
        for i in range(175):
            x = i % 76
            mask = np.zeros_like(person)
            mask[60:,x:x+20] = 1
            raw = np.full_like(photo, 240 if 76 <= i < 142 else 10)
            raw[mask > 0] = (88,154,60)
            out = scene.composite(plate,raw,mask,np.eye(3))
            self.assertTrue(np.all(out[:50] == 164))
            np.testing.assert_array_equal(out[70,x+10],raw[70,x+10])

    def test_camera_uses_background_motion_and_handles_no_features(self):
        rng = np.random.default_rng(81)
        frame = rng.integers(0,256,(256,384,3),np.uint8)
        p = np.zeros((256,384),np.float32)
        p[64:218,135:236] = 1
        camera = scene.Camera()
        self.assertTrue(np.array_equal(camera.update(frame,p),np.eye(3)))
        moved = frame.copy()
        moved[p > 0] = 0
        self.assertTrue(np.array_equal(camera.update(moved,p),np.eye(3)))
        transform = np.float32([[1,0,5],[0,1,-3]])
        moved = cv.warpAffine(frame,transform,(384,256))
        tracked = camera.update(moved,p)
        np.testing.assert_allclose(tracked[:2],transform,atol=.2)
        np.testing.assert_allclose(camera.update(np.zeros_like(frame),p),tracked,atol=.2)
        blank = np.zeros_like(p)
        out = scene.composite(frame,moved,blank,tracked)
        self.assertLess(np.abs(out[20:-20,20:-20].astype(float)-moved[20:-20,20:-20]).mean(),3)

    def test_fail_closed_for_uncertain_photo(self):
        for value in (0., 1.):
            with self.assertRaisesRegex(ValueError,'photo_'):
                scene.clean_plate(np.zeros((64,64,3),np.uint8),np.full((64,64),value),64,64)

    def test_timing_audio_and_empty_track(self):
        with tempfile.TemporaryDirectory() as d:
            tmp = Path(d)
            photo, source = tmp/'photo.png', tmp/'source.mp4'
            cv.imwrite(str(photo),np.full((140,76,3),180,np.uint8))
            subprocess.run(['ffmpeg','-v','error','-f','lavfi','-i','testsrc2=size=94x122:rate=30:duration=1',
                            '-f','lavfi','-i','sine=frequency=500:duration=0.2',
                            '-threads','1','-c:v','libx264','-c:a','aac',source],check=True)
            def masks(stack,root):
                def mask(rgb,i=None):
                    result = np.zeros(rgb.shape[:2],np.float32)
                    if i is None or root != 'lost':
                        result[32:,15:50] = 1
                    return result
                return mask
            for audio in [False,True]:
                result=scene.build(photo,source,tmp/f'{audio}.mp4',94,122,24,audio,None,masks)
                self.assertEqual((result['width'],result['height'],result['tracked']),(96,128,24))
                self.assertEqual(result['audio'],audio)
            with self.assertRaisesRegex(ValueError,'video_person'):
                scene.build(photo,source,tmp/'lost.mp4',94,122,24,False,'lost',masks)


class StrapTest(unittest.TestCase):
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
        tracker = StrapColor(ref,ref.copy())
        self.assertIsNotNone(tracker.bands)
        self.assertIs(tracker.correct(ref),ref)
        for shift in (-35,-22,0,40):
            shot = self.shot(True,shift,hide=True)
            before = shot.copy()
            out = tracker.correct(shot)
            np.testing.assert_array_equal(shot,before)
            self.assertLess(out[762,300+shift].max(),32)
            self.assertLess(out[680,780+shift].max(),32)
            np.testing.assert_array_equal(out[:697,:500],shot[:697,:500])
            allowed = np.zeros(shot.shape[:2],bool)
            for x in (300+shift,780+shift):
                allowed[552:851,x-10:x+10] = True
            self.assertFalse(np.any(cv.absdiff(out,shot)[~allowed]))
        hidden = self.shot(True)
        hidden[510:850] = (180,140,115)
        self.assertIs(tracker.correct(hidden),hidden)
        self.assertIs(tracker.correct(ref),ref)

    def test_no_invention_or_inherited_tracker(self):
        ref = self.shot()
        faded = self.shot(True)
        for photo,first in [(faded,ref),(ref,faded),(self.shot(shift=100),ref),
                            (np.zeros_like(ref),ref)]:
            self.assertIs(StrapColor(photo,first).correct(faded),faded)
        blank = faded.copy()
        blank[560:850] = (155,135,110)
        self.assertIs(StrapColor(ref,ref).correct(blank),blank)
        with tempfile.TemporaryDirectory() as d:
            path = Path(d)/'photo.png'
            cv.imwrite(str(path),cv.cvtColor(ref,cv.COLOR_RGB2BGR))
            frames = (ref.tobytes(),faded.tobytes(),blank.tobytes(),ref.tobytes())
            stream = list(strap_frames(iter(frames),path,1080,1440))
            self.assertEqual(len(frames),len(stream))
            self.assertIs(stream[0],frames[0])
            self.assertNotEqual(stream[1],frames[1])
            self.assertEqual(stream[2:],list(frames[2:]))
            self.assertEqual(list(strap_frames([frames[1],frames[0]],path,1080,1440)),[frames[1],frames[0]])

    def test_real_rgb_writer_without_audio_or_inference(self):
        import os
        from unittest.mock import patch
        from compact_nodes import encode_mp4

        with tempfile.TemporaryDirectory() as d:
            path, output = Path(d)/'photo.png', Path(d)/'clip.mp4'
            ref = self.shot()
            cv.imwrite(str(path),cv.cvtColor(ref,cv.COLOR_RGB2BGR))
            moved = self.shot(True,12)
            frames = (ref.tobytes(),moved.tobytes(),moved.tobytes())
            env = {'VANTA_E_STRAP_REFERENCE':str(path), 'VANTA_FFMPEG_THREADS':'2'}
            with patch.dict(os.environ,env):
                encode_mp4(output,iter(frames),1080,1440,3,3/60,None,12)
            video = cv.VideoCapture(str(output))
            try:
                self.assertEqual(int(video.get(cv.CAP_PROP_FRAME_COUNT)),3)
                self.assertEqual(video.get(cv.CAP_PROP_FPS),60)
                for index in range(3):
                    ok, frame = video.read()
                    self.assertTrue(ok)
                    self.assertLess(frame[726,312 if index else 300].max(),44)
                    self.assertGreater(frame[726,300 if index else 312].min(),95)
            finally:
                video.release()

if __name__ == '__main__':
    if len(sys.argv) == 2:
        root = Path(sys.argv.pop())
        with ExitStack() as stack:
            find = scene.person_models(stack,root)
            blank = np.full((180,120,3),128,np.uint8)
            for i in (None,0):
                mask = find(blank,i)
                assert mask.shape == blank.shape[:2] and np.isfinite(mask).all()
    unittest.main()
