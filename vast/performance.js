import fs from 'node:fs';
import path from 'node:path';
import {nativeRevisions,tracksMemory} from './alissonerdx-history.js';
import {startupText} from './startup.js';

// Original E jobs carried no revision. Unrelated recipes must not train Akatz.
export const akatzSpec = spec => !!spec && (spec.revision==null || /^akatz-/.test(spec.revision));
const hostIssues=new Set(['driver','disk','hardware','offline','exited','stopped','runtime']);

// Only comparable hardware outcomes count. Stopped, rejected and unconfirmed
// orders are not evidence of a broken machine. Keep no provider error strings.
export function failureType(j) {
  if(j.state!=='failed' || j.verified || j.definitelyRejected)return null;
  if(j.leaseExpired || j.error==='Batas waktu sewa tercapai.')return 'timeout';
  if(nativeRevisions.includes(j.spec?.revision) &&
     /SamplerCustomAdvanced\b[\s\S]*\bran out of memory on your GPU\b/i.test(j.error||''))return 'vram';
  if(j.failure==='vram' || /CUDA out of memory|CUDA error: out of memory|VRAM\) tidak cukup|torch\.OutOfMemoryError/i.test(j.error||''))return 'vram';
  if(j.failure==='technical' || j.failure==='interrupted')return j.failure;
  if(hostIssues.has(j.startup) && j.error?.startsWith(startupText(j.startup)+'.'))return 'technical';
  if(/^Proses ComfyUI berhenti\b/i.test(j.error||''))return 'interrupted';
  if(/^(Gagal saat (instalasi|unduhan model)|GPU kedua tidak tersedia|CUDA out of memory|Program render tidak terhubung|Program terputus selama)/i.test(j.error||''))return 'technical';
  return null;
}

const positive=x=>Number.isFinite(x) && x>0;
const phases=['boot','setup','render','rife','encode','transfer'];
const limit=256;

export function deliveryElapsed(j) {
  const delivered=Date.parse(j.finishedAt);
  if(j.verified && positive(j.started) && delivered>j.started && (!j.releasedAt || delivered<=j.releasedAt))
    return delivered-j.started;
}

// Whitelist numbers and machine characteristics only. In particular, never
// retain job IDs, filenames, references, URLs, credentials or output receipts.
function sample(j) {
  const {offer:o,spec:s}=j;
  if(!akatzSpec(s) || !o?.machineId || !positive(j.started) || !positive(j.releasedAt) ||
    !positive(s?.width) || !positive(s.height) || !positive(s.frames) ||
    !/^\d{1,18}$/.test(String(o.machineId)) || typeof o.name!=='string' ||
    ![1,2].includes(o.gpuCount??1) || typeof o.memoryProfile!=='string')return;
  const verified=j.state==='done' && !!j.verified;
  const failure=failureType(j);
  if(!verified && !failure)return;
  const phaseMs={};
  for(const k of phases)if(positive(j.phaseMs?.[k]))phaseMs[k]=j.phaseMs[k];
  const elapsed=deliveryElapsed(j);
  // Early E v3 wrote no revision. Recognize its original 24 -> 60 fps
  // job shape on backfill, without guessing a revision for anonymous rows.
  const legacyRife60=s.revision==null && s.fps===60 && s.outputFrames===Math.floor(s.frames*5/2) &&
    Number.isSafeInteger(s.cues) && s.cues>=0 && !s.photoGrid && !s.motionBytes && !s.samBytes && !s.photoEncoderBytes;
  // Both timers start together. A cached or partial download cannot
  // establish cold-start throughput for a different machine.
  const prep=j.preparation;
  const preparation=prep && {
    complete:positive(prep.total) && prep.done===prep.total,
    cold:prep.cached===0,
    ...(positive(prep.bytes)?{bytes:prep.bytes}:{}),
    ...(positive(prep.modelMs)?{modelMs:prep.modelMs}:{}),
    ...(positive(prep.installMs)?{installMs:prep.installMs}:{})
  };
  return {started:j.started,state:j.state,verified,failure,phaseMs,
    ...(preparation?{preparation}:{}),
    ...(tracksMemory(s) && j.sampledMiB?{sampledMiB:j.sampledMiB}:{}),
    ...(elapsed?{releaseMs:Math.max(0,j.releasedAt-j.started-elapsed)}:{}),
    ...(failure==='timeout'?{leaseExpired:true,deadline:j.deadline}:{}),
    spec:{width:s.width,height:s.height,frames:s.frames,
      ...(legacyRife60?{legacyRife60:true}:{}),
      ...(typeof s.revision==='string' && /^[a-zA-Z0-9.+_-]{1,120}$/.test(s.revision)?{revision:s.revision}:{}),
      ...(positive(s.h3ModelFrames)?{h3ModelFrames:s.h3ModelFrames}:{}),
      ...(tracksMemory(s)?{native1080:!!s.native1080,peakFrames:s.peakFrames,photoWidth:s.photoWidth,photoHeight:s.photoHeight,
        ...(!s.native1080?{nativeResolution:s.nativeResolution}:{})}:{}),
      ...(s.directE?{directE:true}:{}),
      ...(s.photoGrid?{photoGrid:true,nativeWidth:s.nativeWidth,nativeHeight:s.nativeHeight}:{}),
      ...(positive(s.motionBytes)?{motionBytes:s.motionBytes,h3Segments:s.h3Segments}:{}),
      ...(positive(s.samBytes)?{samBytes:s.samBytes,h3Segments:s.h3Segments}:{}),
      ...(positive(s.photoEncoderBytes)?{photoEncoderBytes:s.photoEncoderBytes}:{})},
    offer:{machineId:o.machineId,name:o.name.slice(0,100),gpuCount:o.gpuCount??1,
      ...(positive(o.vram)?{vram:o.vram}:{}),
      ...(o.classMarket===true && positive(o.vramClass) && positive(o.hour) && positive(o.disk)?
        {vramClass:o.vramClass,hour:o.hour,disk:o.disk}:{}),
      memoryProfile:o.memoryProfile.slice(0,64),compact16:!!o.compact16,
      ...(positive(o.down)?{down:o.down}:{}),...(positive(o.up)?{up:o.up}:{}),
      ...(positive(o.diskBW)?{diskBW:o.diskBW}:{}),
      estimatedSeconds:positive(o.estimatedSeconds)?o.estimatedSeconds:undefined,
      estimatedCost:positive(o.estimatedCost)?o.estimatedCost:undefined},
    elapsed,charges:Number.isFinite(j.charges) && j.charges>=0 && j.chargesAt>=j.releasedAt ? j.charges:undefined};
}

// A later bill replaces its own observation. Replaying the live job files on
// startup also backfills runs predating this feature. The existing 72h media
// cleanup remains independent of the bounded performance samples.
export function createPerformanceHistory(dir,jobs) {
  const file=path.join(dir,'performance-v1.json');
  const records=new Map();
  const key=r=>{
    const parts=[r.offer.machineId,r.offer.gpuCount,r.started];
    // Replay and late bills must keep different Alissonerdx revisions separate.
    if(nativeRevisions.includes(r.spec?.revision))parts.push(r.spec.revision);
    return parts.join(':');
  };
  try {
    const stored=JSON.parse(fs.readFileSync(file,'utf8'));
    for(const r of stored.slice(0,limit)){
      if(r?.offer?.machineId && positive(r.started) && akatzSpec(r.spec) && r.phaseMs)records.set(key(r),r);
    }
  }catch(e){if(e.code!=='ENOENT')console.warn('E3 performance history unavailable');}
  let rows;
  function remember(j){
    const r=sample(j);
    if(!r || JSON.stringify(records.get(key(r)))===JSON.stringify(r))return false;
    records.set(key(r),r);
    return true;
  }
  function refresh(write){
    rows=[...records.values()].sort((a,b)=>b.started-a.started).slice(0,limit);
    records.clear();
    for(const r of rows)records.set(key(r),r);
    if(!write)return;
    try{
      fs.writeFileSync(file+'.new',JSON.stringify(rows),{mode:0o600,flush:true});
      fs.renameSync(file+'.new',file);
    }catch{console.warn('Could not persist E3 performance history');}
  }
  let changed=false;
  for(const j of jobs)if(remember(j))changed=true;
  refresh(changed);
  return {list:()=>rows,record(j){
    if(remember(j))refresh(true);
  }};
}
