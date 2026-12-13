"""Run on CPU with the worker packages, no model weights or generation."""
import os
import subprocess
import sys
import tempfile
from pathlib import Path
from unittest.mock import patch

import torch

root = Path(__file__).resolve().parent
sys.path.insert(0, str(root.parent))
sys.argv = [sys.argv[0], '--cpu', '--offline']
import comfy.options
comfy.options.enable_args_parsing()
import comfy.cli_args
import folder_paths
from comfy_api.latest._input_impl.video_types import VideoFromFile
from h3_relay.toolkit import H3RelayWindowPlan, H3RelayWindowInputs, H3RelayFinishWindows
from compact_nodes import VantaAppendRelay, VantaPhotoRelaySource, VantaStoreSegment


def check(directory):
    # Synthetic timing/colour bars exercise FFmpeg and the real Comfy VideoInput.
    path = str(Path(directory) / 'test.mkv')
    subprocess.run(['ffmpeg','-v','error','-f','lavfi','-i','testsrc2=size=160x90:rate=24',
                    '-f','lavfi','-i','sine=frequency=440:sample_rate=48000','-t','0.25',
                    '-c:v','ffv1','-threads','1','-c:a','pcm_s16le',path],check=True)
    ref = torch.arange(98*134*3,dtype=torch.float32).reshape(1,134,98,3)/40000
    prep = VantaPhotoRelaySource()
    data,audio,photo,w,h,count = prep.prepare(VideoFromFile(path),ref,98,134,6,True)
    assert data.shape==(6,160,128,3) and (w,h,count)==(128,160,6)
    assert torch.equal(photo[:,13:147,15:113],ref)
    assert audio['waveform'].shape==(1,2,12000) and audio['waveform'].abs().max()>0
    assert data.max()>0 and data[0,15:20].max()==0
    _,silence,*_=prep.prepare(VideoFromFile(path),ref,98,134,6,False)
    assert silence['waveform'].abs().max()==0
    for n in (6,124,125,168,206,360,504):
        entries,*_=H3RelayWindowPlan().plan(n,'124','18',904239)
        source=torch.arange(n).float().view(n,1,1,1).expand(n,32,32,3)
        state=None
        for entry in entries:
            window=H3RelayWindowInputs().select(source,entry,previous=state)
            state,=VantaAppendRelay().append(window[0],window[-1],state)
        frames,_,fps,_=H3RelayFinishWindows().finish(state,'none')['result']
        assert fps==24 and torch.equal(frames,source)
        with patch.dict(os.environ,{'VANTA_PHOTO_CROP':'32x32'}):
            parts,_=VantaStoreSegment().store(frames,0)
        assert len(parts)==1 and parts[0][1:]==(n,32,32)
        assert parts[0][0]==frames.untyped_storage().filename
        Path(parts[0][0]).unlink()
    print('Photo size, raw pixels, audio and exact Relay joins verified on CPU')


with tempfile.TemporaryDirectory() as tmp, patch.object(folder_paths,'get_temp_directory',return_value=tmp):
    torch.set_num_threads(2)
    with torch.inference_mode():
        check(tmp)
