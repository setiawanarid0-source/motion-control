// The consumer editor protocol is separate from OpenAPI. A web credential is
// an opaque reference into this encrypted store, never an API key substitute.
import {isDeepStrictEqual} from 'node:util';
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import FormData from 'form-data';
import axios from 'axios';
import {runningHubWebBalance,webBalanceNumber,webBalanceEncoding} from './runninghub-web-balance.js';
import {billingScalars} from './runninghub-billing-evidence.js';
import {runningHubWorkflowContent} from './runninghub-workflow-content.js';
import {withRunningHubVideoOutputs} from './runninghub-video-output.js';
import {graphValidationError} from './runninghub-graph-validation.js';
import {createRunningHubDailyCredit} from './runninghub-daily-credit.js';
import {RH_POOL_INTERVAL_MS,RH_RENEW_BEFORE_MS,RH_POOL_CACHE_TTL_MS,RH_RECONNECT_CODES,nextRunningHubMaintenance} from './runninghub-maintenance.js';
import {extractTaskFailure} from './task-failure.js';
import {safeTaskMetrics,nativeTaskExecutionSeconds} from './rife-task-audit.js';
import {publishedRunningHubMp4Filename,resolveMotionFlyCanvasPreview} from './runninghub-canvas-preview.js';
import {MOTIONFLY_CANVAS_MP4_SOURCE,MOTIONFLY_FINAL_VIDEO_NODE,MOTIONFLY_ZIP_NODE} from './motionfly-hd-workflow.js';

export const RH_WEB_ORIGIN='https://www.runninghub.ai';
export const isRunningHubWebKey=key=>/^rhweb:[a-f0-9]{64}$/.test(String(key||''));
const taskId=value=>/^\d{10,25}$/.test(String(value||''));
const recordList=data=>Array.isArray(data)?data:Array.isArray(data?.records)?data.records:[];
const assetNode=row=>row.nodeId==null?'':String(row.nodeId);
const assetType=row=>typeof row.outputType==='string'?row.outputType.toLowerCase():'';
const releaseStatus=value=>typeof value==='string'&&/^[A-Z_]{1,40}$/.test(value)?value:null;
const pendingSettlement=row=>row.resultStatus==='PENDING_SETTLEMENT';
const heldZip=row=>assetType(row)==='zip'&&(!assetNode(row)||assetNode(row)===MOTIONFLY_ZIP_NODE)&&
  (row.pendingAssets==null||Array.isArray(row.pendingAssets)&&row.pendingAssets.length<=1);
function releasedMotionFlyMp4(row,prefix){
  if(row.resultStatus!=='AVAILABLE'||assetType(row)!=='mp4')return false;
  const filename=publishedRunningHubMp4Filename(row.fileUrl);
  const node=assetNode(row);
  return Boolean(filename&&(node===MOTIONFLY_FINAL_VIDEO_NODE||
    !node&&/^MotionFly_[a-f0-9]{32}$/.test(prefix)&&filename.startsWith(prefix+'_')));
}
const authFailure=response=>[401,412].includes(Number(response?.code))||
  Number(response?.code)===403&&response?.msg==='TOKEN_MISSION';
const RENEW_BEFORE_MS=RH_RENEW_BEFORE_MS; // Same ten-minute window as the native web client.
export const RH_AUTO_RENEW_INTERVAL_MS=RH_POOL_INTERVAL_MS;
const reconnectCodes=RH_RECONNECT_CODES;
const error=(message,code='RH_WEB_ERROR',definite=false)=>Object.assign(new Error(message),{code,definitelyRejected:definite});
function token(value){
  if(typeof value!=='string')return '';
  value=value.trim().replace(/^Bearer\s+/i,'');
  if(value.startsWith('"')){try{value=JSON.parse(value);}catch{return '';}}
  return typeof value==='string'&&value.length>=12&&value.length<=16384&&/^[A-Za-z0-9._~+\/=:-]+$/.test(value)?value:'';
}
function claim(access){try{return JSON.parse(Buffer.from(access.split('.')[1],'base64url').toString());}catch{return {};}}
function cookies(value){
  const out=Object.create(null);
  if(typeof value!=='string')return out;
  for(const pair of value.split(';')){
    const at=pair.indexOf('=');if(at<0)continue;
    const name=pair.slice(0,at).trim().toLowerCase();
    if(!['rh-accesstoken','rh-refreshtoken','rh-identify','rh-comfy-auth'].includes(name))continue;
    try{out[name]=decodeURIComponent(pair.slice(at+1).trim());}catch{}
  }
  return out;
}
export function parseRunningHubSession(input){
  if(typeof input==='string'&&!input.trim().startsWith('{'))input={site:'runninghub.ai',access:input};
  try{if(typeof input==='string'&&input.length<=98304)input=JSON.parse(input);}catch{}
  if(!input||typeof input!=='object'||Array.isArray(input)||!['runninghub.ai','www.runninghub.ai'].includes(input.site))
    throw error('Tempel access token atau JSON dari popup RunningHub.','RH_WEB_INVALID_SESSION',true);
  if(JSON.stringify(input).length>98304)throw error('Data sesi terlalu besar.','RH_WEB_INVALID_SESSION',true);
  const cookie=cookies(input.cookies),stores=[input.localStorage,input.sessionStorage].filter(x=>x&&typeof x==='object'&&!Array.isArray(x));
  const stored=name=>{
    for(const store of stores)for(const key of Object.keys(store))if(key.toLowerCase()===name.toLowerCase())return store[key];
    return '';
  };
  const find=name=>cookie[name.toLowerCase()]||stored(name);
  // Native requests prefer the access cookie, but /uc/token/refresh explicitly
  // sends the localStorage refresh token. A cookie can lag behind a rotation.
  const access=token(cookie['rh-accesstoken']||input.access||find('Rh-Accesstoken'));
  const refresh=token(stored('Rh-Refreshtoken')||input.refresh||cookie['rh-refreshtoken']);
  if(!access||/^javascript:/i.test(access))throw error('Access token tidak ditemukan. Login RunningHub lalu salin ulang token.','RH_WEB_INVALID_SESSION',true);
  const identify=String(input.identify||find('Rh-Identify')||'');
  if(identify&&!/^[A-Za-z0-9_-]{1,128}$/.test(identify))throw error('Identitas sesi tidak valid.','RH_WEB_INVALID_SESSION',true);
  const payload=claim(access);
  const refreshUser=claim(refresh).sub;
  if(payload.sub&&refreshUser&&String(payload.sub)!==String(refreshUser))
    throw error('Access token dan refresh token berasal dari akun RunningHub yang berbeda. Salin sesi dari akun yang sama.','RH_WEB_IDENTITY_MISMATCH',true);
  return {access,refresh,identify,comfyAuth:token(input.comfyAuth||find('Rh-Comfy-Auth')),
    expiresAt:Number.isFinite(Number(payload.exp))?Number(payload.exp)*1000:null};
}
const METHODS=new Set(['/uc/getUserInfo','/uc/point/summary','/uc/token/refresh','/api/instance/access/auth',
  '/api/workflow/upload','/api/workflow/getContent','/api/workflow/setContent','/api/workflow/simpleList',
  '/api/user/task/work/valid','/api/product/v2/pricing','/api/welfare/summary','/api/welfare/daily-gift/claim',
  '/task/create','/task/list','/task/cancel','/task/failedReason',
  '/api/output/v2/history']);

export function createRunningHubWebSession({dir,encrypt,decrypt,http=axios,now=()=>Date.now(),motionFlyOutputForTask=()=>null}){
  const file=path.join(dir,'runninghub-web-sessions.enc'),refreshing=new Map(),creating=new Map(),comfyRefreshing=new Map(),submitting=new Map();
  const dailyCredits=createRunningHubDailyCredit({get,remember,post,now});
  function read(){
    if(!fs.existsSync(file))return {};
    const value=decrypt(fs.readFileSync(file,'utf8').trim());
    if(value?.version!==1||!value.sessions||Array.isArray(value.sessions)||typeof value.sessions!=='object')
      throw error('Penyimpanan sesi RunningHub tidak dapat dibaca.','RH_WEB_STORAGE_ERROR',true);
    return value.sessions;
  }
  function write(id,value){
    const sessions=read();sessions[id]=value;
    fs.mkdirSync(dir,{recursive:true,mode:0o700});
    const temp=file+'.'+crypto.randomUUID()+'.tmp';
    try{fs.writeFileSync(temp,encrypt({version:1,sessions}),{flag:'wx',mode:0o600});fs.renameSync(temp,file);}
    finally{fs.rmSync(temp,{force:true});}
  }
  function get(key){
    if(!isRunningHubWebKey(key))throw error('Referensi sesi tidak valid.','RH_WEB_INVALID_SESSION',true);
    const value=read()[key.slice(6)];
    if(!value)throw error('Sesi RunningHub tidak tersedia. Hubungkan ulang akun.','RH_WEB_AUTH_EXPIRED',true);
    return value;
  }
  function remember(key,patch){const value={...get(key),...patch};write(key.slice(6),value);return value;}
  function redact(text,session){
    let result=String(text||'');
    for(const key of ['access','refresh','comfyAuth'])if(session?.[key])result=result.replaceAll(session[key],'[redacted]');
    return result.slice(0,700);
  }
  async function raw(session,route,data,{timeout=30000,form=false,refresh=false}={}){
    if(!METHODS.has(route)&&route!=='/upload/image')throw error('Operasi sesi web ini belum didukung.','RH_WEB_UNSUPPORTED_OPERATION',true);
    const headers={Authorization:'Bearer '+(refresh?session.refresh:session.access),Accept:'application/json',client:'WEB',
      ...(form?data.getHeaders():{'Content-Type':'application/json'})};
    if(route==='/upload/image'){
      // The signed media grant already authorizes uploads for this account.
      // Older session exports may also provide the editor's identity header.
      headers['Rh-Comfy-Auth']=session.comfyAuth;
      if(session.identify)headers['Rh-Identify']=session.identify;
    }
    const url=new URL(route,RH_WEB_ORIGIN);
    let response;
    try{response=await http.request({method:'POST',url:url.href,data,headers,
      timeout,maxRedirects:0,maxBodyLength:Infinity,maxContentLength:4*1024*1024,validateStatus:()=>true});}
    catch{throw error(route==='/task/create'
      ?'Koneksi ke RunningHub terputus. Periksa History sebelum mengirim generate lagi.'
      :'Koneksi ke RunningHub belum berhasil. Coba periksa sesi lagi.','RH_WEB_TRANSPORT_ERROR');}
    const result=response.data;
    if(result&&typeof result==='object'&&!Array.isArray(result)){
      if(response.status===401&&!Object.hasOwn(result,'code'))return {code:401,msg:'Session expired'};
      return result;
    }
    throw error('Respons RunningHub tidak valid. Tugas tidak dikirim ulang otomatis.','RH_WEB_PROTOCOL_ERROR');
  }
  async function refresh(session){
    if(!session.refresh)throw error('Refresh token belum tersimpan. Hubungkan ulang akun sekali dengan JSON token lengkap agar pembaruan otomatis aktif.','RH_WEB_REFRESH_MISSING',true);
    const result=await raw(session,'/uc/token/refresh',{}, {refresh:true});
    const data=result.data,access=token(data?.access_token),next=token(data?.refresh_token)||session.refresh;
    if(Number(result.code)!==0||!access){
      const rejected=authFailure(result);
      throw Object.assign(error(rejected?
        'RunningHub menolak refresh token akun ini (kode '+Number(result.code)+'). Hubungkan ulang sesi akun ini sekali.':
        'Pembaruan token RunningHub belum berhasil. Tekan Refresh untuk mencoba kembali.',
        rejected?'RH_WEB_REFRESH_REJECTED':'RH_WEB_REFRESH_UNAVAILABLE',rejected),
        {providerCode:Number.isFinite(Number(result.code))?Number(result.code):null});
    }
    const claims=claim(access);
    const expected=String(session.userId||claim(session.access).sub||'');
    if(!claims.sub||expected&&String(claims.sub)!==expected)
      throw error('Identitas token hasil pembaruan berbeda dari akun ini.','RH_WEB_IDENTITY_MISMATCH',true);
    return {...session,access,refresh:next,identify:data.identify||session.identify,
      expiresAt:Number.isFinite(Number(claims.exp))?Number(claims.exp)*1000:null};
  }
  function automaticRenewalError(session){
    const failure=session.lastRenewal;
    if(failure?.outcome!=='failed')return null;
    const terminal=reconnectCodes.has(failure.code);
    const failedAt=Date.parse(failure.at||'');
    if(!terminal&&(!Number.isFinite(failedAt)||now()-failedAt>=RH_AUTO_RENEW_INTERVAL_MS))return null;
    return Object.assign(error(terminal?
      'Refresh token akun ini belum tersedia atau ditolak RunningHub. Hubungkan ulang JSON sesi akun ini sekali.':
      'Pembaruan token belum berhasil; percobaan otomatis berikutnya dijadwalkan dua jam lagi. Tombol Refresh dapat mencoba lebih awal.',
      failure.code||'RH_WEB_REFRESH_UNAVAILABLE',terminal),{providerCode:failure.providerCode??null});
  }
  async function renew(key,{source='automatic'}={}){
    if(refreshing.has(key))return refreshing.get(key);
    const blocked=source==='automatic'?automaticRenewalError(get(key)):null;
    if(blocked)throw blocked;
    if(!refreshing.has(key))refreshing.set(key,(async()=>{
      const old=get(key);let next;
      try{next=await refresh(old);}
      catch(error){
        const latest=get(key);
        if(latest.access!==old.access||latest.refresh!==old.refresh)return latest;
        remember(key,{lastRenewal:{at:new Date(now()).toISOString(),outcome:'failed',source,
          code:error.code,providerCode:error.providerCode??null}});
        throw error;
      }
      // Re-importing a session while refresh is in flight must win.
      const latest=get(key);
      if(latest.access!==old.access||latest.refresh!==old.refresh)return latest;
      const at=new Date(now()).toISOString();
      return remember(key,{access:next.access,refresh:next.refresh,identify:next.identify,expiresAt:next.expiresAt,
        lastRenewedAt:at,...(source==='automatic'?{lastAutomaticRenewedAt:at}:{}),
        lastRenewal:{at,outcome:'renewed',source}});
    })().finally(()=>refreshing.delete(key)));
    return refreshing.get(key);
  }
  async function post(key,route,data,{retryAuth=true,autoRenew=true,...options}={}){
    let session=get(key);
    let renewalError;
    if(!session.refresh&&session.expiresAt&&session.expiresAt<=now())
      throw error('Access token RunningHub kedaluwarsa. Hubungkan ulang akun.', 'RH_WEB_AUTH_EXPIRED',true);
    if(autoRenew&&session.refresh&&session.expiresAt&&session.expiresAt<=now()+RENEW_BEFORE_MS){
      try{session=await renew(key);}
      catch(error){
        renewalError=error;
        // A failed proactive renewal must not discard a still-valid access
        // token or turn a temporary provider outage into a forced login.
        if(session.expiresAt<=now())throw error;
      }
    }
    let result=await raw(session,route,data,options);
    if(retryAuth&&authFailure(result)&&!result.data?.taskId&&!result.taskId){
      if(renewalError)throw renewalError;
      const latest=get(key);
      if(latest.access===session.access&&(!autoRenew||!latest.refresh))return result;
      session=latest.access!==session.access?latest:await renew(key);
      result=await raw(session,route,data,options);
    }
    return result;
  }
  function requireSuccess(result,session){
    if(Number(result?.code)===0&&result.data!=null)return result.data;
    if(authFailure(result))throw error('Sesi RunningHub kedaluwarsa. Hubungkan ulang akun.','RH_WEB_AUTH_EXPIRED',true);
    const validation=graphValidationError(result);
    if(validation)throw validation;
    throw error('RunningHub menolak permintaan: '+redact(result?.msg||result?.message||result?.code,session),'RH_WEB_PROVIDER_REJECTED',true);
  }
  async function balances(profile,lookup,{retryIncomplete=false}={}){
    let summary,providerCode=null,problem='summary_unavailable',attempts=0;
    const fields=['billingVersion','converting','balancePoint','balanceUnit','paidPoint','bonusPoint',
      'activityPoint','activityUnit','transitionCoinRemained'];
    for(let attempt=0;attempt<(retryIncomplete?2:1);attempt++){
      attempts++;providerCode=null;
      try{
        const reply=await lookup();
        providerCode=['number','string'].includes(typeof reply?.code)&&Number.isFinite(Number(reply.code))?Number(reply.code):null;
        if(providerCode!==0){problem='summary_rejected';continue;}
        if(!reply.data||typeof reply.data!=='object'||Array.isArray(reply.data)){
          problem='summary_invalid';continue;
        }
        summary=reply.data;
        const funds=runningHubWebBalance(profile,summary);
        if(funds.billingVersion==='NEW'&&funds.balancePoint!==null||
          funds.billingVersion==='OLD'&&funds.remainCoins!==null){problem=null;break;}
        problem=funds.billingVersion==='NEW'?'points_missing':
          funds.billingVersion==='OLD'?'coins_missing':'billing_version_unknown';
      }catch{problem='summary_transport';}
    }
    const funds=runningHubWebBalance(profile,summary);
    return {...funds,balanceRead:{
      state:problem?(summary?'incomplete':'unavailable'):'verified',attempts,providerCode,problem,
      pointEncoding:webBalanceEncoding(summary?.balancePoint),
      pointAvailability:funds.balancePoint===null?'unverified':funds.balancePoint<0?'negative':funds.balancePoint===0?'zero':'positive',
      presentFields:fields.filter(name=>summary&&Object.hasOwn(summary,name))}};
  }
  async function connect(input){
    let session=parseRunningHubSession(input);
    if(session.refresh&&session.expiresAt&&session.expiresAt<=now()+60000)session=await refresh(session);
    if(!session.refresh&&session.expiresAt&&session.expiresAt<=now())
      throw error('Access token RunningHub kedaluwarsa. Salin token terbaru dari RunningHub.', 'RH_WEB_AUTH_EXPIRED',true);
    const user=String(claim(session.access)?.sub||'');
    let result=await raw(session,'/uc/getUserInfo',user?{userId:user}:{});
    if(authFailure(result)&&session.refresh){session=await refresh(session);result=await raw(session,'/uc/getUserInfo',{});}
    const profile=requireSuccess(result,session),id=String(profile.id||profile.userId||'');
    if(!/^[A-Za-z0-9_-]{4,128}$/.test(id))throw error('Identitas akun web belum terverifikasi.','RH_WEB_PROTOCOL_ERROR',true);
    if(user&&id!==user)throw error('Identitas token berbeda dari akun RunningHub. Hubungkan ulang akun yang benar.','RH_WEB_IDENTITY_MISMATCH',true);
    const funds=await balances(profile,()=>raw(session,'/uc/point/summary',{}));
    const hash=crypto.createHash('sha256').update('runninghub-web-personal:'+id).digest('hex');
    const previous=read()[hash];
    // Retain verified upload/refresh metadata when reconnecting with a raw token.
    const identify=session.identify||profile.identify||claim(session.access)?.identify||previous?.identify||'';
    if(identify&&!/^[A-Za-z0-9_-]{1,128}$/.test(identify))throw error('Identitas token tidak valid.','RH_WEB_INVALID_SESSION',true);
    session={...session,identify,refresh:session.refresh||previous?.refresh||'',comfyAuth:session.comfyAuth||previous?.comfyAuth||''};
    write(hash,{...previous,...session,userId:id,workflowId:previous?.workflowId||null,
      workspaceSavedId:previous?.workspaceSavedId||null,connectedAt:new Date(now()).toISOString()});
    // A verified re-import clears the old failure latch and cached status, but
    // preserves the daily receipt and historical successful-renewal timestamps.
    remember('rhweb:'+hash,{lastRenewal:null,poolSnapshot:null});
    return {key:'rhweb:'+hash,status:{...funds,currentTaskCounts:null,
      expiresAt:session.expiresAt?new Date(session.expiresAt).toISOString():null}};
  }
  async function readAccountStatus(key,{renewTokens=false,automatic=false,claimDailyCredit=false}={}){
    const stored=get(key);
    renewTokens=renewTokens&&Boolean(stored.refresh);
    let renewalError;
    if(automatic&&stored.refresh)renewalError=automaticRenewalError(stored);
    const last=new Date(Math.max(Date.parse(stored.lastRenewedAt||'')||0,Date.parse(stored.connectedAt||'')||0)).toISOString();
    if(automatic&&!renewalError&&stored.refresh&&now()-Date.parse(last||'')>=RH_AUTO_RENEW_INTERVAL_MS)renewTokens=true;
    if(renewTokens){try{await renew(key,{source:automatic?'automatic':'manual'});}catch(error){renewalError=error;}}
    const readStatus=(route,data)=>post(key,route,data,{autoRenew:!renewTokens&&!renewalError});
    const session=get(key);
    let profile;
    try{profile=requireSuccess(await readStatus('/uc/getUserInfo',{userId:session.userId}),get(key));}
    catch(error){throw renewalError||error;}
    if(String(profile.id||profile.userId||'')!==session.userId)throw error('Identitas sesi berubah. Hubungkan ulang akun.','RH_WEB_IDENTITY_MISMATCH',true);
    const daily=claimDailyCredit?await dailyCredits.claim(key):{receipt:dailyCredits.snapshot(key)};
    if(daily.attempted){
      profile=requireSuccess(await readStatus('/uc/getUserInfo',{userId:session.userId}),get(key));
      if(String(profile.id||profile.userId||'')!==session.userId)throw error('Identitas akun sesudah klaim tidak cocok.','RH_WEB_IDENTITY_MISMATCH',true);
    }
    const tasks=requireSuccess(await readStatus('/task/list',{size:1,current:1,taskType:['WORKFLOW','API','CORPAPI','ExclAPI'],taskStatus:['RUNNING','QUEUED']}),get(key));
    const total=webBalanceNumber(tasks.total);
    if(!Number.isInteger(total))throw error('Status task web belum dapat diverifikasi.','RH_WEB_PROTOCOL_ERROR',true);
    // A welfare grant and its spendable ledger can become visible separately.
    // Reconcile a missing ledger once, without issuing another claim or task.
    const funds=await balances(profile,()=>readStatus('/uc/point/summary',{}),{retryIncomplete:true});
    const credential=get(key);
    return {...funds,currentTaskCounts:total,dailyCredit:daily.receipt,
      sessionRenewal:{state:renewalError?'failed':renewTokens?'renewed':credential.refresh?'automatic':'access_only',
        code:renewalError?.code||null,providerCode:renewalError?.providerCode??null,
        refreshedAt:credential.lastRenewedAt||(credential.lastRenewal?.outcome==='renewed'?credential.lastRenewal.at:null),
        refreshAvailable:!!credential.refresh},
      expiresAt:credential.expiresAt?new Date(credential.expiresAt).toISOString():null};
  }
  async function status(key,options={}){
    let result,failure;
    try{result=await readAccountStatus(key,options);}
    catch(error){
      failure=error;
      const session=get(key),renewal=session.lastRenewal;
      result={error:String(error.message).slice(0,240),errorCode:error.code||null,dailyCredit:dailyCredits.snapshot(key),
        providerCode:error.providerCode??null,
        sessionRenewal:{state:renewal?.outcome==='renewed'?'renewed':'failed',
          code:renewal?.code||error.code||null,refreshedAt:session.lastRenewedAt||null}};
    }
    const at=new Date(now()).toISOString(),previous=get(key).poolSnapshot||{};
    result={...result,checkedAt:at,stale:false};
    remember(key,{poolSnapshot:{checkedAt:at,status:result,
      lastAutomaticCheckAt:options.automatic?at:previous.lastAutomaticCheckAt||null,
      lastSuccessfulCheckAt:failure?previous.lastSuccessfulCheckAt||null:at}});
    if(failure){failure.poolStatus=result;throw failure;}
    return result;
  }
  function cachedStatus(key){
    const snapshot=get(key).poolSnapshot;
    if(!snapshot?.status)return null;
    const result=structuredClone(snapshot.status);
    result.stale=now()-Date.parse(snapshot.checkedAt)>RH_POOL_CACHE_TTL_MS||
      !result.error&&Number.isFinite(Date.parse(result.expiresAt||''))&&Date.parse(result.expiresAt)<=now();
    return result;
  }
  async function upload(key,file){
    const session=get(key);
    async function authorize(){
      if(!comfyRefreshing.has(key))comfyRefreshing.set(key,(async()=>{
        const auth=requireSuccess(await post(key,'/api/instance/access/auth',{}),get(key));
        if(!token(auth.accessKey))throw error('Izin upload editor tidak tersedia.','RH_WEB_UPLOAD_AUTH',true);
        return remember(key,{comfyAuth:token(auth.accessKey)});
      })().finally(()=>comfyRefreshing.delete(key)));
      return comfyRefreshing.get(key);
    }
    if(!session.comfyAuth)await authorize();
    async function send(){
      const form=new FormData(),stream=fs.createReadStream(file.path);
      form.append('image',stream,{filename:file.originalname,contentType:file.mimetype,knownLength:file.size});form.append('type','input');
      try{return await post(key,'/upload/image',form,{timeout:600000,form:true,retryAuth:false});}
      finally{stream.destroy();}
    }
    let result=await send();
    // Uploads can renew their own expired media credential with a fresh stream;
    // this never replays /task/create or starts inference.
    if(authFailure(result)){await authorize();result=await send();}
    const uploaded=typeof result.name==='string'?result:Number(result.code)===0?result.data:null;
    if(!uploaded?.name||/[\\\x00-\x1f]/.test(uploaded.name))throw error('Upload referensi ke RunningHub gagal.','RH_WEB_UPLOAD_FAILED',true);
    const name=[uploaded.subfolder,uploaded.name].filter(Boolean).join('/');
    if(name.split('/').some(x=>x==='..')||name.startsWith('/'))throw error('Nama file upload tidak valid.','RH_WEB_UPLOAD_FAILED',true);
    return name;
  }
  // An uploaded workflow can be an empty draft until native Save. Keep the
  // receipt before the first read so a retry never has to import a second ID.
  const imports=new Map();
  async function saveCanvas(key,{editor,prompt,name,resumeId}){
    const workflowContent=JSON.stringify(editor);
    const digest=crypto.createHash('sha256').update(workflowContent).digest('hex');
    const lock=key+'-'+(resumeId||digest);
    if(imports.has(lock))return imports.get(lock);
    const work=(async()=>{
      const session=get(key),last=session.directECanvas;
      const pending=session.directEPending?.digest===digest?session.directEPending.id:null;
      let id=resumeId||pending||(last?.digest===digest?last.id:null),phase='impor';
      const fail=detail=>{throw Object.assign(Error('canvas'),{canvasMessage:
        'Canvas '+(taskId(id)?id:'')+' · '+detail+'. Tidak ada render.'});};
      const readBack=async()=>{
        if(!taskId(id)||id===get(key).workflowId)fail('ID tidak berlaku untuk template');
        const response=await post(key,'/api/workflow/getContent',{workflowId:id,contentType:'0'});
        if(Number(response.code)!==0)fail('gagal membaca workflow (kode '+Number(response.code)+')');
        const data=requireSuccess(response,get(key));
        if(String(data.userId||'')!==session.userId)fail('pemilik berbeda');
        let content=data.workflowContent;
        for(let i=0;i<2&&typeof content==='string';i++)content=JSON.parse(content.trim()||'null');
        const draft=[true,1,'1','true'].includes(data.draft);
        const blank=content==null||typeof content==='object'&&!Array.isArray(content)&&
          (!Object.keys(content).length||Array.isArray(content.nodes)&&content.nodes.length===0&&
            !(content.links?.length||content.groups?.length||content.definitions?.subgraphs?.length));
        return {content,draft,blank,label:data.workflowName||data.name||''};
      };
      // Compare ports and executable controls, not canvas zoom or coordinates.
      // Never replace stored content to normalize a different layout.
      // RH drops link:null on unconnected inputs during import. Restore
      // that representation only. Never drop a live link or a port.
      const ports=inputs=>Array.isArray(inputs)?inputs.map(p=>({...p,link:p.link??null})):inputs;
      const difference=content=>{
        if(!Array.isArray(content?.nodes)||!Array.isArray(content.links))return 'format graf';
        if(content.nodes.length!==editor.nodes.length)return content.nodes.length+' node, perlu '+editor.nodes.length;
        if(content.links.length!==editor.links.length)return content.links.length+' sambungan, perlu '+editor.links.length;
        const sort=links=>links.slice().sort((a,b)=>a[0]-b[0]);
        if(!isDeepStrictEqual(sort(content.links),sort(editor.links)))return 'jalur sambungan';
        const nodes=new Map(content.nodes.map(n=>[n.id,n]));
        for(const expected of editor.nodes){
          const actual=nodes.get(expected.id);
          if(!actual||expected.type!==actual.type)return 'jenis node '+expected.id;
          if(!isDeepStrictEqual(ports(actual.inputs),ports(expected.inputs)))return 'node '+expected.id+' (inputs)';
          for(const field of ['mode','outputs','widgets_values','widgets_values_named']){
            if(field==='widgets_values_named'&&!actual[field]&&expected.widgets_values)continue;
            if(!isDeepStrictEqual(actual[field],expected[field]))return 'node '+expected.id+' ('+field+')';
          }
        }
        if(content.extra?.vanta_export&&!isDeepStrictEqual(content.extra.vanta_export,editor.extra?.vanta_export))return 'versi graf';
        return '';
      };
      if(!id){
        const form=new FormData();
        form.append('workflowFile',Buffer.from(workflowContent),{filename:'VANTA-E60.json',contentType:'application/json'});
        form.append('workflowName',name);
        const data=requireSuccess(await post(key,'/api/workflow/upload',form,{form:true,retryAuth:false}),get(key));
        const value=typeof data==='string'?data:data?.workflowId||data?.id;
        if(!taskId(value)||typeof value!=='string'||value===session.workflowId||value===last?.id)
          fail('ID impor tidak valid. Periksa daftar workflow');
        id=value;
        remember(key,{directEPending:{id,digest}});
      }
      try{
        phase='pembacaan awal';
        const before=await readBack(),reuse=last?.id===id&&last.digest===digest;
        const mismatch=before.blank?'kosong':difference(before.content);
        if(mismatch&&!before.blank)fail('isi berbeda pada '+mismatch+'. Graf tidak ditimpa');
        if(before.blank&&(reuse||!before.draft||
            (before.label&&!/^VANTA[ -]E60(?:\b|_)/i.test(before.label))))fail('bukan draft E60 kosong yang dapat dilengkapi');
        if(before.blank||before.draft&&!reuse){
          phase='penyimpanan';
          // Preserve any intact imported workflow and its editor coordinates.
          const raw=before.blank?editor:before.content;
          const promptContent=JSON.stringify({client_id:crypto.randomUUID().replaceAll('-',''),prompt,
            extra_data:{extra_pnginfo:{workflow:raw}},number:0});
          const saved=await post(key,'/api/workflow/setContent',{workflowId:id,workflowContent:JSON.stringify(raw),
            promptContent,preview:null},{retryAuth:false});
          if(Number(saved.code)!==0)fail('penyimpanan ditolak (kode '+Number(saved.code)+')');
          phase='pembacaan ulang';
          let after=await readBack();
          if(after.blank){
            await new Promise(resolve=>setTimeout(resolve,600));
            after=await readBack();
          }
          if(after.blank)fail('isi masih kosong setelah penyimpanan');
          const diff=difference(after.content);
          if(diff)fail('hasil pembacaan ulang berbeda pada '+diff);
        }
        remember(key,{directECanvas:{id,digest},...(get(key).directEPending?.id===id?{directEPending:null}:{})});
        return {id,reused:reuse,nodes:editor.nodes.length,links:editor.links.length,completedDraft:before.blank};
      }catch(cause){
        if(cause.canvasMessage)throw cause;
        fail('belum terverifikasi pada tahap '+phase+'. Lanjutkan dengan ID yang sama');
      }
    })().finally(()=>imports.delete(lock));
    imports.set(lock,work);
    return work;
  }
  async function workspace(key){
    if(!creating.has(key))creating.set(key,(async()=>{
      const session=get(key);
      const verified=async id=>{
        const result=await post(key,'/api/workflow/getContent',{workflowId:id,contentType:'0'});
        if([380,404].includes(Number(result.code)))return false;
        const data=requireSuccess(result,get(key));
        if(String(data.userId||'')!==session.userId)
          throw error('Workspace VANTA tidak cocok dengan akun access token ini.','RH_WEB_IDENTITY_MISMATCH',true);
        const hasContent=typeof data.workflowContent==='string'&&data.workflowContent.length>2;
        if(hasContent&&(![true,1,'1','true'].includes(data.draft)||get(key).workspaceSavedId===id))return true;
        // File imports are drafts too. The native Save operation materializes
        // the owned draft in the workflow table used by /task/create.
        const workflowContent=hasContent?data.workflowContent:JSON.stringify({last_node_id:0,last_link_id:0,
          nodes:[],links:[],groups:[],config:{},extra:{},version:0.4});
        const promptContent=JSON.stringify({client_id:crypto.randomUUID().replaceAll('-',''),prompt:{},
          extra_data:{extra_pnginfo:{workflow:JSON.parse(workflowContent)}},number:0});
        const saved=await post(key,'/api/workflow/setContent',{workflowId:id,workflowContent,promptContent,preview:null},{retryAuth:false});
        if(Number(saved.code)!==0)requireSuccess(saved,get(key));
        requireSuccess(await post(key,'/api/user/task/work/valid',{taskType:'WORKFLOW',id,taskCode:null,
          workflowContent,instanceType:'default'}),get(key));
        remember(key,{workspaceSavedId:id});
        return true;
      };
      if(session.workflowId&&await verified(session.workflowId))return session.workflowId;
      // /create makes a contentless draft. Native file import registers a real,
      // owned workflow without opening an editor, allocating a GPU or running it.
      const form=new FormData();
      form.append('workflowFile',Buffer.from(JSON.stringify({last_node_id:0,last_link_id:0,
        nodes:[],links:[],groups:[],config:{},extra:{},version:0.4})),
        {filename:'vanta-workspace.json',contentType:'application/json'});
      form.append('workflowName','VANTA Studio');
      const data=requireSuccess(await post(key,'/api/workflow/upload',form,{form:true,retryAuth:false}),get(key));
      const value=typeof data==='string'||typeof data==='number'?data:data.workflowId||data.id||'';
      if(typeof value==='number'&&!Number.isSafeInteger(value))
        throw error('ID workspace RunningHub tidak presisi. Task belum dikirim.','RH_WEB_PROTOCOL_ERROR',true);
      const id=String(value);
      if(!taskId(id))throw error('RunningHub belum mengembalikan ID workspace Vanta.','RH_WEB_PROTOCOL_ERROR',true);
      remember(key,{workflowId:id,workspaceSavedId:null});
      if(!await verified(id))throw error('Workspace VANTA belum aktif di RunningHub. Task belum dikirim.','RH_WEB_WORKSPACE_NOT_FOUND',true);
      return id;
    })().catch(cause=>{
      if(cause.definitelyRejected)throw cause;
      throw error('Workspace VANTA belum dapat diverifikasi. Task belum dikirim.','RH_WEB_WORKSPACE_UNAVAILABLE',true);
    }).finally(()=>creating.delete(key)));
    return creating.get(key);
  }
  async function inspectWorkspace(key,{instanceType='default',workflowAudit=null}={}){
    if(!['default','plus'].includes(instanceType))throw error('Mode audit tidak valid.','RH_WEB_INVALID_AUDIT',true);
    const session=get(key),id=session.workflowId;
    if(!id)return {configured:false};
    const reply=await post(key,'/api/workflow/getContent',{workflowId:id,contentType:'0'});
    const data=Number(reply.code)===0?reply.data:null;
    const validationContent=workflowAudit?.workflowContent||data?.workflowContent;
    const validation=await post(key,'/api/user/task/work/valid',{taskType:'WORKFLOW',id,taskCode:null,
      ...(typeof validationContent==='string'?{workflowContent:validationContent}:{}),instanceType});
    const checked=validation?.data;
    const numericFields={};
    for(const [name,value] of Object.entries(checked||{})){
      if(!/^[A-Za-z][A-Za-z0-9_]{0,63}$/.test(name)||!/coin|point|amount|cost|duration|limit|balance|price|reserve/i.test(name)||/key|token|secret|password|authorization/i.test(name))continue;
      const number=webBalanceNumber(value);if(number!==null)numericFields[name]=number;
    }
    let contentNodeCount=null;
    try{const content=JSON.parse(data?.workflowContent);if(Array.isArray(content?.nodes))contentNodeCount=content.nodes.length;}catch{}
    const list=await post(key,'/api/workflow/simpleList',{draft:false});
    const rows=Number(list.code)===0?recordList(list.data):[];
    const own=rows.filter(x=>x.workflowName==='VANTA Studio');
    return {configured:true,reference:String(id).slice(-6),
      contentCode:Number.isFinite(Number(reply.code))?Number(reply.code):null,
      contentFields:data&&typeof data==='object'?Object.keys(data).filter(x=>/^[A-Za-z][A-Za-z0-9_]{0,63}$/.test(x)&&!/token|secret|key/i.test(x)):[],
      ownerMatches:data?.userId==null?null:String(data.userId)===session.userId,
      draft:data?.draft==null?null:[true,1,'1','true'].includes(data.draft),
      workflowState:['string','number','boolean'].includes(typeof data?.workflowState)?data.workflowState:null,
      contentPresent:typeof data?.workflowContent==='string'&&data.workflowContent.length>2,contentNodeCount,
      ...(workflowAudit?{validatedWorkflow:workflowAudit.name,validatedNodeCount:workflowAudit.nodeCount,
        validatedGraphSha256:workflowAudit.graphSha256,validationMedia:workflowAudit.media}:{}),
      saved:get(key).workspaceSavedId===id,
      runValidation:{instanceType,code:Number.isFinite(Number(validation.code))?Number(validation.code):null,
        canCreateTask:typeof checked?.canCreateTask==='boolean'?checked.canCreateTask:null,
        billingVersion:['OLD','NEW'].includes(checked?.billingVersion)?checked.billingVersion:null,
        providerMessage:typeof validation?.msg==='string'&&/^[A-Z][A-Z0-9_]{0,119}$/.test(validation.msg)?validation.msg:null,
        responseFields:checked&&typeof checked==='object'?Object.keys(checked).filter(x=>/^[A-Za-z][A-Za-z0-9_]{0,63}$/.test(x)&&!/key|token|secret|password|authorization/i.test(x)):[],numericFields},
      activeListCode:Number.isFinite(Number(list.code))?Number(list.code):null,
      activeMatch:rows.some(x=>String(x.id||x.workflowId)===String(id)),
      vantaWorkspaces:own.map(x=>({reference:String(x.id||x.workflowId||'').slice(-6),
        cachedMatch:String(x.id||x.workflowId)===String(id)}))};
  }
  async function inspectBilling(key){
    const session=get(key);
    const [profileReply,summaryReply,pricingReply]=await Promise.all([
      post(key,'/uc/getUserInfo',{userId:session.userId}),post(key,'/uc/point/summary',{}),post(key,'/api/product/v2/pricing',{})]);
    const profile=Number(profileReply.code)===0?profileReply.data:null;
    if(!profile||String(profile.id||profile.userId||'')!==session.userId)throw error('Identitas audit billing tidak cocok.','RH_WEB_IDENTITY_MISMATCH',true);
    return billingScalars({profileCode:profileReply.code,summaryCode:summaryReply.code,pricingCode:pricingReply.code,
      profile:{type:profile.type,powerValue:profile.powerValue,instanceState:profile.instanceState,
        instanceSubscribedType:profile.instanceSubscribedType,memberInfo:profile.memberInfo},
      pointSummary:Number(summaryReply.code)===0?summaryReply.data:null,
      pricing:Number(pricingReply.code)===0?pricingReply.data:null});
  }
  async function create(key,payload,{onBeforeSubmit}={}){
    let graph;
    try{graph=typeof payload.workflow==='string'?JSON.parse(payload.workflow):structuredClone(payload.workflow);}
    catch{throw error('Graph generate tidak valid.','RH_WEB_INVALID_GRAPH',true);}
    if(!graph||Array.isArray(graph)||typeof graph!=='object')throw error('Graph generate tidak valid.','RH_WEB_INVALID_GRAPH',true);
    for(const change of payload.nodeInfoList||[]){
      const inputs=graph[String(change.nodeId)]?.inputs;
      if(!inputs||!Object.hasOwn(inputs,change.fieldName))continue;
      const previous=inputs[change.fieldName];
      // Linked values must continue to use their source primitive; the existing
      // builders already point their seed overrides at that primitive.
      if(Array.isArray(previous))continue;
      inputs[change.fieldName]=typeof previous==='number'?Number(change.fieldValue):
        typeof previous==='boolean'?change.fieldValue===true||change.fieldValue==='true':change.fieldValue;
    }
    graph=withRunningHubVideoOutputs(graph);
    const finalVideo=payload.motionFlyCanvasPreview&&graph[MOTIONFLY_FINAL_VIDEO_NODE];
    // A workspace can receive multiple jobs. Bind the final node's filename
    // to this submission before validating and saving the native canvas.
    const motionFlyPreviewPrefix=finalVideo?.inputs?.save_output===true?
      'MotionFly_'+crypto.randomBytes(16).toString('hex'):null;
    if(motionFlyPreviewPrefix)finalVideo.inputs.filename_prefix=motionFlyPreviewPrefix;
    const workflowContent=runningHubWorkflowContent(graph);
    const workflowId=await workspace(key),clientId=crypto.randomUUID().replaceAll('-','');
    const promptContent=JSON.stringify({client_id:clientId,prompt:graph,
      extra_data:{extra_pnginfo:{workflow:JSON.parse(workflowContent)}}});
    // Native editor: validate the actual workflow for the selected machine,
    // save that same editor + prompt, then issue exactly one /task/create.
    // Neither operation here allocates a GPU; failures are before submission.
    try{
      requireSuccess(await post(key,'/api/user/task/work/valid',{
        taskType:'WORKFLOW',id:workflowId,taskCode:null,workflowContent,
        instanceType:payload.instanceType||'default'}),get(key));
      // Vanta delegates coin/point eligibility and deduction to /task/create.
      // A successful preflight's canCreateTask flag is advisory here: it must
      // not become a second client-side funding gate. The create endpoint can
      // accept or explicitly refuse; never change currency, account or machine,
      // forge balances, or retry a refused/ambiguous create to obtain acceptance.
      const saved=await post(key,'/api/workflow/setContent',{workflowId,workflowContent,promptContent},{retryAuth:false});
      if(Number(saved.code)!==0)requireSuccess(saved,get(key));
    }catch(cause){
      if(cause.definitelyRejected)throw cause;
      throw error('Validasi atau penyimpanan workflow ke RunningHub belum berhasil. Task belum dikirim.',
        'RH_WEB_PREPARATION_FAILED',true);
    }
    onBeforeSubmit?.();
    // No create retry, OpenAPI fallback, retained GPU or billing substitution.
    const result=await post(key,'/task/create',{workflowId,promptContent,clientId,
      ...(payload.instanceType?{instanceType:payload.instanceType}:{}),usePersonalQueue:false},{retryAuth:false,timeout:60000});
    if(!result.taskId&&!result.data?.taskId&&['number','string'].includes(typeof result.code)&&
      Number.isFinite(Number(result.code))&&Number(result.code)!==0&&result.msg==='WORKFLOW_NOT_EXISTS'&&
      get(key).workflowId===workflowId)remember(key,{workflowId:null});
    // The editor handles 424 as its explicit concurrency-limit rejection.
    if(Number(result.code)===424&&!result.taskId&&!result.data?.taskId)
      return {...result,msg:'TASK_QUEUE_MAXED'};
    if(motionFlyPreviewPrefix&&Number(result.code)===0&&result.data?.taskId)
      return {...result,data:{...result.data,motionFlyPreviewPrefix}};
    return result;
  }
  async function submit(key,payload,options){
    // One owned workspace per account. Prevent two submissions from overwriting
    // each other's saved graph between validation, Save and task/create.
    const previous=submitting.get(key)||Promise.resolve();
    const pending=previous.catch(()=>{}).then(()=>create(key,payload,options));
    submitting.set(key,pending);
    try{return await pending;}finally{if(submitting.get(key)===pending)submitting.delete(key);}
  }
  async function lookupTask(key,id){
    if(!taskId(id))throw error('Task ID tidak valid.','RH_WEB_INVALID_TASK',true);
    const filter={size:1,current:1,taskId:String(id),taskType:['WORKFLOW','API','ExclAPI','CORPAPI'],
      taskStatus:['RUNNING','QUEUED','SUCCESS','FAILED']};
    const workflowId=get(key).workflowId,lookups=[];
    for(const scoped of workflowId?[true,false]:[false]){
      const data=requireSuccess(await post(key,'/task/list',{...filter,...(scoped?{workflowId}:{})}),get(key));
      const rows=recordList(data),record=rows.find(x=>String(x.taskId)===String(id));
      lookups.push({workflowScoped:scoped,responseFields:Object.keys(data||{}).filter(x=>/^[A-Za-z][A-Za-z0-9_]{0,63}$/.test(x)),
        total:webBalanceNumber(data?.total),recordCount:rows.length,
        recordFields:rows[0]?Object.keys(rows[0]).filter(x=>/^[A-Za-z][A-Za-z0-9_]{0,63}$/.test(x)&&!/key|token|secret|password|prompt|url/i.test(x)):[],
        statuses:rows.map(x=>String(x.taskStatus||'')).filter(x=>/^[A-Z_]{1,30}$/.test(x)).slice(0,5),matched:Boolean(record)});
      if(record)return {record,lookups};
    }
    return {record:null,lookups};
  }
  async function detail(key,id){return (await lookupTask(key,id)).record;}
  async function inspectTask(key,id){
    const {record,lookups}=await lookupTask(key,id);
    const result={taskId:String(id),found:Boolean(record),lookups,
      taskMetrics:safeTaskMetrics(record),
      taskStatus:typeof record?.taskStatus==='string'&&/^[A-Z_]{1,30}$/.test(record.taskStatus)?record.taskStatus:null};
    if(record?.taskStatus==='SUCCESS'){
      const output=await outputs(key,id,record,true);
      result.outputs=output.data||[];
      result.outputPublication=output.outputPublication;
      if(output.resultStatus==='PENDING_SETTLEMENT'){
        result.resultStatus=output.resultStatus;
        if(output.taskCostTime!==null)result.taskMetrics.taskCostTime=output.taskCostTime;
      }
    }
    if(record&&['FAILED','ERROR','CANCELED','CANCELLED'].includes(record.taskStatus)){
      const failed=await post(key,'/task/failedReason',{taskId:String(id)});
      result.failure=extractTaskFailure({data:{failedReason:failed?.data||record.errorMessage||record.errorType}});
    }
    return result;
  }
  async function outputs(key,id,record,audit=false){
    const task=record??await detail(key,id);
    if(!task)return {code:802,msg:'Task tidak ditemukan pada akun access token ini.'};
    if(['QUEUED','PENDING'].includes(task.taskStatus))return {code:813,msg:'QUEUED'};
    if(['FAILED','ERROR','CANCELED','CANCELLED'].includes(task.taskStatus)){
      const native=extractTaskFailure({data:task});
      const nativeAuditFailure=native?.exceptionType==='audit.RHAuditException'?
        {nodeId:native.nodeId,nodeName:native.nodeName,exceptionType:native.exceptionType}:null;
      const failed=await post(key,'/task/failedReason',{taskId:String(id)}).catch(error=>{
        if(!nativeAuditFailure)throw error;
        return null;
      });
      return {code:805,msg:'Task web gagal.',data:{failedReason:failed?.data||task.errorMessage||task.errorType},
        ...(nativeAuditFailure?{nativeAuditFailure}:{})};
    }
    if(task.taskStatus!=='SUCCESS')return {code:804,msg:'RUNNING',
      ...(typeof task.netWssUrl==='string'&&task.netWssUrl.length<=4096?{data:{netWssUrl:task.netWssUrl}}:{})};
    const executionSeconds=nativeTaskExecutionSeconds(task);
    const motionFly=motionFlyOutputForTask(key,String(id));
    const evidence=rows=>audit?{outputPublication:{
      taskResultStatus:releaseStatus(task.resultStatus),
      history:rows.map(row=>({
        nodeId:/^\d{1,10}$/.test(assetNode(row))?assetNode(row):null,
        fileType:/^[a-z0-9]{1,12}$/.test(assetType(row))?assetType(row):null,
        resultStatus:releaseStatus(row.resultStatus),
        hasFileUrl:typeof row.fileUrl==='string'&&row.fileUrl.length>0,
        pendingAssetCount:Array.isArray(row.pendingAssets)?row.pendingAssets.length:null
      })),
      canvasPreviewReceived:Boolean(motionFly?.canvas)
    }}:{};
    const settlement=seconds=>({code:0,resultStatus:'PENDING_SETTLEMENT',taskCostTime:seconds,
      msg:'Render selesai. RunningHub menunggu penyelesaian tagihan sebelum melepas file.',data:[]});
    if(pendingSettlement(task))return {...settlement(executionSeconds),...evidence([])};
    let matches=[];
    let fromId='';
    for(let page=0;page<10;page++){
      const data=requireSuccess(await post(key,'/api/output/v2/history',{size:20,current:1,
        taskType:['WORKFLOW','WEBAPP','API','CORPAPI','ExclAPI'],fromId}),get(key));
      const rows=recordList(data);
      matches.push(...rows.filter(x=>String(x.taskId)===String(id)));
      if(matches.some(x=>pendingSettlement(x)||x.fileUrl))break;
      const next=rows.at(-1)?.taskId;
      if(!rows.length||!next||String(next)===fromId)break;
      fromId=String(next);
    }
    const publication=evidence(matches);
    const held=matches.filter(pendingSettlement);
    let published=matches.filter(x=>x.fileUrl);
    if(held.length){
      // A separate ZIP hold can coexist with a published final MP4. An
      // ambiguous hold or a withheld video never reaches the canvas endpoint.
      published=motionFly&&held.every(heldZip)?
        published.filter(row=>releasedMotionFlyMp4(row,motionFly.prefix)):[];
      if(!published.length){
        const seconds=executionSeconds??matches.map(nativeTaskExecutionSeconds).find(value=>value!==null)??null;
        return {...settlement(seconds),...publication};
      }
    }
    if(!held.length&&motionFly?.canvas){
      const fileUrl=await resolveMotionFlyCanvasPreview(motionFly.canvas,get(key),http);
      if(fileUrl)return {code:0,msg:'SUCCESS',...publication,data:[{fileUrl,fileType:'mp4',nodeId:MOTIONFLY_FINAL_VIDEO_NODE,
        taskCostTime:executionSeconds,resultSource:MOTIONFLY_CANVAS_MP4_SOURCE}]};
    }
    if(published.length)return {code:0,msg:'SUCCESS',...publication,data:published.map(x=>({
      fileUrl:x.fileUrl,fileType:x.outputType,nodeId:assetNode(x),taskCostTime:executionSeconds??nativeTaskExecutionSeconds(x)
    }))};
    // An accepted render can finish before its files appear in history.
    return {code:0,msg:'Render selesai. Menunggu file hasil dari RunningHub.',...publication,data:[]};
  }
  async function request(route,key,body){
    if(route==='/uc/openapi/accountStatus')return {code:0,data:{...await status(key),
      ...(body?.inspectWorkspace?{workspace:await inspectWorkspace(key,{instanceType:body.instanceType||'default',workflowAudit:body.workflowAudit||null})}:{}),
      ...(body?.inspectBilling?{billingEvidence:await inspectBilling(key)}:{})}};
    if(route==='/task/openapi/create')return submit(key,body);
    if(route==='/task/openapi/outputs')return outputs(key,body.taskId);
    if(route==='/task/openapi/cancel')return post(key,'/task/cancel',{taskId:String(body.taskId)},{retryAuth:false});
    if(route==='/openapi/v2/query'){
      const task=await detail(key,body.taskId);return {code:0,data:task};
    }
    throw error('Operasi RunningHub ini belum mendukung access token. Task belum dikirim.','RH_WEB_UNSUPPORTED_OPERATION',true);
  }
  function sessionAudit(key){
    const session=get(key),accessClaims=claim(session.access),refreshClaims=claim(session.refresh);
    const expiry=value=>Number.isFinite(Number(value))?new Date(Number(value)*1000).toISOString():null;
    const lastRenewedAt=session.lastRenewedAt||(session.lastRenewal?.outcome==='renewed'?session.lastRenewal.at:null);
    const expired=session.expiresAt&&session.expiresAt<=now();
    const rejected=session.poolSnapshot?.status?.errorCode==='RH_WEB_AUTH_EXPIRED';
    const reconnectRequired=session.refresh
      ?session.lastRenewal?.outcome==='failed'&&reconnectCodes.has(session.lastRenewal.code)
      :Boolean(expired||rejected);
    return {accessExpiresAt:expiry(accessClaims.exp),refreshAvailable:!!session.refresh,
      refreshExpiresAt:expiry(refreshClaims.exp),refreshIdentityMatches:refreshClaims.sub&&accessClaims.sub?
        String(refreshClaims.sub)===String(accessClaims.sub):null,lastRenewal:session.lastRenewal||null,
      lastRenewedAt,lastAutomaticRenewedAt:session.lastAutomaticRenewedAt||null,
      lastCheckedAt:session.poolSnapshot?.checkedAt||null,
      lastAutomaticCheckAt:session.poolSnapshot?.lastAutomaticCheckAt||null,
      reconnectRequired,
      nextAutomaticCheckAt:new Date(nextRunningHubMaintenance(session,now())).toISOString(),dailyCredit:dailyCredits.snapshot(key)};
  }
  return {connect,status,cachedStatus,upload,saveCanvas,request,submit,prepare:workspace,inspectTask,sessionAudit,file};
}
