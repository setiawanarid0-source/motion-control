"""Offline checks for the OpenJutsu CPU policy. Only interpolation is simulated."""
import importlib
import os
from pathlib import Path
import shutil
import subprocess
import sys
import tempfile
import unittest
from unittest.mock import patch

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
if importlib.util.find_spec('numpy'):
    from vast.openjutsu import media
else:
    media = None


@unittest.skipIf(media is None, 'full media test requires numpy')
class Threads(unittest.TestCase):
    def test_fallback_and_bounds(self):
        with patch.dict(os.environ):
            os.environ.pop('VANTA_FFMPEG_THREADS', None)
            self.assertEqual(media._thread_budget(), 4)
            for value, expected in [('bad', 4), ('-2', 1), ('0', 1), ('7', 7), ('32', 16)]:
                os.environ['VANTA_FFMPEG_THREADS'] = value
                self.assertEqual(media._thread_budget(), expected)

    @unittest.skipUnless(shutil.which('ffmpeg') and shutil.which('ffprobe'), 'requires FFmpeg')
    def test_encoding_and_input_limits_with_audio(self):
        self.addCleanup(importlib.reload, media)
        with tempfile.TemporaryDirectory() as tmp:
            guide = Path(tmp) / 'guide.mp4'
            subprocess.run(['ffmpeg', '-nostdin', '-v', 'error', '-f', 'lavfi', '-i',
                            'testsrc2=size=96x64:rate=24', '-f', 'lavfi', '-i', 'sine=frequency=440',
                            '-t', '0.5', '-threads', '1', str(guide)], check=True)
            for count in (1, 8, 16):
                with self.subTest(threads=count), patch.dict(os.environ, VANTA_FFMPEG_THREADS=str(count)):
                    importlib.reload(media)
                    with patch.object(subprocess, 'Popen', wraps=subprocess.Popen) as run:
                        src = media.Source(guide, tmp)
                        try:
                            self.assertEqual(src.pcm().shape, (1, 2, src.samples))
                            final = media.export(src, guide, Path(tmp) / 'out.mp4', lambda a, b, t: a)
                        finally:
                            src.close()
                    self.assertEqual((final.rate, final.count, final.audio), (60, 30, True))
                    commands = [c.args[0] for c in run.call_args_list]
                    writer, = [c for c in commands if 'libx264' in c]
                    self.assertEqual(writer[writer.index('-threads:v') + 1], str(count))
                    self.assertEqual(writer[writer.index('-crf') + 1], '16')
                    self.assertEqual(writer[writer.index('-pix_fmt') + 1], 'yuv420p')
                    for command in commands:
                        self.assertIn('-threads', command)
                        if command[0] == 'ffmpeg':
                            self.assertIn('-filter_threads', command)
                        for i, option in enumerate(command):
                            if option in ('-threads', '-threads:v', '-filter_threads'):
                                self.assertIn(int(command[i + 1]), range(1, count + 1))


if __name__ == '__main__':
    unittest.main()
