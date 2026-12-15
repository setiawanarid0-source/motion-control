import express from 'express';
import multer from 'multer';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { pipeline } from 'node:stream/promises';
import { confirmed, createDelivery, canReceiveOutput } from './delivery.js';
import { fileURLToPath } from 'node:url';
import { privateMediaKey } from '../private-media-bucket.js';
import { createVastProvider, findGpuOptions, MEMORY_PROFILE, DEFAULT_MAX_HOUR, DEFAULT_MINUTES, validLeaseMinutes } from './provider.js';
import { bad, createVastJobs, RETENTION } from './jobs.js';
import { createRentalNotifications } from './notifications.js';
import { photoRequirements } from './photo-grid.js';
import { ojMinimum } from './oj-market.js';
import {textureDelivery} from './texture-e.js';
import {ojRevision,priorOJ,isOJ,ojRecipe,ojSettings,ojDelivery,ojManifest,prepareOJ} from './openjutsu.js';
import { revision as poseRevision,relayDelivery,priorMotionRevision,photoRelayRevision,fixedRelayRevision } from './relay.js';
import { models, relayModels, motionModels, textureRevision, prepareMedia, compactGraph, revision, verifyOutput, restoreStagedMedia } from './workflow.js';

const packages = JSON.parse(fs.readFileSync(new URL('./runtime/deps.json',import.meta.url),'utf8'));
const workerFile = fileURLToPath(new URL('./worker.py',import.meta.url));
const mediaUpload=mb=>multer({dest:os.tmpdir(),limits:{fileSize:mb*1024**2,files:2,fields:6}})
  .fields([{name:'photo',maxCount:1},{name:'video',maxCount:1}]);
const standardUpload=mediaUpload(100),ojUpload=mediaUpload(512);
const upload=(req,res,next)=>(req.query.workflow==='openjutsu'?ojUpload:standardUpload)(req,res,next);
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
  const provider=override || createVastProvider(getKey,request,()=>jobs.performanceHistory()), origin=trustedOrigin(env);
  const viewers=new Set();
  function notifyHistory() {
    for(const res of viewers){
      if(res.destroyed || res.writableEnded){viewers.delete(res);continue;}
      try { if(!res.write('data: changed\n\n'))res.destroy(); }
      catch { viewers.delete(res);res.destroy(); }
    }
  }
  const notifications=createRentalNotifications(dir,origin);
  async function preflight(j) {
    ready();
    // Reserve for the largest supported MP4 until the worker reports the actual dimensions.
    if(!canReceiveOutput(dir,j.spec.unprobed?{width:1088,height:4096,outputFrames:7200}:j.spec))
      throw bad('GPU belum disewa. Ruang penerimaan MP4 di Vanta tidak cukup untuk estimasi video ini.',409);
    // Check both object receipts again without downloading the user's media.
    // The worker independently hashes the downloaded bytes before generation.
    try{
      await Promise.all([j.photo,j.video].map(file=>{
        if(!(file?.size>0) || !/^[a-f0-9]{64}$/.test(file.sha256))throw Error();
        return media.verify(file);
      }));
    }catch{
      throw bad('GPU belum disewa. Vanta belum bisa memverifikasi foto dan video tersimpan. Coba lagi atau unggah ulang referensi.',409);
    }
    // Some API keys cannot read billing. A known insufficient balance, unlike
    // missing read permission, must stop the order before incurring any cost.
    if(provider.accountCredit){
      try{return (await provider.accountCredit()).amount;}
      catch(error){
        if(error.providerStatus===401)throw bad('GPU belum disewa. Periksa kunci Vast.ai.',409);
        if(error.providerStatus===402)throw bad('GPU belum disewa. Saldo Vast.ai tidak cukup.',409);
      }
    }
  }
  const jobs=createVastJobs({dir,provider,origin,watch,preflight,onChange:notifyHistory,resultExists:j=>!j.upload && confirmed(results,j),
    onLease:(j,notice)=>{if(watch)void notifications.notifyLease(j,notice).catch(()=>{});},
    onAlert:(j,alert)=>{if(watch)void notifications.warn(j,alert).catch(()=>{});}});
  const owner=express.Router(),worker=express.Router();
  const delivery=createDelivery({dir,jobs,results,verify,updateLease});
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
  owner.get('/openjutsu/history',(req,res)=>res.json(jobs.ojHistory({limit:req.query.limit,offset:req.query.offset})));
  owner.get('/status',(_req,res)=>res.json({configured:configured(),storage:media.ready && results.ready,
    origin:Boolean(origin),canSaveKey:Boolean(env.APP_MASTER_KEY && !env.VAST_API_KEY),revision,openJutsuRevision:ojRevision}));
  // This is separate from readiness and pricing. A restricted billing key must not block rendering.
  function creditIssue(reason) {
    if(reason?.providerStatus===403)return 'denied';
    if(reason?.providerStatus===401)return 'invalid';
    if(reason?.providerStatus===429)return 'busy';
    return 'unavailable';
  }
  let creditRead,credentialVersion=0;
  async function readCredit() {
    const now=Date.now();
    const [credit,usage]=await Promise.allSettled([provider.accountCredit(),provider.dailyCharges(now)]);
    return {
      checkedAt:now,
      credit:credit.status==='fulfilled'?credit.value.amount:null,
      creditField:credit.status==='fulfilled'?credit.value.field:null,
      creditIssue:credit.status==='rejected'?creditIssue(credit.reason):null,
      instanceCost:usage.status==='fulfilled'?usage.value:null,
      usageIssue:usage.status==='rejected'?creditIssue(usage.reason):null
    };
  }
  owner.get('/credit',async(_req,res)=>{
    if(!configured())throw bad('Pasang API key Vast.ai terlebih dahulu.',409);
    const version=credentialVersion;
    const pending=creditRead ??= readCredit();
    try {
      const result=await pending;
      if(version!==credentialVersion)throw bad('Akun berubah. Perbarui saldo.',409);
      res.json(result);
    } finally {
      if(creditRead===pending)creditRead=null;
    }
  });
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
    credentialVersion++;
    creditRead=null;
    res.json({configured:true});
  });
  function requireReady(req,res,next) {ready();next();}
  // Old uploads are immutable. Avoid re-downloading and decoding them
  // for each follow-up scan. No bytes or credentials enter this cache.
  const restored=new WeakMap();
  function settings(req){
    const name=req.body?.workflow??req.query.workflow;
    if(name==null||name==='akatz')return null;
    if(name!=='openjutsu')throw bad('Workflow Vast.ai tidak dikenal.');
    try{return ojSettings(req.body);}catch(error){throw bad(error.message);}
  }
  function checkOjPriceFields(body){
    // An old tab may still send a spending limit. Never silently ignore it.
    if([body?.maxBudget,body?.maxHour].some(v=>v!=null && String(v).trim()))
      throw bad('Formulir OpenJutsu sudah diperbarui. Muat ulang halaman dan pilih GPU lagi.',409);
  }
  async function planFor(src,options){
    if(options){
      // Raw media stays in storage. Only the signed Vast worker probes it.
      const plan=ojRecipe(options);
      for(const key of ['inputBytes','photoName','videoName'])plan.spec[key]=src.spec[key];
      return plan;
    }
    if(src.spec.revision===revision)return {spec:src.spec,graph:jobs.graph(src)};
    if(!restored.has(src)){
      const pending=restoreStagedMedia(src,media).catch(error=>{restored.delete(src);throw error;});
      restored.set(src,pending);
    }
    return restored.get(src);
  }
  async function stageSource(req) {
    const photo=req.files?.photo?.[0], video=req.files?.video?.[0];
    let source;
    try {
      const options=settings(req),limit=options?512:100;
      if (!photo || !video || photo.size>20*1024**2 || video.size>limit*1024**2)
        throw bad('Pilih foto sampai 20 MB dan video sampai '+limit+' MB.');
      try { source=options?await prepareOJ(video,photo,options):await prepare(video,photo); } catch(e) { throw bad(e.message,422); }
      const id=randomUUID(), expiry=Date.now()+RETENTION;
      const sizes=await Promise.all([fs.promises.stat(source.photo),fs.promises.stat(source.video)]);
      const spec={...source.spec,inputBytes:sizes[0].size+sizes[1].size,
        photoName:path.basename(photo.originalname).slice(0,160),videoName:path.basename(video.originalname).slice(0,160)};
      spec.requirements=photoRequirements(spec);
      const receipts=await Promise.allSettled([
        media.putFile(privateMediaKey('staged',id,expiry,'reference.bin'),source.photo,options?'application/octet-stream':'image/png'),
        media.putFile(privateMediaKey('staged',id,expiry,'driving.bin'),source.video,options?'application/octet-stream':'video/mp4')
      ]);
      for (const r of receipts) if (r.status==='rejected') throw r.reason;
      const [reference,guide]=receipts.map(r=>r.value);
      return jobs.createSource({id,spec,graph:source.graph,photo:reference,video:guide,mediaExpires:expiry});
    } finally {
      await Promise.allSettled([source?.release?.(),...[photo,video].filter(Boolean).map(f=>fs.promises.rm(f.path,{force:true}))]);
    }
  }
  function receipt(src){
    return {id:src.id,...(isOJ(src.spec)?{openJutsu:true,unprobed:src.spec.unprobed,resolution:src.spec.resolution,native1080:src.spec.native1080,
      photoWidth:src.spec.photoWidth,photoHeight:src.spec.photoHeight,width:src.spec.width,height:src.spec.height}:{}),...(src.spec.revision===revision?{native1080:true,photoWidth:src.spec.photoWidth,photoHeight:src.spec.photoHeight,width:src.spec.width,height:src.spec.height}:{}),expires:src.mediaExpires ?? src.created+RETENTION,duration:src.spec.duration,
      photoName:src.spec.photoName,videoName:src.spec.videoName};
  }
  owner.get('/sources/:id',(req,res)=>res.json(receipt(jobs.source(req.params.id))));
  owner.post('/sources',requireReady,upload,async(req,res)=>{
    res.status(201).json(receipt(await stageSource(req)));
  });
  owner.post('/quotes',requireReady,upload,async(req,res)=>{
    // Keep the former multipart route available to older tabs. Current clients send only the saved ID.
    const src=req.is('multipart/form-data')?await stageSource(req):jobs.source(req.body?.sourceId);
    const options=settings(req);
    if(options){
      checkOjPriceFields(req.body);
      // Never apply new paid terms to a quote from an older page.
      if(req.body?.autoExtend!==true)throw bad('Aturan perpanjangan OpenJutsu berubah. Muat ulang halaman dan cari GPU lagi.',409);
    }
    // Older clients explicitly rented by hourly rate alone. Never silently
    // reinterpret their saved limit as an unlimited hourly search.
    const hasBudget=!options && Object.hasOwn(req.body ?? {},'maxBudget');
    const budget=String(req.body?.maxBudget ?? '').trim().replace(',','.');
    const maxBudget=hasBudget?Number(budget):undefined;
    if(hasBudget && (!['number','string'].includes(typeof req.body.maxBudget) ||
        !/^(?:\d+|\d*\.\d{1,2})$/.test(budget) ||
        !(maxBudget>0) || !Number.isSafeInteger(Math.round(maxBudget*100))))
      throw bad('Isi anggaran total dalam USD dengan maksimal dua angka desimal.');
    const hourly=String(req.body?.maxHour ?? '').trim().replace(',','.');
    const maxHour=options?null:(hourly?Number(hourly):hasBudget?null:DEFAULT_MAX_HOUR);
    const requested=req.body?.maxMinutes===undefined?DEFAULT_MINUTES:req.body.maxMinutes;
    const maxMinutes=typeof requested==='string' && /^\d+$/.test(requested.trim())?Number(requested):requested;
    if((req.body?.maxHour!=null && !['number','string'].includes(typeof req.body.maxHour)) ||
        (hourly && (!/^\d*\.?\d+$/.test(hourly) || !Number.isFinite(maxHour) || maxHour<=0)))
      throw bad('Masukkan tarif per jam lebih dari nol.');
    if(!validLeaseMinutes(maxMinutes))
      throw bad('Isi batas sewa dalam menit bulat, misalnya 60, 90 atau 120.');
    const recent=Array.isArray(req.body?.recent)?req.body.recent.slice(-300).filter(x=>typeof x==='string' && /^\d{1,18}:[12]$/.test(x)):[];
    // Only a new quote may change recipes. Keep running leases on their saved graph.
    const {spec,graph}=await planFor(src,options);
    // Validate the complete saved binding before searching, even if a quote
    // was restored from a former release. No provider action on a mismatch.
    if(isOJ(spec))ojDelivery(graph,spec);
    else textureDelivery(graph,spec);
    spec.requirements=photoRequirements(spec);
    const {offer,choices,repeated,alternatives,availability}=await findGpuOptions(provider,spec,maxHour,maxMinutes,null,recent,undefined,maxBudget);
    jobs.source(src.id);
    if(!offer){
      if(watch && options && availability?.scan)console.info('OpenJutsu no match',JSON.stringify(availability.scan));
      if(req.body?.includeAlternatives===true)return res.json({state:'no_match',maxHour,maxBudget,maxMinutes,alternatives,availability,
        photoTarget:{native1080:spec.native1080,photoWidth:spec.photoWidth,photoHeight:spec.photoHeight,width:spec.width,height:spec.height,requirements:spec.requirements}});
      if(options)throw bad('Belum ada GPU OpenJutsu yang memenuhi syarat. Coba lagi dengan referensi yang sama.',409);
      throw bad('Belum ada GPU dengan transfer gratis dalam batas tarif ini. Anda bisa mencari lagi memakai referensi yang sama.',409);
    }
    const j=jobs.createQuote({sourceId:src.id,spec,photo:src.photo,video:src.video,
      mediaExpires:src.mediaExpires ?? src.created+RETENTION,graph,offer,choices,maxHour,maxBudget,maxMinutes,
      autoExtend:!!options && req.body.autoExtend===true});
    if(watch && options){
      // Record the completed market read without logging the source, job or account.
      const scan=offer.comparison?.scan;
      console.info('OpenJutsu offers',JSON.stringify({requests:scan?.requests,received:scan?.received,
        compatible:scan?.compatible,partial:scan?.incomplete,
        choices:choices.map(({vramClass,machineId,hour,name,diskBW,reliability,comparison})=>
          ({vramClass,machineId,hour,gpu:name,diskBW,reliability,eligible:comparison?.eligible}))}));
    }
    res.status(201).json({...jobs.publicJob(j),repeated});
  });
  owner.post('/jobs/:id/generate',async(req,res)=>{ready();const selected=owned(req);
    if(!selected.started && isOJ(selected.spec)){
      checkOjPriceFields(req.body);
      if(selected.spec.revision===priorOJ)throw bad('Versi OpenJutsu berubah. Cari GPU lagi dengan referensi tersimpan.',410);
      if(req.body?.workflow!=='openjutsu')throw bad('Pilih OpenJutsu dan cari GPU lagi.',409);
      if(selected.autoExtend!==true || req.body?.autoExtend!==true)
        throw bad('Penawaran lama belum mencakup perpanjangan otomatis. Muat ulang halaman dan cari GPU lagi.',409);
      const {role,resolution}=settings(req);
      if(role!==selected.spec.role || resolution!==selected.spec.resolution)
        throw bad('Pengaturan OpenJutsu berubah. Cari GPU lagi.',409);
      ojDelivery(jobs.graph(selected),selected.spec);
    }else if(!selected.started && req.body?.workflow==='openjutsu'){
      throw bad('Penawaran ini untuk workflow lain. Cari GPU lagi.',409);
    }
    if(!selected.started && !isOJ(selected.spec) && selected.spec.revision!==revision)
      throw bad('Workflow sudah diperbarui ke Akatz Motion Control 1080p. Cari GPU lagi dengan referensi tersimpan.',410);
    if(!selected.started && !isOJ(selected.spec))textureDelivery(jobs.graph(selected),selected.spec);
    const previousId=req.body?.offerId ?? selected.offer?.id;
    try {
      const j=await jobs.generate(selected,req.body?.quoteVersion ?? 1,req.body?.refreshOnly===true,req.body?.offerId);
      console.info('Vanta Akatz Generate',JSON.stringify({job:j.id.slice(0,8),revision:j.spec?.revision,state:j.state,version:j.quoteVersion,
        started:Boolean(j.started),instanceConfirmed:Boolean(j.instance),offerChanged:previousId!==j.offer?.id,notice:j.notice || undefined}));
      res.status(j.started?202:200).json({...jobs.publicJob(j),existingRental:j.id!==selected.id});
    } catch(error) {
      console.warn('Vanta Akatz Generate',JSON.stringify({job:selected.id.slice(0,8),state:selected.state,
        status:error.status || 500,providerStatus:error.providerStatus}));
      throw error;
    }
  });
  owner.post('/jobs/:id/start',async(req,res)=>{
    ready();
    const j=await jobs.startExisting(owned(req),req.body?.instance);
    res.json(jobs.publicJob(j));
  });
  owner.post('/jobs/:id/cancel',(req,res)=>{const j=owned(req);jobs.cancel(j);updateLease(j);res.json(jobs.publicJob(j));});
  owner.post('/jobs/:id/charges',async(req,res)=>{
    const j=owned(req);
    if(!j.started)throw bad('Sewa belum dimulai.',409);
    res.json(jobs.publicJob(await jobs.refreshCharges(j,true)));
  });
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
    if(req.query.download==='1')res.attachment((isOJ(j.spec)?'Vanta-OpenJutsu-Advanced-60fps-':[poseRevision,priorMotionRevision,photoRelayRevision,fixedRelayRevision].includes(j.spec.revision)?'Vanta-Akatz-Relay-60fps-':[revision,textureRevision].includes(j.spec.revision)?'Vanta-Tekstur-E-60fps-':'Vanta-E3-60fps-')+j.taskId+'.mp4');
    const copy=delivery.local(j);
    if(copy)return res.type('video/mp4').sendFile(copy,{cacheControl:false});
    await streamMedia(await results.open(j,req.headers.range),req,res);
  });
  owner.use(errorHandler);
  worker.get('/:id/receipt',(req,res)=>{
    res.set('Cache-Control','private, no-store');
    const j=jobs.get(req.params.id), header=req.headers.authorization || '';
    if(!header.startsWith('Bearer ') || !jobs.authorizeReceipt(j,header.slice(7)))return res.sendStatus(403);
    res.json(delivery.receipt(j));
  });
  worker.use('/:id',(req,res,next)=>{
    res.set('Cache-Control','private, no-store');
    const j=jobs.get(req.params.id), header=req.headers.authorization || '';
    if (!header.startsWith('Bearer ') || !jobs.authorize(j,header.slice(7))) return res.sendStatus(403);
    // A worker can reach the deadline just ahead of the existing lease timer.
    jobs.renewDue(j);
    req.vastJob=j;next();
  });
  worker.get('/:id/worker.py',(req,res)=>{
    jobs.startup(req.vastJob,'fetch');
    res.type('text/plain').sendFile(workerFile);
  });
  worker.post('/:id/startup/:code',(req,res)=>{
    const j=req.vastJob;
    if(req.params.code==='fetch')return res.sendStatus(400);
    jobs.startup(j,req.params.code);
    res.sendStatus(204);
    if(j.state==='releasing')updateLease(j);
  });
  worker.get('/:id/compact_nodes.py',(_req,res)=>res.type('text/plain').sendFile(fileURLToPath(new URL('./compact_nodes.py',import.meta.url))));
  worker.get('/:id/motion_nodes.py',(_req,res)=>res.type('text/plain').sendFile(fileURLToPath(new URL('./motion_nodes.py',import.meta.url))));
  worker.get('/:id/manifest',(req,res)=>{
    const j=req.vastJob, compact=j.offer.memoryProfile===MEMORY_PROFILE;
    const graph=jobs.graph(j), relay=[poseRevision,priorMotionRevision,photoRelayRevision,fixedRelayRevision].includes(j.spec.revision);
    if(isOJ(j.spec))return res.json({
      revision:j.spec.revision,packages,gpuCount:1,hostRamGiB:j.offer.ram??null,cpuCores:j.offer.cores??null,
      downMbps:j.offer.down??null,
      memoryProfile:MEMORY_PROFILE,compact16:false,spec:j.spec,...ojManifest(graph,j.spec,j.offer),
      photo:{sha256:j.photo.sha256},video:{sha256:j.video.sha256}
    });
    const direct=j.spec.revision===revision;
    const toRun=direct?textureDelivery(graph,j.spec,j.offer.compact16):relay?relayDelivery(graph,j.spec,j.offer.compact16):compact?compactGraph(graph,j.spec,j.offer.compact16):graph;
    res.json({revision:j.spec.revision || 'akatz-native-1080-turbo8-baseline-motion-v3+vast-rife60.2.photo-identity.1',packages,gpuCount:j.offer.gpuCount ?? 1,hostRamGiB:j.offer.ram ?? null,cpuCores:j.offer.cores ?? null,
      memoryProfile:(compact||relay||direct)?MEMORY_PROFILE:null,compact16:compact && j.offer.compact16,
      graph:toRun,models:[poseRevision,priorMotionRevision].includes(j.spec.revision)?motionModels:relay?relayModels:models,spec:j.spec,
      photo:{sha256:j.photo.sha256},video:{sha256:j.video.sha256}});
  });
  for (const role of ['photo','video']) worker.get('/:id/'+role,async(req,res)=>{
    await streamMedia(await media.open(req.vastJob[role].key,req.headers.range),req,res);
  });
  worker.post('/:id/heartbeat',(req,res)=>{
    jobs.heartbeat(req.vastJob,req.body);
    res.sendStatus(204);
  });
  worker.post('/:id/event',(req,res)=>{
    const j=req.vastJob,progress=req.body?.progress;
    jobs.event(j,req.body?.stage,String(req.body?.detail || ''),isOJ(j.spec)?{...progress,ojMetrics:req.body?.ojMetrics}:progress);
    res.json({ok:true});if(j.state==='releasing')updateLease(j);
    if(watch && j.state==='transfer')void notifications.notify(j,jobs.decisionOffer(j)).catch(()=>{});
  });
  worker.put('/:id/result',(req,res,next)=>{
    if(req.vastJob.spec.unprobed)throw bad('Pengukuran referensi OpenJutsu belum diterima.',409);
    next();
  },delivery.receive);
  worker.use(errorHandler);
  // Check the installed search policy once on the studio volume. This uses
  // only inventory reads, with no media, job creation or rental operation.
  if(watch && !override && configured() && env.RAILWAY_SERVICE_ID==='681d56f7-e758-4f13-94c5-0e4af51aef85' &&
     env.RAILWAY_ENVIRONMENT_ID==='3fd3bf0b-b279-4f84-82da-999fab98da78' && process.argv[1]?.endsWith('/server.js')){
    setTimeout(async()=>{
      const {vramMB,ramGiB,down,up,diskGB,diskBW,computeCap,cuda,reliability}=ojMinimum;
      const marker=path.join(dir,`.oj-availability-${vramMB}-${ramGiB}-${down}-${up}-${diskGB}-${diskBW}-${computeCap}-${cuda}-${reliability}-v1`);
      try{fs.writeFileSync(marker,'',{flag:'wx',mode:0o600});}catch{return;}
      try{
        const {spec}=ojRecipe();
        const {choices=[],availability}=await findGpuOptions(provider,spec,null,DEFAULT_MINUTES);
        console.info('OpenJutsu inventory check',JSON.stringify({
          minimumVramMiB:vramMB,minimumRamGiB:ramGiB,minimumMbps:{down,up},diskGB,diskBW,computeCap,cuda,reliability,
          options:choices.map(o=>({gpu:o.name,vram:o.vramClass,ramGiB:o.ram,down:o.down,up:o.up,hour:o.hour,
            disk:o.disk,diskBW:o.diskBW,reliability:o.reliability,computeCap:o.computeCap,cuda:o.cuda,storageHour:o.storageHour,eligible:o.comparison?.eligible,
            free:o.ingress===0 && o.egress===0})),
          scan:choices[0]?.comparison?.scan ?? availability?.scan}));
      }catch(e){console.warn('OpenJutsu inventory check failed',Number(e.providerStatus)||0);}
    },5000).unref();
  }
  if(watch){
    const poll=()=>{
      for (const j of jobs.list()){
        if(j.upload)void delivery.recover(j).catch(()=>{});
        if(j.autoExtend){
          const notice=jobs.leaseNotice(j);
          if(notice)void notifications.notifyLease(j,notice).catch(()=>{});
        }else{
          const decision=jobs.decisionOffer(j);
          if(decision)void notifications.notify(j,decision).catch(()=>{});
        }
      }
      return jobs.tick();
    };
    setInterval(()=>void poll().catch(()=>{}),20000).unref();
    void poll().catch(()=>{});
  }
  return {owner,worker,jobs,revision,ojRevision,recover:delivery.recover};
}
