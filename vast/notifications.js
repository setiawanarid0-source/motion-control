import fs from 'node:fs';
import path from 'node:path';
import webpush from 'web-push';
import {bad,currentMarket} from './jobs.js';

const workflowFor=job=>job.spec?.eProfile==='mdmz-469-v1'?'vastMdmz469':job.spec?.eProfile==='mdmz-v1'?'vastMdmz':'vastAkatzE3';
const stageFor=job=>workflowFor(job)!=='vastAkatzE3' && job.state==='render'?'Merender MDMZ':phases[job.state];
const providers=['fcm.googleapis.com','push.services.mozilla.com','push.apple.com','notify.windows.com'];
const phases={boot:'Menyalakan GPU',setup:'Menyiapkan model',render:'Merender Akatz',rife:'Interpolasi RIFE',encode:'Menyimpan MP4',transfer:'Mengirim MP4',returning:'Memeriksa MP4'};

// Only send the current counters. Leave filenames, prompts, tokens and telemetry on the server.
function leaseProgress(job){
  const progress={}, p=job.progress, prep=job.preparation;
  const valid=(value,max)=>Number.isSafeInteger(value) && Number.isSafeInteger(max) && value>=0 && max>0 && value<=max;
  if(job.state==='setup' && valid(prep?.done,prep?.total))
    return {unit:'files',value:prep.done,max:prep.total};
  if(job.state==='transfer' && valid(job.upload?.offset,job.upload?.total))
    return {unit:'bytes',value:job.upload.offset,max:job.upload.total};
  if(valid(p?.segment,p?.segments) && p.segment>0)Object.assign(progress,{segment:p.segment,segments:p.segments});
  if(valid(p?.value,p?.max))Object.assign(progress,{value:p.value,max:p.max,...(p.unit==='bytes'?{unit:'bytes'}:{})});
  return progress;
}

function leasePayload(job,notice,leadMinutes,expiresAt){
  const {kind,deadline,minutes,extraRental:extra}=notice;
  const stage=stageFor(job),progress=leaseProgress(job);
  const parts=[stage];
  if(progress.segment)parts.push('segmen '+progress.segment+'/'+progress.segments);
  if(progress.unit==='files')parts.push(progress.value+'/'+progress.max+' berkas siap');
  else if(progress.unit==='bytes')parts.push(Math.floor(100*progress.value/progress.max)+'% terkirim');
  else if(progress.max)parts.push('langkah '+progress.value+'/'+progress.max);
  const until=new Date(deadline).toLocaleTimeString('id-ID',{hour:'2-digit',minute:'2-digit',timeZone:'Asia/Jakarta'});
  const left=Math.max(1,Math.ceil((deadline-Date.now())/60000));
  const title=kind==='renewed'?'Sewa diperpanjang otomatis '+minutes+' menit':
    kind==='blocked'?'Perpanjangan otomatis tidak tersedia':'Sisa waktu sewa '+left+' menit';
  const cost=Number.isFinite(extra)?'Biaya '+minutes+' menit penuh sekitar US$'+
    extra.toLocaleString('id-ID',{minimumFractionDigits:2,maximumFractionDigits:4})+'.':'';
  const detail=kind==='blocked'?notice.reason || 'Periksa status sewa di Vanta.':
    (kind==='renewed'?'':'Sewa otomatis bertambah '+minutes+' menit jika tugas belum selesai. ')+cost;
  const message=parts.join(' · ')+'. Batas pukul '+until+' WIB. '+detail;
  // Older service workers also treat warnings as informational, with no decision actions.
  return JSON.stringify({jobId:job.id,workflow:workflowFor(job),lease:kind,warning:'lease-'+kind,
    title,message,stage,progress,minutes,extra,deadline,leadMinutes,expiresAt});
}

function validSubscription(sub) {
  try {
    const u=new URL(sub.endpoint);
    return u.protocol==='https:' && !u.port && !u.username && !u.password && u.pathname.length>1 &&
      providers.some(host=>u.hostname===host || u.hostname.endsWith('.'+host)) &&
      /^[\w-]{87}=?$/.test(sub.keys.p256dh) && /^[\w-]{22}={0,2}$/.test(sub.keys.auth);
  } catch { return false; }
}

export function createRentalNotifications(dir, origin, send=webpush.sendNotification.bind(webpush)) {
  const file=path.join(dir,'notifications.json');
  const state=fs.existsSync(file)?JSON.parse(fs.readFileSync(file)): {vapid:null,devices:[]};
  const inFlight=new Set(),retryAt=new Map();
  const persist=()=>{
    fs.writeFileSync(file+'.new',JSON.stringify(state),{mode:0o600,flush:true});
    fs.renameSync(file+'.new',file);
  };
  function publicKey() {
    if (!state.vapid){ state.vapid=webpush.generateVAPIDKeys();persist(); }
    return state.vapid.publicKey;
  }
  function subscribe(sub) {
    if (!validSubscription(sub)) throw bad('Langganan notifikasi browser tidak valid.');
    const entry=state.devices.find(d=>d.sub.endpoint===sub.endpoint);
    const clean={endpoint:sub.endpoint,keys:{auth:sub.keys.auth,p256dh:sub.keys.p256dh}};
    if (entry?.sub.keys.auth===clean.keys.auth && entry?.sub.keys.p256dh===clean.keys.p256dh) return;
    if (entry) entry.sub=clean;
    else state.devices.push({sub:clean,delivered:{}});
    persist();
  }
  function remove(endpoint) {
    state.devices=state.devices.filter(d=>d.sub.endpoint!==endpoint);persist();
  }
  async function notify(job, offer) {
    if (!origin || !offer) return;
    const transfer=job.state==='transfer', marker=job.id+(transfer?'|mp4':'');
    const payload=JSON.stringify({jobId:job.id,workflow:workflowFor(job),transfer,stage:stageFor(job),progress:job.progress,
      deadline:offer.deadline,minutes:offer.minutes,extra:offer.extraRental,total:offer.projectedTotal});
    return dispatch(marker,offer.deadline,payload);
  }
  async function notifyLease(job,notice){
    if(!origin || !state.devices.length || !currentMarket(job.spec) || job.autoExtend!==true || !notice || job.releasedAt || job.verified ||
        !phases[job.state] || !['reminder','renewed','blocked'].includes(notice.kind) ||
        !Number.isSafeInteger(notice.deadline) || notice.deadline!==job.deadline)return;
    const {kind,deadline}=notice;
    const leadMinutes=notice.leadMinutes===5?5:10;
    const marker=job.id+'|lease|'+kind+'|'+leadMinutes+'|'+deadline;
    // A delayed ten-minute notice must not overtake the five-minute reminder.
    const expiresAt=deadline-(leadMinutes===10?300000:0);
    return dispatch(marker,expiresAt,()=>leasePayload(job,notice,leadMinutes,expiresAt));
  }
  async function warn(job,alert){
    if(!origin || !alert || job.releasedAt)return;
    const marker=job.id+'|'+alert.kind+'|'+alert.at;
    // Delivery on a release failure must work even after the original deadline.
    const expires=alert.kind==='release'?alert.at+86400000:job.deadline;
    const payload=JSON.stringify({jobId:job.id,workflow:workflowFor(job),warning:alert.kind,title:alert.title,
      message:alert.message,instance:job.instance,deadline:expires});
    return dispatch(marker,expires,payload,120);
  }
  async function dispatch(marker,deadlineAt,payload,maxTTL=Infinity){
    await Promise.all(state.devices.map(async device=>{
      const now=Date.now(), endpoint=device.sub.endpoint, key=endpoint+'|'+marker;
      if (device.delivered[marker]===deadlineAt || inFlight.has(key) || retryAt.get(key)>now) return;
      const ttl=Math.min(maxTTL,Math.floor((deadlineAt-now)/1000));
      if(ttl<1)return;
      inFlight.add(key);
      try {
        // A lease notice may be checked on every existing tick. Format once, only when due.
        if(typeof payload==='function')payload=payload();
        await send(device.sub,payload,{TTL:ttl,urgency:'high',timeout:8000,vapidDetails:{subject:origin,...state.vapid}});
        for(const [id,deadline] of Object.entries(device.delivered)) if(deadline<now)delete device.delivered[id];
        device.delivered[marker]=deadlineAt;persist();retryAt.delete(key);
      } catch(e) {
        if ([404,410].includes(e.statusCode)) remove(endpoint);
        else retryAt.set(key,Math.min(deadlineAt,now+30000));
      } finally { inFlight.delete(key); }
    }));
    for (const [key,time] of retryAt) if(time<=Date.now())retryAt.delete(key);
  }
  return {publicKey,subscribe,remove,notify,notifyLease,warn};
}
