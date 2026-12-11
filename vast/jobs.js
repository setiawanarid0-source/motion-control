import fs from 'node:fs';
import { fitsBudget } from './provider.js';
import path from 'node:path';
import { createHash, randomBytes, randomUUID, timingSafeEqual } from 'node:crypto';

export const RETENTION = 72 * 3600000;
export const QUOTE_LIFE = 5 * 60000;
export const bad = (message, status = 400) => Object.assign(Error(message), {status});
const uuid = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/;
const terminal = new Set(['done','failed','expired']);
const phases = new Set(['setup','render','rife','encode','transfer','failed']);
const timedPhases = new Set(['boot','setup','render','rife','encode','transfer']);
const digest = value => createHash('sha256').update(value).digest('hex');

export function createVastJobs({dir, provider, origin, resultExists=async()=>false, clock=Date.now}) {
  fs.mkdirSync(dir,{recursive:true,mode:0o700});
  const jobs = new Map(), busy = new Set(), polling = new Set();
  for (const name of fs.readdirSync(dir)) {
    if (!uuid.test(name)) continue;
    const file = path.join(dir,name,'job.json');
    if (fs.existsSync(file)) {
      const j = JSON.parse(fs.readFileSync(file));
      if (j.id !== name) throw Error('Identitas catatan Vast.ai tidak cocok.');
      jobs.set(j.id,j);
    }
  }
  function save(j, patch={}) {
    if (patch.state && patch.state!==j.state) {
      const now=clock();
      if (j.phaseStarted!=null && timedPhases.has(j.state)) {
        j.phaseMs ??= {};
        j.phaseMs[j.state]=(j.phaseMs[j.state] || 0)+Math.max(0,now-j.phaseStarted);
      }
      j.phaseStarted=timedPhases.has(patch.state)?now:null;
    }
    Object.assign(j,patch);
    const root = path.join(dir,j.id);
    fs.mkdirSync(root,{recursive:true,mode:0o700});
    fs.writeFileSync(path.join(root,'job.new'), JSON.stringify(j),{mode:0o600,flush:true});
    fs.renameSync(path.join(root,'job.new'),path.join(root,'job.json'));
    jobs.set(j.id,j);
    return j;
  }
  function createQuote({id=randomUUID(),offer,spec,graph,photo,video,maxHour,maxMinutes}) {
    const j = {id,created:clock(),expires:clock()+QUOTE_LIFE,state:'quoted',spec,offer,maxHour,maxMinutes,
      photo,video,resultSource:'vast-comfy-v1',taskId:BigInt('0x'+randomBytes(9).toString('hex')).toString().padStart(22,'0'),
      label:'vanta-e3-'+id};
    fs.mkdirSync(path.join(dir,id),{recursive:true,mode:0o700});
    fs.writeFileSync(path.join(dir,id,'graph.json'),JSON.stringify(graph),{mode:0o600,flush:true});
    return save(j);
  }
  function get(id) { return jobs.get(id); }
  function graph(j) { return JSON.parse(fs.readFileSync(path.join(dir,j.id,'graph.json'))); }
  function authorize(j, token) {
    if (!j?.tokenHash || typeof token !== 'string' || token.length !== 43) return false;
    if (j.releasedAt || clock() > j.deadline + 60000 || terminal.has(j.state)) return false;
    return timingSafeEqual(Buffer.from(j.tokenHash,'hex'),Buffer.from(digest(token),'hex'));
  }
  async function generate(j) {
    if (!j) throw bad('Penawaran tidak ditemukan.',404);
    if (busy.has(j.id) || j.started) return j;
    if (j.state !== 'quoted' || j.expires <= clock()) throw bad('Penawaran kedaluwarsa. Cari GPU lagi.',409);
    if (!origin) throw bad('Alamat pengiriman Vanta belum tersedia.',503);
    busy.add(j.id);
    try {
      if (!fitsBudget(j.offer,j.maxMinutes)) {
        save(j,{state:'expired'});
        throw bad('Cari GPU lagi untuk memeriksa kompatibilitas dan anggaran penawaran ini.',409);
      }
      const [offer] = await provider.search(j.spec,j.maxHour,j.offer.id,j.maxMinutes);
      if (!fitsBudget(offer,j.maxMinutes) || offer.estimatedCost > j.offer.estimatedCost || offer.id !== j.offer.id || offer.machineId !== j.offer.machineId ||
          offer.hour > j.offer.hour || offer.ingress > j.offer.ingress || offer.egress > j.offer.egress || j.expires <= clock()) {
        save(j,{state:'expired'});
        throw bad('Penawaran atau harga berubah. Cari GPU lagi sebelum menyewa.',409);
      }
      const token = randomBytes(32).toString('base64url');
      // An intent is durable before the only non-idempotent provider call. On uncertain response, reconcile by label.
      save(j,{state:'renting',started:clock(),deadline:clock()+j.maxMinutes*60000,offer,tokenHash:digest(token)});
      try {
        const instance = await provider.rent(offer,j.label,origin+'/api/vast-worker/'+j.id,token);
        save(j,{instance,...(j.state === 'renting'?{state:'boot'}:{})});
      } catch(e) {
        if ([400,401,402,403,404,410,422,429].includes(e.providerStatus)) {
          save(j,{state:'failed',error:e.message,releasedAt:clock(),tokenHash:null,definitelyRejected:true});
        } else if (j.state === 'renting') save(j,{state:'reconcile'});
      }
      return j;
    } finally { busy.delete(j.id); }
  }
  function event(j, stage, detail) {
    if (!phases.has(stage)) throw bad('Tahap worker tidak valid.');
    if (j.state === 'returning' || j.state === 'releasing' || j.verified) return;
    if (stage === 'failed') save(j,{state:'releasing',error:(detail || 'Worker melaporkan kegagalan.').slice(0,380)});
    else save(j,{state:stage,lastWorker:clock()});
  }
  function cancel(j) {
    if (!j?.started || terminal.has(j.state) || j.verified) return;
    save(j,{state:'releasing',error:'Render dihentikan oleh pemilik.'});
  }
  function publicJob(j) {
    const end = j.releasedAt || clock();
    const billedMs = j.started && !j.definitelyRejected && j.state!=='unconfirmed' ? Math.max(0,end-j.started) : 0;
    const phaseMs={...j.phaseMs};
    if (j.phaseStarted!=null && timedPhases.has(j.state))
      phaseMs[j.state]=(phaseMs[j.state] || 0)+Math.max(0,end-j.phaseStarted);
    return {id:j.id,state:j.state,phaseMs,created:j.created,expires:j.expires,offer:j.offer,spec:j.spec,maxMinutes:j.maxMinutes,
      started:j.started,deadline:j.deadline,instance:j.instance,releasedAt:j.releasedAt,
      error:j.error,billedMs,estimatedRental:billedMs/3600000*j.offer.hour,charges:j.charges,chargesAt:j.chargesAt,
      output:j.verified?{...j.verified,url:'/api/vast/jobs/'+j.id+'/video',expires:Date.parse(j.finishedAt)+RETENTION}:null};
  }
  async function reconcile(j) {
    if (j.state === 'unconfirmed' && clock() - (j.orphanCheck || 0) < 300000) return;
    if (!j.started || terminal.has(j.state) || busy.has(j.id) || polling.has(j.id)) return;
    polling.add(j.id);
    try {
      // Resume across a restart after S3 accepted the verified file but before the local receipt was committed.
      if (j.pendingProof && !j.verified && await resultExists(j))
        save(j,{verified:j.pendingProof,pendingProof:null,state:'releasing',error:null});
      if (clock() >= j.deadline && !j.verified && j.state !== 'releasing') {
        save(j,{state:'releasing',error:'Batas waktu sewa tercapai.'});
      }
      if (!j.instance) {
        const matches = await provider.listLabel(j.label);
        if (!matches.length) {
          if (!j.missingSince) save(j,{missingSince:clock()});
          // The account has repeatedly confirmed no matching lease since the uncertain create.
          if (clock() - j.missingSince > 10*60000 && clock() >= j.deadline)
            save(j,{state:'unconfirmed',error:'Vast.ai belum menemukan sewa ini. Vanta tetap memeriksa nomor pemesanan.',orphanCheck:clock()});
          return;
        }
        save(j,{instance:matches[0].id,...(['renting','reconcile'].includes(j.state)?{state:'boot'}:{})});
      }
      if (j.state === 'releasing' || j.state === 'unconfirmed' || j.verified) {
        await provider.destroy(j.instance);
        save(j,{state:j.verified?'done':'failed',releasedAt:clock(),tokenHash:null});
      } else if (clock() - (j.lastProbe || j.started) > 60000) {
        const [instance] = await provider.listLabel(j.label);
        save(j,{lastProbe:clock()});
        if (!instance || ['exited','offline','stopped','error'].includes(instance.actual_status))
          save(j,{state:'releasing',error:'Worker Vast.ai terputus sebelum Vanta menerima MP4.'});
      }
    } finally { polling.delete(j.id); }
  }
  async function tick() {
    const now=clock();
    for (const j of jobs.values()) {
      if (j.state==='quoted' && now>=j.expires) save(j,{state:'expired'});
      if (terminal.has(j.state) && now-(j.releasedAt || j.created)>RETENTION) {
        fs.rmSync(path.join(dir,j.id),{recursive:true,force:true});jobs.delete(j.id);continue;
      }
      if (j.instance && j.releasedAt && now-(j.lastChargeQuery || 0)>3600000 && !polling.has(j.id)) {
        save(j,{lastChargeQuery:now});
        try { const amount=await provider.charges(j.instance,j.started);
          if (amount != null) save(j,{charges:amount,chargesAt:now}); } catch { /* Billing can settle later. */ }
      }
      try { await reconcile(j); } catch { /* Account and host outages are retried against the same lease. */ }
    }
  }
  return {createQuote,get,graph,authorize,generate,event,cancel,save,publicJob,reconcile,tick,
    list:()=>[...jobs.values()].sort((a,b)=>b.created-a.created)};
}
