// Already running leases keep their original, versioned input.
import {singleProfile,singleRevision,relaySingleRevision,priorSingleRevision,sceneVersion} from './single-e.js';

const fail=(message,status=422)=>Object.assign(Error(message),{status});

export function singleVideo({spec,video,photo,motionClip:clip,started}){
  if(spec.revision===singleRevision || spec.revision===relaySingleRevision){
    if(spec.eProfile===singleProfile && spec.sceneGuide===sceneVersion && !clip)return video;
    throw fail('Panduan latar foto tidak sesuai. Cari GPU lagi untuk E Satu Segmen.',409);
  }
  // Old running leases keep their pinned worker input. Old quotes expire.
  if(started && spec.sceneGuide===undefined && !clip)return video;
  if(spec.revision===priorSingleRevision && spec.eProfile===singleProfile && spec.sceneGuide===sceneVersion && !clip)
    return video; // Node 1000 builds the guide before its first read.
  const legacy=started && spec.sceneGuide==='photo-scene-v1';
  if(spec.revision!==priorSingleRevision || spec.eProfile!==singleProfile ||
      (!legacy && !(started && spec.sceneGuide==='photo-scene-v2')) || clip?.version!==spec.sceneGuide ||
      (!legacy && (!Number.isSafeInteger(clip.outfitFrames) || clip.outfitFrames<0 || clip.outfitFrames>spec.frames)) ||
      !clip.source || clip.source!==video?.sha256 || !clip.photo || clip.photo!==photo?.sha256 ||
      clip.frames!==spec.frames || clip.tracked!==spec.frames || clip.audio!==spec.hasAudio ||
      clip.width!==spec.driverWidth || clip.height!==spec.driverHeight ||
      !clip.key || clip.key===video.key || clip.key===photo.key || !(clip.size>0) ||
      !/^[a-f0-9]{64}$/.test(clip.sha256) || [photo.sha256,video.sha256].includes(clip.sha256))
    throw fail('Panduan latar foto tidak sesuai. Cari GPU lagi untuk E Satu Segmen.',409);
  return clip;
}
