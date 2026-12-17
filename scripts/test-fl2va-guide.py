"""CPU smoke test with synthetic media, no network, private files or GPU."""
from pathlib import Path
import subprocess
import sys
import tempfile
from unittest.mock import patch

import numpy as np

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / 'vast'))
import fl2va_guide as guide


def check(tmp, models):
    src = tmp / 'test.mp4'
    subprocess.run(['ffmpeg', '-v', 'error', '-f', 'lavfi', '-i', 'color=red:size=160x96:rate=30',
                    '-f', 'lavfi', '-i', 'sine=frequency=700:sample_rate=44100', '-t', '1',
                    '-threads', '1', '-c:v', 'libx264', '-c:a', 'aac', str(src)], check=True)
    # Validate the real models and ensure a missed track cannot expose the input.
    try:
        guide.build(src, tmp / 'missing.mp4', 160, 96, 24, True, models)
    except ValueError as error:
        assert str(error) == 'no_track'
        assert not (tmp / 'missing.mp4').exists()
    else:
        raise AssertionError('An empty field supplied a motion clip')
    poses = []
    for i in range(24):
        p = np.tile([60+i, 45, 0, 1], (33, 1)).astype(np.float32)
        p[7:9,1] = 20
        p[11:13,0] += [18,-18]
        p[23:25,1] = 84
        p[23:25,0] += [10,-10]
        poses.append(p)
    poses[3] = None
    assert guide.fill_gaps(poses)[3][0,0] == 63
    with patch.object(guide, 'track', return_value=(poses,[None]*24,[[]]*24,[np.eye(3)]*24)):
        for audio in (False, True):
            path = tmp / f'{audio}.mp4'
            assert guide.build(src, path, 160, 96, 24, audio, models)['body'] == 23
            data = subprocess.check_output(['ffmpeg','-v','error','-i',path,'-an','-pix_fmt','rgb24',
                                            '-f','rawvideo','pipe:1'])
            frames = np.frombuffer(data,np.uint8).reshape(24,96,160,3)
            assert np.max(np.ptp(frames,axis=-1)) < 4
            assert np.mean(np.abs(frames[0].astype(float)-frames[-1])) > 3
            if audio:
                pcm = subprocess.check_output(['ffmpeg','-v','error','-i',path,'-vn','-ac','2',
                                               '-ar','48000','-f','s16le','pipe:1'])
                assert len(pcm) == 48000*4 and any(pcm)
    print('PASS FL2VA CPU tracking, no raw fallback, motion, frame count, silent and 44.1 kHz audio')


if __name__ == '__main__':
    with tempfile.TemporaryDirectory() as folder:
        check(Path(folder), Path(sys.argv[1]))
