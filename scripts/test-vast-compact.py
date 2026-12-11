"""Check segment seams, final-frame coverage and the actual streaming MP4 writer without a GPU."""
import json
from pathlib import Path
import subprocess
import sys
import tempfile
import unittest

import numpy as np

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
from vast.compact_nodes import frame_blocks, encode_mp4


class StreamingTest(unittest.TestCase):
    def test_global_timebase(self):
        with tempfile.TemporaryDirectory() as temp:
            for count in (1,6,8,9,98,125,167,480,504,1440):
                cut = min(119, max(1,count//2))
                parts = []
                for start in range(0,count,cut):
                    values = np.arange(start,min(count,start+cut),dtype=np.float32)
                    file = Path(temp) / str(start)
                    np.repeat(values,3).tofile(file)
                    parts.append((file,len(values),1,1))
                positions = []
                for block,take in frame_blocks(parts,count):
                    self.assertLessEqual(len(block),9)
                    local = block[:,0,0,0]
                    for i in range(take):
                        positions.append(np.interp(i*2/5, np.arange(len(local)), local))
                np.testing.assert_allclose(positions,np.minimum(count-1,np.arange(count*5//2)*2/5))

    def test_encode_with_and_without_audio(self):
        with tempfile.TemporaryDirectory() as temp:
            output=Path(temp)/'final.mp4'
            audio=Path(temp)/'guide.wav'
            subprocess.run(['ffmpeg','-loglevel','error','-f','lavfi','-i','sine=frequency=250:duration=1','-y',str(audio)],check=True)
            for source in (None,audio):
                frames=(bytes([i])*32*32*3 for i in range(15))
                encode_mp4(output,frames,32,32,15,.25,source,12)
                probe=subprocess.check_output(['ffprobe','-v','error','-show_streams','-of','json',str(output)])
                v,*others=json.loads(probe)['streams']
                self.assertEqual((v['codec_name'],v['avg_frame_rate'],v['nb_frames']),('h264','60/1','15'))
                self.assertEqual(bool(others),bool(source))


if __name__=='__main__':
    unittest.main()
