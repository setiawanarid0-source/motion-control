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
from compact_nodes import VantaAppendRelay, VantaPhotoRelaySource, VantaStoreSegment, VantaEDriver, VantaEWindow


def check(directory):
    # Synthetic timing/colour bars exercise FFmpeg and the real Comfy VideoInput.
    path = str(Path(directory) / 'test.mkv')
    subprocess.run(['ffmpeg','-v','error','-f','lavfi','-i','testsrc2=size=160x90:rate=24',
                    '-f','lavfi','-i','sine=frequency=440:sample_rate=48000','-t','0.25',
                    '-c:v','ffv1','-threads','1','-c:a','pcm_s16le',path],check=True)
    ref = torch.arange(98*134*3,dtype=torch.float32).reshape(1,134,98,3)/40000
    driver, = VantaEDriver().decode(VideoFromFile(path),160,90,6,True)
    frames,track,guide = VantaEWindow().window(driver,0,6,0)
    assert tuple(frames.shape)==(6,90,160,3)
    assert torch.equal(frames.mul(255).round().byte(),driver[0])
    assert torch.equal(track['waveform'],guide['waveform']) and track['waveform'].shape[-1]==12000
    assert track['waveform'].abs().max()>0
    # Shortest continuation. Drop five history frames only from the guide.
    src = torch.arange(125,dtype=torch.uint8).view(-1,1,1,1)
    pcm = torch.arange(250000,dtype=torch.float32).view(1,1,-1)
    seg,sound,new = VantaEWindow().window((src,{'waveform':pcm}),119,6,5)
    assert torch.equal(seg.mul(255).round().byte(),src[119:])
    assert torch.equal(sound['waveform'],pcm[...,119*2000:])
    assert torch.equal(new['waveform'],pcm[...,124*2000:])
    print('Direct RGB and source audio, including five-frame context, verified')
    prep = VantaPhotoRelaySource()
    data,audio,photo,w,h,count = prep.prepare(VideoFromFile(path),ref,98,134,6,True)
    assert data.shape==(6,160,128,3) and (w,h,count)==(128,160,6)
    assert torch.equal(photo[:,13:147,15:113],ref)
    assert audio['waveform'].shape==(1,2,12000) and audio['waveform'].abs().max()>0
    assert data.max()>0 and data[0,15:20].max()==0
    _,silence,*_=prep.prepare(VideoFromFile(path),ref,98,134,6,False)
    assert silence['waveform'].abs().max()==0
    # A small reference is never spatially enlarged into a full-HD frame.
    analysis,track,original,w,h,_ = prep.prepare(VideoFromFile(path),ref,1080,1476,6,True,True,98,134)
    assert torch.equal(original,photo) and (w,h)==(1088,1504)
    assert max(analysis.shape[1:3]) <= 1024 and torch.equal(track['waveform'],audio['waveform'])
    for n in (6,124,125,168,206,360,504,720,1440):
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



def check_motion():
    """Exercise the actual pose rasterizer, camera estimator and sliding H3 grid."""
    import importlib.util
    import numpy as np
    from comfy_extras.nodes_minimax_h3 import _empty_av_latent
    from h3_relay.vendor.context_loop.sliding_context import _target_latent
    # Load as the worker package, even when the test runs from the source repo.
    folder = Path(__import__('compact_nodes').__file__).resolve().parent
    spec = importlib.util.spec_from_file_location('vanta_compact',folder/'compact_nodes.py',
                                                  submodule_search_locations=[str(folder)])
    module = importlib.util.module_from_spec(spec)
    sys.modules[spec.name] = module
    spec.loader.exec_module(module)
    from vanta_compact.motion_nodes import (camera_track, retarget, landmarks, _pupil_offset,
                                            VantaMotionMap, VantaMotionPrompt)
    assert module.NODE_CLASS_MAPPINGS['VantaMotionMap'] is VantaMotionMap

    def frame(width, gape):
        body = np.zeros((18,3))
        body[[0,1,2,5,14,15]] = [[96,48,1],[96,86,1],[96-width/2,86,1],[96+width/2,86,1],
                                   [78,37,1],[114,37,1]]
        face = np.zeros((70,3))
        face[[36,39,37,41]] = [[70,37,1],[86,37,1],[76,37-gape,1],[76,37+gape,1]]
        face[[60,64,62,66]] = [[86,60,1],[106,60,1],[96,60-gape,1],[96,60+gape,1]]
        return {'canvas_width':192,'canvas_height':224,'people':[{
            'pose_keypoints_2d':body.ravel().tolist(), 'face_keypoints_2d':face.ravel().tolist()}]}

    eye = np.array([[3,10,1],[9,5,1],[20,5,1],[26,10,1],[20,15,1],[9,15,1]],np.float32)
    chart = np.full((22,32),170,np.float32)
    chart[7:14,6:12] = 20
    assert _pupil_offset(chart,eye)[0] < -.1
    assert _pupil_offset(chart[:,::-1],eye)[0] > .1
    eye[:,1] = 10
    assert _pupil_offset(chart,eye) is None
    photo = [frame(64,2)]
    frames = [frame(100,gap) for gap in (2,2,0,2,2,2)]
    n = len(frames)
    driver = np.stack([landmarks(f) for f in frames])
    fixed = np.repeat(np.eye(3)[None],n,axis=0)
    res = retarget(landmarks(photo[0]),driver,fixed,(192,224),(192,224))
    assert np.allclose(res[:,5,0]-res[:,2,0],64)
    # Preserve a one-frame blink and lip closure.
    for a,b in [(37,41),(62,66)]:
        gap = res[:,24+b,1]-res[:,24+a,1]
        assert np.allclose(gap,[4,4,0,4,4,4]), gap
    try:
        retarget(landmarks(photo[0]),driver*0,fixed,(192,224),(192,224))
        raise AssertionError('Empty pose must not fall back to the source video')
    except ValueError:
        pass
    box = [[dict(x=40,y=20,width=116,height=190)] for _ in frames]
    noise = torch.rand(1,224,192,3)
    pan = torch.cat([noise.roll(i*2,2) for i in range(n)])
    transforms = camera_track(pan,box)
    assert abs(transforms[-1,0,2]-10)<1, transforms[-1]
    prompt, = VantaMotionPrompt().describe((transforms,192,224),dict(source_start=0,source_end_exclusive=n))
    assert 'pan left' in prompt
    # Same coordinates and camera, completely different RGB. The control maps
    # must match bit for bit, including the interior of the body.
    maps, _ = VantaMotionMap().map_poses(photo,frames,torch.zeros_like(pan),box)
    other, _ = VantaMotionMap().map_poses(photo,frames,torch.ones_like(pan),box)
    assert torch.equal(maps,other) and maps.max()>0 and maps[:,155:].max()==0
    assert not torch.equal(maps[1],maps[2])
    # Only rescale pose coordinates. The moving person's RGB, body width
    # and clothing must not turn into a full-frame image reference.
    from vanta_compact.motion_nodes import project_portrait
    marks = project_portrait(landmarks(photo[0]),192,224,1080,1260)
    assert abs((marks[5,0]-marks[2,0])-360)<.01
    native, _ = VantaMotionMap().map_poses(photo,frames,torch.zeros_like(pan),box,192,224,1080,1260)
    assert native.shape==(n,1280,1088,3) and not torch.equal(native[1],native[2])
    for count in (6,124,125,206,360,504,3592):
        entries, *_ = H3RelayWindowPlan().plan(count,'124','18',904239)
        for entry in entries:
            history = entry['history_frames']
            size = entry['window_frames']
            latent,_ = _empty_av_latent(64,96,size+max(0,history-1))
            if history:
                latent,length = _target_latent(latent,history-1)
                assert length==size
            steps = latent['samples'].tensors[0].shape[2]
            assert (steps-2)//5*17+5 == size
    print('Pose-only RGB isolation, target proportions, blink and lip timing, camera and latent shapes verified')


with tempfile.TemporaryDirectory() as tmp, patch.object(folder_paths,'get_temp_directory',return_value=tmp):
    torch.set_num_threads(2)
    with torch.inference_mode():
        check(tmp)
        check_motion()
