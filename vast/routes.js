import express from 'express';
import multer from 'multer';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createHash, randomUUID } from 'node:crypto';
import { pipeline } from 'node:stream/promises';
import { Transform } from 'node:stream';
import { fileURLToPath } from 'node:url';
import { privateMediaKey } from '../private-media-bucket.js';
import { createVastProvider, findGpuOptions, MEMORY_PROFILE, DEFAULT_MAX_HOUR, MAX_MINUTES } from './provider.js';
import { bad, createVastJobs, RETENTION } from './jobs.js';
import { createRentalNotifications } from './notifications.js';
import { models, prepareMedia, compactGraph, revision, verifyOutput } from './workflow.js';

const workerFile = fileURLToPath(new URL('./worker.py',import.meta.url));
const upload = multer({dest:os.tmpdir(),limits:{fileSize:100*1024**2,files:2,fields:3}}).fields([{name:'photo',maxCount:1},{name:'video',maxCount:1}]);
const errorHandler = (err,req,res,next) => {
  if (res.headersSent) return next(err);
  const status = err instanceof multer.MulterError ? 413 : Number(err.status) || 500;
  res.status(status >= 400 && status <= 599 ? status : 500).json({error:err instanceof multer.MulterError?
    'Ukuran atau jumlah berkas melebihi batas.':String(err.message||'Permintaan gagal.').slice(0,420)});
};
function trustedOrigin(env) {
  try {
    const u = new URL(env.VANTA_VAST_ORIGIN || 'https://'+(env.RAILWAY_PUBLIC_DOMAIN || ''));
    if (u.protocol === 'https:' && !u.username && !u.password && u.pathname==='/' &&
        !u.search && !u.hash && /^[a-z0-9.-]+$/i.test(u.hostname)) return u.origin;
  } catch {}
  return null;
}
async function streamMedia(object, req, res) {
  if (!object) throw bad('Berkas kedaluwarsa atau tidak tersedia.',404);
  res.status(object.status || 200).type(object.contentType || 'application/octet-stream');
  if (object.contentLength != null) res.set('Content-Length',String(object.contentLength));
  if (object.contentRange) res.set('Content-Range',object.contentRange);
  res.set('Accept-Ranges','bytes');
  await pipeline(object.body,res);
}

export function createVastStudio({dataDir,media,results,encrypt,decrypt,env=process.env,provider:override,
  prepare=prepareMedia,verify=verifyOutput,watch=true,request=fetch}) {
  const dir=path.join(dataDir,'vast-e3'),vault=path.join(dir,'credential.enc');
  const savedKey=()=>{try {return decrypt(fs.readFileSync(vault,'utf8'));}catch{return null;}};
  const getKey=()=>env.VAST_API_KEY || savedKey();
  const provider=override || createVastProvider(getKey,request,()=>jobs.list()), origin=trustedOrigin(env);
  const viewers=new Set();
  function notifyHistory() {
    for(const res of viewers){
      if(res.destroyed || res.writableEnded){viewers.delete(res);continue;}
      try { if(!res.write('data: changed\n\n'))res.destroy(); }
      catch { viewers.delete(res);res.destroy(); }
    }
  }
  const jobs=createVastJobs({dir,provider,origin,onChange:notifyHistory,resultExists:j=>results.exists(j,{size:j.pendingProof.bytes,sha256:j.sha256})});
  const notifications=createRentalNotifications(dir,origin);
  const owner=express.Router(),worker=express.Router(), receiving=new Set();
  const configured=()=>Boolean(getKey() || override);
  function ready() {
    if (!configured()) throw bad('Hubungkan akun Vast.ai terlebih dahulu.',503);
    if (!origin || !media.ready || !results.ready) throw bad('Alamat Vanta atau penyimpanan media belum siap.',503);
  }
  function owned(req) {const j=jobs.get(req.params.id);if (!j || j.state==='source') throw bad('Tugas tidak ditemukan.',404);return j;}
  function updateLease(j) { void jobs.reconcile(j).catch(()=>{}); }
  owner.use((req,res,next)=>{
    res.set('Cache-Control','private, no-store');
    if (!['GET','HEAD'].includes(req.method) && req.headers['x-vanta-action'] !== 'vast' ) return res.status(403).json({error:'Buka halaman Vast.ai dari Vanta.'});
    if (!['GET','HEAD'].includes(req.method) && req.headers['sec-fetch-site']==='cross-site') return res.sendStatus(403);
    next();
  });
  owner.get('/status',(_req,res)=>res.json({configured:configured(),storage:media.ready && results.ready,
    origin:Boolean(origin),canSaveKey:Boolean(env.APP_MASTER_KEY && !env.VAST_API_KEY),revision}));
  owner.get('/notifications/key',(_req,res)=>res.json({key:notifications.publicKey()}));
  owner.post('/notifications/device',(req,res)=>{
    notifications.publicKey();notifications.subscribe(req.body);res.sendStatus(204);
  });
  owner.delete('/notifications/device',(req,res)=>{notifications.remove(req.body?.endpoint);res.sendStatus(204);});
  owner.post('/jobs/:id/decision',(req,res)=>{
    const j=jobs.decide(owned(req),req.body?.action,req.body?.deadline);
    if(j.state==='releasing')updateLease(j);
    res.json(jobs.publicJob(j));
  });
  owner.post('/credential',async(req,res)=>{
    if (!env.APP_MASTER_KEY || env.VAST_API_KEY) throw bad('Kelola kunci Vast.ai di Railway Variables.',409);
    if (jobs.list().some(j=>j.started && !j.releasedAt)) throw bad('Tunggu sampai sewa aktif dilepas sebelum mengganti akun.',409);
    const value=String(req.body?.key || '').trim();
    if (!/^[\w.-]{16,220}$/.test(value)) throw bad('Format kunci Vast.ai tidak valid.');
    await createVastProvider(()=>value,request).listLabel('vanta-connection-check');
    fs.writeFileSync(vault+'.new',encrypt(value),{mode:0o600,flush:true});
    fs.renameSync(vault+'.new',vault);
    res.json({configured:true});
  });
  function requireReady(req,res,next) {ready();next();}
  async function stageSource(req) {
    const photo=req.files?.photo?.[0], video=req.files?.video?.[0];
    let source;
    try {
      if (!photo || !video || photo.size>20*1024**2) throw bad('Pilih foto sampai 20 MB dan video sampai 100 MB.');
      try { source=await prepare(video,photo); } catch(e) { throw bad(e.message,422); }
      const id=randomUUID(), expiry=Date.now()+RETENTION;
      const sizes=await Promise.all([fs.promises.stat(source.photo),fs.promises.stat(source.video)]);
      const spec={...source.spec,inputBytes:sizes[0].size+sizes[1].size,
        photoName:path.basename(photo.originalname).slice(0,160),videoName:path.basename(video.originalname).slice(0,160)};
      const receipts=await Promise.allSettled([
        media.putFile(privateMediaKey('staged',id,expiry,'reference.bin'),source.photo,'image/png'),
        media.putFile(privateMediaKey('staged',id,expiry,'driving.bin'),source.video,'video/mp4')
      ]);
      for (const r of receipts) if (r.status==='rejected') throw r.reason;
      const [reference,guide]=receipts.map(r=>r.value);
      return jobs.createSource({id,spec,graph:source.graph,photo:reference,video:guide,mediaExpires:expiry});
    } finally {
      await Promise.allSettled([source?.release?.(),...[photo,video].filter(Boolean).map(f=>fs.promises.rm(f.path,{force:true}))]);
    }
  }
  owner.post('/sources',requireReady,upload,async(req,res)=>{
    const src=await stageSource(req);
    res.status(201).json({id:src.id,expires:src.mediaExpires,photoName:src.spec.photoName,videoName:src.spec.videoName});
  });
  owner.post('/quotes',requireReady,upload,async(req,res)=>{
    // Keep the former multipart route available to older tabs. Current clients send only the saved ID.
    const src=req.is('multipart/form-data')?await stageSource(req):jobs.source(req.body?.sourceId);
    const hourly=String(req.body?.maxHour ?? '').trim().replace(',','.');
    const maxHour=hourly?Number(hourly):DEFAULT_MAX_HOUR, maxMinutes=Number(req.body?.maxMinutes ?? MAX_MINUTES);
    if((hourly && !/^\d*\.?\d+$/.test(hourly)) || !Number.isFinite(maxHour) || maxHour<=0)
      throw bad('Masukkan tarif per jam lebih dari nol.');
    if(!Number.isSafeInteger(maxMinutes) || maxMinutes<1 || maxMinutes>MAX_MINUTES)
      throw bad('Pilih lama sewa 1–60 menit.');
    const recent=Array.isArray(req.body?.recent)?req.body.recent.slice(-300).filter(x=>typeof x==='string' && /^\d{1,18}:[12]$/.test(x)):[];
    const {offer,choices,repeated,alternatives,availability}=await findGpuOptions(provider,src.spec,maxHour,maxMinutes,null,recent);
    jobs.source(src.id);
    if(!offer){
      if(req.body?.includeAlternatives===true)return res.json({state:'no_match',maxHour,maxMinutes,alternatives,availability});
      throw bad('Belum ada GPU dengan transfer gratis dalam batas tarif ini. Anda bisa mencari lagi memakai referensi yang sama.',409);
    }
    const j=jobs.createQuote({sourceId:src.id,spec:src.spec,photo:src.photo,video:src.video,
      mediaExpires:src.mediaExpires ?? src.created+RETENTION,graph:jobs.graph(src),offer,choices,maxHour,maxMinutes});
    res.status(201).json({...jobs.publicJob(j),repeated});
  });
  owner.post('/jobs/:id/generate',async(req,res)=>{ready();const selected=owned(req);
    if(!selected.started && selected.maxMinutes>MAX_MINUTES)
      throw bad('Batas penawaran lama berubah. Tekan Cari GPU dengan referensi tersimpan.',410);
    const previousId=req.body?.offerId ?? selected.offer?.id;
    try {
      const j=await jobs.generate(selected,req.body?.quoteVersion ?? 1,req.body?.refreshOnly===true,req.body?.offerId);
      console.info('Vanta E v3 Generate',JSON.stringify({job:j.id.slice(0,8),state:j.state,version:j.quoteVersion,
        started:Boolean(j.started),instanceConfirmed:Boolean(j.instance),offerChanged:previousId!==j.offer?.id,notice:j.notice || undefined}));
      res.status(j.started?202:200).json(jobs.publicJob(j));
    } catch(error) {
      console.warn('Vanta E v3 Generate',JSON.stringify({job:selected.id.slice(0,8),state:selected.state,
        status:error.status || 500,providerStatus:error.providerStatus}));
      throw error;
    }
  });
  owner.post('/jobs/:id/cancel',(req,res)=>{const j=owned(req);jobs.cancel(j);updateLease(j);res.json(jobs.publicJob(j));});
  // Only signal changes. Job data is fetched through the usual authenticated history request.
  owner.get('/history/events',(req,res)=>{
    res.set({'Content-Type':'text/event-stream','Cache-Control':'private, no-store, no-transform','X-Accel-Buffering':'no'});
    res.flushHeaders();
    res.write('retry: 3000\ndata: snapshot\n\n');
    viewers.add(res);
    const heartbeat=setInterval(()=>{if(!res.write(': keepalive\n\n'))res.end();},20000);
    heartbeat.unref();
    res.once('close',()=>{clearInterval(heartbeat);viewers.delete(res);});
  });
  owner.get('/jobs',(_req,res)=>res.json({jobs:jobs.list().filter(j=>j.started || j.state==='quoted' || j.state==='expired').filter((j,index)=>index<80 || (j.started && !j.releasedAt)).map(jobs.publicJob)}));
  owner.get('/jobs/:id/video',async(req,res)=>{
    const j=owned(req);if(!j.verified)throw bad('MP4 belum diterima Vanta.',404);
    if(req.query.download==='1')res.attachment('Vanta-E3-60fps-'+j.taskId+'.mp4');
    await streamMedia(await results.open(j,req.headers.range),req,res);
  });
  owner.use(errorHandler);
  worker.use('/:id',(req,res,next)=>{
    res.set('Cache-Control','private, no-store');
    const j=jobs.get(req.params.id), header=req.headers.authorization || '';
    if (!header.startsWith('Bearer ') || !jobs.authorize(j,header.slice(7))) return res.sendStatus(403);
    req.vastJob=j;next();
  });
  worker.get('/:id/worker.py',(_req,res)=>res.type('text/plain').sendFile(workerFile));
  worker.get('/:id/compact_nodes.py',(_req,res)=>res.type('text/plain').sendFile(fileURLToPath(new URL('./compact_nodes.py',import.meta.url))));
  worker.get('/:id/manifest',(req,res)=>{
    const j=req.vastJob, compact=j.offer.memoryProfile===MEMORY_PROFILE;
    const graph=jobs.graph(j);
    res.json({revision,gpuCount:j.offer.gpuCount ?? 1,memoryProfile:compact?MEMORY_PROFILE:null,compact16:compact && j.offer.compact16,
      graph:compact?compactGraph(graph,j.spec,j.offer.compact16):graph,models,spec:j.spec,
      photo:{sha256:j.photo.sha256},video:{sha256:j.video.sha256}});
  });
  for (const role of ['photo','video']) worker.get('/:id/'+role,async(req,res)=>{
    await streamMedia(await media.open(req.vastJob[role].key,req.headers.range),req,res);
  });
  worker.post('/:id/event',(req,res)=>{
    const j=req.vastJob;jobs.event(j,req.body?.stage,String(req.body?.detail || ''),req.body?.progress);
    res.json({ok:true});if(j.state==='releasing')updateLease(j);
  });
  worker.put('/:id/result',async(req,res)=>{
    const j=req.vastJob, sha=String(req.headers['x-content-sha256'] || '');
    if (!/^[a-f0-9]{64}$/.test(sha)) throw bad('Checksum MP4 wajib diisi.');
    if (j.verified && j.sha256===sha) return res.json({received:true});
    if (j.state==='releasing' || j.verified) throw bad('Tugas sudah ditutup.',410);
    if (receiving.has(j.id)) throw bad('Transfer sebelumnya masih diproses.',409);
    const limit=4*1024**3, length=Number(req.headers['content-length']);
    if (!Number.isSafeInteger(length) || length<=0 || length>limit) throw bad('Ukuran MP4 tidak valid.',413);
    receiving.add(j.id);
    const tmp=path.join(os.tmpdir(),'vanta-vast-'+randomUUID()+'.mp4');
    try {
      let size=0;const hash=createHash('sha256');
      const check=new Transform({transform(chunk,_enc,cb){size+=chunk.length;hash.update(chunk);
        if(size>length)return cb(bad('MP4 melebihi ukuran kiriman.',413));cb(null,chunk);}});
      await pipeline(req,check,fs.createWriteStream(tmp,{flags:'wx',mode:0o600}));
      if(size!==length || hash.digest('hex')!==sha)throw bad('Checksum atau ukuran MP4 tidak sesuai.',422);
      let verified;try {verified=await verify(tmp,j.spec);}catch(e){throw bad(e.message,422);}
      if (j.state==='releasing') throw bad('Sewa sudah ditutup.',410);
      if (j.sha256 && j.sha256!==sha) throw bad('MP4 percobaan ulang berbeda.',409);
      jobs.save(j,{state:'returning',pendingProof:{...verified,bytes:size},sha256:sha,finishedAt:j.finishedAt || new Date().toISOString()});
      await results.mirror(j,{sourceFile:tmp,sha256:sha,size});
      if (!await results.exists(j,{size,sha256:sha})) throw bad('Salinan MP4 di Vanta belum terkonfirmasi.',503);
      jobs.save(j,{state:'releasing',error:null,pendingProof:null,verified:{...verified,bytes:size}});
      res.json({received:true});updateLease(j);
    } finally {receiving.delete(j.id);await fs.promises.rm(tmp,{force:true});}
  });
  worker.use(errorHandler);
  if(watch){
    const poll=()=>{
      for (const j of jobs.list()){
        const decision=jobs.decisionOffer(j);
        if(decision)void notifications.notify(j,decision).catch(()=>{});
      }
      return jobs.tick();
    };
    setInterval(()=>void poll().catch(()=>{}),20000).unref();
    void poll().catch(()=>{});
  }
  return {owner,worker,jobs,revision};
}
