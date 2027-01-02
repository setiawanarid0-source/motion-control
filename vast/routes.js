import {optimizedProfile,optimizedRevision,optimizedMdmz,optimizedQuote,optimizedDelivery,anyMdmz} from './mdmz-469.js';
import {sourcePack,SourcePackError} from './mdmz-469-sources.mjs';
import {mdmzProfile,mdmzRevision,mdmzPromptMode,mdmzQuote,mdmzDelivery,mdmzModels} from './mdmz.js';
import {nativeProfile,nativeRevisions} from './alissonerdx-history.js';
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
import { createVastProvider, MEMORY_PROFILE, DEFAULT_MINUTES, validLeaseMinutes } from './provider.js';
import { bad, createVastJobs, currentMarket, requireAvailableGuide, RETENTION } from './jobs.js';
import { leaseRuntime, scripts as runtimeScripts } from './lease-runtime.js';
import { createRentalNotifications } from './notifications.js';
import { akatzSpec } from './performance.js';
import { photoRequirements } from './photo-grid.js';
import {textureDelivery,textureModels,textureQuote,texturePlan,visualProfile,photoMotionProfile,shapeMotionProfile} from './original-e.js';
import {motionQuote,motionDelivery,motionTrialProfile} from './e-motion.js';
import {renderVideo} from './fl2va-guide.js';
import {singleProfile,singleRevisions,singleRevision,singleQuote,singleDelivery,fullSingleRevision,fullSingleDelivery,contextSingleRevision,contextSingleDelivery,relaySingleRevision,relaySingleDelivery,priorSingleRevision,priorSingleDelivery,sceneVersion} from './single-e.js';
import {fl2vaMotion,fl2vaQuote,fl2vaDelivery,fl2vaModels,fl2vaRevision,fl2vaProfile} from './fl2va.js';
import {textureDelivery as legacyTextureDelivery,revision as legacyRevision} from './texture-e.js';
import { revision as poseRevision,relayDelivery,priorMotionRevision,photoRelayRevision,fixedRelayRevision } from './relay.js';
import { models, relayModels, motionModels, textureRevision, prepareMedia, compactGraph, revision, verifyOutput, restoreStagedMedia } from './workflow.js';

const packages = JSON.parse(fs.readFileSync(new URL('./runtime/deps.json',import.meta.url),'utf8'));
const workerFile = fileURLToPath(new URL('./worker.py',import.meta.url));
const upload=multer({dest:os.tmpdir(),limits:{fileSize:100*1024**2,files:2,fields:6}})
  .fields([{name:'photo',maxCount:1},{name:'video',maxCount:1}]);
const errorHandler = (err,req,res,next) => {
  if (res.headersSent) return next(err);
  const status = err instanceof multer.MulterError ? 413 : Number(err.status) || 500;
  res.status(status >= 400 && status <= 599 ? status : 500).json({error:err instanceof multer.MulterError?
    'Ukuran atau jumlah berkas melebihi batas.':String(err.message||'Permintaan gagal.').slice(0,420)});
};
// Keep false / true on the wire for the two existing choices. An older
// server will reject the new literal instead of renting with the wrong graph.
const mdmzGuide=mode=>mode==='mdmz'||mode==='mdmz469';
const guideFor=profile=>profile===optimizedProfile?'mdmz469':profile===mdmzProfile?'mdmz':profile===singleProfile?'single':profile===fl2vaProfile?'fl2va':profile===motionTrialProfile?'motion':profile===shapeMotionProfile?'shape':profile===photoMotionProfile;
function deliverE(graph,spec,smallGpu){
  if(spec.revision===optimizedRevision)return optimizedDelivery(graph,spec,smallGpu);
  if(spec.revision===mdmzRevision)return mdmzDelivery(graph,spec,smallGpu);
  if(spec.revision===priorSingleRevision)return priorSingleDelivery(graph,spec,smallGpu);
  if(spec.revision===relaySingleRevision)return relaySingleDelivery(graph,spec,smallGpu);
  if(spec.revision===contextSingleRevision)return contextSingleDelivery(graph,spec,smallGpu);
  if(spec.revision===fullSingleRevision)return fullSingleDelivery(graph,spec,smallGpu);
  if(spec.revision===singleRevision)return singleDelivery(graph,spec,smallGpu);
  if(spec.revision===fl2vaRevision)return fl2vaDelivery(graph,spec,smallGpu);
  return (spec.eProfile===motionTrialProfile?motionDelivery:textureDelivery)(graph,spec,smallGpu);
}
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

export function createVastStudio({dataDir,media,results,encrypt,decrypt,env=process.env,provider:override,mdmzPack=sourcePack(),
  prepare=prepareMedia,verify=verifyOutput,watch=true,request=fetch,callbackRequest=fetch}) {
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
  // Exercise the public HTTPS route, authentication header and complete
  // download before money changes hands. A probe has no job, media access or
  // lease. Only this process can accept its single-use, in-memory credential.
  const probes=new Map();
  async function checkWorkerRoute(){
    if(!origin)return false;
    const expected=await fs.promises.readFile(workerFile);
    if(!expected.length)return false;
    for(let attempt=0;attempt<2;attempt++){
      const id=randomUUID(),auth='Bearer '+randomUUID();
      probes.set(id,auth);
      try{
        const response=await callbackRequest(origin+'/api/vast-worker/'+id+'/worker.py',{
          headers:{Authorization:auth,'Cache-Control':'no-cache'},redirect:'error',signal:AbortSignal.timeout(4500)});
        if(response.status===200 && !probes.has(id) &&
           expected.equals(Buffer.from(await response.arrayBuffer())))return true;
        await response.body?.cancel().catch(()=>{});
      }catch{ /* Retry only the disposable route check, never the rental. */ }
      finally{probes.delete(id);}
    }
    return false;
  }
  async function preflight(j) {
    ready();
    if(optimizedMdmz(j.spec)){
      try { await mdmzPack.verify(); }
      catch(err) {
        const reason=err instanceof SourcePackError?err.message:'sumber gagal diperiksa';
        throw bad('GPU belum disewa. Paket '+reason+' untuk MDMZ Optimasi 469.',503);
      }
    }
    if(!canReceiveOutput(dir,j.spec))
      throw bad('GPU belum disewa. Ruang penerimaan MP4 di Vanta tidak cukup untuk estimasi video ini.',409);
    // Check both object receipts again without downloading the user's media.
    // The worker independently hashes the downloaded bytes before generation.
    try{
      await Promise.all([j.photo,renderVideo(j)].map(file=>{
        if(!(file?.size>0) || !/^[a-f0-9]{64}$/.test(file.sha256))throw Error();
        return media.verify(file);
      }));
    }catch{
      throw bad('GPU belum disewa. Vanta belum bisa memverifikasi foto dan video tersimpan. Coba lagi atau unggah ulang referensi.',409);
    }
    if(!await checkWorkerRoute().catch(()=>false))
      throw bad('GPU belum disewa. Vanta belum bisa mengunduh program render melalui alamat publiknya. Coba kembali setelah koneksi pulih.',503);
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
  function buildManifest(j) {
    requireAvailableGuide(j.spec);
    const compact=j.offer.memoryProfile===MEMORY_PROFILE;
    const graph=jobs.graph(j), relay=[poseRevision,priorMotionRevision,photoRelayRevision,fixedRelayRevision].includes(j.spec.revision);
    const legacy=j.spec.revision===legacyRevision,texture=(j.spec.revision===revision || singleRevisions.includes(j.spec.revision));
    const mdmz=j.spec.revision===mdmzRevision || optimizedMdmz(j.spec);
    const direct=texture||j.spec.revision===fl2vaRevision||legacy||mdmz;
    const toRun=direct?(legacy?legacyTextureDelivery:deliverE)(graph,j.spec,j.offer.compact16):relay?relayDelivery(graph,j.spec,j.offer.compact16):compact?compactGraph(graph,j.spec,j.offer.compact16):graph;
    return {revision:j.spec.revision || 'akatz-native-1080-turbo8-baseline-motion-v3+vast-rife60.2.photo-identity.1',packages,gpuCount:j.offer.gpuCount ?? 1,hostRamGiB:j.offer.ram ?? null,cpuCores:j.offer.cores ?? null,
      memoryProfile:(compact||relay||direct)?MEMORY_PROFILE:null,compact16:(compact || direct) && j.offer.compact16===true,
      ...(optimizedMdmz(j.spec)?{mdmz469Sources:mdmzPack.digests}:{}),
      graph:toRun,models:mdmz?mdmzModels:j.spec.revision===relaySingleRevision?relayModels:j.spec.revision===fl2vaRevision?fl2vaModels:texture?textureModels(toRun):
        [poseRevision,priorMotionRevision].includes(j.spec.revision)?motionModels:relay?relayModels:models,spec:j.spec,
      photo:{sha256:j.photo.sha256,...(j.photo.convertToSrgb?{convertToSrgb:true}:{})},video:{sha256:renderVideo(j).sha256}};
  }
  const runtime=leaseRuntime(dir,buildManifest);
  const jobs=createVastJobs({dir,provider,origin,watch,preflight,pinRuntime:runtime.pin,onChange:notifyHistory,resultExists:j=>!j.upload && confirmed(results,j),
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
  owner.get('/status',(_req,res)=>res.json({configured:configured(),storage:media.ready && results.ready,
    origin:Boolean(origin),canSaveKey:Boolean(env.APP_MASTER_KEY && !env.VAST_API_KEY),revision}));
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
  function checkWorkflow(req){
    if([req.query.workflow,req.body?.workflow].some(name=>name!=null && name!=='akatz'))
      throw bad('Workflow Vast.ai tidak dikenal.');
  }
  function requireMarket(req){
    checkWorkflow(req);
    const {workflow,classMarket,autoExtend,maxHour,maxBudget}=req.body ?? {};
    // A stale page may still submit a spending cap or a different lease policy.
    // Do not silently replace those terms or reuse an old approval.
    if(workflow!=='akatz' || classMarket!==true || autoExtend!==true ||
        [maxHour,maxBudget].some(v=>v!=null && String(v).trim()))
      throw bad('Pengaturan sewa berubah. Muat ulang halaman dan pilih GPU lagi.',409);
  }
  function akatzSource(id){
    const src=jobs.source(id);
    if(!akatzSpec(src.spec) && !anyMdmz(src.spec))
      throw bad('Referensi dari workflow lain. Pilih foto dan video untuk Akatz.',410);
    return src;
  }
  async function planFor(src){
    if(src.spec.revision===revision && !src.spec.eProfile)return {spec:src.spec,graph:jobs.graph(src)};
    // A saved quote may specify a different mode. Reuse the original input
    // metadata and compile a clean plan without re-fetching either file.
    if([src.spec.photoWidth,src.spec.photoHeight,src.spec.sourceWidth,src.spec.sourceHeight,src.spec.frames]
        .every(n=>Number.isFinite(n) && n>0) && typeof src.spec.hasAudio==='boolean' && src.spec.directE){
      const {inputBytes,photoName,videoName}=src.spec;
      const {spec,graph}=texturePlan(src.spec);
      return {spec:{...spec,inputBytes,photoName,videoName},graph};
    }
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
      checkWorkflow(req);
      if (!photo || !video || photo.size>20*1024**2 || video.size>100*1024**2)
        throw bad('Pilih foto sampai 20 MB dan video sampai 100 MB.');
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
      const storedPhoto=source.convertToSrgb?{...reference,convertToSrgb:true}:reference;
      return jobs.createSource({id,spec,graph:source.graph,photo:storedPhoto,video:guide,mediaExpires:expiry});
    } finally {
      await Promise.allSettled([source?.release?.(),...[photo,video].filter(Boolean).map(f=>fs.promises.rm(f.path,{force:true}))]);
    }
  }
  function receipt(src){
    return {id:src.id,...(src.spec.revision===revision?{native1080:true,photoWidth:src.spec.photoWidth,photoHeight:src.spec.photoHeight,width:src.spec.width,height:src.spec.height}:{}),expires:src.mediaExpires ?? src.created+RETENTION,duration:src.spec.duration,
      photoName:src.spec.photoName,videoName:src.spec.videoName};
  }
  owner.get('/sources/:id',(req,res)=>res.json(receipt(akatzSource(req.params.id))));
  owner.post('/sources',requireReady,upload,async(req,res)=>{
    res.status(201).json(receipt(await stageSource(req)));
  });
  // Never silently turn a retired selection from an old tab into a paid E job.
  function checkGuideRequest(body) {
    if(!body)return;
    if(body.photoMotion==='alissonerdx' || body.nativeRevision!==undefined || body.nativeResolution!==undefined)
      requireAvailableGuide({eProfile:nativeProfile});
    requireAvailableGuide(body);
    if(mdmzGuide(body.photoMotion) && (body.mdmzPrompt!==undefined || body.mdmzPromptMode!==mdmzPromptMode))
      throw bad('MDMZ kini membuat prompt otomatis dari foto. Muat ulang halaman dan cari GPU lagi.',409);
    if(!mdmzGuide(body.photoMotion) && (body.mdmzResolution!==undefined || body.mdmzPrompt!==undefined || body.mdmzPromptMode!==undefined))
      throw bad('Pengaturan MDMZ hanya tersedia untuk workflow MDMZ.',400);
  }
  owner.post('/quotes',requireReady,async(req,res)=>{
    checkGuideRequest(req.body);
    requireAvailableGuide({eProfile:env.VANTA_E_PROFILE});
    requireMarket(req);
    const src=akatzSource(req.body.sourceId);
    const maxMinutes=req.body.maxMinutes===undefined?DEFAULT_MINUTES:req.body.maxMinutes;
    if(!validLeaseMinutes(maxMinutes))throw bad('Isi waktu sewa awal dalam menit bulat, misalnya 60, 90 atau 120.');
    // The server binds this pricing policy to a validated Akatz graph. A quote
    // never mutates a cached source or a running lease for the same reference.
    const {photoMotion}=req.body;
    if(photoMotion!==undefined && typeof photoMotion!=='boolean' && !['shape','motion','fl2va','single','mdmz','mdmz469'].includes(photoMotion))
      throw bad('Pilih panduan gerak yang tersedia.',400);
    // Only the owner can opt in at quote time. Clients cannot supply a
    // profile name or change a committed graph during a rental.
    const profile=photoMotion==='mdmz469'?optimizedProfile:photoMotion==='mdmz'?mdmzProfile:env.VANTA_E_PROFILE ?? (photoMotion==='single'?singleProfile:photoMotion==='fl2va'?fl2vaProfile:photoMotion==='motion'?motionTrialProfile:
      photoMotion==='shape'?shapeMotionProfile:photoMotion?photoMotionProfile:'original');
    if((photoMotion!==undefined || profile===singleProfile || profile===motionTrialProfile || profile===fl2vaProfile) && photoMotion!==guideFor(profile))
      throw bad('Pilihan panduan gerak sedang tidak tersedia. Pilih mode lain.',409);
    const staged=await planFor(src);
    const {anchorFrame}=req.body;
    if(anchorFrame!==undefined && (profile!==fl2vaProfile || !Number.isSafeInteger(anchorFrame) ||
        anchorFrame<0 || anchorFrame>=staged.spec.frames))
      throw bad('Pilih waktu pose di dalam durasi video untuk E FL2VA.',400);
    const {spec,graph}=profile===optimizedProfile?optimizedQuote(staged,req.body.mdmzResolution):
      profile===mdmzProfile?mdmzQuote(staged,req.body.mdmzResolution):
      profile===singleProfile?singleQuote(staged):profile===fl2vaProfile?fl2vaQuote(staged,anchorFrame):
      profile===motionTrialProfile?motionQuote(staged):textureQuote(staged,profile);
    // Quotes use the staged metadata only. The input node creates
    // the guide when ComfyUI executes the existing graph.
    spec.requirements=photoRequirements(spec);
    const {offer,choices,repeated,alternatives,availability,rejectedAskIds}=await jobs.marketOptions(src.id,spec,maxMinutes);
    jobs.source(src.id);
    if(!offer){
      if(watch && availability?.scan)console.info('Akatz no match',JSON.stringify(availability.scan));
      return res.json({state:'no_match',maxHour:null,maxMinutes,alternatives,availability,
        photoTarget:{native1080:spec.native1080,photoWidth:spec.photoWidth,photoHeight:spec.photoHeight,width:spec.width,height:spec.height,requirements:spec.requirements}});
    }
    const j=jobs.createQuote({sourceId:src.id,spec,photo:src.photo,video:src.video,rejectedAskIds,
      mediaExpires:src.mediaExpires ?? src.created+RETENTION,graph,offer,choices,maxHour:null,maxMinutes,autoExtend:true});
    if(watch){
      const scan=offer.comparison?.scan;
      console.info('Akatz offers',JSON.stringify({requests:scan?.requests,received:scan?.received,
        compatible:scan?.compatible,partial:scan?.incomplete,diskGB:spec.requirements.diskGB,
        choices:choices.map(({vramClass,machineId,hour,name,down,up,comparison})=>
          ({vramClass,machineId,hour,gpu:name,down,up,eligible:comparison?.eligible}))}));
    }
    res.status(201).json({...jobs.publicJob(j),repeated});
  });
  owner.post('/jobs/:id/generate',async(req,res)=>{
    ready();
    const selected=owned(req);
    if(!selected.started){
      checkGuideRequest(req.body);
      requireAvailableGuide(selected.spec);
      // Do not start a pre-restore quote under the same E label. A new
      // search can reuse the upload. Running leases retain their manifest.
      if(!currentMarket(selected.spec) || selected.autoExtend!==true ||
          (selected.spec.eProfile===undefined && selected.spec.visualProfile!==visualProfile))
        throw bad('Penawaran lama sudah berakhir. Cari GPU lagi untuk Akatz.',410);
      requireMarket(req);
      const guide=guideFor(selected.spec.eProfile);
      if(mdmzGuide(guide) && (req.body.anchorFrame!==undefined ||
          req.body.mdmzResolution!==selected.spec.mdmzResolution ||
          req.body.mdmzPromptMode!==selected.spec.mdmzPromptMode))
        throw bad('Resolusi atau prompt MDMZ berubah. Cari GPU lagi.',409);
      if(guide==='single' && selected.spec.sceneGuide!==sceneVersion)
        throw bad('Panduan latar foto sudah berubah. Cari GPU lagi untuk E Satu Segmen.',410);
      if(guide==='single' && req.body.anchorFrame!==undefined)throw bad('E Satu Segmen memakai pose awal. Cari GPU lagi.',409);
      if(guide==='fl2va' && selected.spec.motionGuide!==fl2vaMotion)
        throw bad('Versi panduan FL2VA sudah berubah. Cari GPU lagi.',410);
      if(guide==='fl2va' && req.body.anchorFrame!==selected.spec.anchorFrame)
        throw bad('Waktu pose berubah. Cari GPU lagi.',409);
      if((req.body.photoMotion!==undefined || guide!==false) && req.body.photoMotion!==guide)
        throw bad('Panduan gerak berubah. Cari GPU lagi.',409);
      if(!Number.isSafeInteger(req.body.quoteVersion) ||
          (req.body.refreshOnly!==true && !Number.isSafeInteger(req.body.offerId)))
        throw bad('Pilih GPU dari penawaran terbaru.',409);
      deliverE(jobs.graph(selected),selected.spec);
    }
    const previousId=req.body?.offerId ?? selected.offer?.id;
    try {
      const j=await jobs.generate(selected,req.body?.quoteVersion ?? 1,req.body?.refreshOnly===true,req.body?.offerId);
      console.info('Vanta Akatz Generate',JSON.stringify({job:j.id.slice(0,8),revision:j.spec?.revision,eProfile:j.spec?.eProfile,visualProfile:j.spec?.visualProfile,state:j.state,version:j.quoteVersion,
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
  owner.get('/jobs',(_req,res)=>res.json({jobs:jobs.list().filter(j=>j.started || (currentMarket(j.spec) && (j.state==='quoted' || j.state==='expired'))).filter((j,index)=>index<80 || (j.started && !j.releasedAt)).map(jobs.publicJob)}));
  owner.get('/jobs/:id/video',async(req,res)=>{
    const j=owned(req);if(!j.verified)throw bad('MP4 belum diterima Vanta.',404);
    if(req.query.download==='1')res.attachment((anyMdmz(j.spec)?(optimizedMdmz(j.spec)?'Vanta-MDMZ-469-':'Vanta-MDMZ-')+j.spec.mdmzResolution+'p-60fps-':nativeRevisions.includes(j.spec.revision)?'Vanta-Alissonerdx-Native-60fps-':singleRevisions.includes(j.spec.revision)?'Vanta-E-Satu-Segmen-60fps-':j.spec.revision===fl2vaRevision?'Vanta-E-FL2VA-60fps-':[poseRevision,priorMotionRevision,photoRelayRevision,fixedRelayRevision].includes(j.spec.revision)?'Vanta-Akatz-Relay-60fps-':[revision,legacyRevision,textureRevision].includes(j.spec.revision)?'Vanta-Tekstur-E-60fps-':'Vanta-60fps-')+j.taskId+'.mp4');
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
    if(!j && req.method==='GET' && req.path==='/worker.py' && header && probes.get(req.params.id)===header){
      probes.delete(req.params.id);
      return res.type('text/plain').sendFile(workerFile);
    }
    if (!header.startsWith('Bearer ') || !jobs.authorize(j,header.slice(7))) return res.sendStatus(403);
    // A worker can reach the deadline just ahead of the existing lease timer.
    jobs.renewDue(j);
    req.vastJob=j;next();
  });
  worker.get('/:id/source-469/:sha',(req,res)=>{
    const j=req.vastJob, sha=req.params.sha, file=mdmzPack.file(sha);
    if(!file || !optimizedMdmz(j.spec) || !j.runtimeHash ||
       !runtime.get(j).mdmz469Sources?.includes(sha))return res.sendStatus(404);
    res.type('application/gzip').sendFile(file,{cacheControl:false,acceptRanges:false});
  });
  for(const name of runtimeScripts)worker.get('/:id/'+name,(req,res)=>{
    const j=req.vastJob;
    const script=runtime.get(j,name);
    if(name==='worker.py')jobs.startup(j,'fetch');
    res.type('text/plain').send(script);
  });
  worker.post('/:id/startup/:code',(req,res)=>{
    const j=req.vastJob;
    if(req.params.code==='fetch')return res.sendStatus(400);
    jobs.startup(j,req.params.code);
    res.sendStatus(204);
    if(j.state==='releasing')updateLease(j);
  });
  worker.get('/:id/manifest',(req,res)=>{
    const j=req.vastJob, manifest=runtime.get(j), toRun=manifest.graph;
    // Record what was actually served to the worker, without media or prompts.
    if(watch && (j.spec.revision===mdmzRevision || optimizedMdmz(j.spec)))console.info('Vanta MDMZ manifest',JSON.stringify({
      job:j.id.slice(0,8),revision:j.spec.revision,resolution:j.spec.mdmzResolution,width:j.spec.width,
      height:j.spec.height,frames:j.spec.frames,padding:j.spec.h3Padding,fps:j.spec.fps}));
    if(watch && j.spec.revision===fl2vaRevision)console.info('Vanta FL2VA manifest',JSON.stringify({
      job:j.id.slice(0,8),revision:j.spec.revision,guide:j.spec.motionGuide,anchor:j.spec.anchorFrame,segments:j.spec.h3Segments,
      frames:j.spec.frames,padding:j.spec.h3Padding,models:manifest.models.length,sampler:toRun[9].inputs.sampler_name}));
    if(watch && (j.spec.revision===revision || singleRevisions.includes(j.spec.revision)))console.info('Vanta Akatz manifest',JSON.stringify({
      job:j.id.slice(0,8),eProfile:j.spec.eProfile??'original',visualProfile:j.spec.visualProfile,sceneGuide:j.spec.sceneGuide,caption:!!toRun[86],
      motionGuides:Object.values(toRun).filter(n=>n.class_type==='VantaEMotionGuide'||n.class_type==='VantaEShapeGuide').length,
      frames:j.spec.frames,segments:j.spec.h3Segments,padding:j.spec.h3Padding}));
    res.json(manifest);
  });
  for (const role of ['photo','video']) worker.get('/:id/'+role,async(req,res)=>{
    const file=role==='video'?renderVideo(req.vastJob):req.vastJob.photo;
    await streamMedia(await media.open(file.key,req.headers.range),req,res);
  });
  worker.post('/:id/heartbeat',(req,res)=>{
    jobs.heartbeat(req.vastJob,req.body);
    res.sendStatus(204);
  });
  worker.post('/:id/event',(req,res)=>{
    const j=req.vastJob,progress=req.body?.progress;
    jobs.event(j,req.body?.stage,String(req.body?.detail || ''),progress);
    if(j.spec?.visualProfile===visualProfile && req.body?.stage==='render' && progress?.visualNodes){
      const {photo,guide,joins}=progress.visualNodes;
      if([photo,guide,joins].every(n=>Number.isSafeInteger(n) && n>=0 && n<=64))
        console.info('Vanta Akatz visual graph',JSON.stringify({job:j.id.slice(0,8),
          profile:j.spec.visualProfile,photo,guide,joins}));
    }
    if(watch && req.body?.stage==='transfer' && [shapeMotionProfile,motionTrialProfile].includes(j.spec.eProfile)){
      const counts=progress?.shapeCounts;
      if(Array.isArray(counts) && counts.length===3 && counts.every(Number.isSafeInteger) &&
          counts[0]===j.spec.frames && counts[0]>=counts[1] && counts[1]>=counts[2] && counts[2]>=0)
        console.info('Vanta shape guide',JSON.stringify({job:j.id.slice(0,8),frames:counts[0],usable:counts[1],adjusted:counts[2]}));
    }
    res.json({ok:true});if(j.state==='releasing')updateLease(j);
    if(watch && j.state==='transfer')void notifications.notify(j,jobs.decisionOffer(j)).catch(()=>{});
  });
  worker.put('/:id/result',delivery.receive);
  worker.use(errorHandler);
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
  return {owner,worker,jobs,revision,checkWorkerRoute,recover:delivery.recover};
}
