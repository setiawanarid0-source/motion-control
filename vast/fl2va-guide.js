// For new jobs this is the unmodified source for the workflow input node.
import {singleRevision,relaySingleRevision,priorSingleRevision} from './single-e.js';
import {singleVideo} from './single-scene.js';
import {fl2vaMotion,fl2vaRevision,fl2vaProfile} from './fl2va.js';

const fail=(message,status=422)=>Object.assign(Error(message),{status});

export function renderVideo(j){
  if([singleRevision,relaySingleRevision,priorSingleRevision].includes(j.spec?.revision))return singleVideo(j);
  // Pinned, already running v1 jobs still expect their original hash.
  if(j.spec?.revision!==fl2vaRevision || (j.started && j.spec.motionGuide===undefined))return j.video;
  const guide=j.motionClip;
  if(j.spec.eProfile===fl2vaProfile && j.spec.motionGuide===fl2vaMotion && !guide)return j.video;
  if(!j.started || j.spec.motionGuide!=='landmarks-v1' || guide?.version!==j.spec.motionGuide ||
      !guide.source || guide.source!==j.video?.sha256 || guide.frames!==j.spec.frames ||
      !guide.key || guide.key===j.video.key || !(guide.size>0) || !/^[a-f0-9]{64}$/.test(guide.sha256) ||
      guide.sha256===j.video.sha256)
    throw fail('Panduan gerak FL2VA tidak sesuai. Cari GPU lagi.',409);
  return guide;
}
