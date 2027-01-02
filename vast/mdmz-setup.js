import {mdmzProfile,mdmzRevision,mdmzModels} from './mdmz.js';
import {startupText,workerStages} from './startup.js';

// Setup and the node trace are separate. Do not infer a failed node from the
// last callback, or persist the provider's message (it may contain secrets).
const kinds=new Set(['process','tools','source','packages','cuda','model','rife','inputs','setup']);
const problems=new Map(Object.entries({
  disk:'Disk penuh',readonly:'Disk hanya bisa dibaca',io:'Kesalahan baca atau tulis disk',
  denied:'Akses berkas ditolak',timeout:'Batas waktu terlampaui',network:'Koneksi gagal',
  checksum:'Isi berkas tidak cocok',lock:'Pengelola paket sedang dipakai',
  interrupted:'Pemasangan sebelumnya terputus',missing:'Alat sistem belum lengkap',
  archive:'Arsip sumber',http:'HTTP',protocol:'Konfirmasi persiapan tidak lengkap'
}));
const signals={6:'SIGABRT',9:'SIGKILL',11:'SIGSEGV',15:'SIGTERM'};
const bounded=(value,max)=>Number.isSafeInteger(value) && value>0 && value<=max;

export function setupFailure(j,now,reason,{fault,status}={}){
  if(j.spec?.revision!==mdmzRevision || j.spec.eProfile!==mdmzProfile || j.spec.h3Segments!==1 ||
      !['boot','setup','renting','reconcile'].includes(j.state) || j.nodeTrace || j.verified || j.releasedAt ||
      j.startup==='ready' || j.setupFailure)return;
  const stage=workerStages.has(j.startup) || ['fetch','setup'].includes(j.startup)?j.startup:'checking';
  const out={stage,reason,at:now,stageAt:j.startupAt,lastContact:j.lastWorker || j.fetchAt,
    freeDiskMiB:j.resources?.freeDiskMiB,ramMiB:j.resources?.ramMiB,resourceAt:j.resources?.at,
    filesDone:j.preparation?.done,filesTotal:j.preparation?.total};
  if(out.lastContact)out.silenceSec=Math.max(0,Math.floor((now-out.lastContact)/1000));
  if(reason==='worker' && kinds.has(fault?.kind)){
    out.kind=fault.kind;
    if(fault.kind==='model' && bounded(fault.model,mdmzModels.length))out.model=fault.model;
    if(problems.has(fault.problem))out.problem=fault.problem;
    if(bounded(fault.signal,64))out.signal=fault.signal;
    else if(bounded(fault.exitCode,255))out.exitCode=fault.exitCode;
    if(bounded(fault.oomDelta,1000000))out.oomDelta=fault.oomDelta;
    if(Number.isInteger(fault.http) && fault.http>=400 && fault.http<=599)out.http=fault.http;
  }
  if(reason==='exited' && typeof status==='string'){
    const msg=status.slice(0,2000);
    const code=Number(/\b(?:exit(?:ed)?(?: with)?[ _-]?code|exited with status)\s*[:=]?\s*(\d{1,3})\b/i.exec(msg)?.[1]);
    if(bounded(code,255) || code===0)out.exitCode=code;
    // 137 alone is ambiguous. Require an explicit positive provider flag.
    if(/\boom[_ -]?killed\b["']?\s*[:=]\s*["']?(?:true|1)\b/i.test(msg))out.oomKilled=true;
  }
  return out;
}

export function setupMessage(error,failure){
  if(!failure || !error)return error;
  const f=failure, details=[];
  if(f.reason==='exited')details.push('Vast.ai melaporkan program berhenti (exited).');
  else details.push(error.replace(/ Vanta meminta pelepasan GPU\.$/,''));
  if(f.model)details.push('Model ke-'+f.model+'.');
  const problem=problems.get(f.problem);
  if(f.http)details.push('HTTP '+f.http+'.');
  else if(problem && !error.toLowerCase().includes(problem.toLowerCase()))details.push(problem+'.');
  if(f.signal)details.push((signals[f.signal] || 'Sinyal '+f.signal)+'.');
  if(f.exitCode!=null && !error.includes('kode '+f.exitCode))details.push('Kode keluar '+f.exitCode+'.');
  if(f.oomKilled)details.push('Vast.ai mencatat OOMKilled.');
  if(f.oomDelta)details.push('Sistem mencatat penghentian karena memori (OOM) selama persiapan.');
  if(f.reason!=='worker' && f.silenceSec)details.push('Tanpa kabar '+f.silenceSec+' detik.');
  return ('MDMZ · Tahap terakhir tercatat “'+startupText(f.stage)+'”. '+details.join(' ')).slice(0,620);
}
