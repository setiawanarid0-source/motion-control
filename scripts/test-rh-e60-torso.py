"""Regression checks with synthetic arrays, without a provider or model download."""

from pathlib import Path
import runpy
import tempfile
import unittest

import numpy as np

trial = runpy.run_path(str(Path(__file__).with_name("rh-e60-torso.py")))


def subject():
    p = np.zeros((33, 3), np.float32)
    p[:, 2] = 1
    p[7:9, :2] = [[125, 60], [75, 60]]
    p[11:13, :2] = [[150, 100], [50, 100]]
    p[23:25, :2] = [[145, 260], [55, 260]]
    return p


class TrialTest(unittest.TestCase):
    def test_interpolate_only_bounded_points(self):
        for count in (6, 124, 125, 360, 504, 3592):
            pos = np.tile(subject(), (count, 1, 1))
            pos[:, :, 0] += np.arange(count)[:, None] * 0.03
            expected = pos.copy()
            gap = count // 2
            if count > 6:
                pos[gap : gap + 2] = np.nan
            repaired, filled = trial["repair_track"](pos)
            self.assertEqual(filled, 0 if count == 6 else 2)
            self.assertEqual(repaired.shape, pos.shape)
            np.testing.assert_allclose(repaired[2:-2], expected[2:-2], atol=0.0001)

    def test_fail_closed(self):
        for missing in ((0,), (99,), (25, 26, 27), (3, 5, 7, 9, 11)):
            pos = np.tile(subject(), (100, 1, 1))
            pos[list(missing)] = np.nan
            with self.assertRaisesRegex(ValueError, "uncertain_track"):
                trial["repair_track"](pos)
        pos = np.tile(subject(), (100, 1, 1))
        pos[18:, :, 0] += 120
        with self.assertRaisesRegex(ValueError, "motion_cut"):
            trial["repair_track"](pos)
        with tempfile.TemporaryDirectory() as tmp:
            key = next(iter(trial["MODELS"]))
            (Path(tmp) / key).write_bytes(b"invalid")
            with self.assertRaisesRegex(ValueError, "detector_checksum"):
                trial["model"](tmp, key)

    def test_robust_and_limited(self):
        values = [[2, 2, 3]] * 8 + [[22, 99, 0.01]]
        np.testing.assert_allclose(trial["calibrate"](np.array([2, 2, 3]), values), 0)
        np.testing.assert_allclose(
            trial["calibrate"](np.array([3, 1, 3]), values), [0.09, -0.09, 0]
        )
        with self.assertRaisesRegex(ValueError, "insufficient_calibration"):
            trial["calibrate"](np.ones(3), [[2, 1, 1]])

    def test_visible_body_ignores_skin_patch_size(self):
        p = subject()
        labels = np.zeros((400, 200), np.uint8)
        labels[100:395, 45:155] = 4  # Fully clothed, trousers below the hip.
        labels[120:235, 145:196] = 2
        labels[222:224, :2] = 5  # Isolated segmentation noise.
        left, top, right, bottom = trial["photo_bounds"](labels, p)
        self.assertTrue(0 < left < 0.225 and top < 0.25 and right == 1 and bottom == 1)
        hidden = trial["signature"](p, (230, 200))
        self.assertTrue(np.isnan(hidden[1:]).all())
        np.testing.assert_allclose(trial["calibrate"](hidden, [[2, 2, 3]] * 9), 0)
        with self.assertRaisesRegex(ValueError, "insufficient_visible_body"):
            trial["photo_bounds"](np.zeros_like(labels), p)

    def test_measure_the_encoded_guide(self):
        check = trial["check_measurements"]
        self.assertEqual(check([(2.3, 2.22)] * 8, 2.1, -0.09, 6), 8)
        self.assertEqual(check([(1.9, 1.98)] * 8, 2.1, 0.08, 6), 8)
        self.assertEqual(check([(2.1, 2.1)] * 8, 2.1, 0, 6), 8)
        for bad in [2.30, 2.29, 2.31, 1.89]:
            with self.assertRaisesRegex(ValueError, "shoulders_not_improved"):
                check([(2.3, bad)] * 8, 2.1, -0.09, 6)
        with self.assertRaisesRegex(ValueError, "insufficient_verification"):
            check([(2.3, 2.2)] * 4, 2.1, -0.09, 6)

    def test_shoulder_outline_moves_on_clothed_subject(self):
        for tilt in [-12, 0, 12]:
            p = subject()
            p[11:13, 1] += [tilt, -tilt]
            lab = np.zeros((340, 240), np.uint8)
            lab[70:290, 50:151] = 4
            lab[20:90, 80:120] = 3
            frame = np.repeat(lab[:, :, None], 3, axis=2) * 50
            for width, sign in [(-0.09, -1), (0.09, 1)]:
                out, mask, seen = trial["align"](frame, lab, p, None, [width, 0.01, 0])
                self.assertFalse(seen)
                self.assertFalse(mask.any())
                edges = np.where(out[100, :, 0] > 100)[0]
                self.assertGreater(sign * (edges[-1] - 150), 1)
                self.assertGreater(sign * (50 - edges[0]), 1)
                np.testing.assert_array_equal(frame[:, 190:], out[:, 190:])
                np.testing.assert_array_equal(frame[lab == 3], out[lab == 3])

    def test_crop_and_moving_hand(self):
        labels = np.zeros((360, 200), np.uint8)
        labels[25:100, 60:140] = 3
        labels[100:310, 50:150] = 4
        labels[175:269, 60:140] = 2
        labels[125:257, 55:62] = 1
        frame = np.random.default_rng(55).integers(0, 256, size=(*labels.shape, 3), dtype=np.uint8)
        tone = np.array([95.0, 115.0, 148.0], np.float32)
        frame[labels == 2] = tone
        p = subject()
        original = frame.copy()
        _, mask, seen = trial["align"](frame, labels, p, tone, [0.0, 0.0, 0.0])
        self.assertTrue(seen)
        self.assertEqual(mask.max(), 0)
        patch = np.s_[225:243, 68:84]
        frame[patch] = [52, 70, 68]
        out, mask, seen = trial["align"](frame, labels, p, tone, [0.09, -0.09, 0.07])
        self.assertTrue(seen)
        self.assertGreater(mask[patch].mean(), 0.8)
        self.assertGreater(out[patch][:, :, 2].mean(), 90)
        # Colour cannot touch hair or background. At an expanding silhouette
        # the sampling field may now cross the old edge, including loose hair.
        self.assertFalse(mask[np.isin(labels, [0, 1, 3])].any())
        protected = (labels == 3) | (np.indices(labels.shape)[0] < 60)
        np.testing.assert_array_equal(original[protected], out[protected])
        # The old edge must stay fixed when only skin suppression is active.
        plain, _, _ = trial["align"](frame, labels, p, tone, [0.0, 0.0, 0.0])
        keep = np.isin(labels, [0, 1, 3])
        np.testing.assert_array_equal(original[keep], plain[keep])
        p[13, :2] = [130, 235]
        p[[15, 17, 19, 21], :2] = [70, 235]
        out, mask, seen = trial["align"](frame, labels, p, tone, [0.09, -0.09, 0.07])
        self.assertTrue(seen)
        self.assertEqual(mask[patch].max(), 0)
        np.testing.assert_array_equal(frame[patch], out[patch])


if __name__ == "__main__":
    unittest.main()
