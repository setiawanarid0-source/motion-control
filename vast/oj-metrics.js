// OpenJutsu measurements have their own archive. Quoting never trains on them,
// and no media, filenames, job credentials, prompts or raw errors go in it.
import fs from 'node:fs';
import path from 'node:path';
import {createHash} from 'node:crypto';
import {bootFailures} from './startup.js';

export const ojJob=j=>j?.spec?.openJutsu===true || /^openjutsu-/.test(j?.spec?.revision??'');
const timeKeys=['inputMs','probeMs','toolsMs','earlyProbeMs','modelDelayMs','firstByteMs','installMs','modelMs',
  'decodeMs','samMs','h3Ms','rifeMs','encodeMs','exportMs'];
const phases=['boot','setup','render','rife','encode','transfer'];
const activeStages=new Set(['renting','reconcile',...phases,'returning','unconfirmed']);
const startupFailures=new Set([...bootFailures,'driver','disk','image','offline','stopped','exited','network','throttled','error']);
const workerFailures=new Set(['input','validation','disk','packages','models','hardware','comfy','render','sam','h3','rife','transfer','vram','ram']);
const completed=new Set(['done','failed','releasing','unconfirmed']);
const maxMs=7*86400000;
const valid=(n,max=Number.MAX_SAFE_INTEGER)=>Number.isFinite(n) && n>=0 && n<=max;
const millis=n=>Number.isSafeInteger(n) && valid(n,maxMs);
const mbps=(bytes,ms)=>Math.round(bytes*8/ms)/1000; // bytes x 8 / milliseconds / 1000
const numeric=(raw,keys)=>Object.fromEntries(keys.filter(k=>valid(raw?.[k])).map(k=>[k,raw[k]]));
const hardware=s=>typeof s==='string' && /^[a-zA-Z0-9][a-zA-Z0-9 ()_.+,©®™-]{0,119}(?: @ [\d.]+GHz)?$/.test(s)?s:undefined;

let recipe;
function pinnedRecipe(){
  if(!recipe){
    const read=file=>JSON.parse(fs.readFileSync(new URL('./openjutsu/'+file,import.meta.url),'utf8'));
    const settings=read('advanced.api.json')['20'].inputs;
    recipe={
      steps:settings.steps,seed:settings.seed,overlapFrames:settings.overlap_frames,clipSeconds:settings.clip_seconds,
      normalizedFps:24,outputFps:60,rife:'RIFEv4.26_0921',
      rifeSha256:'1fa9b9cda3d9b8c3e301359e2595960902f97bf926c08598b0e9957a3f3f760e',
      models:read('models.json').map(({path:name,sha256})=>({name:path.basename(name),sha256}))
    };
  }
  return recipe;
}

// Runtime reports are cumulative. An older heartbeat may arrive after a more
// recent event. Timings for SAM and H3 overlap render, encode stalls overlap
// export, and model downloads can run alongside installation. Never sum them.
function mergeMetrics(prev,raw){
  const m={...prev};
  if(!raw || typeof raw!=='object')return m;
  for(const key of timeKeys){
    if(millis(raw[key]))m[key]=Math.max(m[key]??0,raw[key]);
  }
  for(const [key,limit] of Object.entries({peakCpuCores:4096,peakRamMiB:2**26,peakVramMiB:2**22,
    peakGpuPercent:100,diskUsedMiB:2**32,modelBytes:1e12})){
    if(valid(raw[key],limit))m[key]=Math.max(m[key]??0,raw[key]);
  }
  if(valid(raw.minFreeDiskMiB,2**32))m.minFreeDiskMiB=Math.min(m.minFreeDiskMiB??Infinity,raw.minFreeDiskMiB);
  for(const key of ['h3SegmentsMs','samSegmentsMs','h3StepsMs']){
    const list=raw[key];
    if(Array.isArray(list) && list.length<=(key==='h3StepsMs'?2880:480) &&
       list.length>=(m[key]?.length??0) && list.every(n=>millis(n) && n>0))m[key]=list.slice();
  }
  // Source metadata is useful for failed attempts even when no segment ran.
  for(const key of ['sourceWidth','sourceHeight','photoWidth','photoHeight','sourceFrames']){
    if(Number.isSafeInteger(raw[key]) && raw[key]>0 && raw[key]<=2**31)m[key]=raw[key];
  }
  if(valid(raw.sourceFps,10000) && raw.sourceFps>0)m.sourceFps=raw.sourceFps;
  if(valid(raw.duration,maxMs/1000))m.duration=raw.duration;
  if(typeof raw.hasAudio==='boolean')m.hasAudio=raw.hasAudio;
  if(typeof raw.samplesPartial==='boolean')m.samplesPartial=!!m.samplesPartial || raw.samplesPartial;
  if(workerFailures.has(raw.failureCode))m.failureCode=raw.failureCode;
  return m;
}

export function reportOJ(j,report){
  if(ojJob(j) && report?.ojMetrics)j.ojMetrics=mergeMetrics(j.ojMetrics,report.ojMetrics);
}

// Called before save() advances the phase or clears the progress counters.
// Persist extrema in the existing job checkpoint so a restart loses no samples.
export function trackOJ(j,patch,now){
  if(!ojJob(j) || !(patch.started??j.started))return;
  if(patch.started && !j.started){
    patch.ojRecipe=pinnedRecipe();
    patch.ojMetrics={};
  }
  if(patch.state==='render' && !j.ojRenderAt)patch.ojRenderAt=now;
  if(patch.state==='releasing' && !j.ojReleaseAt)patch.ojReleaseAt=now;
  if((patch.error || patch.state==='failed') && !j.ojFailureStage && activeStages.has(j.state))
    patch.ojFailureStage=j.state;
  const usage=patch.resources;
  const vram=Object.values(patch.sampledMiB||{}).flat().filter(n=>valid(n,2**22));
  if(usage || vram.length){
    const gpu=usage?.gpus?.[0];
    if(valid(gpu?.usedMiB,2**22))vram.push(gpu.usedMiB);
    patch.ojMetrics=mergeMetrics(patch.ojMetrics??j.ojMetrics,{
      peakGpuPercent:gpu?.use,peakVramMiB:vram.length?Math.max(...vram):undefined,
      peakRamMiB:usage?.ramMiB,peakCpuCores:usage?.cpuCores,minFreeDiskMiB:usage?.freeDiskMiB
    });
  }
}

function failure(j,metrics){
  if(j.verified || (!j.error && j.state!=='failed' && j.state!=='unconfirmed'))return null;
  const stage=activeStages.has(j.ojFailureStage)?j.ojFailureStage:'unknown';
  const reason=j.definitelyRejected?'rejected':
    j.leaseExpired?(j.hostDeadline?'host_deadline':j.budgetDeadline?'budget':'timeout'):
    j.error==='Render dihentikan oleh pemilik.'?'cancelled':
    /CUDA out of memory|torch\.OutOfMemoryError|VRAM\) tidak cukup/i.test(j.error??'')?'vram':
    /^Vast.ai melaporkan transfer berbayar/.test(j.error??'')?'paid_transfer':
    metrics.failureCode || (startupFailures.has(j.startup)?j.startup:
    /terputus|tidak terhubung|belum terhubung|ComfyUI berhenti/i.test(j.error??'')?'interrupted':
    j.state==='unconfirmed'?'unconfirmed':'other');
  const progress=numeric(j.lastRenderProgress,['segment','segments','value','max','stepMs']);
  return {stage,reason,...(progress.segment?{progress}:{})};
}

function snapshot(j){
  const {spec:s,offer:o}=j;
  const verified=!!j.verified;
  const phaseMs=numeric(j.phaseMs,phases);
  const preparation=numeric(j.preparation,['bytes','total','cached','done','parallel','installMs','modelMs']);
  const metrics=mergeMetrics(null,j.ojMetrics);
  const spec={...j.ojRecipe,
    revision:/^openjutsu-[a-z0-9.+_-]{1,100}$/i.test(s.revision)?s.revision:undefined,
    ojDigest:/^[a-f0-9]{64}$/.test(s.ojDigest)?s.ojDigest:undefined,
    resolution:['480p','736p','1080p'].includes(s.resolution)?s.resolution:undefined,
    unprobed:s.unprobed===true,pixelFormat:s.pixelFormat==='yuv420p'?s.pixelFormat:undefined,
    roleSelected:!!s.role,...numeric(s,['inputBytes','frames','width','height','peakFrames','outputFrames','h3Segments','h3ModelFrames','h3Padding'])};
  for(const key of ['sourceWidth','sourceHeight','sourceFps','sourceFrames','duration','photoWidth','photoHeight','hasAudio']){
    spec[key]=valid(s[key]) || (key==='hasAudio' && typeof s[key]==='boolean')?s[key]:metrics[key];
    delete metrics[key];
  }
  const offer={...(o.downloadFallback===true?{downloadFallback:true}:{}),name:hardware(o.name),cpu:hardware(o.cpu),cpuArch:o.cpuArch==='amd64'?o.cpuArch:undefined,
    gpuArch:o.gpuArch==='nvidia'?o.gpuArch:undefined,
    machineId:/^\d{1,18}$/.test(String(o.machineId))?o.machineId:undefined,
    ...numeric(o,['vramClass','vram','gpuCount','ram','cores','disk','diskBW','down','up','memoryBandwidth','dlperf',
      'reliability','hour','storageHour','ingress','egress','computeCap','cuda'])};
  if(preparation.total){
    preparation.complete=preparation.done===preparation.total;
    preparation.cold=preparation.cached===0;
  }
  if(['prepared','fallback','standard'].includes(j.preparation?.runtimeKind))preparation.runtimeKind=j.preparation.runtimeKind;
  const modelBytes=metrics.modelBytes??preparation.bytes,modelMs=metrics.modelMs??preparation.modelMs;
  if(modelBytes>0 && modelMs>0)metrics.downloadMbps=mbps(modelBytes,modelMs);
  const outputBytes=verified && valid(j.verified.bytes)?j.verified.bytes:undefined;
  // Effective end-to-end transfer, including retries and Vanta's verification.
  if(outputBytes && phaseMs.transfer>0)metrics.uploadMbps=mbps(outputBytes,phaseMs.transfer);
  const sampledMiB={};
  for(const key of ['setup','pose','h3','decode','rife']){
    const n=j.sampledMiB?.[key]?.[0];
    if(valid(n,2**22))sampledMiB[key]=n;
  }
  const until=Date.parse(j.finishedAt);
  const delivered=verified && valid(until) && until>=j.started;
  const reported=valid(j.charges) && j.releasedAt && j.chargesAt>=j.releasedAt;
  const status=['reported','unavailable','denied','pending'].includes(j.chargeStatus)?j.chargeStatus:'pending';
  return {schema:1,...numeric(j,['started','releasedAt','maxMinutes','maxBudget','extensions','releaseAttempts']),
    state:j.state,verified,failure:failure(j,metrics),spec,offer,preparation,metrics,sampledMiB,phaseMs,outputBytes,
    elapsed:delivered?until-j.started:undefined,
    setupMs:j.ojRenderAt>=j.started?j.ojRenderAt-j.started:undefined,
    leaseMs:j.releasedAt>=j.started && !j.definitelyRejected?j.releasedAt-j.started:undefined,
    releaseMs:j.releasedAt>=j.ojReleaseAt?j.releasedAt-j.ojReleaseAt:undefined,
    chargeStatus:j.definitelyRejected?'not_rented':status,
    charges:reported?j.charges:null,...numeric(j,['lastChargeQuery','chargesAt'])};
}

// One atomic file per attempt survives the separate 72h media cleanup. Late
// billing, release retries and pending delivery recovery replace the same row.
// Only the requested page is loaded. A directory scan is never part of quoting.
export function createOJHistory(dir){
  const folder=path.join(dir,'openjutsu-history-v1');
  const pending=new Map();
  function write(name,data){
    const file=path.join(folder,name);
    try{
      fs.mkdirSync(folder,{recursive:true,mode:0o700});
      fs.writeFileSync(file+'.new',data,{mode:0o600,flush:true});
      fs.renameSync(file+'.new',file);
      pending.delete(name);
      return true;
    }catch{
      // Never interfere with the separate deadline/release path.
      if(!pending.has(name))console.warn('Could not persist OpenJutsu measurements, retrying');
      pending.set(name,data);
      return false;
    }
  }
  function retry(){
    for(const [name,data] of pending)write(name,data);
  }
  function record(j){
    if(!ojJob(j) || !completed.has(j.state) || !j.offer || !valid(j.started) || !j.started)return;
    const key=createHash('sha256').update(String(j.id)).digest('hex').slice(0,24);
    const name=String(j.started).padStart(16,'0')+'-'+key+'.json';
    return write(name,JSON.stringify(snapshot(j)));
  }
  function list({offset,limit}={}){
    const bound=(n,max,fallback)=>['number','string'].includes(typeof n) &&
      /^\d{1,10}$/.test(String(n))?Math.min(max,Number(n)):fallback;
    offset=bound(offset,1e9,0);
    limit=bound(limit,100,25)||25;
    retry();
    const names=fs.existsSync(folder)?fs.readdirSync(folder).filter(n=>/^\d{16}-[a-f0-9]{24}\.json$/.test(n)).sort().reverse():[];
    const records=names.slice(offset,offset+limit).map(n=>JSON.parse(fs.readFileSync(path.join(folder,n),'utf8')));
    return {total:names.length,offset,limit,records};
  }
  return {list,record,retry};
}
