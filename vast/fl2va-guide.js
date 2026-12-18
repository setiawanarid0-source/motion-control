// Only a privately staged, validated motion clip may cross the worker boundary.
// Keep the original receipt on the job for retry, history and other modes.
import {execFile} from 'node:child_process';
import {randomUUID} from 'node:crypto';
import {mkdtemp,rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {fileURLToPath} from 'node:url';
import {promisify} from 'node:util';
import {privateMediaKey} from '../private-media-bucket.js';
import {singleRevision} from './single-e.js';
import {singleVideo} from './single-scene.js';
import {fl2vaMotion,fl2vaRevision} from './fl2va.js';

const run=promisify(execFile);
const script=fileURLToPath(new URL('./fl2va_guide.py',import.meta.url));
const root='/opt/vanta-face';
const fail=(message,status=422)=>Object.assign(Error(message),{status});

export function renderVideo(j){
  if(j.spec?.revision===singleRevision)return singleVideo(j);
  // Pinned, already running v1 jobs still expect their original hash.
  if(j.spec?.revision!==fl2vaRevision || (j.started && j.spec.motionGuide===undefined))return j.video;
  const guide=j.motionClip;
  if(j.spec.motionGuide!==fl2vaMotion || guide?.version!==fl2vaMotion ||
      !guide.source || guide.source!==j.video?.sha256 || guide.frames!==j.spec.frames ||
      !guide.key || guide.key===j.video.key || !(guide.size>0) || !/^[a-f0-9]{64}$/.test(guide.sha256) ||
      guide.sha256===j.video.sha256)
    throw fail('Panduan gerak FL2VA tidak sesuai. Cari GPU lagi.',409);
  return guide;
}

export async function prepareFl2vaClip(src,spec,media,expires){
  const dir=await mkdtemp(join(tmpdir(),'vanta-fl2va-'));
  const input=join(dir,'source'), output=join(dir,'motion.mp4');
  try{
    await media.download(src.video,input);
    const {stdout}=await run(root+'/bin/python',[script,input,output,String(spec.driverContentWidth),
      String(spec.driverContentHeight),String(spec.frames),spec.hasAudio?'1':'0',root],
      {timeout:Math.max(180000,spec.frames*600),maxBuffer:1024*1024,env:{...process.env,OPENBLAS_NUM_THREADS:'1',OMP_NUM_THREADS:'1'}});
    const {frames,body,face,hands}=JSON.parse(stdout);
    if(frames!==spec.frames || ![body,face,hands].every(n=>Number.isSafeInteger(n)&&n>=0&&n<=frames) ||
       !Math.max(body,face))throw Error('invalid_track');
    const receipt=await media.putFile(privateMediaKey('staged',randomUUID(),expires,'driving.mp4'),output,'video/mp4');
    return {...receipt,version:fl2vaMotion,source:src.video.sha256,frames,body,face,hands};
  }catch(e){
    if(e.stderr?.includes('no_track'))
      throw fail('Gerak orang pada video tidak terbaca. GPU belum disewa. Pilih video dengan subjek yang terlihat jelas.');
    throw fail('Vanta belum berhasil menyiapkan panduan gerak FL2VA. GPU belum disewa. Coba cari GPU lagi.',503);
  }finally{
    await rm(dir,{force:true,recursive:true});
  }
}

// One preparation per source. Long clips can take longer than an HTTP
// request. Polling does not create another quote, order or media upload.
export function clipCache(prepare,media,waitMs=8000){
  const cache=new WeakMap();
  let running;
  return async function clip(src,spec,expires){
    let task=cache.get(src);
    if(!task){
      if(running)throw fail('Vanta masih menyiapkan video lain. Tunggu sebentar lalu cari GPU lagi.',409);
      task=Promise.resolve().then(()=>prepare(src,spec,media,expires))
        .then(motionClip=>({value:renderVideo({photo:src.photo,video:src.video,spec,motionClip})}))
        .catch(error=>({error})).finally(()=>{running=null;});
      cache.set(src,task);
      running=task;
    }
    let timer;
    try{
      const res=await Promise.race([task,new Promise(resolve=>{timer=setTimeout(()=>resolve(null),waitMs);})]);
      if(!res)return null;
      if(res.error){
        if(cache.get(src)===task)cache.delete(src);
        throw res.error;
      }
      return res.value;
    }finally{clearTimeout(timer);}
  };
}
