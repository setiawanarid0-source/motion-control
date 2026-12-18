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
                self.assertNotIn('outfitFrames',result)
                self.assertEqual(result['audio'],audio)
            with self.assertRaisesRegex(ValueError,'video_person'):
                scene.build(photo,source,tmp/'lost.mp4',94,122,24,False,'lost',masks)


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
