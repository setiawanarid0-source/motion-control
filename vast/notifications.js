import fs from 'node:fs';
import path from 'node:path';
import webpush from 'web-push';
import {bad} from './jobs.js';

const providers=['fcm.googleapis.com','push.services.mozilla.com','push.apple.com','notify.windows.com'];
const phases={boot:'Menyalakan GPU',setup:'Menyiapkan model',render:'Merender Akatz',rife:'Interpolasi RIFE',encode:'Menyimpan MP4',transfer:'Mengirim MP4',returning:'Memeriksa MP4'};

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
    const payload=JSON.stringify({jobId:job.id,transfer,stage:phases[job.state],progress:job.progress,
      deadline:offer.deadline,minutes:offer.minutes,extra:offer.extraRental,total:offer.projectedTotal});
    return dispatch(marker,offer.deadline,payload);
  }
  async function warn(job,alert){
    if(!origin || !alert || job.releasedAt)return;
    const marker=job.id+'|'+alert.kind+'|'+alert.at;
    // Delivery on a release failure must work even after the original deadline.
    const expires=alert.kind==='release'?alert.at+86400000:job.deadline;
    const payload=JSON.stringify({jobId:job.id,warning:alert.kind,title:alert.title,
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
  return {publicKey,subscribe,remove,notify,warn};
}
