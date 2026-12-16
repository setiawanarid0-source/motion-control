import express from 'express';
import { createAgentBridge } from './agent-bridge.js';
import { createOwnerAuth } from './owner-auth.js';
import cookieParser from 'cookie-parser';
import multer from 'multer';
import axios from 'axios';
import os from 'node:os';
import { extractTaskFailure,auditFailedH3Tasks,turbo8EAuditMessage,TURBO8_E_WORKFLOW } from './task-failure.js';
import { canStartNewTask, isTrackableTaskCode, partitionAccountRefresh } from './account-eligibility.js';
import {canGenerateWithAccount,rankGenerationAccounts} from './runninghub-account-priority.js';
import {auditRunningHubAccounts} from './runninghub-account-audit.js';
import {motionFlyBillingWorkflow} from './runninghub-billing-evidence.js';
import { cameraStatus, readCorrected, pruneOldJobs } from './camera-runtime.js';
import { referenceAvailability, referenceFile, stageReferences, commitReferences, discardReferences, pruneReferences,
  configureReferenceMedia,resolvedReferenceAvailability,openRemoteReference,migrateReferences } from './history-references.js';
import {createPrivateMediaBucket,retryMediaStartup} from './private-media-bucket.js';
import {createTaskRegistry} from './task-registry.js';
import {createMotionResultArchive} from './motion-result-archive.js';
import {createMotionResultBucket, MOTION_VIDEO_RETENTION_MS,validProviderUrl} from './motion-result-bucket.js';
import {createGenerationQueue} from './generation-queue.js';
import {createRifeReferenceUpload} from './rife-reference-upload.js';
import {runningHubInstanceType,canSubmitMachineMode,RUNNINGHUB_NEW_MODES} from './runninghub-instance.js';
import {explicitQueueMaxed,queueCapacityError,isDefinitelyRejectedAtCapacity,mayTryNextAccountAfterCreate} from './runninghub-capacity.js';
import {readLegacyFinal40} from './legacy-final40-cache.js';
import {createKieStudio} from './kie-studio.js';
import {createVastStudio} from './vast/routes.js';
import {deliveryCheck} from './vast/check-delivery.js';
import {graphValidationError,isDefinitelyRejectedGraph} from './runninghub-graph-validation.js';
import {prepareTurbo8Input,prepareTurbo8FaceInput} from './h3-akatz-turbo8-adaptive.js';
import {readTurbo8Performance,performanceCoverage} from './h3-akatz-turbo8-performance.js';
import {withIntegratedRife60,INTEGRATED_RIFE_WORKFLOWS} from './integrated-rife.js';
import {verifyRifeInput,rifeGraphForSourceFps,rifeBatchSize,RIFE_TARGET_FPS} from './rife-video.js';
import {prepareAdaptiveRifeVideo} from './rife-cadence.mjs';
import {auditRifeTasks} from './rife-task-audit.js';
import {createRifeProgressRecorder,rifeProgressMessage} from './rife-task-progress.js';
import {H3_DEFAULT_PROFILE,prepareH3Input,h3GraphForInputs,h3ExecutionPlan} from './minimax-h3-motion.js';
import {providerExecutionSeconds,taskTimingReport,auditCompletedH3Timings} from './runninghub-task-timing.js';
import {selectFinalVideoOutput,selectOriginalVideoArchive,selectFrameDiagnosticArchive,withOriginalVideoArchive} from './runninghub-output.js';
import {createOriginalVideoDelivery,ORIGINAL_VIDEO_SOURCE} from './original-video-delivery.js';
import {compileMotionFlyHD,MOTIONFLY_HD_NAME,MOTIONFLY_FINAL_VIDEO_NODE,MOTIONFLY_FINAL_MP4_SOURCE,
  MOTIONFLY_CANVAS_MP4_SOURCE,MOTIONFLY_ZIP_NODE,isMotionFlyWorkflow,motionFlyRequiresOriginal} from './motionfly-hd-workflow.js';
import {createH3ExecutionMonitor,createRifeExecutionMonitor,createMotionFlyExecutionMonitor,
  observeRegisteredH3Progress} from './runninghub-execution-trace.js';
import {captureMotionFlyCanvasPreview} from './runninghub-canvas-preview.js';
import {safeH3Profile,safeH3FaceFocus,safeH3Conditioning,safeH3Result} from './h3-safe-benchmark.js';
import {longH3Profile,longH3Result,longH3ModelChoices,runLongH3Deployment} from './h3-long-benchmark.js';
import {consistencyH3Profile,consistencyModelChoices,installConsistencyTrial} from './h3-consistency-trial.js';
import {createH3AppearanceModel,CHARACTER_ASSET} from './h3-appearance-model.js';
import {installNativePoseInspection,poseValidationSummary} from './h3-native-pose-inspect.js';
import {installAkatzInspection} from './h3-akatz-inspect.js';
import {installH3ContextInspection,selectContextInspectionTask,assertH3MotionContextSchema} from './h3-context-inspect.js';
import {installExpressionInspection} from './h3-expression-inspect.js';
import {DIRECT_RECIPE,DIRECT_PHOTO_NAME,prepareDirectEInput,directEPlan,directEGraphForInputs} from './h3-akatz-direct-e.js';
import {installDirectECanvas,directECanvas,directEPreset} from './runninghub-direct-e-canvas.js';
import {parseAkatzOptions} from './h3-akatz-options.js';
import {AKATZ_PROFILE,AKATZ_REVISION,AKATZ_WINDOW_FRAMES,AKATZ_ASSET,AKATZ_TURBO_ASSET,prepareAkatzInput,akatzGraphForInputs,akatzExecutionPlan,akatzSeedNodeInfo} from './h3-akatz-motion.js';
import * as akatzV3 from './h3-akatz-v3-motion.js';
import {installAkatzEditorDownload} from './h3-runninghub-export.js';
import {VAE_CONTROL_RECIPE,VAE_CONTROL_FILENAME,prepareVaeControl,vaeControlGraph,vaeControlPlan,vaeControlEditor} from './h3-akatz-vae-control.js';
import {TURBO8_REF2V_MODEL,TURBO8_REF2V_EDITOR_FILENAME,TURBO8_CALIBRATED_EDITOR_FILENAME,TURBO8_CALIBRATED_REVISION,TURBO8_DETAIL_EDITOR_FILENAME,TURBO8_ASSET,TURBO8_EDITOR_FILENAME,TURBO8_FACE_EDITOR_FILENAME,TURBO8_TEXTURE_EDITOR_FILENAME,turbo8GraphForInputs,turbo8ExecutionPlan,turbo8SeedNodeInfo,turbo8EditorWorkflow,turbo8EditorForFrames} from './h3-akatz-turbo8.js';
import {REMAKE_EDITOR_FILENAME,prepareRemakeInput,remakeGraphForInputs,remakeExecutionPlan,remakeEditorForFrames} from './h3-akatz-remake.js';
import {installFrameDiagnostics} from './h3-frame-diagnostics.js';
import {createOutputArchiveClassifier} from './output-archive-roles.js';
import {createRunningHubWebSession,isRunningHubWebKey,RH_AUTO_RENEW_INTERVAL_MS} from './runninghub-web-session.js';
import {RH_POOL_INTERVAL_MS} from './runninghub-maintenance.js';
import {migrateRunningHubAccessTokens} from './runninghub-token-migration.js';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const app = express();
const PORT = Number(process.env.PORT || 3000);
const COOKIE_NAME = 'vanta_session_v2';
const IMAGE_MAX = 20 * 1024 * 1024;
const VIDEO_MAX = 100 * 1024 * 1024;
const MIN_POOL_CREDITS = 100;
const LOCKED_WORKFLOW_ID = process.env.RUNNINGHUB_WORKFLOW_ID || '2101170393796079617';
const DATA_DIR = process.env.VANTA_DATA_DIR || '/data';
const ACCOUNT_DIR = path.join(DATA_DIR, 'account-vaults');
const GLOBAL_ACCOUNT_VAULT = path.join(DATA_DIR, 'accounts.enc');

const DEFAULT_AKATZ_RECIPE='turbo8-calibrated';
const workflowGraphs = {
  motionflyHD: compileMotionFlyHD(JSON.parse(fs.readFileSync(path.join(__dirname,'workflows/motionfly-hd-runninghub.json'),'utf8'))),
  current: JSON.parse(fs.readFileSync(path.join(__dirname, 'workflows/current-api.json'), 'utf8')),
  rife60: JSON.parse(fs.readFileSync(path.join(__dirname, 'workflows/rife60-api.json'), 'utf8')),
  minimaxH3: JSON.parse(fs.readFileSync(path.join(__dirname, 'workflows/minimax-h3-motion-control.json'), 'utf8')),
  minimaxH3Akatz: {revision:TURBO8_CALIBRATED_REVISION},
  minimaxH3AkatzV3: {revision:akatzV3.AKATZ_REVISION},
};

const workflowMeta = {
  motionflyHD: {
    id:'motionflyHD',name:MOTIONFLY_HD_NAME,
    subtitle:'Rasio foto · HD · 60 FPS · audio sumber · MP4',
    detail:'Rasio hasil mengikuti foto referensi. Mask SAM3 dan interpolasi RIFE menghasilkan satu video MP4 60 FPS dengan audio sumber.',
    outputKind:'video'
  },
  minimaxH3AkatzV3: {
    id:'minimaxH3AkatzV3',name:'MiniMax H3 · Akatz v3 · 1080p',
    subtitle:'1080p · foto + video · 24 FPS · Standard / Plus · hingga 15 detik',
    detail:'Workflow Akatz v3 asli. Versi uji yang perbaikan visualnya belum selesai.',
    outputKind:'video',experimental:true
  },
  minimaxH3Akatz: {
    id:'minimaxH3Akatz',name:'MiniMax H3 · Akatz · 1080p',
    subtitle:'Native 1080p · 24 FPS · Standard / Plus · durasi adaptif',
    detail:'Foto menjadi acuan tampilan karakter. Video referensi memandu gerak, mimik dan kamera. Hasil mencakup audio sumber, video native dan ZIP tiga frame PNG.',
    revision:TURBO8_CALIBRATED_REVISION,frameDiagnostics:true,
    outputKind:'video',experimental:true
  },
  minimaxH3: {
    id:'minimaxH3',name:'MiniMax H3 · Motion Control · 1080p',
    subtitle:'1080p · foto + panduan gerak video · 24 FPS · Standard / Plus',
    detail:'Foto menentukan wajah, rambut, pakaian, latar dan rasio hasil; video memandu gerak tubuh, ekspresi dan kamera. Deskripsi tampilan dibaca dari foto yang diunggah. Hasil native 1080p tanpa upscale, downscale atau refinement, dengan audio sumber. Video 0,25–60 detik diproses per segmen. Konsistensi visual tetap dapat bervariasi.',
    outputKind:'video',experimental:true
  },
  rife60: {
    id: 'rife60', name: 'RIFE · ≤60 → 60 FPS',
    subtitle: 'RIFE Adaptive · deteksi 60 FPS semu · resolusi asli',
    detail: 'Video di bawah 60 FPS diinterpolasi ke 60. Video berlabel 60 FPS dianalisis untuk mendeteksi frame duplikat; bila terbukti, RIFE membuat gerakan baru dari frame unik pada FPS efektif terukur (bukan selalu 30). Bila tidak bisa diperbaiki, task tidak dikirim dan kredit RH tidak terpakai. Tanpa upscale; RunningHub belum diuji berbayar.',
    outputKind: 'video'
  },
  current: {
    id: 'current',
    name: 'Current Workflow',
    subtitle: 'KOH (1) · 60 FPS · 6 steps · CFG 1',
    detail: 'KOH (1) dengan RIFE 60 FPS pada frame final dalam satu job, termasuk audio dan ZIP.'
  },
};

const masterSecret = process.env.APP_MASTER_KEY || 'development-only-change-me';
const cipherKey = crypto.createHash('sha256').update(masterSecret).digest();
if (!process.env.APP_MASTER_KEY) {
  console.warn('[WARN] APP_MASTER_KEY is not set. Use a persistent secret in production.');
}

function encrypt(value) {
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv('aes-256-gcm', cipherKey, iv);
  const raw = Buffer.from(JSON.stringify(value), 'utf8');
  const encrypted = Buffer.concat([cipher.update(raw), cipher.final()]);
  const tag = cipher.getAuthTag();
  return [iv, tag, encrypted].map(b => b.toString('base64url')).join('.');
}

function decrypt(token) {
  if (!token) return null;
  try {
    const [ivB64, tagB64, dataB64] = token.split('.');
    if (!ivB64 || !tagB64 || !dataB64) return null;
    const decipher = crypto.createDecipheriv('aes-256-gcm', cipherKey, Buffer.from(ivB64, 'base64url'));
    decipher.setAuthTag(Buffer.from(tagB64, 'base64url'));
    const out = Buffer.concat([decipher.update(Buffer.from(dataB64, 'base64url')), decipher.final()]);
    return JSON.parse(out.toString('utf8'));
  } catch {
    return null;
  }
}

const tokenMigration=migrateRunningHubAccessTokens({dir:DATA_DIR,encrypt,decrypt});
console.info('RunningHub access-token migration',JSON.stringify(tokenMigration));
const taskRegistry=createTaskRegistry({dir:DATA_DIR,encrypt,decrypt});
const motionFlyCanvasOutputs=new Map();
const runningHubWeb=createRunningHubWebSession({dir:DATA_DIR,encrypt,decrypt,
  motionFlyOutputForTask:(key,id)=>{
    const task=taskRegistry.get(id);
    return task?.key===key&&isMotionFlyWorkflow(task.workflow)&&!motionFlyRequiresOriginal(task)?
      {prefix:task.motionFlyPreviewPrefix,canvas:motionFlyCanvasOutputs.get(id)}:null;
  }});
const motionResults=createMotionResultArchive({dir:path.join(DATA_DIR,'motion-results')});
const bucketResults=createMotionResultBucket();
const classifyOutputArchives=createOutputArchiveClassifier({validUrl:validProviderUrl});
const originalDelivery=createOriginalVideoDelivery({registry:taskRegistry,bucket:bucketResults,archive:motionResults,
  outputs:async task=>{
    const data=await rhJson('/task/openapi/outputs',task.key,{apiKey:task.key,taskId:task.taskId},30000);
    if(Number(data?.code)!==0||data.resultStatus==='PENDING_SETTLEMENT'||!Array.isArray(data.data))
      throw Error('Keluaran RunningHub belum tersedia.');
    if(motionFlyRequiresOriginal(task)){
      const zip=selectMotionFlyOriginal(data.data);
      return zip?[zip]:[];
    }
    return classifyOutputArchives(data.data);
  }});
const privateMedia=createPrivateMediaBucket();
configureReferenceMedia(privateMedia);
let mediaStorageReady=false;
let mediaStorageCheck=null,mediaStorageRetryAt=0;
console.log('Motion result storage:',bucketResults.ready?'Railway bucket (72h)':'legacy local only; bucket credentials not configured');
const resultMirrorAttempts=new Map();
function scheduleResultMirror(task){
  if(!task||task.status!=='success'||!task.resultUrl||
     !Number.isFinite(Date.parse(task.finishedAt||''))||
     Date.now()-Date.parse(task.finishedAt)>=MOTION_VIDEO_RETENTION_MS)return;
  const last=resultMirrorAttempts.get(task.taskId)||0;
  if(Date.now()-last<15*60*1000)return;
  resultMirrorAttempts.set(task.taskId,Date.now());
  // Railway bucket is independent of the 256MB account vault and of
  // individual RunningHub accounts; no 128MB video restriction.
  void originalDelivery.archiveResult(task.taskId).catch(err=>
    console.warn('VANTA result archive deferred',String(task.taskId),
      String(err.message||err).slice(0,130)));
}
// Removing an Account Pool entry is independent from task/media retention.
 // The encrypted task registry keeps accepted task keys and the retired-account
 // escrow keeps legacy task access for the 72-hour History recovery window.
 // Archived outputs continue to be retried after the account leaves the Pool.
function scheduleAccountResultArchiving(accountId){
  try{
    for(const task of taskRegistry.publicList()){
      if(task.accountId===accountId&&task.status==='success'&&task.resultUrl)
        scheduleResultMirror(task);
    }
  }catch(error){
    console.warn('Motion archive retry pending after Account Pool change',
      String(error.message||error).slice(0,130));
  }
}
const generationQueue=createGenerationQueue({dir:DATA_DIR,maxConcurrent:1,mediaStore:privateMedia,startPaused:true});
// The account volume is 256 MB. Keep the public 230 MB weights ephemeral; only
// the tiny successful upload receipt persists across deploys.
const h3AppearanceModel=createH3AppearanceModel({dir:path.join(os.tmpdir(),'vanta-h3-model-cache'),
  registryFile:path.join(DATA_DIR,'h3-appearance-loras.json'),request:rhJson});
const h3CharacterModel=createH3AppearanceModel({dir:path.join(os.tmpdir(),'vanta-h3-character-cache'),
  registryFile:path.join(DATA_DIR,'h3-character-loras.json'),request:rhJson,asset:CHARACTER_ASSET});
// Only owner-initiated generation downloads/uploads these pinned assets.
// Large model bytes stay off the small account volume; receipts survive deploys.
const h3AkatzModels={
  character:createH3AppearanceModel({dir:path.join(os.tmpdir(),'vanta-h3-akatz-character-cache'),
    registryFile:path.join(DATA_DIR,'h3-akatz-character-loras.json'),request:rhJson,asset:AKATZ_ASSET}),
  turbo:createH3AppearanceModel({dir:path.join(os.tmpdir(),'vanta-h3-akatz-turbo-cache'),
    registryFile:path.join(DATA_DIR,'h3-akatz-turbo-loras.json'),request:rhJson,asset:AKATZ_TURBO_ASSET})
};
const h3AkatzTurbo8Model=createH3AppearanceModel({dir:path.join(os.tmpdir(),'vanta-h3-akatz-turbo8-cache'),
  registryFile:path.join(DATA_DIR,'h3-akatz-turbo8-loras.json'),request:rhJson,asset:TURBO8_ASSET});
function registeredAccount(taskId){
  const item=taskRegistry.get(String(taskId));
  if(!item)return null;
  return {id:item.accountId,name:item.accountName,key:item.key,registered:true};
}
function taskAccount(req,taskId,accountId){
  if(!accountId)return null; // Preserve the original account-scoped media access check.
  const fromRegistry=registeredAccount(taskId);
  if(fromRegistry)return fromRegistry.id===accountId?fromRegistry:null;
  // Backwards compatible for legacy tasks not yet registered in the vault.
  return getPersistentAccounts(req).accounts.find(a=>a.id===accountId)
    ||taskRegistry.getRetiredAccount(accountId)||null;
}
function selectTaskVideoOutput(outputs,task){
  if(!isMotionFlyWorkflow(task?.workflow))return selectFinalVideoOutput(outputs);
  return selectFinalVideoOutput(outputs.filter(x=>validProviderUrl(x?.fileUrl)),
    {expectedNodeId:MOTIONFLY_FINAL_VIDEO_NODE});
}
function selectMotionFlyOriginal(outputs){
  return selectOriginalVideoArchive(outputs.filter(output=>validProviderUrl(output.fileUrl)&&
    (output.nodeId==null||output.nodeId===''||String(output.nodeId)===MOTIONFLY_ZIP_NODE)));
}
function writeTaskState(taskId,result){
  const now=new Date().toISOString();
  const previous=taskRegistry.get(taskId);
  const patch={status:result.state,lastCheckedAt:now,
    statusDetail:typeof result.message==='string'?result.message.slice(0,240):null,
    providerCode:Number.isFinite(result.rawCode)?result.rawCode:null,
    deliveryNote:result.deliveryNote||null};
  const seconds=result.providerRuntimeSeconds;
  if((result.state==='success'||result.state==='waiting_output')&&Number.isFinite(seconds)&&seconds>=0){
    patch.providerRuntimeSeconds=seconds;patch.providerTimingCheckedAt=now;
  }
  if(result.state==='success'){
    const outputs=Array.isArray(result.outputs)?result.outputs:[];
    const originalRequired=motionFlyRequiresOriginal(previous);
    const video=originalRequired?null:selectTaskVideoOutput(outputs,previous);
    const canvas=video?.resultSource===MOTIONFLY_CANVAS_MP4_SOURCE;
    const savedCanvas=previous?.resultSource===MOTIONFLY_CANVAS_MP4_SOURCE;
    const zip=originalRequired?selectMotionFlyOriginal(outputs):
      previous?.workflow===MOTIONFLY_HD_NAME?null:selectOriginalVideoArchive(outputs);
    const frames=selectFrameDiagnosticArchive(outputs);
    const mask=outputs.find(x=>String(x.nodeId)==='394');
    const archivePreview=zip&&previous?.accountId?
      '/api/tasks/'+encodeURIComponent(taskId)+'/preview?accountId='+encodeURIComponent(previous.accountId):null;
    patch.resultUrl=originalRequired?archivePreview:
      (savedCanvas&&!canvas?previous.resultUrl:video?.fileUrl)||previous?.resultUrl||archivePreview;
    if(video&&isMotionFlyWorkflow(previous?.workflow)){
      if(canvas)patch.resultSource=MOTIONFLY_CANVAS_MP4_SOURCE;
      else if(!savedCanvas&&previous.resultSource!==ORIGINAL_VIDEO_SOURCE)patch.resultSource=MOTIONFLY_FINAL_MP4_SOURCE;
    }
    if(zip){patch.resultArchiveUrl=zip.fileUrl;patch.resultArchiveExpected=true;}
    if(frames){patch.frameArchiveUrl=frames.fileUrl;patch.hasFrameDiagnostics=true;}
    patch.referenceMaskUrl=mask?.fileUrl||null;
    patch.cameraQA=result.cameraQA||null;
    patch.finishedAt=previous?.finishedAt||now;
    patch.error=null;
  }else if(result.state==='failed'){
    patch.finishedAt=previous?.finishedAt||now;
    patch.error=result.message||'RunningHub mengonfirmasi task gagal.';
    if(result.failureCategory==='provider_audit')patch.failureCategory=result.failureCategory;
  }else{
    patch.error=result.state==='check_error'?'Status terbaru belum tersedia. Pemantauan akan dicoba kembali.':null;
  }
  const stored=taskRegistry.update(taskId,patch);
  if(stored&&stored.status!==previous?.status&&['success','failed'].includes(stored.status))
    console.info('RunningHub task timing',JSON.stringify(taskTimingReport(stored,stored.providerRuntimeSeconds??null)));
  if(stored&&stored.status!==previous?.status&&['success','failed'].includes(stored.status)){
    const benchmark=safeH3Result(stored,generationQueue)||longH3Result(stored,generationQueue);
    if(benchmark)console.info('H3 safe benchmark result',JSON.stringify(benchmark));
  }
  if(stored?.status==='success')scheduleResultMirror(stored);
  return stored;
}
// One checksum-locked, private caption diagnostic. Text never enters logs or
// ordinary responses; the expiring trial route can read its own result only.
const h3InventoryCaptions=new Map();
const h3ExecutionMonitor=createH3ExecutionMonitor({
  diagnosticText:({taskId,text})=>{
    if(taskRegistry.get(taskId)?.inputDiagnostics?.inferenceProfile==='native-photo-inventory-check')h3InventoryCaptions.set(taskId,text);
  },
  log:report=>{
    console.info('H3 execution trace',JSON.stringify(report));
    if(report.event==='execution_success'&&h3InventoryCaptions.has(report.taskId)&&
      taskRegistry.get(report.taskId)?.inputDiagnostics?.inferenceProfile==='native-photo-inventory-check')
      writeTaskState(report.taskId,{state:'success',outputs:[]});
  }});
const recordRifeProgress=createRifeProgressRecorder({registry:taskRegistry,
  log:report=>console.info('RIFE execution trace',JSON.stringify(report))});
const rifeExecutionMonitor=createRifeExecutionMonitor({log:recordRifeProgress});
const motionFlyExecutionMonitor=createMotionFlyExecutionMonitor({
  nodeOutput:(task,progressUrl,message)=>{
    const preview=captureMotionFlyCanvasPreview(message,task.motionFlyPreviewPrefix,progressUrl);
    if(preview)motionFlyCanvasOutputs.set(task.taskId,preview);
  },
  log:({taskId,event})=>{
    if(event!=='execution_success'||!motionFlyCanvasOutputs.has(taskId))return;
    const task=taskRegistry.get(taskId);
    if(task)void runningHubTaskState(taskId,task,task.accountId)
      .then(result=>writeTaskState(taskId,result)).catch(()=>{});
  }});
const observeH3Progress=(taskId,url)=>observeRegisteredH3Progress({
  taskId,url,registry:taskRegistry,monitor:h3ExecutionMonitor})||observeRegisteredH3Progress({
  taskId,url,registry:taskRegistry,monitor:rifeExecutionMonitor})||observeRegisteredH3Progress({
  taskId,url,registry:taskRegistry,monitor:motionFlyExecutionMonitor});
async function runningHubTaskState(taskId,account,accountId){
  const data=await rhJson('/task/openapi/outputs',account.key,{apiKey:account.key,taskId},30000);
  // The provider can return a progress URL while an existing task is running.
  // The observer never creates a job or changes provider billing.
  if(data?.data&&!Array.isArray(data.data)&&typeof data.data.netWssUrl==='string')
    observeH3Progress(taskId,data.data.netWssUrl);
  const code=Number(data?.code);
  if(code===0&&data?.resultStatus!=='PENDING_SETTLEMENT'&&Array.isArray(data?.data)&&data.data.length){
    const descriptors=data.data.map(x=>({fileUrl:x.fileUrl,fileType:x.fileType,nodeId:x.nodeId??null,
      ...(x.resultSource===MOTIONFLY_CANVAS_MP4_SOURCE?{resultSource:x.resultSource}:{}),
      ...(x.filename||x.fileName?{filename:String(x.filename||x.fileName)}:{})})).filter(x=>x.fileUrl);
    // RunningHub generates and interpolates final frames within the submitted workflow.
    // The website never runs an additional post-generation FPS conversion.
    const task=taskRegistry.get(taskId);
    if(motionFlyRequiresOriginal(task)){
      const original=selectMotionFlyOriginal(descriptors);
      const providerRuntimeSeconds=providerExecutionSeconds(data);
      return original?{state:'success',outputs:[original],rawCode:code,providerRuntimeSeconds}:
        {state:'waiting_output',rawCode:code,providerRuntimeSeconds,message:'Menunggu MP4 asli dari RunningHub.'};
    }
    const motionFly=isMotionFlyWorkflow(task?.workflow);
    const mp4Only=task?.workflow===MOTIONFLY_HD_NAME;
    const outputs=mp4Only?descriptors:await classifyOutputArchives(descriptors);
    const video=selectTaskVideoOutput(outputs,task);
    const archive=mp4Only?null:selectOriginalVideoArchive(outputs);
    if(motionFly&&!video&&!archive)
      return {state:'waiting_output',rawCode:code,message:'Menunggu video final dari RunningHub.'};
    if(video&&!archive&&!motionFly){
      const qa=await cameraStatus(taskId,video.fileUrl,accountId);
      if(qa)return {...qa,rawCode:code,providerRuntimeSeconds:providerExecutionSeconds(data)};
    }
    return {state:'success',outputs:mp4Only?[video]:outputs,rawCode:code,providerRuntimeSeconds:providerExecutionSeconds(data)};
  }
  // RunningHub's outputs endpoint is the authoritative source; /status is deprecated.
  if(code===813)return {state:'queued',rawCode:code,providerStatus:'QUEUED',
    message:'Dalam antrean RunningHub'};
  if(code===804)return {state:'running',rawCode:code,providerStatus:'RUNNING',
    message:rifeProgressMessage(taskRegistry.get(taskId))||'Sedang diproses di RunningHub'};
  if(code===0)return {state:'waiting_output',rawCode:code,
    message:data?.msg||'Menunggu hasil dari RunningHub',
    ...(data?.resultStatus==='PENDING_SETTLEMENT'?
      {providerStatus:data.resultStatus,providerRuntimeSeconds:data.taskCostTime}:{})};
  const failure=extractTaskFailure(data);
  if(code===805||failure){
    const task=taskRegistry.get(taskId);
    const detail=task?.workflow===TURBO8_E_WORKFLOW&&data.nativeAuditFailure?data.nativeAuditFailure:failure;
    const message=turbo8EAuditMessage(task,detail);
    return {state:'failed',rawCode:code,providerStatus:'FAILED',failure:detail,
      message:message||'RunningHub menyatakan task gagal.',...(message?{failureCategory:'provider_audit'}:{})};
  }
  // Unrecognized status is not proof of RunningHub still generating or of failure.
  return {state:'check_error',rawCode:Number.isFinite(code)?code:null,
    message:'Status RunningHub belum tersedia. Pemeriksaan akan diulang.'};
}
function recordTaskStatusError(taskId,error){
  const message=error?.code==='RH_WEB_AUTH_EXPIRED'?
    'Sesi akun RunningHub berakhir. Hubungkan ulang akun pemilik task di RunningHub Pool.':
    'Koneksi RunningHub belum tersedia. Pemeriksaan akan diulang.';
  taskRegistry.update(taskId,{status:'check_error',lastCheckedAt:new Date().toISOString(),error:message});
  return {state:'check_error',message};
}
let monitorBusy=false;
async function monitorRegisteredTasks(){
  if(monitorBusy)return;
  monitorBusy=true;
  try{
    const active=taskRegistry.active().filter(task=>isRunningHubWebKey(task.key));
    const ids=active.map(t=>t.taskId);
    const activeIds=new Set(ids);
    h3ExecutionMonitor.retain(ids);
    rifeExecutionMonitor.retain(ids);
    motionFlyExecutionMonitor.retain(ids);
    for(const id of motionFlyCanvasOutputs.keys())if(!activeIds.has(id))motionFlyCanvasOutputs.delete(id);
    const pending=active.sort((a,b)=>Date.parse(a.lastCheckedAt||0)-Date.parse(b.lastCheckedAt||0)).slice(0,8);
    await Promise.all(pending.map(async item=>{
      try{
        const data=await runningHubTaskState(item.taskId,item,item.accountId);
        writeTaskState(item.taskId,data);
      }catch(err){
        recordTaskStatusError(item.taskId,err);
      }
    }));
    await auditRifeTasks({tasks:taskRegistry.publicList().map(task=>({...task,
      rifeAuditCheckedAt:taskRegistry.get(task.taskId)?.rifeAuditCheckedAt,
      rifeAuditVersion:taskRegistry.get(task.taskId)?.rifeAuditVersion})),
      query:task=>runningHubWeb.inspectTask(taskRegistry.get(task.taskId).key,task.taskId),
      update:taskRegistry.update,log:report=>console.info('RIFE provider receipt',JSON.stringify(report))});
    await auditCompletedH3Timings({tasks:taskRegistry.publicList(),
      query:task=>{
        const original=taskRegistry.get(task.taskId);
        if(!original?.key)throw Error('Task credential unavailable');
        return rhJson('/task/openapi/outputs',original.key,{apiKey:original.key,taskId:task.taskId},30000);
      },
      update:(id,patch)=>taskRegistry.update(id,patch),
      log:report=>console.info('H3 provider timing audit',JSON.stringify(report))});
    await auditFailedH3Tasks({tasks:taskRegistry.publicList(),query:task=>{
      const original=taskRegistry.get(task.taskId);
      if(!original?.key)throw Error('Task credential unavailable');
      return rhJson('/task/openapi/outputs',original.key,{apiKey:original.key,taskId:task.taskId},30000);
    },queryV2:task=>{
      const original=taskRegistry.get(task.taskId);
      if(!original?.key)throw Error('Task credential unavailable');
      return rhJson('/openapi/v2/query',original.key,{taskId:task.taskId},30000);
    },update:taskRegistry.update,log:report=>console.info('H3 terminal audit',JSON.stringify(report))});
    taskRegistry.purgeExpired();
  }catch(err){console.warn('Task lifecycle monitor',err.message);}
  finally{monitorBusy=false;}
}
function getDeviceId(req) {
  const raw = String(req.headers['x-vanta-device'] || req.query?.deviceId || '').trim();
  return /^[a-zA-Z0-9_-]{20,128}$/.test(raw) ? raw : '';
}

function accountVaultPath(deviceId) {
  return path.join(ACCOUNT_DIR, `${deviceId}.enc`);
}

function normalizeAccounts(accounts) {
  const seen = new Set();
  const out = [];
  for (const account of Array.isArray(accounts) ? accounts : []) {
    if(!isRunningHubWebKey(account?.key))continue;
    const key = account?.fingerprint || account?.id || account?.key;
    if (!key || seen.has(key)) continue;
    seen.add(key);
    out.push(account);
  }
  out.forEach((a, i) => { a.name = `Account ${String(i + 1).padStart(2, '0')}`; });
  return out;
}

function loadEncryptedAccountFile(filePath) {
  try {
    const token = fs.readFileSync(filePath, 'utf8').trim();
    const data = decrypt(token);
    return normalizeAccounts(data?.accounts);
  } catch {
    return [];
  }
}

function loadGlobalAccounts() {
  return loadEncryptedAccountFile(GLOBAL_ACCOUNT_VAULT);
}

function recoverLegacyVaultAccounts() {
  const recovered = [];
  try {
    if (!fs.existsSync(ACCOUNT_DIR)) return recovered;
    for (const name of fs.readdirSync(ACCOUNT_DIR)) {
      if (!name.endsWith('.enc')) continue;
      recovered.push(...loadEncryptedAccountFile(path.join(ACCOUNT_DIR, name)));
    }
  } catch (error) {
    console.warn('legacy account vault recovery failed', error.message);
  }
  return normalizeAccounts(recovered);
}

function saveGlobalAccounts(accounts) {
  const normalized = normalizeAccounts(accounts);
  fs.mkdirSync(DATA_DIR, { recursive: true });
  const temp = `${GLOBAL_ACCOUNT_VAULT}.tmp-${process.pid}-${Date.now()}`;
  fs.writeFileSync(temp, encrypt({ accounts: normalized, updatedAt: new Date().toISOString() }), { mode: 0o600 });
  fs.renameSync(temp, GLOBAL_ACCOUNT_VAULT);
}

// Kept as the single persistence write path used by the existing endpoints.
// Account Pool is intentionally global for this private studio, not tied to browser/device localStorage.
function saveVaultAccounts(_deviceId, accounts) {
  saveGlobalAccounts(accounts);
}

function getPersistentAccounts(req) {
  let accounts = loadGlobalAccounts();

  // An intentionally emptied global vault must never re-import deleted legacy keys.
  if (!accounts.length && !fs.existsSync(GLOBAL_ACCOUNT_VAULT)) {
    const recovered = recoverLegacyVaultAccounts();
    const legacyCookieAccounts = getSession(req).accounts;
    accounts = normalizeAccounts([...recovered, ...legacyCookieAccounts]);
    if (accounts.length) {
      saveGlobalAccounts(accounts);
      console.log(`Recovered ${accounts.length} Account Pool entr${accounts.length === 1 ? 'y' : 'ies'} into global persistent vault.`);
    }
  }

  // Keep a non-empty compatibility value so existing endpoint guards do not depend on browser storage.
  return { deviceId: getDeviceId(req) || 'global', accounts };
}

function getSession(req) {
  const session = decrypt(req.cookies?.[COOKIE_NAME]);
  const base = session && typeof session === 'object' ? session : {};
  return {
    accounts: normalizeAccounts(base.accounts),
  };
}

function saveSession(res, session, req) {
  const secure = String(req.headers['x-forwarded-proto'] || '').includes('https') || req.secure;
  res.cookie(COOKIE_NAME, encrypt(session), {
    httpOnly: true,
    sameSite: 'lax',
    secure,
    maxAge: 180 * 24 * 60 * 60 * 1000,
    path: '/',
  });
}

function publicAccount(account, status = null) {
  return {
    id: account.id,
    name: account.name,
    addedAt: account.addedAt,
    lastUsedAt: account.lastUsedAt || null,
    connectionMode: 'access-token',
    status,
    canGenerate: !status?.stale&&canGenerateWithAccount(status, MIN_POOL_CREDITS),
  };
}
function poolSnapshot(accounts=loadGlobalAccounts()){
  const metadata=accounts.map(account=>{try{return runningHubWeb.sessionAudit(account.key);}catch{return {};}});
  const latest=field=>metadata.map(item=>item[field]).filter(value=>Number.isFinite(Date.parse(value||''))).sort().at(-1)||null;
  return {accounts:accounts.map(account=>{
    let status=null;try{status=runningHubWeb.cachedStatus(account.key);}catch{}
    return publicAccount(account,status);
  }),poolRefresh:{automatic:true,checkIntervalSeconds:RH_POOL_INTERVAL_MS/1000,renewIntervalSeconds:RH_AUTO_RENEW_INTERVAL_MS/1000,
    nextAutomaticCheckAt:metadata.map(item=>item.nextAutomaticCheckAt).filter(value=>Number.isFinite(Date.parse(value||''))).sort()[0]||null,
    lastCheckedAt:latest('lastCheckedAt'),lastAutomaticCheckAt:latest('lastAutomaticCheckAt'),
    lastTokenRefreshAt:latest('lastRenewedAt'),lastAutomaticTokenRefreshAt:latest('lastAutomaticRenewedAt'),
    reconnectRequired:metadata.filter(item=>item.reconnectRequired).length}};
}

async function rhJson(pathname, apiKey, body, timeout = 30000) {
  if(!isRunningHubWebKey(apiKey))throw Object.assign(new Error('Hubungkan access token RunningHub di Account Pool.'),
    {code:'RH_ACCESS_TOKEN_REQUIRED',definitelyRejected:true});
  return runningHubWeb.request(pathname,apiKey,body);
}

async function accountStatus(apiKey,options) {
  return runningHubWeb.status(apiKey,options);
}

async function uploadToRunningHub(apiKey, file) {
  return runningHubWeb.upload(apiKey,file);
}

function akatzSourcePlan(source){
  if(source.akatzRecipe===DIRECT_RECIPE)return directEPlan(source);
  if(source.akatzRecipe===VAE_CONTROL_RECIPE)return vaeControlPlan();
  return source.akatzRecipe==='remake'?remakeExecutionPlan(source):turbo8ExecutionPlan(source);
}

async function createTask({ apiKey, workflowKey, mode, imageFile, videoFile, sourceFps, rifeSource, h3Source, onBeforeSubmit, onModelPreparation }) {
  const h3=['minimaxH3','minimaxH3Akatz','minimaxH3AkatzV3'].includes(workflowKey);
  const isAkatz=workflowKey==='minimaxH3Akatz'||workflowKey==='minimaxH3AkatzV3';
  const isVaeControl=workflowKey==='minimaxH3Akatz'&&h3Source?.akatzRecipe==='turbo8-vae-control';
  const isRemake=workflowKey==='minimaxH3Akatz'&&h3Source?.akatzRecipe==='remake';
  let selectedGraph=workflowKey==='rife60'?rifeGraphForSourceFps(workflowGraphs.rife60,sourceFps,
    {mode,width:rifeSource?.width,height:rifeSource?.height}):workflowGraphs[workflowKey];
  if(h3&&!h3Source?.file)
    throw Error('Metadata video sumber H3 belum tervalidasi.');
  if(workflowKey==='minimaxH3Akatz'&&!isRemake&&h3Source.totalFrames>AKATZ_WINDOW_FRAMES)
    await assertH3MotionContextSchema(DATA_DIR);
  const imageName = workflowKey==='rife60'||isVaeControl?null:await uploadToRunningHub(apiKey,
    h3?(h3Source.referenceFile||imageFile):imageFile);
  const videoName = await uploadToRunningHub(apiKey, h3?h3Source.file:videoFile);
  if(isAkatz){
    if(h3Source.inferenceProfile!==AKATZ_PROFILE)throw Error('Profil Akatz belum tervalidasi.');
    if(isVaeControl){
      selectedGraph=vaeControlGraph(videoName);
    }else if(isRemake){
      selectedGraph=remakeGraphForInputs({imageName,videoName,source:h3Source});
    }else{
    onModelPreparation?.();
    const publicTurbo=workflowKey==='minimaxH3Akatz'&&h3Source.akatzRecipe==='turbo8-ref2v'?TURBO8_REF2V_MODEL.filename:null;
    const states={character:{phase:'checking_cache'},accelerator:{phase:publicTurbo?'ready':'checking_cache'}};
    const progress=component=>state=>{
      states[component]=state;
      const pending=Object.entries(states).filter(([,x])=>x.phase!=='ready');
      const active=pending.find(([,x])=>['uploading','waiting_confirmation','downloading','verifying'].includes(x.phase))||pending[0]||['all',{phase:'ready'}];
      onModelPreparation?.({component:active[0],...active[1]});
    };
    let characterLoraFile,turboLoraFile;
    try{[characterLoraFile,turboLoraFile]=await Promise.all([
      h3AkatzModels.character.ensure(apiKey,{onProgress:progress('character')}),
      publicTurbo||(workflowKey==='minimaxH3Akatz'?h3AkatzTurbo8Model:h3AkatzModels.turbo)
        .ensure(apiKey,{onProgress:progress('accelerator')})]);}
    catch(error){const failure=new Error(error?.message||'Persiapan model Akatz belum selesai.');
      failure.code='H3_MODEL_PREPARATION_FAILED';throw failure;}
    const build=workflowKey==='minimaxH3AkatzV3'?akatzV3.akatzGraphForInputs:
      h3Source.akatzRecipe===DIRECT_RECIPE?directEGraphForInputs:turbo8GraphForInputs;
    h3Source.finishExpressionRead?.();
    selectedGraph=build({imageName,videoName,source:h3Source,characterLoraFile,turboLoraFile});
    }
  }else if(workflowKey==='minimaxH3'){
    if(['guide-dmad4-ffp','guide-dmad4-ffp-focus'].includes(h3Source.inferenceProfile))
      h3Source.appearanceLoraFile=await h3AppearanceModel.ensure(apiKey);
    if(h3Source.inferenceProfile==='guide-dmad4-character-caption')
      h3Source.appearanceLoraFile=await h3CharacterModel.ensure(apiKey);
    selectedGraph=h3GraphForInputs(selectedGraph,{imageName,videoName,source:h3Source});
  }
  if(INTEGRATED_RIFE_WORKFLOWS.has(workflowKey))selectedGraph=withIntegratedRife60(selectedGraph);
  selectedGraph=withOriginalVideoArchive(selectedGraph);
  const payload = {
    // Akatz preserves each planned seed through a STRING expression override
    // and an INT graph link; direct noise_seed overrides became strings.
    // The other existing H3 profiles retain their current submission contract.
    nodeInfoList: workflowKey==='minimaxH3Akatz'&&!isRemake&&!isVaeControl ? turbo8SeedNodeInfo(h3Source) : h3 ? [] : [
      ...(workflowKey==='rife60'
        ? [{ nodeId: '1', fieldName: 'video', fieldValue: videoName },
           { nodeId: '2', fieldName: 'source_fps', fieldValue: sourceFps },
           { nodeId: '2', fieldName: 'target_fps', fieldValue: RIFE_TARGET_FPS }]
        : [{ nodeId: '30', fieldName: 'image', fieldValue: imageName },
           { nodeId: '33', fieldName: 'video', fieldValue: videoName }]),
      ...(workflowKey==='rife60' ? [] : [{ nodeId: '331', fieldName: 'seed', fieldValue: 50 }]),
    ],
    workflow: JSON.stringify(selectedGraph),
  };
  // Match the RunningHub instance selected by the user; keep queued legacy Lite unchanged.
  const instanceType=runningHubInstanceType(mode);
  if(instanceType)payload.instanceType=instanceType;

  // Mark a potentially paid submission only after native validation + Save.
  let submittedAt;
  const beforeSubmit=()=>{submittedAt=new Date().toISOString();onBeforeSubmit?.();};
  const data=await runningHubWeb.submit(apiKey,payload,{onBeforeSubmit:beforeSubmit});
  if (!data || Number(data.code) !== 0 || !data.data?.taskId) {
    // A known structured billing refusal is not a lost acknowledgement.
    // Any task ID or an explicit success code keeps the response ambiguous.
    const paidRefusal=/^Insufficient paid RH coins\. Consumer API keys can only spend paid RH coins; free RH coins are not accepted\.$/i;
    const messages=[data?.msg,data?.message,data?.data?.message,data?.data?.error];
    if(data&&['number','string'].includes(typeof data.code)&&Number.isFinite(Number(data.code))&&Number(data.code)!==0&&
      !data?.data?.taskId&&!data?.taskId&&messages.some(message=>message==='WORKFLOW_NOT_EXISTS')){
      const error=new Error('RunningHub tidak menemukan workspace workflow VANTA pada akun ini (WORKFLOW_NOT_EXISTS). Task tidak dibuat.');
      error.code='RH_WEB_WORKSPACE_NOT_FOUND';error.definitelyRejected=true;throw error;
    }
    if(data&&typeof data==='object'&&['number','string'].includes(typeof data.code)&&
      Number.isFinite(Number(data.code))&&Number(data.code)!==0&&!data?.data?.taskId&&!data?.taskId&&
      messages.some(message=>typeof message==='string'&&paidRefusal.test(message.replace(/\s+/g,' ').trim()))){
      const error=new Error('API RunningHub menolak akun ini dengan alasan "Insufficient paid RH coins". Task belum dibuat.');
      error.code='RUNNINGHUB_PAID_BALANCE_REQUIRED';error.definitelyRejected=true;
      error.providerCode=Number(data.code);throw error;
    }
    const balanceRefusals=new Set(['NOT_ENOUGH_BALANCE','TASK_CREATE_FAILED_BY_NOT_ENOUGH_POWER_VALUE']);
    if(data&&typeof data==='object'&&['number','string'].includes(typeof data.code)&&
      Number.isFinite(Number(data.code))&&Number(data.code)!==0&&!data?.data?.taskId&&!data?.taskId&&
      messages.some(message=>typeof message==='string'&&balanceRefusals.has(message.trim()))){
      const error=new Error('Kredit komputasi akun ini tidak mencukupi menurut RunningHub. Task belum dibuat. Pilih akun lain dengan saldo mencukupi.');
      error.code='RUNNINGHUB_INSUFFICIENT_BALANCE';error.definitelyRejected=true;
      error.providerCode=Number(data.code);throw error;
    }
    // A structured provider rejection with TASK_QUEUE_MAXED and no taskId
    // confirms that THIS attempted create did not enter RunningHub's queue.
    // A timeout, missing response, or arbitrary error is never safe to retry.
    if(!data?.data?.taskId&&explicitQueueMaxed(data))throw queueCapacityError();
    const validation=graphValidationError(data);
    if(validation){
      if(['native-fun-pose4-caption','native-fun-pose8-caption','native-fun-retarget4-caption','native-fun-retarget4-visual','native-fun-retarget4-face-performance','native-fun-retarget4-face-guard','native-fun-global4-face-attributes','native-fun-global8-face-attributes','native-fun-global4-warm-photo','native-fun-global4-face128','native-fun-global4-face128-keypoints'].includes(h3Source?.inferenceProfile))
        console.info('H3 native pose model validation',JSON.stringify(poseValidationSummary(data)));
      if(['guide-dmad4-ffp','guide-dmad4-ffp-focus','guide-dmad4-character-caption'].includes(h3Source?.inferenceProfile))
        console.info('H3 consistency model validation',JSON.stringify(consistencyModelChoices(data)));
      if(h3Source?.inferenceProfile==='guide-dmad4-focus')
        console.info('H3 long model validation',JSON.stringify(longH3ModelChoices(data)));
      if(workflowKey==='rife60')validation.message=validation.message.replace('workflow H3','workflow RIFE');
      throw validation;
    }
    const tips = data?.data?.promptTips;
    throw new Error(data?.msg || tips || 'RunningHub gagal membuat task.');
  }
  return { ...data.data, submittedAt, resultArchiveExpected:true };
}

const upload = multer({
  dest: '/tmp/vanta-motion/',
  limits: { files: 2, fileSize: VIDEO_MAX },
});

app.disable('x-powered-by');
app.use(express.json({ limit: '1mb' }));
app.use(cookieParser());
app.use((req,res,next)=>{
  if(req.cookies?.[COOKIE_NAME])res.clearCookie(COOKIE_NAME,{httpOnly:true,sameSite:'lax',path:'/'});
  next();
});
installNativePoseInspection({app,rootDir:DATA_DIR,getTask:id=>taskRegistry.get(id),getReference:referenceFile,
  taskId:process.env.VANTA_H3_INSPECT_TASK_ID||'',hash:process.env.VANTA_H3_INSPECT_TOKEN_HASH||'',
  expires:process.env.VANTA_H3_INSPECT_EXPIRES||'',
  probe:(task,graph)=>rhJson('/task/openapi/create',task.key,{apiKey:task.key,workflowId:LOCKED_WORKFLOW_ID,
    instanceType:'plus',workflow:JSON.stringify(graph),nodeInfoList:[]},60000),
  cancelUnexpected:async(task,id)=>{
    const response=await rhJson('/task/openapi/cancel',task.key,{apiKey:task.key,taskId:id},30000);
    if(Number(response?.code)!==0)throw Error('Validation task cancellation unconfirmed');
  }});
installAkatzInspection({app,rootDir:DATA_DIR,getTask:id=>taskRegistry.get(id),
  taskId:process.env.VANTA_H3_INSPECT_TASK_ID||'',hash:process.env.VANTA_H3_INSPECT_TOKEN_HASH||'',
  expires:process.env.VANTA_H3_INSPECT_EXPIRES||'',
  probe:(task,graph)=>rhJson('/task/openapi/create',task.key,{apiKey:task.key,workflowId:LOCKED_WORKFLOW_ID,
    instanceType:'plus',workflow:JSON.stringify(graph),nodeInfoList:[]},60000),
  cancelUnexpected:async(task,id)=>{
    const response=await rhJson('/task/openapi/cancel',task.key,{apiKey:task.key,taskId:id},30000);
    if(Number(response?.code)!==0)throw Error('Akatz schema task cancellation unconfirmed');
  }});
installConsistencyTrial({app,upload,queue:generationQueue,rootDir:DATA_DIR,getTask:id=>taskRegistry.get(id),
  getDiagnosticText:id=>h3InventoryCaptions.get(String(id)),
  getDiagnosticOutputs:async task=>{
    const response=await rhJson('/task/openapi/outputs',task.key,{apiKey:task.key,taskId:task.taskId},30000);
    return (Array.isArray(response?.data)?response.data:[])
      .filter(x=>['492','493','494','495'].includes(String(x.nodeId))&&typeof x.fileUrl==='string'&&/^https:\/\//.test(x.fileUrl))
      .slice(0,5).map(x=>({nodeId:String(x.nodeId),fileUrl:x.fileUrl,fileType:x.fileType}));
  },
  diagnoseTask:async id=>{
    const task=taskRegistry.get(id);
    return extractTaskFailure(await rhJson('/task/openapi/outputs',task.key,{apiKey:task.key,taskId:id},30000));
  },
  cancelTask:async id=>{
    const task=taskRegistry.get(id);
    const result=await rhJson('/task/openapi/cancel',task.key,{apiKey:task.key,taskId:id},30000);
    if(Number(result?.code)!==0)throw Error('Trial cancellation not confirmed');
    taskRegistry.update(id,{status:'failed',finishedAt:new Date().toISOString(),error:'Uji internal dihentikan untuk melengkapi jangkar frame awal.'});
    return {taskId:id,status:'cancelled'};
  },
  hash:process.env.VANTA_H3_CONSISTENCY_TOKEN_HASH||'',expires:process.env.VANTA_H3_CONSISTENCY_EXPIRES||''});
// Owner routes require a login. Vast workers authenticate with one job-scoped capability.
const ownerAuth = createOwnerAuth({ dataDir: DATA_DIR });
app.use('/api/auth', ownerAuth.router);
app.get('/login.html', (_req, res) => {
  res.set('Cache-Control', 'no-store');
  res.sendFile(path.join(__dirname, 'public/login.html'));
});
for (const name of ['auth.css', 'auth.js']) {
  app.get('/' + name, (_req, res) => {
    res.set('Cache-Control', 'no-store');
    res.sendFile(path.join(__dirname, 'public', name));
  });
}
const vastStudio=createVastStudio({dataDir:DATA_DIR,media:privateMedia,results:bucketResults,encrypt,decrypt});
const mp4Check=deliveryCheck(DATA_DIR,bucketResults);
app.use('/api/vast-worker',mp4Check.route,vastStudio.worker);
app.use(ownerAuth.requireOwner);
app.use('/api/vast',vastStudio.owner);
installExpressionInspection({app,rootDir:DATA_DIR,getTask:id=>taskRegistry.get(id),isOwner:ownerAuth.isOwner,
  resolveTask:task=>selectContextInspectionTask(task,loadGlobalAccounts(),accountStatus),
  probe:(task,graph)=>rhJson('/task/openapi/create',task.key,{apiKey:task.key,workflowId:LOCKED_WORKFLOW_ID,
    instanceType:'plus',workflow:JSON.stringify(graph),nodeInfoList:[]},60000),
  cancelUnexpected:async(task,id)=>{
    const response=await rhJson('/task/openapi/cancel',task.key,{apiKey:task.key,taskId:id},30000);
    if(Number(response?.code)!==0)throw Error('Expression inspection cancellation unconfirmed');
  },log:report=>console.info('H3 expression schema inspection',JSON.stringify(report))});
installH3ContextInspection({app,rootDir:DATA_DIR,getTask:id=>taskRegistry.get(id),isOwner:ownerAuth.isOwner,
  resolveTask:task=>selectContextInspectionTask(task,loadGlobalAccounts(),accountStatus),
  probe:(task,graph)=>rhJson('/task/openapi/create',task.key,{apiKey:task.key,workflowId:LOCKED_WORKFLOW_ID,
    instanceType:'plus',workflow:JSON.stringify(graph),nodeInfoList:[]},60000),
  cancelUnexpected:async(task,id)=>{
    const response=await rhJson('/task/openapi/cancel',task.key,{apiKey:task.key,taskId:id},30000);
    if(Number(response?.code)!==0)throw Error('Context inspection cancellation unconfirmed');
  }});
installH3ContextInspection({app,rootDir:DATA_DIR,mode:'motion',getTask:id=>taskRegistry.get(id),isOwner:ownerAuth.isOwner,
  resolveTask:task=>selectContextInspectionTask(task,loadGlobalAccounts(),accountStatus),
  probe:(task,graph)=>rhJson('/task/openapi/create',task.key,{apiKey:task.key,workflowId:LOCKED_WORKFLOW_ID,
    instanceType:'plus',workflow:JSON.stringify(graph),nodeInfoList:[]},60000),
  cancelUnexpected:async(task,id)=>{
    const response=await rhJson('/task/openapi/cancel',task.key,{apiKey:task.key,taskId:id},30000);
    if(Number(response?.code)!==0)throw Error('Motion context inspection cancellation unconfirmed');
  }});
// Agent bridge now inherits the same Owner session as every other VANTA feature.
app.use('/api/agent', createAgentBridge({ isOwner: ownerAuth.isOwner }));
// Independent provider: never shares RunningHub credits, task history, or account vault.
app.use('/api/kie',createKieStudio({encrypt,decrypt,dir:DATA_DIR}));
app.get('/vast-akatz.html', (_req, res) => res.redirect('/?workflow=vastAkatzE3'));
app.use(express.static(path.join(__dirname, 'public'), {
  maxAge: 0,
  etag: false,
  setHeaders(res) {
    res.setHeader('Cache-Control', 'no-store, no-cache, must-revalidate, max-age=0');
  },
}));

app.get('/health', (req, res) => res.json({ ok: true, service: 'vanta-motion-studio', workflows: Object.keys(workflowGraphs), persistentStorage: DATA_DIR, vastAkatzRevision:vastStudio.revision, runningHubAuthentication:'access-token' }));

app.get('/api/workflows', (req, res) => {
  res.json({ workflows: Object.values(workflowMeta).map(workflow=>({...workflow,supportedModes:RUNNINGHUB_NEW_MODES})) });
});

installDirectECanvas({app,upload,getPersistentAccounts,isRunningHubWebKey,runningHubWeb,imageMax:IMAGE_MAX,videoMax:VIDEO_MAX,
  getModels:()=>({characterLoraFile:h3AkatzModels.character.cachedFile(),turboLoraFile:h3AkatzTurbo8Model.cachedFile()})});
installAkatzEditorDownload({app,getModelFiles:req=>({
  characterLoraFile:h3AkatzModels.character.cachedFile(),
  turboLoraFile:req.query.akatzRecipe==='turbo8-ref2v'?TURBO8_REF2V_MODEL.filename:h3AkatzTurbo8Model.cachedFile()
}),buildWorkflow:(models,req)=>req.query.akatzRecipe===DIRECT_RECIPE?
  directECanvas({...models,source:directEPreset(req.query)}).editor:req.query.akatzRecipe===VAE_CONTROL_RECIPE?vaeControlEditor():(req.query.akatzRecipe==='remake'?remakeEditorForFrames:turbo8EditorForFrames)({...models,frames:req.query.frames?Number(req.query.frames):360,
  width:Number(req.query.width)||1080,height:Number(req.query.height)||1920,
  akatzRecipe:DEFAULT_AKATZ_RECIPE,...parseAkatzOptions('minimaxH3Akatz',req.query)}),
  filename:req=>({[DIRECT_RECIPE]:'VANTA-Akatz-E60-RunningHub.json',remake:REMAKE_EDITOR_FILENAME,[VAE_CONTROL_RECIPE]:VAE_CONTROL_FILENAME,'turbo8-ref2v':TURBO8_REF2V_EDITOR_FILENAME,'turbo8-calibrated':TURBO8_CALIBRATED_EDITOR_FILENAME,'turbo8-detail':TURBO8_DETAIL_EDITOR_FILENAME,'turbo8-face':TURBO8_FACE_EDITOR_FILENAME,'turbo8-texture':TURBO8_TEXTURE_EDITOR_FILENAME}[req.query.akatzRecipe??DEFAULT_AKATZ_RECIPE]||TURBO8_EDITOR_FILENAME),
  requiresUploadedModels:req=>!['remake',VAE_CONTROL_RECIPE].includes(req.query.akatzRecipe),
  validateRequest:req=>parseAkatzOptions('minimaxH3Akatz',req.query)});
installFrameDiagnostics({app,registry:taskRegistry,getAccount:taskAccount,request:axios.get,validUrl:validProviderUrl,
  getOutputs:async(taskId,account)=>{
    const data=await rhJson('/task/openapi/outputs',account.key,{apiKey:account.key,taskId},30000);
    if(Number(data?.code)!==0||!Array.isArray(data.data))throw Error('Keluaran RunningHub belum tersedia.');
    return classifyOutputArchives(data.data);
  }});

app.get('/api/session', async (req, res) => {
  const { deviceId, accounts } = getPersistentAccounts(req);
  if (!deviceId) return res.status(400).json({ error: 'Device session tidak tersedia. Reload halaman.' });
  res.json({
    ...poolSnapshot(accounts),
    workflowsReady: true,
    storage: 'persistent',
  });
});

async function connectRunningHubAccount(req,res){
  res.setHeader('Cache-Control','private, no-store');
  if(Object.hasOwn(req.body||{},'apiKey'))return res.status(410).json({error:'API key RunningHub sudah dihapus. Gunakan access token.',code:'RH_ACCESS_TOKEN_REQUIRED'});
  const origin=req.get('origin');
  if(origin){
    try{if(new URL(origin).host!==req.get('host'))throw Error();}
    catch{return res.status(403).json({error:'Permintaan token harus berasal dari Vanta.'});}
  }
  const deviceId=getDeviceId(req);
  if(!deviceId)return res.status(400).json({error:'Sesi perangkat tidak tersedia. Muat ulang Vanta.'});
  try{
    const connected=await runningHubWeb.connect(req.body?.session??req.body?.accessToken);
    const accounts=loadGlobalAccounts();
    let account=accounts.find(a=>a.key===connected.key);
    const updated=Boolean(account);
    if(!account){
      account={id:crypto.randomUUID(),name:`Account ${String(accounts.length+1).padStart(2,'0')}`,
        key:connected.key,fingerprint:crypto.createHash('sha256').update(connected.key).digest('hex').slice(0,16),
        addedAt:new Date().toISOString(),lastUsedAt:null};
      accounts.push(account);
    }
    delete account.lowBalanceImportAt; // Web funding is not limited to old RH coins.
    saveVaultAccounts(deviceId,accounts);
    const status=await accountStatus(connected.key).catch(error=>error.poolStatus||null);
    schedulePoolMaintenance();
    res.json({account:publicAccount(account,status),updated});
  }catch(error){res.status(400).json({error:error.message||'Access token RunningHub belum dapat diverifikasi.'});}
}
app.post('/api/accounts',connectRunningHubAccount);
app.post('/api/runninghub/access-token',connectRunningHubAccount);
// Older Vanta tabs can reconnect, but can never restore API-key credentials.
app.post('/api/runninghub/web-session',connectRunningHubAccount);

app.delete('/api/accounts/:id', async (req, res) => {
  const { deviceId, accounts } = getPersistentAccounts(req);
  if (!deviceId) return res.status(400).json({ error: 'Device session tidak tersedia. Reload halaman.' });
  const removing=accounts.find(a=>a.id===req.params.id);
  if(!removing)return res.status(404).json({error:'Akun tidak ditemukan.'});
  try{
    // Removing a key must never depend on the availability of object storage.
    // Retire its encrypted credentials first; registered tasks retain their own
    // credentials and all completed outputs retain their 72-hour lifetime.
    taskRegistry.retireAccount(removing);
    const next=loadGlobalAccounts().filter(a=>a.id!==req.params.id);
    saveVaultAccounts(deviceId,next);
    scheduleAccountResultArchiving(removing.id);
    res.json({ok:true});
  }catch(error){res.status(503).json({error:String(error.message||'Penghapusan ditunda: penyimpanan task belum siap.').slice(0,220)});}
});

async function refreshPool(req,{renewTokens=false,automatic=false}={}){
  const {deviceId,accounts}=getPersistentAccounts(req);
  const checked=await Promise.all(accounts.map(async account=>{
    try{
      if(automatic){
        const cached=runningHubWeb.cachedStatus(account.key),audit=runningHubWeb.sessionAudit(account.key);
        const incomplete=cached?.apiType==='WEB_SESSION'&&!cached.error&&
          (cached.billingVersion==='UNKNOWN'||cached.billingVersion==='NEW'&&cached.balancePoint==null);
        if(cached&&!incomplete&&Date.parse(audit.nextAutomaticCheckAt)>Date.now())return {account,status:cached};
      }
      const status=await accountStatus(account.key,{renewTokens,automatic,claimDailyCredit:automatic||renewTokens});
      // Presence and response metadata only: no token, raw provider text, or
      // numeric wallet/point balances enter the diagnostic log.
      console.info('RunningHub pool balance read',JSON.stringify({accountName:account.name,
        billingVersion:status.billingVersion,pointsKnown:status.balancePoint!=null,
        coinsKnown:status.remainCoins!=null,transitionCoinsKnown:status.transitionCoinRemained!=null,
        dailyCreditState:status.dailyCredit?.state||null,balanceRead:status.balanceRead||null}));
      return {account,status};
    }
    catch(error){return {account,status:error.poolStatus||{error:error.message,errorCode:error.code||null,
      providerCode:error.providerCode??null,sessionRenewal:{state:'failed',code:error.code||null}}};}
  }));
  // Access-token accounts may hold points or web benefits instead of RH coins.
  // Never delete them using the legacy RH-only retirement threshold.
  // Unknown/network-error balances are preserved rather than guessed.
  const {removed}=partitionAccountRefresh(checked,MIN_POOL_CREDITS);
  let autoRemovedCount=0;
  if(removed.length){
    const removedIds=new Set(removed.map(x=>x.account.id));
    // Reload after provider checks to avoid restoring accounts manually deleted
    // while the balance API was running.
    const latest=loadGlobalAccounts();
    const toRetire=latest.filter(a=>removedIds.has(a.id)&&!a.lowBalanceImportAt);
    const retiringIds=new Set(toRetire.map(a=>a.id));
    // Critical: encrypted task escrow must commit BEFORE deleting Pool entries.
    for(const account of toRetire)taskRegistry.retireAccount(account);
    const next=latest.filter(a=>!retiringIds.has(a.id));
    if(next.length!==latest.length)saveVaultAccounts(deviceId,next);
    autoRemovedCount=latest.length-next.length;
    for(const account of toRetire)scheduleAccountResultArchiving(account.id);
    if(autoRemovedCount)console.info('RunningHub Pool: auto-retired accounts below 100 RH',autoRemovedCount);
  }
  const qualifiedImports=new Map(checked.filter(({account,status})=>account.lowBalanceImportAt&&
    canGenerateWithAccount(status,MIN_POOL_CREDITS)).map(({account})=>[account.id,account.lowBalanceImportAt]));
  if(qualifiedImports.size){
    let changed=false;
    const next=loadGlobalAccounts().map(account=>{
      // Preserve a newer low-balance re-import while a status check was running.
      if(!qualifiedImports.has(account.id)||account.lowBalanceImportAt!==qualifiedImports.get(account.id))return account;
      const {lowBalanceImportAt,...eligible}=account;changed=true;return eligible;
    });
    if(changed)saveVaultAccounts(deviceId,next);
  }
  const remaining=loadGlobalAccounts();
  const renewed=checked.filter(x=>x.status.sessionRenewal?.state==='renewed').length;
  const failed=checked.filter(x=>x.status.sessionRenewal?.state==='failed').length;
  const accessOnly=checked.filter(x=>x.status.sessionRenewal?.state==='access_only').length;
  return {tokenRenewal:renewTokens?{requested:checked.length,renewed,failed,...(accessOnly?{accessOnly}:{})}:null,accounts:remaining.map(a=>{
    const status=checked.find(x=>x.account.id===a.id)?.status||null;
    return publicAccount(a,status);
  }),poolRefresh:poolSnapshot(remaining).poolRefresh,autoRemovedCount,minimumCredits:MIN_POOL_CREDITS};
}
app.post('/api/accounts/refresh',async(req,res)=>{
  try{res.json(await refreshPool(req,{renewTokens:true}));}
  catch(error){res.status(502).json({error:'Tidak dapat memperbarui Account Pool saat ini.'});}
  finally{schedulePoolMaintenance();}
});
app.get('/api/accounts/status',(_req,res)=>{
  res.setHeader('Cache-Control','private, no-store');
  res.json(poolSnapshot());
});

// Read provider balance fields without a create probe or Account Pool mutation.
// Authentication is inherited from ownerAuth.requireOwner above.
app.get('/api/runninghub/account-audit',async(req,res)=>{
  res.setHeader('Cache-Control','private, no-store');
  const instanceType=req.query.instanceType===undefined?'default':req.query.instanceType;
  if(!['default','plus'].includes(instanceType))return res.status(400).json({error:'Mode audit tidak valid.'});
  if(req.query.workflow!==undefined&&req.query.workflow!=='motionflyHD')return res.status(400).json({error:'Workflow audit tidak valid.'});
  if(req.query.billing!==undefined&&req.query.billing!=='1')return res.status(400).json({error:'Pilihan audit billing tidak valid.'});
  const workflowAudit=req.query.workflow==='motionflyHD'?motionFlyBillingWorkflow():null;
  res.json(await auditRunningHubAccounts({accounts:loadGlobalAccounts(),request:rhJson,instanceType,workflowAudit,includeBilling:req.query.billing==='1'}));
});
// Owner-only credential metadata. No token bytes, cookies or provider payloads.
app.get('/api/runninghub/session-audit',(_req,res)=>{
  res.setHeader('Cache-Control','private, no-store');
  res.json({checkedAt:new Date().toISOString(),accounts:loadGlobalAccounts().map(account=>{
    try{return {id:account.id,name:account.name,...runningHubWeb.sessionAudit(account.key)};}
    catch{return {id:account.id,name:account.name,unavailable:true};}
  })});
});

async function handleGeneration(req,res){
  const imageFile = req.files?.referenceImage?.[0];
  const videoFile = req.files?.videoReference?.[0];
  let rifeSource=null;
  let h3Source=null;
  let akatzPlan=null;
  let stagedReferences=null;
  const cleanup = () => {
    if(stagedReferences)discardReferences(stagedReferences).catch(e=>console.warn('Reference staging cleanup',e.message));
    if(rifeSource?.release)rifeSource.release().catch(e=>console.warn('RIFE temporary anchors cleanup',e.message));
    if(h3Source?.release)h3Source.release().catch(e=>console.warn('H3 temporary media cleanup',e.message));
    for (const f of [imageFile, videoFile]) if (f?.path) fs.promises.unlink(f.path).catch(() => {});
  };

  try {
    const workflowKey = String(req.body?.workflow || 'motionflyHD');
    // The public upload boundary validates this option before durable queueing.
    // Legacy queued jobs have no flag and retain the previous graph.
    const akatzOptions=parseAkatzOptions(workflowKey,req.body);
    const videoOnly=workflowKey==='rife60';
    if ((!videoOnly&&!imageFile) || !videoFile) throw new Error('Media input wajib diisi.');
    if (imageFile?.size > IMAGE_MAX) throw new Error('Reference Image maksimal 20 MB.');
    if (videoFile.size > VIDEO_MAX) throw new Error('Video Reference maksimal 100 MB.');
    if (!videoOnly&&!/^image\/(jpeg|png|webp)$/i.test(imageFile.mimetype)) throw new Error('Format gambar harus JPG, PNG, atau WEBP.');
    if (!/^video\/(mp4|quicktime|webm|x-matroska)$/i.test(videoFile.mimetype)) throw new Error('Format video harus MP4, MOV, atau WEBM.');

    const mode = String(req.body?.mode || 'standard');
    const requestedAccountId = String(req.body?.accountId || 'auto');
    if(['r15','koh1AntiObject','r4Lab'].includes(workflowKey))throw new Error('Workflow R4 sudah diganti. Muat ulang Vanta dan pilih MotionFly HD.');
    if (!workflowGraphs[workflowKey]) throw new Error('Workflow tidak dikenali.');
    if(['minimaxH3','minimaxH3Akatz','minimaxH3AkatzV3'].includes(workflowKey)){
      req.progress?.('analyzing');
      h3Source=workflowKey==='minimaxH3AkatzV3'?await akatzV3.prepareAkatzInput(videoFile,mode,imageFile):
        workflowKey==='minimaxH3Akatz'?await ({[DIRECT_RECIPE]:prepareDirectEInput,remake:prepareRemakeInput,[VAE_CONTROL_RECIPE]:prepareVaeControl,'turbo8-face':prepareTurbo8FaceInput}[akatzOptions.akatzRecipe]||prepareTurbo8Input)(videoFile,mode,imageFile):
        await prepareH3Input(videoFile,mode,imageFile,{
          inferenceProfile:req.h3BenchmarkProfile||H3_DEFAULT_PROFILE,diagnosticOutputs:Boolean(req.h3BenchmarkProfile)});
      if(workflowKey==='minimaxH3Akatz')h3Source.akatzRecipe=akatzOptions.akatzRecipe||'turbo8';
      if(h3Source.akatzRecipe==='turbo8-calibrated')readTurbo8Performance(h3Source);
      if(req.h3SafeFaceFocus)h3Source.referenceFace=req.h3SafeFaceFocus;
      if(req.h3SafeConditioning)h3Source.sparseConditioningMode=req.h3SafeConditioning;
      if(workflowKey==='minimaxH3Akatz')akatzPlan=akatzSourcePlan(h3Source);
      console.info('H3 media plan',JSON.stringify(workflowKey==='minimaxH3AkatzV3'?akatzV3.akatzExecutionPlan(h3Source):akatzPlan??h3ExecutionPlan(h3Source)));
    }
    if(videoOnly){
      req.progress?.('analyzing');
      const metadata=await verifyRifeInput(videoFile);
      rifeSource=await prepareAdaptiveRifeVideo(videoFile,metadata,{maxUploadBytes:VIDEO_MAX});
      console.info('RIFE adaptive preflight',
        {fps:metadata.sourceFps,measuredMotionFps:rifeSource.sourceFps,
         repair:rifeSource.adaptive,duplicateRatio:rifeSource.cadence?.duplicateRatio??0});
    }
    if (!['standard','plus','lite'].includes(mode)) throw new Error('Mode RunningHub tidak dikenali.');
    // Lite accepted here only to let already-queued legacy tasks finish.

    const { deviceId, accounts } = getPersistentAccounts(req);
    if (!deviceId) throw new Error('Device session tidak tersedia. Reload halaman.');
    if (!accounts.length) throw new Error('Belum ada akun RunningHub di Account Pool.');
    req.progress?.('checking_account');
    let candidates=[];
    if(requestedAccountId!=='auto'){
      const chosen=accounts.find(a=>a.id===requestedAccountId);
      if(!chosen||!isRunningHubWebKey(chosen.key))throw new Error('Akun access token yang dipilih tidak ditemukan.');
      const status=await accountStatus(chosen.key);
      if(!canGenerateWithAccount(status,MIN_POOL_CREDITS))
        throw new Error(status.billingConverting?'Saldo RunningHub sedang dikonversi. Coba lagi setelah selesai.':'Sesi akun RunningHub belum siap. Perbarui Account Pool atau hubungkan ulang token.');
      candidates=[chosen];
    }else{
      // Both automatic and manual selection accept access-token references only.
      const automaticAccounts=accounts.filter(a=>isRunningHubWebKey(a.key));
      const checked=await Promise.all(automaticAccounts.map(async account=>{
        try{return {account,status:await accountStatus(account.key)};}
        catch(error){return {account,status:{error:error.message}};}
      }));
      candidates=rankGenerationAccounts(checked,MIN_POOL_CREDITS)
        .map(x=>x.account);
      if(!candidates.length)throw new Error('Tidak ada sesi akun RunningHub yang siap. Perbarui Account Pool atau hubungkan ulang token.');
    }
    // Verify both input previews and encrypted task registry before a paid submission.
    req.progress?.('saving_references');
    stagedReferences=await stageReferences(h3Source?.referenceFile||imageFile,videoFile,{videoOnly});
    taskRegistry.ensureWritable();
    let lastError = null;
    let rejectedAtCapacity=0;
    let rejectedByBilling=0;
    const submittedWorkflow=workflowKey==='minimaxH3Akatz'?{...workflowMeta[workflowKey],revision:akatzPlan.revision,
      name:h3Source.akatzRecipe===DIRECT_RECIPE?DIRECT_PHOTO_NAME:
        h3Source.akatzRecipe==='remake'?'MiniMax H3 · Akatz · Viggle Remake · 1080p':
        h3Source.akatzRecipe===VAE_CONTROL_RECIPE?'MiniMax H3 · Akatz · Kontrol VAE':
        h3Source.akatzRecipe==='turbo8-ref2v'?'MiniMax H3 · Akatz V1.5 Native · 1080p · Turbo8 Ref2V F':
        h3Source.akatzRecipe==='turbo8-calibrated'?TURBO8_E_WORKFLOW:
        h3Source.akatzRecipe==='turbo8-detail'?'MiniMax H3 · Akatz V1.5 Native · 1080p · Turbo8 tekstur bergerak':
        h3Source.akatzRecipe==='turbo8-texture'?'MiniMax H3 · Akatz V1.5 Native · 1080p · Turbo8 tekstur foto':
        h3Source.akatzRecipe==='turbo8-face'?'MiniMax H3 · Akatz V1.5 Native · 1080p · Turbo8 wajah dan mimik':'MiniMax H3 · Akatz V1.5 Native · 1080p · Versi dasar'}:workflowMeta[workflowKey];
    for (const account of candidates) {
      try {
        req.progress?.('uploading_inputs');
        const task = await createTask({
          apiKey: account.key,
          workflowKey,
          mode,
          imageFile,
          videoFile:rifeSource?.file||videoFile,
          sourceFps:rifeSource?.sourceFps,
          rifeSource,
          h3Source,
          onBeforeSubmit:()=>{
            if(h3Source?.akatzRecipe==='turbo8-calibrated')
              akatzPlan.performanceCues=performanceCoverage(akatzPlan.segments,h3Source.expressionCues);
            req.submissionAttempted=true;req.progress?.('submitting',null,{account:{id:account.id,name:account.name,mode}});
          },
          onModelPreparation:details=>req.progress?.('preparing_models',null,details),
        });
        // Task is accepted/paid: register it before any post-submit work.
        // A local persistence problem must NOT retry submission against another account.
        let trackingRegistered=false;
        try{
          taskRegistry.add({taskId:String(task.taskId),accountId:account.id,
            accountName:account.name,key:account.key,workflow:submittedWorkflow.name,
            outputKind:workflowMeta[workflowKey].outputKind||'video',mode,
            resultArchiveExpected:task.resultArchiveExpected,
            motionFlyPreviewPrefix:task.motionFlyPreviewPrefix,
            video:videoFile.originalname,submittedAt:task.submittedAt,
            status:task.taskStatus==='RUNNING'?'running':'queued',
            inputDiagnostics:h3Source?(workflowKey==='minimaxH3AkatzV3'?akatzV3.akatzExecutionPlan(h3Source):akatzPlan??h3ExecutionPlan(h3Source)):
              videoOnly?{revision:'rife-target-fps-v1',width:rifeSource.width,height:rifeSource.height,
                sourceFps:rifeSource.sourceFps,targetFps:RIFE_TARGET_FPS,
                durationSeconds:rifeSource.durationSeconds,adaptive:rifeSource.adaptive,
                batchSize:rifeBatchSize(rifeSource,mode)}:null});
          trackingRegistered=true;
        }catch(registerError){
          console.error('Paid task accepted but registry write failed',String(task.taskId),registerError.message);
        }
        // Start with the URL returned by this accepted task, without waiting
        // for a later outputs response to expose it again. Never submit again.
        if(trackingRegistered)observeH3Progress(task.taskId,task.netWssUrl);
        let referencesStored=false;
        try{
          const stored=await commitReferences(stagedReferences,String(task.taskId),{videoOnly});
          referencesStored=stored.video&&(videoOnly||stored.image);
          stagedReferences=null;
        }catch(mediaError){
          console.error('Reference preview commit failed',String(task.taskId),mediaError.message);
        }
        // Never restore a deleted account from this request's earlier in-memory snapshot.
        try{
          const newestAccounts=loadGlobalAccounts();
          const currentAccount=newestAccounts.find(x=>x.id===account.id);
          if(currentAccount){
            currentAccount.lastUsedAt=new Date().toISOString();
            saveVaultAccounts(deviceId,newestAccounts);
          }
        }catch(vaultErr){console.error('Account timestamp update deferred',vaultErr.message);}
        cleanup();
        return res.json({
          ok: true,
          taskId: String(task.taskId),
          referencesStored,
          trackingRegistered,
          taskStatus: task.taskStatus || 'QUEUED',
          accountId: account.id,
          accountName: account.name,
          workflow: submittedWorkflow,
          mode,
          submittedAt: task.submittedAt,
          netWssUrl: task.netWssUrl || null,
        });
      } catch (error) {
        lastError = error;
        if(['RUNNINGHUB_INSUFFICIENT_BALANCE','RUNNINGHUB_PAID_BALANCE_REQUIRED'].includes(error.code)&&error.definitelyRejected===true)
          console.warn('RunningHub funding rejected before task creation',JSON.stringify({
            accountName:account.name,workflow:workflowKey,mode,code:error.code,
            providerCode:error.providerCode??null,taskCreated:false}));
        if(videoOnly&&error.code==='RUNNINGHUB_PAID_BALANCE_REQUIRED'&&error.definitelyRejected===true){
          // Only the exact structured provider refusal without any task ID is
          // eligible. Automatic may continue; a manual choice never moves.
          console.warn('RIFE account explicitly rejected before task creation',
            {accountId:account.id,providerCode:error.providerCode});
          if(requestedAccountId==='auto'){
            rejectedByBilling++;
            req.submissionAttempted=false;
            if(account!==candidates.at(-1))req.progress?.('checking_account');
            continue;
          }
        }
        if(['H3_MODEL_PREPARATION_FAILED','RUNNINGHUB_INSUFFICIENT_BALANCE','RUNNINGHUB_PAID_BALANCE_REQUIRED','RH_WEB_WORKSPACE_NOT_FOUND'].includes(error.code)){
          req.submissionAttempted=false;break;
        }
        if(error.definitelyRejected===true&&/^RH_WEB_/.test(String(error.code))){
          req.submissionAttempted=false;break;
        }
        if(videoOnly)console.warn('RIFE task attempt failed',
          {stage:req.submissionAttempted?'provider_submission':'pre_submit',
           class:String(error.code||error.name||'unknown').slice(0,50)});
        if(isDefinitelyRejectedGraph(error)){
          // RunningHub explicitly declined this graph before it entered the queue.
          // Do not resend the same invalid graph to other accounts.
          req.submissionAttempted=false;
          console.warn('RunningHub workflow validation rejected',workflowKey,String(error.message).slice(0,900));
          break;
        }
        if(isDefinitelyRejectedAtCapacity(error)){
          rejectedAtCapacity++;
          // RunningHub explicitly returned TASK_QUEUE_MAXED and no taskId.
          // The preceding request was REJECTED, not an unknown accepted job.
          req.submissionAttempted=false;
          console.info('RunningHub account at task capacity; checking next eligible account',account.id);
        }
        // Never re-submit a paid create after a transport timeout, ambiguous
        // response or other unconfirmed acknowledgement.
        if(!mayTryNextAccountAfterCreate({
          error,selectedAccount:requestedAccountId,attemptedCreate:req.submissionAttempted
        }))break;
      }
    }
    if(rejectedAtCapacity===candidates.length)
      throw new Error('Semua akun RunningHub yang memenuhi syarat sedang penuh (TASK_QUEUE_MAXED). Task belum diterima; tunggu slot akun tersedia.');
    if(rejectedByBilling===candidates.length&&lastError){
      lastError.message='API RunningHub menolak '+rejectedByBilling+' akun yang diperiksa dengan alasan "Insufficient paid RH coins". Tidak ada task yang dibuat.';
    }
    throw lastError || new Error('Tidak ada akun RunningHub yang dapat membuat task.');
  } catch (error) {
    cleanup();
    res.status(400).json({ error: error.message || 'Generate gagal.',
      ...(['RUNNINGHUB_INSUFFICIENT_BALANCE','RUNNINGHUB_PAID_BALANCE_REQUIRED','RH_WEB_WORKSPACE_NOT_FOUND'].includes(error.code)?{failureCode:error.code}:{}) });
  }
}

// The browser receives an upload acknowledgement while heavy preflight runs in the
// background. Files are persisted on the existing Railway volume before we respond.
async function runQueuedGeneration(job,report){
  const req={
    headers:{'x-vanta-device':job.deviceId},
    cookies:{},query:{},body:job.body,
    files:{...(job.image?{referenceImage:[job.image]}:{}),videoReference:[job.video]},
    progress:report,submissionAttempted:false,h3BenchmarkProfile:safeH3Profile(job)||longH3Profile(job)||consistencyH3Profile(job),
    h3SafeFaceFocus:safeH3FaceFocus(job),h3SafeConditioning:safeH3Conditioning(job)
  };
  let result=null,httpStatus=200;
  const response={
    status(code){httpStatus=code;return this;},
    json(data){result=data;return this;}
  };
  await handleGeneration(req,response);
  if(longH3Profile(job)||consistencyH3Profile(job))console.info('H3 long benchmark submission',JSON.stringify({
    jobId:job.jobId,accepted:result?.ok===true,taskId:/^\d{10,25}$/.test(String(result?.taskId||''))?String(result.taskId):null,
    submissionUnconfirmed:req.submissionAttempted&&result?.ok!==true}));
  if(result?.ok&&result.taskId){
    generationQueue.update(job.jobId,{
      stage:'accepted',message:'Task diterima RunningHub',
      task:result,error:null
    });
    return;
  }
  const failureStage=generationQueue.read(job.jobId)?.stage||'queued';
  if(req.submissionAttempted){
    console.warn('RunningHub acceptance unconfirmed',job.jobId,
      String(result?.error||'No acknowledgement').slice(0,160));
    generationQueue.update(job.jobId,{
      stage:'uncertain',failureStage,
      error:'Belum dapat memastikan apakah RunningHub menerima task. Periksa History sebelum mencoba lagi.'
    });
  }else{
    generationQueue.update(job.jobId,{
      stage:'error',failureStage,failureCode:result?.failureCode||null,error:result?.error||
        (httpStatus===400?'Persiapan media belum berhasil.':'Tidak dapat memulai pemrosesan video.')
    });
  }
}
generationQueue.setExecutor(runQueuedGeneration);

const rifeReferenceUpload=createRifeReferenceUpload({getDeviceId,queue:generationQueue,maxBytes:VIDEO_MAX,
  storageReady:()=>{
    if(!mediaStorageReady)void prepareMediaStorage();
    return mediaStorageReady;
  }});
app.use('/api/generate/rife-upload',rifeReferenceUpload.router);

// Upload can be retried with the same request ID without creating a second task.
app.post('/api/generate', upload.fields([
  {name:'referenceImage',maxCount:1},
  {name:'videoReference',maxCount:1}
]), async(req,res)=>{
  const image=req.files?.referenceImage?.[0],video=req.files?.videoReference?.[0];
  try{
    if(!mediaStorageReady){void prepareMediaStorage();
      return res.status(503).json({error:'Penyimpanan media sedang disiapkan atau belum tersedia. Task belum dikirim; coba lagi sebentar.'});}
    const deviceId=getDeviceId(req);
    if(!deviceId)return res.status(400).json({error:'Sesi perangkat tidak tersedia. Muat ulang halaman.'});
    const workflowKey=String(req.body?.workflow||'motionflyHD');
    try{parseAkatzOptions(workflowKey,req.body);}
    catch(error){return res.status(error.statusCode||400).json({error:error.message,code:error.code||null});}
    if(['r15','koh1AntiObject','r4Lab'].includes(workflowKey))
      return res.status(410).json({error:'Workflow R4 sudah diganti. Muat ulang Vanta dan pilih MotionFly HD.'});
    if(!workflowGraphs[workflowKey])return res.status(400).json({error:'Workflow tidak dikenali.'});
    const videoOnly=workflowKey==='rife60';
    if(!video||(!videoOnly&&!image))return res.status(400).json({error:'Media wajib diunggah.'});
    if(!canSubmitMachineMode(String(req.body?.mode||'standard')))
      return res.status(400).json({error:'Pilih mesin RunningHub Standard atau Plus.'});
    if((image?.size||0)>IMAGE_MAX||video.size>VIDEO_MAX)return res.status(413).json({error:'Gambar maksimal 20 MB dan video maksimal 100 MB.'});
    if((!videoOnly&&!/^image\/(jpeg|png|webp)$/i.test(image.mimetype))||!/^video\/(mp4|quicktime|webm|x-matroska)$/i.test(video.mimetype))
      return res.status(415).json({error:'Format gambar atau video tidak didukung.'});
    const id=String(req.headers['x-vanta-request-id']||crypto.randomUUID());
    if(!/^[a-f0-9]{8}-[a-f0-9]{4}-[1-8][a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/i.test(id))
      return res.status(400).json({error:'ID upload tidak valid.'});
    // Freeze the current recipe on new submissions. Older queued jobs keep their original fallback.
    if(workflowKey==='minimaxH3Akatz')req.body.akatzRecipe??=DEFAULT_AKATZ_RECIPE;
    const staged=await generationQueue.stage({jobId:id,deviceId,body:req.body||{},image,video});
    res.setHeader('Cache-Control','no-store');
    res.status(202).json(staged);
  }catch(error){
    console.error('Generation upload preflight failed',String(error.message||error).slice(0,190));
    const full=/ENOSPC|No space left on device/i.test(String(error.code||'')+' '+error.message);
    res.status(503).json({error:full?'Penyimpanan server penuh. Task belum dikirim ke RunningHub.':
      'Referensi belum berhasil disimpan server. Task belum dikirim; coba lagi setelah penyimpanan tersedia.'});
  }finally{
    for(const file of [image,video])if(file?.path)fs.promises.rm(file.path,{force:true}).catch(()=>{});
  }
});
app.get('/api/generate/jobs', (req,res)=>{
  const deviceId=getDeviceId(req);
  if(!deviceId)return res.status(401).json({error:'Sesi perangkat tidak tersedia.'});
  res.setHeader('Cache-Control','no-store');
  res.json({jobs:generationQueue.latest(deviceId)});
});
app.get('/api/generate/jobs/:jobId', (req,res)=>{
  const deviceId=getDeviceId(req);
  if(!deviceId)return res.status(401).json({error:'Sesi perangkat tidak tersedia.'});
  const jobId=String(req.params.jobId);
  const job=generationQueue.owned(jobId,deviceId)||rifeReferenceUpload.pendingJob(jobId,deviceId);
  if(!job)return res.status(404).json({error:'Pengiriman tidak ditemukan.'});
  res.setHeader('Cache-Control','no-store');
  res.json(job);
});

async function resolveTaskVideoUrl(account, taskId) {
  const task=taskRegistry.get(taskId);
  if(motionFlyRequiresOriginal(task))
    throw Object.assign(Error('MP4 asli belum tersedia.'),{statusCode:409});
  if(task?.accountId===account.id&&task.resultSource===MOTIONFLY_CANVAS_MP4_SOURCE&&
    validProviderUrl(task.resultUrl)&&Date.now()-Date.parse(task.finishedAt)<MOTION_VIDEO_RETENTION_MS)
    return task.resultUrl;
  const data = await rhJson('/task/openapi/outputs', account.key, { apiKey: account.key, taskId }, 30000);
  if (!data || Number(data.code) !== 0 || data.resultStatus==='PENDING_SETTLEMENT' || !Array.isArray(data.data) || !data.data.length) {
    const err = new Error(data?.msg || 'Video belum tersedia.');
    err.statusCode = 409;
    throw err;
  }
  const output=selectTaskVideoOutput(data.data,task);
  if(isMotionFlyWorkflow(task?.workflow)&&output){
    if(task.accountId===account.id&&task.resultSource!==ORIGINAL_VIDEO_SOURCE)
      writeTaskState(taskId,{state:'success',outputs:data.data,rawCode:0,providerRuntimeSeconds:providerExecutionSeconds(data)});
    return output.fileUrl;
  }
  if(task?.workflow===MOTIONFLY_HD_NAME)
    throw Object.assign(new Error('MP4 final belum tersedia dari RunningHub.'),{statusCode:409});
  if(selectOriginalVideoArchive(data.data)){
    const err=new Error('Pulihkan task ke History untuk mengambil MP4 asli dari ZIP.');
    err.statusCode=409;throw err;
  }
  const fileUrl = String(output?.fileUrl || '');
  if (!/^https?:\/\//i.test(fileUrl)) {
    const err = new Error('URL hasil video tidak valid.');
    err.statusCode = 502;
    throw err;
  }
  return fileUrl;
}

// On-demand lookup of an existing task. It NEVER creates a new paid RunningHub job.
app.delete('/api/tasks/:taskId/history',(req,res)=>{
  const {deviceId}=getPersistentAccounts(req);
  if(!deviceId)return res.status(401).json({error:'Sesi browser tidak tersedia.'});
  const id=String(req.params.taskId||''),accountId=String(req.body?.accountId||'');
  if(!/^\d{10,25}$/.test(id)||!accountId)return res.status(400).json({error:'Task atau akun tidak valid.'});
  try{
    const archivedTask=taskRegistry.get(id);
    const removed=taskRegistry.removeCompleted(id,accountId);
    if(!removed)return res.status(404).json({error:'Task tidak ditemukan di History.'});
    if(archivedTask)void bucketResults.remove(archivedTask).catch(err=>console.warn('Bucket result removal deferred',err.message));
    void motionResults.remove(id).catch(err=>console.warn('Archive removal',err.message));
    return res.json({ok:true});
  }catch(error){
    return res.status(/masih diproses/.test(error.message)?409:400)
      .json({error:String(error.message||'Tidak dapat menghapus History.').slice(0,180)});
  }
});
app.get('/api/tasks/history',(req,res)=>{
  try{res.setHeader('Cache-Control','private, no-store');res.json({tasks:taskRegistry.publicList()});}
  catch(error){res.status(503).json({error:'Riwayat server sementara tidak tersedia.'});}
});
// Read-only inspection of an already registered task. No create or cancellation.
app.get('/api/tasks/:taskId/audit',async(req,res)=>{
  const taskId=String(req.params.taskId||''),account=registeredAccount(taskId);
  if(!/^\d{10,25}$/.test(taskId)||!account||!isRunningHubWebKey(account.key))
    return res.status(404).json({error:'Task tidak ditemukan.'});
  res.setHeader('Cache-Control','private, no-store');
  try{
    const report=await runningHubWeb.inspectTask(account.key,taskId);
    const task=taskRegistry.get(taskId);
    report.delivery=req.query.verifyDelivery==='1'?await originalDelivery.verify(taskId):{
      source:task.resultSource||null,bytes:task.resultOriginalBytes??null,sha256:task.resultOriginalSHA256||null};
    res.json(report);
  }
  catch{res.status(502).json({error:'Detail status RunningHub belum dapat dibaca.'});}
});
// Recover existing browser History into encrypted server registry BEFORE Account Pool cleanup.
// Never creates a paid RunningHub task.
app.post('/api/tasks/claim',async(req,res)=>{
  const input=Array.isArray(req.body?.tasks)?req.body.tasks.slice(0,30):[];
  const accounts=[...getPersistentAccounts(req).accounts,
    ...taskRegistry.retiredAccounts().map(x=>taskRegistry.getRetiredAccount(x.id))];
  const restored=[];
  const attempt=async item=>{
    const taskId=String(item.taskId||''),accountId=String(item.accountId||'');
    if(!/^\d{10,25}$/.test(taskId))return;
    if(taskRegistry.get(taskId)){restored.push(taskId);return;}
    const account=accounts.find(x=>x.id===accountId);
    if(!account)return;
    try{
      const data=await rhJson('/task/openapi/outputs',account.key,{apiKey:account.key,taskId},9000);
      if(!isTrackableTaskCode(data?.code,data))return;
      const code=Number(data.code);
      taskRegistry.add({taskId,accountId:account.id,accountName:account.name,key:account.key,
        workflow:String(item.workflow||'Legacy task').slice(0,140),
        outputKind:item.outputKind==='diagnostic'?'diagnostic':'video',
        mode:['standard','plus','lite'].includes(item.mode)?item.mode:'standard',video:String(item.video||'').slice(0,140),
        submittedAt:Number.isFinite(Date.parse(item.startedAt))?item.startedAt:new Date().toISOString(),
        status:code===813?'queued':'running'});
      restored.push(taskId);
    }catch(error){console.warn('Legacy task claim deferred',taskId,error.message);}
  };
  // Bounded concurrency protects RunningHub and avoids stalling the interface on 30 serial requests.
  for(let i=0;i<input.length;i+=5)
    await Promise.all(input.slice(i,i+5).map(attempt));
  res.json({restored:restored.length,restoredIds:restored});
});
app.post('/api/tasks/:taskId/recover',async(req,res)=>{
  const taskId=String(req.params.taskId||'');
  if(!/^\d{10,25}$/.test(taskId))return res.status(400).json({error:'Task ID tidak valid.'});
  const registered=registeredAccount(taskId);
  if(registered&&isRunningHubWebKey(registered.key))return res.json({ok:true,accountId:registered.id,accountName:registered.name});
  const accounts=[...getPersistentAccounts(req).accounts,
    ...taskRegistry.retiredAccounts().map(x=>taskRegistry.getRetiredAccount(x.id))];
  for(const account of accounts.slice(0,65)){
    try{
      const data=await rhJson('/task/openapi/outputs',account.key,{apiKey:account.key,taskId},15000);
      if(isTrackableTaskCode(data?.code,data)){
        const restored=taskRegistry.add({taskId,accountId:account.id,accountName:account.name,
          key:account.key,workflow:'Recovered task',submittedAt:new Date().toISOString(),status:'running'});
        return res.json({ok:true,accountId:restored.accountId,accountName:restored.accountName});
      }
    }catch(error){/* Continue checking; no paid generation occurs. */}
  }
  res.status(404).json({error:'Akun pemilik task lama tidak dapat ditemukan. Proses RunningHub tidak dibatalkan.'});
});
app.post('/api/tasks/:taskId',async(req,res)=>{
  const taskId=String(req.params.taskId||'');
  if(!/^\d{10,25}$/.test(taskId))return res.status(400).json({error:'Task ID tidak valid.'});
  const accountId=String(req.body?.accountId||'');
  const account=taskAccount(req,taskId,accountId);
  if(!account)return res.status(409).json({state:'check_error',message:'Koneksi pemantauan akan dicoba kembali.'});
  try{
    const data=await runningHubTaskState(taskId,account,accountId||account.id);
    const task=taskRegistry.get(taskId);
    if(task){
      const stored=writeTaskState(taskId,data);
      if(data.state==='success'&&motionFlyRequiresOriginal(task))
        data.outputs=[{fileUrl:stored.resultUrl,fileType:'mp4'}];
    }
    res.json(data);
  }catch(error){
    res.json(recordTaskStatusError(taskId,error));
  }
});

// The Account Pool provides the same account-scoped access used by task preview.
// No public static directory or direct filesystem paths are exposed.
function referenceAccess(req){
  const id=String(req.params.taskId||'');
  const accountId=String(req.query?.accountId||req.body?.accountId||'');
  if(!/^\d{10,25}$/.test(id))return false;
  return !!taskAccount(req,id,accountId);
}
app.get('/api/task-references/:taskId', async(req,res)=>{
  if(!referenceAccess(req))return res.status(404).json({error:'Referensi tidak tersedia untuk akun ini.'});
  res.setHeader('Cache-Control','private, no-store');
  try{res.json(await resolvedReferenceAvailability(req.params.taskId));}
  catch{res.status(503).json({error:'Referensi sementara belum dapat dibaca.'});}
});
app.get('/api/task-references/:taskId/:kind', async(req,res)=>{
  if(!referenceAccess(req))return res.status(404).end();
  const kind=String(req.params.kind);
  if(!['image','video'].includes(kind))return res.status(404).end();
  try{
    const media=await openRemoteReference(req.params.taskId,kind,req.headers.range);
    if(media){
      res.status(media.status);res.setHeader('Cache-Control','private, no-store');
      res.type(kind==='image'?'image/jpeg':'video/mp4');res.setHeader('Accept-Ranges','bytes');
      if(media.contentLength!=null)res.setHeader('Content-Length',String(media.contentLength));
      if(media.contentRange)res.setHeader('Content-Range',media.contentRange);
      media.body.on('error',()=>res.destroy());media.body.pipe(res);return;
    }
  }catch(error){
    if(error?.$metadata?.httpStatusCode===416)return res.status(416).end();
    if(!referenceFile(req.params.taskId,kind))return res.status(503).end();
  }
  const file=referenceFile(req.params.taskId,kind);
  if(!file)return res.status(404).end();
  res.setHeader('Cache-Control','private, no-store');
  res.type(kind==='image'?'image/jpeg':'video/mp4');
  // Use sendFile's range support for HTML5 video seeking.
  res.sendFile(file);
});
app.get('/api/camera-video/:taskId',(req,res)=>{
  const accountId=String(req.query?.accountId||'');
  if(!taskAccount(req,req.params.taskId,accountId))return res.status(404).end();
  const video=readCorrected(req.params.taskId);
  if(!video)return res.status(404).end();
  res.setHeader('Cache-Control','private, no-store');res.type('video/mp4');res.sendFile(video);
});

async function streamBucketVideo(req,res,{download=false}={}){
  const item=taskRegistry.get(req.params.taskId);
  if(!item||item.status!=='success'||!bucketResults.ready)return false;
  let media;
  try{media=await bucketResults.open(item,req.headers.range);}
  catch(error){console.warn('Motion bucket read unavailable',String(error.message||error).slice(0,160));return false;}
  if(!media)return false;
  res.status(media.status);
  res.setHeader('Cache-Control','private, no-store');
  res.setHeader('Content-Type',media.contentType);
  res.setHeader('Accept-Ranges','bytes');
  if(media.contentLength!=null)res.setHeader('Content-Length',String(media.contentLength));
  if(media.contentRange)res.setHeader('Content-Range',media.contentRange);
  res.setHeader('Content-Disposition',(download?'attachment':'inline')+`; filename="motion-${req.params.taskId}.mp4"`);
  media.body.on('error',error=>{console.error('Motion bucket stream error',error.message);res.destroy(error);});
  media.body.pipe(res);
  return true;
}
app.get('/api/tasks/:taskId/preview', async (req, res) => {
  const { accounts } = getPersistentAccounts(req);
  const accountId = String(req.query?.accountId || '');
  const account = taskAccount(req,req.params.taskId,accountId);
  if (!account) return res.status(404).json({ error: 'Task tidak tersedia untuk akun ini.' });
  try{await originalDelivery.ensureForPlayback(req.params.taskId);}
  catch(error){return res.status(error.statusCode||502).json({error:'MP4 asli belum siap. Muat ulang untuk mencoba kembali.'});}
  if(await streamBucketVideo(req,res))return;
  const originalTask=taskRegistry.get(req.params.taskId);
  if(originalTask?.resultSource===ORIGINAL_VIDEO_SOURCE){
    const file=motionResults.readOriginal(originalTask);
    if(!file)return res.status(503).json({error:'Arsip video asli sementara tidak tersedia.'});
    res.setHeader('Cache-Control','private, no-store');res.type('video/mp4');return res.sendFile(file);
  }
  const archived=motionResults.read(req.params.taskId);
  if(archived){res.setHeader('Cache-Control','private, no-store');res.type('video/mp4');return res.sendFile(archived);}
  const final40=readLegacyFinal40(req.params.taskId);
  if(final40){res.setHeader('Cache-Control','private, no-store');res.type('video/mp4');return res.sendFile(final40);}
  const corrected=readCorrected(req.params.taskId);
  if(corrected){res.setHeader('Cache-Control','private, no-store');res.type('video/mp4');return res.sendFile(corrected);}
  try {
    const fileUrl = await resolveTaskVideoUrl(account, req.params.taskId);
    const range = req.headers.range;
    const upstream = await axios.get(fileUrl, {
      responseType: 'stream',
      timeout: 10 * 60 * 1000,
      maxRedirects: 5,
      headers: range ? { Range: range } : {},
      validateStatus: status => status === 200 || status === 206,
    });

    res.status(upstream.status);
    res.setHeader('Content-Type', upstream.headers['content-type'] || 'video/mp4');
    res.setHeader('Content-Disposition', `inline; filename="motion-${req.params.taskId}.mp4"`);
    res.setHeader('Cache-Control', 'private, no-store');
    res.setHeader('Accept-Ranges', upstream.headers['accept-ranges'] || 'bytes');
    if (upstream.headers['content-length']) res.setHeader('Content-Length', upstream.headers['content-length']);
    if (upstream.headers['content-range']) res.setHeader('Content-Range', upstream.headers['content-range']);
    if (upstream.headers.etag) res.setHeader('ETag', upstream.headers.etag);
    if (upstream.headers['last-modified']) res.setHeader('Last-Modified', upstream.headers['last-modified']);

    upstream.data.on('error', err => {
      console.error('preview stream failed', err.message);
      if (!res.headersSent) res.status(502).end();
      else res.destroy(err);
    });
    upstream.data.pipe(res);
  } catch (error) {
    if (!res.headersSent) res.status(error.statusCode || 502).json({ error: error.message || 'Preview video gagal dimuat.' });
  }
});

app.get('/api/tasks/:taskId/download', async (req, res) => {
  const { accounts } = getPersistentAccounts(req);
  const accountId = String(req.query?.accountId || '');
  const account = taskAccount(req,req.params.taskId,accountId);
  if (!account) return res.status(404).json({ error: 'Task tidak tersedia untuk akun ini.' });
  try{await originalDelivery.ensureForPlayback(req.params.taskId);}
  catch(error){return res.status(error.statusCode||502).json({error:'MP4 asli belum siap. Muat ulang untuk mencoba kembali.'});}
  if(await streamBucketVideo(req,res,{download:true}))return;
  const originalTask=taskRegistry.get(req.params.taskId);
  if(originalTask?.resultSource===ORIGINAL_VIDEO_SOURCE){
    const file=motionResults.readOriginal(originalTask);
    if(!file)return res.status(503).json({error:'Arsip video asli sementara tidak tersedia.'});
    res.setHeader('Cache-Control','private, no-store');return res.download(file,'motion-'+req.params.taskId+'.mp4');
  }
  const archived=motionResults.read(req.params.taskId);
  if(archived)return res.download(archived,'motion-'+req.params.taskId+'.mp4');
  const final40=readLegacyFinal40(req.params.taskId);
  if(final40)return res.download(final40,'motion-'+req.params.taskId+'-40fps.mp4');
  const corrected=readCorrected(req.params.taskId);
  if(corrected)return res.download(corrected,'motion-'+req.params.taskId+'-camera-checked.mp4');
  try {
    const fileUrl = await resolveTaskVideoUrl(account, req.params.taskId);

    const upstream = await axios.get(fileUrl, {
      responseType: 'stream',
      timeout: 10 * 60 * 1000,
      maxRedirects: 5,
      validateStatus: status => status >= 200 && status < 400,
    });
    res.setHeader('Content-Type', upstream.headers['content-type'] || 'video/mp4');
    if (upstream.headers['content-length']) res.setHeader('Content-Length', upstream.headers['content-length']);
    res.setHeader('Content-Disposition', `attachment; filename="motion-${req.params.taskId}.mp4"`);
    res.setHeader('Cache-Control', 'private, no-store');
    upstream.data.on('error', err => {
      console.error('download stream failed', err.message);
      if (!res.headersSent) res.status(502).end();
      else res.destroy(err);
    });
    upstream.data.pipe(res);
  } catch (error) {
    if (!res.headersSent) res.status(502).json({ error: error.message || 'Download video gagal.' });
  }
});

// Handle mobile upload interruptions as input errors, not opaque HTTP 500 HTML pages.
app.use((error,req,res,next)=>{
  if(req.path!=='/api/generate')return next(error);
  if(res.headersSent)return next(error);
  const tooLarge=error?.code==='LIMIT_FILE_SIZE'||error?.code==='LIMIT_FILE_COUNT';
  const message=tooLarge?
    'Ukuran referensi terlalu besar. Gambar maksimal 20 MB dan video maksimal 100 MB.':
    error?.code==='LIMIT_UNEXPECTED_FILE'?'Gunakan satu gambar dan satu video referensi.':
    'Upload referensi terputus sebelum selesai. Periksa koneksi lalu coba kembali.';
  console.warn('Upload rejected before paid task',String(error.code||error.message||'interrupted').slice(0,100));
  res.status(tooLarge?413:400).json({error:message});
});

app.use((req, res) => {
  res.setHeader('Cache-Control', 'no-store, no-cache, must-revalidate, max-age=0');
  res.sendFile(path.join(__dirname, 'public/index.html'));
});

const startupGlobalAccounts = loadGlobalAccounts();
const startupLegacyAccounts = recoverLegacyVaultAccounts();
if (!fs.existsSync(GLOBAL_ACCOUNT_VAULT) && !startupGlobalAccounts.length && startupLegacyAccounts.length) {
  saveGlobalAccounts(startupLegacyAccounts);
}
console.log(`Account vault startup: global=${loadGlobalAccounts().length}, legacy=${startupLegacyAccounts.length}`);
// Repair old VANTA-only empty drafts before the next Generate. This imports a
// blank workflow on each connected account; it never submits /task/create.
void (async()=>{
  for(const account of loadGlobalAccounts().filter(a=>isRunningHubWebKey(a.key))){
    try{await runningHubWeb.prepare(account.key);console.info('RunningHub workspace verified',account.name);}
    catch(error){console.warn('RunningHub workspace preparation deferred',account.name,String(error.code||'unavailable'));}
  }
})();
console.info('RunningHub model receipts',JSON.stringify({ffp:Boolean(h3AppearanceModel.cachedFile()),character:Boolean(h3CharacterModel.cachedFile()),akatz:Boolean(h3AkatzModels.character.cachedFile()),turbo:Boolean(h3AkatzModels.turbo.cachedFile()),turbo8:Boolean(h3AkatzTurbo8Model.cachedFile())}));
// Cache-only reuse authorizes existing MD5 paths for the other pool accounts.
// This cannot download weights, PUT bytes, create inference, retry or cancel.
void (async()=>{
  const accounts=loadGlobalAccounts();let readyAccounts=0;
  for(let i=0;i<accounts.length;i+=3){
    const results=await Promise.allSettled(accounts.slice(i,i+3).map(async account=>{
      const files=await Promise.all([h3AkatzModels.character.primeCached(account.key),h3AkatzModels.turbo.primeCached(account.key),h3AkatzTurbo8Model.primeCached(account.key)]);
      return files.every(Boolean);
    }));
    readyAccounts+=results.filter(x=>x.status==='fulfilled'&&x.value).length;
  }
  console.info('H3 uploaded model cache readiness',JSON.stringify({accounts:accounts.length,readyAccounts,cacheOnly:true}));
})().catch(()=>console.warn('H3 uploaded model cache check unavailable'));
pruneOldJobs().catch(error=>console.warn('Camera job cleanup',error.message));
// Free only completed/abandoned input copies, then migrate unexpired previews
// with verified bucket receipts. Existing paid tasks never get resubmitted.
function prepareMediaStorage(){
  if(mediaStorageReady)return Promise.resolve(true);
  if(mediaStorageCheck)return mediaStorageCheck;
  if(Date.now()<mediaStorageRetryAt)return Promise.resolve(false);
  mediaStorageRetryAt=Date.now()+30000;
  mediaStorageCheck=(async()=>{
    const released=await generationQueue.cleanupFinished({includeSubmitting:true});
    const verification=await privateMedia.verifyAccess();
    await pruneReferences();const references=await migrateReferences();
    const queues=await generationQueue.recoverMedia();
    queues.freedBytes+=released.freedBytes;queues.removedFiles+=released.removedFiles;
    const metadataProbe=path.join(DATA_DIR,'.media-write-check-'+crypto.randomUUID());
    try{await fs.promises.writeFile(metadataProbe,Buffer.alloc(65536),{flag:'wx',mode:0o600});}
    finally{await fs.promises.rm(metadataProbe,{force:true});}
    const disk=await fs.promises.statfs(DATA_DIR);
    console.info('Media storage readiness',JSON.stringify({bucket:privateMedia.ready,verification,metadataWritableBytes:65536,queues,references,
      availableBytes:Number(disk.bavail)*Number(disk.bsize)}));
    generationQueue.resume();mediaStorageReady=true;return true;
  })().catch(error=>{console.warn('Media storage maintenance deferred',String(error.code||error.name||'Error').slice(0,50));return false;})
    .finally(()=>{mediaStorageCheck=null;});
  return mediaStorageCheck;
}
void retryMediaStartup(prepareMediaStorage);
void rifeReferenceUpload.prune().catch(error=>console.warn('RIFE upload cleanup',error.code||error.name));
void runLongH3Deployment({queue:generationQueue,rootDir:DATA_DIR,token:process.env.VANTA_H3_LONG_BENCHMARK||''})
  .then(job=>{if(job)console.info('H3 long benchmark staged',JSON.stringify({jobId:job.jobId,stage:job.stage,reused:job.reused||false}));})
  .catch(error=>console.warn('H3 long benchmark staging failed before submission',JSON.stringify({
    phase:error.fixtureStage||null,errorClass:['Error','AxiosError','TypeError'].includes(error.name)?error.name:'other',
    httpStatus:Number.isInteger(error.response?.status)?error.response.status:null})));
setInterval(()=>{
  generationQueue.purge();
  void rifeReferenceUpload.prune().catch(error=>console.warn('RIFE upload cleanup',error.code||error.name));
  void pruneReferences().catch(error=>console.warn('Reference cleanup',String(error.code||error.name)));
  void privateMedia.prune().catch(error=>console.warn('Private media cleanup',String(error.name)));
},60*60*1000).unref();
try{taskRegistry.purgeExpired();}catch(error){console.error('Registry startup audit',error.message);}
void motionResults.prune().catch(e=>console.warn('Result archive cleanup',e.message));
void bucketResults.prune().catch(e=>console.warn('Bucket result cleanup',String(e.message||e).slice(0,120)));
setInterval(()=>bucketResults.prune().catch(e=>console.warn('Bucket result cleanup',String(e.message||e).slice(0,120))),5*60*1000).unref();
setInterval(()=>motionResults.prune().catch(e=>console.warn('Result archive cleanup',e.message)),60*60*1000).unref();
// Opportunistic, low-volume restoration for completed jobs from before this fix.
setInterval(()=>{
  const candidates=taskRegistry.publicList().filter(t=>t.status==='success'&&t.resultUrl&&
    Date.now()-Date.parse(t.finishedAt||'')<MOTION_VIDEO_RETENTION_MS&&
    Date.now()-(resultMirrorAttempts.get(t.taskId)||0)>=15*60*1000).slice(0,2);
  for(const task of candidates)scheduleResultMirror(task);
  for(const [id,at]of resultMirrorAttempts)if(Date.now()-at>60*60*1000)resultMirrorAttempts.delete(id);
},45000).unref();
setInterval(()=>monitorRegisteredTasks(),25000).unref();
setTimeout(()=>monitorRegisteredTasks(),1200).unref();
// Refresh balances even when no browser is open. Web-token accounts remain
// stored even if their old RH-coin ledger is zero.
// Do not start overlapping provider status checks or auto-delete on API errors.
let scheduledPoolCheck=null,scheduledPoolTimer=null;
function schedulePoolMaintenance(){
  clearTimeout(scheduledPoolTimer);
  const deadlines=loadGlobalAccounts().map(account=>{
    try{return Date.parse(runningHubWeb.sessionAudit(account.key).nextAutomaticCheckAt||'');}catch{return NaN;}
  }).filter(Number.isFinite);
  const next=deadlines.length?Math.min(...deadlines):Date.now()+RH_POOL_INTERVAL_MS;
  scheduledPoolTimer=setTimeout(()=>{void checkPoolBalancesInBackground();},
    Math.max(1000,Math.min(RH_POOL_INTERVAL_MS,next-Date.now()))).unref();
}
function checkPoolBalancesInBackground(){
  if(scheduledPoolCheck)return scheduledPoolCheck;
  scheduledPoolCheck=refreshPool({headers:{},body:{}},{automatic:true}).catch(error=>
    console.warn('Background account balance refresh deferred',String(error.message||error).slice(0,130))
  ).finally(()=>{scheduledPoolCheck=null;schedulePoolMaintenance();});
  return scheduledPoolCheck;
}
setTimeout(()=>{void checkPoolBalancesInBackground();},1500).unref();
if(/^\d{10,25}$/.test(process.env.VANTA_REFERENCE_AUDIT_TASK||'')){
  console.log('Reference availability audit',process.env.VANTA_REFERENCE_AUDIT_TASK,
    JSON.stringify(referenceAvailability(process.env.VANTA_REFERENCE_AUDIT_TASK)));
}
setInterval(()=>pruneReferences().catch(error=>console.warn('Reference cleanup',error.message)),60*60*1000).unref();
app.listen(PORT, '0.0.0.0', () => {
  console.log(`VANTA Motion Studio listening on :${PORT}`);
  if(process.env.RAILWAY_SERVICE_ID==='681d56f7-e758-4f13-94c5-0e4af51aef85' &&
     process.env.RAILWAY_ENVIRONMENT_ID==='3fd3bf0b-b279-4f84-82da-999fab98da78') {
    // Allow the public domain to switch to this deployment before testing it.
    const checkWorker=async remaining=>{
      const ok=await vastStudio.checkWorkerRoute().catch(()=>false);
      if(!ok && remaining>0)return setTimeout(()=>void checkWorker(remaining-1),15000).unref();
      console.info('VANTA worker public download check',ok?'PASS':'FAIL');
    };
    setTimeout(()=>void checkWorker(2),15000).unref();
    void mp4Check.run('https://vanta-motion-studio-timer-production.up.railway.app')
      .catch(()=>console.warn('VANTA MP4 delivery check FAIL housekeeping'));
  }
});

