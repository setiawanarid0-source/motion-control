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
                    return result if i is None else (result, np.zeros_like(result))
                return mask
            for audio in [False,True]:
                result=scene.build(photo,source,tmp/f'{audio}.mp4',94,122,24,audio,None,masks)
                self.assertEqual((result['width'],result['height'],result['tracked']),(96,128,24))
                self.assertEqual(result['audio'],audio)
                self.assertEqual(result['outfitFrames'],0)
            with self.assertRaisesRegex(ValueError,'video_person'):
                scene.build(photo,source,tmp/'lost.mp4',94,122,24,False,'lost',masks)


class OutfitTest(unittest.TestCase):
    def test_all_garments_and_small_accessories_on_a_moving_subject(self):
        # Different cloth colours and prints on the torso, sleeves, waist,
        # legs and footwear. An accessory is a separate, disconnected island.
        h, w = 320, 240
        y, x = np.indices((h,w))
        for shift in (0,24,-20):
            dx = x - shift
            top = (dx>=77)&(dx<163)&(y>=86)&(y<160)
            sleeve = (dx>=43)&(dx<77)&(y>=86)&(y<113)
            skirt = (dx>=70)&(dx<170)&(y>=173)&(y<257)
            shoe = (dx>=67)&(dx<111)&(y>=291)&(y<309)
            accessory = (dx>=182)&(dx<194)&(y>=140)&(y<151)
            clothes = (top|sleeve|skirt|shoe).astype(np.float32)
            blank = np.zeros_like(clothes)
            skin = ((y>=112)&(y<134)&(dx>=94)&(dx<142)).astype(np.float32)
            face = ((y<87)&(dx>=90)&(dx<140)).astype(np.float32)
            mask = scene.outfit_mask(clothes,accessory.astype(np.float32),skin,face,blank)
            rgb = np.full((h,w,3), (206,162,118), np.uint8)
            pattern = ((x+y)//2)%2 == 1
            for zone, color in zip([top,sleeve,skirt,shoe,accessory],
                                   [(255,208,50),(38,10,211),(218,39,132),(20,47,96),(4,214,192)]):
                rgb[zone] = (16,4,3)
                rgb[zone&pattern] = color
            original = rgb.copy()
            out = scene.motion_outfit(rgb,1.-blank,mask)
            np.testing.assert_array_equal(rgb,original)
            keep = (face+skin>0)|(mask==0)
            np.testing.assert_array_equal(out[keep],rgb[keep])
            for zone in [top,sleeve,skirt,shoe,accessory]:
                core = zone & ~keep
                self.assertGreater(np.count_nonzero(core),80)
                self.assertLess(np.ptp(out[core],axis=1).mean(),1)
                self.assertLess(out[core].astype(float).std(),rgb[core].astype(float).std())
            # A previously obscured garment uses the new frame immediately.
            exposed = scene.outfit_mask(clothes,blank,blank,face,blank)
            self.assertTrue(np.all(exposed[skin>0]>.95))

    def test_motion_filter_never_fills_background_or_forces_a_missing_outfit(self):
        rng = np.random.default_rng(52)
        frame = rng.integers(0,255,(480,320,3),np.uint8)
        empty = np.zeros((240,160),np.float32)
        person = empty.copy()
        person[20:220,35:120] = 1.
        weak = scene.outfit_mask(empty+.12,empty+.13,empty,empty,empty)
        self.assertIs(scene.motion_outfit(frame,person,weak),frame)
        self.assertIs(scene.motion_outfit(frame,empty,person),frame)
        front = scene.motion_outfit(frame,person,1.-empty)
        np.testing.assert_array_equal(front[:35],frame[:35])
        np.testing.assert_array_equal(front[:,250:],frame[:,250:])
        self.assertEqual(front.shape,frame.shape)
        self.assertEqual(front.dtype,frame.dtype)

    def test_pose_guards_face_and_hand_even_when_accessory_detector_overlaps(self):
        from types import SimpleNamespace
        points = [SimpleNamespace(x=.5,y=.25,visibility=1.) for _ in range(33)]
        points[11].x,points[12].x = .85,.15
        points[15].y = .66
        zero = np.zeros((240,160),np.float32)
        skin = zero.copy()
        skin[140:175,64:96] = .88
        cloth = np.ones_like(zero)
        mask = scene.outfit_mask(cloth,cloth,skin,zero,zero,points)
        self.assertEqual(mask[60,80],0.)
        self.assertEqual(mask[158,80],0.)
        self.assertEqual(mask[205,80],1.)


if __name__ == '__main__':
    if len(sys.argv) == 2:
        root = Path(sys.argv.pop())
        with ExitStack() as stack:
            find = scene.person_models(stack,root)
            blank = np.full((180,120,3),128,np.uint8)
            for i in (None,0):
                result = find(blank,i)
                mask = result if i is None else result[0]
                assert mask.shape == blank.shape[:2] and np.isfinite(mask).all()
    unittest.main()
