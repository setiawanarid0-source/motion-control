// Prepare the motion copy before the first market lookup. The photo and
// video receipts kept for history are never overwritten or interchanged.
import {execFile} from 'node:child_process';
import {randomUUID} from 'node:crypto';
import {mkdtemp,rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {fileURLToPath} from 'node:url';
import {promisify} from 'node:util';
import {privateMediaKey} from '../private-media-bucket.js';
import {singleProfile,singleRevision,sceneVersion} from './single-e.js';

const run=promisify(execFile);
const script=fileURLToPath(new URL('./single_scene.py',import.meta.url));
const fail=(message,status=422)=>Object.assign(Error(message),{status});

export function singleVideo({spec,video,photo,motionClip:clip,started}){
  // Old running leases keep their pinned worker input. Old quotes expire.
  if(started && spec.sceneGuide===undefined && !clip)return video;
  const legacy=started && spec.sceneGuide==='photo-scene-v1';
  if(spec.revision!==singleRevision || spec.eProfile!==singleProfile ||
      (!legacy && spec.sceneGuide!==sceneVersion) || clip?.version!==spec.sceneGuide ||
      (!legacy && (!Number.isSafeInteger(clip.outfitFrames) || clip.outfitFrames<0 || clip.outfitFrames>spec.frames)) ||
      !clip.source || clip.source!==video?.sha256 || !clip.photo || clip.photo!==photo?.sha256 ||
      clip.frames!==spec.frames || clip.tracked!==spec.frames || clip.audio!==spec.hasAudio ||
      clip.width!==spec.driverWidth || clip.height!==spec.driverHeight ||
      !clip.key || clip.key===video.key || clip.key===photo.key || !(clip.size>0) ||
      !/^[a-f0-9]{64}$/.test(clip.sha256) || [photo.sha256,video.sha256].includes(clip.sha256))
    throw fail('Panduan latar foto tidak sesuai. Cari GPU lagi untuk E Satu Segmen.',409);
  return clip;
}

export async function prepareSceneClip(src,spec,media,expires,root='/opt/vanta-face'){
  const dir=await mkdtemp(join(tmpdir(),'vanta-scene-'));
  const photo=join(dir,'photo.png'), input=join(dir,'source'), output=join(dir,'scene.mp4');
  try{
    await media.download(src.photo,photo);
    await media.download(src.video,input);
    const {stdout}=await run(root+'/bin/python',[script,photo,input,output,String(spec.driverContentWidth),
      String(spec.driverContentHeight),String(spec.frames),spec.hasAudio?'1':'0',root],
      {timeout:Math.max(180000,spec.frames*1000),maxBuffer:1024*1024,
       env:{...process.env,OPENBLAS_NUM_THREADS:'1',OMP_NUM_THREADS:'1'}});
    const {frames,tracked,moving,outfitFrames,width,height,audio}=JSON.parse(stdout);
    if(frames!==spec.frames || tracked!==frames || width!==spec.driverWidth ||
        height!==spec.driverHeight || audio!==spec.hasAudio ||
        !Number.isSafeInteger(outfitFrames) || outfitFrames<0 || outfitFrames>frames ||
        !Number.isSafeInteger(moving) || moving<0 || moving>frames)throw Error('invalid_scene');
    const receipt=await media.putFile(privateMediaKey('staged',randomUUID(),expires,'driving.mp4'),output,'video/mp4');
    return {...receipt,version:sceneVersion,source:src.video.sha256,photo:src.photo.sha256,
      frames,tracked,moving,outfitFrames,width,height,audio};
  }catch(e){
    if(/ValueError: photo_(person|scene)/.test(e.stderr))
      throw fail('Orang dan latar foto belum bisa dipisahkan. GPU belum disewa. Gunakan foto dengan latar yang terlihat.');
    if(e.stderr?.includes('ValueError: video_person'))
      throw fail('Subjek tidak terbaca di sebagian video. GPU belum disewa. Periksa bagian yang menutupi subjek.');
    throw fail('Panduan latar foto belum berhasil disiapkan. GPU belum disewa. Coba cari GPU lagi.',503);
  }finally{
    await rm(dir,{force:true,recursive:true});
  }
}
