import {revision} from './workflow.js';
import {nativeRevision,nativeProfile,previousNative,motionTransferRevision,failedNativeClass,nativeRows,tracksMemory} from './native-memory.js';
import {singleRevision,singleProfile} from './single-e.js';
import {fl2vaRevision,fl2vaProfile} from './fl2va.js';
import {revision as legacyRevision} from './texture-e.js';
import {fitsPhotoHardware,photoRequirements} from './photo-grid.js';
import {machineState,startupText,workerStages,bootFailures} from './startup.js';
import fs from 'node:fs';
import { createPerformanceHistory, deliveryElapsed, akatzSpec, failureType } from './performance.js';
import { liveForecast } from './estimate.js';
import { estimateOffer, findGpuOptions, fitsLimits, fitsBudget, hourlyLimit, rentalWindowMs, limitedMargin, hasZeroRates, hasPaidTransfer, DEFAULT_MAX_HOUR, PRICING_POLICY, validLeaseMinutes } from './provider.js';
import path from 'node:path';
import { createHash, randomBytes, randomUUID, timingSafeEqual } from 'node:crypto';

export const RETENTION = 72 * 3600000;
export const QUOTE_LIFE = 5 * 60000;
export const bad = (message, status = 400) => Object.assign(Error(message), {status});
const uuid = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/;
export const currentMarket = spec => spec?.classMarket===true && (
  (spec.revision===revision && spec.eProfile!==singleProfile && spec.eProfile!==nativeProfile) ||
  (spec.revision===nativeRevision && spec.eProfile===nativeProfile && spec.h3Segments===1) ||
  (spec.revision===singleRevision && spec.eProfile===singleProfile && spec.h3Segments===1) ||
  (spec.revision===fl2vaRevision && spec.eProfile===fl2vaProfile));
// Existing leases retain the policy the owner selected. Old quotes cannot start.
const activeMarket=j=>currentMarket(j.spec)||Boolean(j.started && j.spec?.classMarket===true && [legacyRevision,previousNative,motionTransferRevision].includes(j.spec.revision));
const terminal = new Set(['done','failed','expired']);
const phases = new Set(['setup','render','rife','encode','transfer','failed']);
const timedPhases = new Set(['boot','setup','render','rife','encode','transfer']);
const unresolvedStates = new Set(['unavailable','blocked','missing']);
const DECISION_LEAD = 5 * 60000;
const EXTENSION = 10 * 60000;
const SILENT_WARNING = 2 * 60000;
const FIRST_CONTACT_LIMIT = 5 * 60000;
const PROGRESS_WARNING = 10 * 60000;
const roundUp = dollars => Math.ceil(dollars * 10000) / 10000;
const digest = value => createHash('sha256').update(value).digest('hex');

// Never forward arbitrary worker data to the owner or the persisted history.
function usageSample(raw,count,at) {
  if(!raw || typeof raw!=='object')return null;
  const safe={};
  for(const [key,limit] of Object.entries({cpuCores:4096,cpuLimit:4096,ramMiB:2**26,freeDiskMiB:2**32})){
    const n=raw[key];
    if(Number.isFinite(n) && n>=0 && n<=limit && (key!=='cpuLimit' || n>0))
      safe[key]=Math.round(n*100)/100;
  }
  if(Array.isArray(raw.gpus) && [1,2].includes(count) && raw.gpus.length===count &&
      raw.gpus.every(g=>g && [g.use,g.usedMiB,g.totalMiB].every(Number.isSafeInteger) &&
        g.use>=0 && g.use<=100 && g.usedMiB>=0 && g.totalMiB>0 && g.usedMiB<=g.totalMiB && g.totalMiB<=2**22))
    safe.gpus=raw.gpus.map(({use,usedMiB,totalMiB})=>({use,usedMiB,totalMiB}));
  return Object.keys(safe).length?{at,...safe}:null;
}

// Observed device use, not an allocation requirement. No filenames or IDs.
function sampledMemory(j,report){
  if(!tracksMemory(j.spec) || !report?.sampledMiB)return {};
  const sampledMiB={...j.sampledMiB};
  for(const key of ['setup','pose','h3','decode','rife']){
    const values=report.sampledMiB[key];
    if(Array.isArray(values) && values.length===(j.offer.gpuCount??1) &&
        values.every(n=>Number.isSafeInteger(n) && n>=0 && n<=Math.ceil(j.offer.vram*1024*1.05)))
      sampledMiB[key]=values.map((n,i)=>Math.max(n,sampledMiB[key]?.[i]??0));
  }
  return Object.keys(sampledMiB).length?{sampledMiB}:{};
}

// A host can publish a fresh ask ID. Only renew approval for the same machine,
// GPU configuration, disk and price ceiling. A different host always needs a new click.
function matchSelection(rows, selected, maxHour, rejectedIds) {
  const host=rows.filter(o=>o.machineId && String(o.machineId)===String(selected.machineId) && !rejectedIds?.includes(o.id));
  const same=host.filter(o=>o.name===selected.name && (o.gpuCount ?? 1)===(selected.gpuCount ?? 1) &&
    o.vram===selected.vram && o.disk===selected.disk && o.cpuArch===selected.cpuArch);
  const safe=same.filter(o=>fitsLimits(o,maxHour) && o.hour<=selected.hour && Number.isSafeInteger(o.id) && o.id>0);
  const offer=safe.find(o=>o.id===selected.id) || safe.sort((a,b)=>a.hour-b.hour)[0];
  if(offer)return {offer};
  if(!host.length)return {reason:'Mesin yang dipilih tidak ditemukan pada tarif ini.'};
  if(!same.length)return {reason:'Spesifikasi mesin berubah.'};
  if(same.some(o=>o.hour>selected.hour))return {reason:'Tarif mesin berubah dan melebihi harga yang Anda pilih.'};
  return {reason:'Tarif atau biaya transfer mesin belum bisa dikonfirmasi.'};
}

export function createVastJobs({dir, provider, origin, preflight, pinRuntime, resultExists=async()=>false, onChange=()=>{}, onAlert=()=>{}, onLease=()=>{}, clock=Date.now, watch=false}) {
  fs.mkdirSync(dir,{recursive:true,mode:0o700});
  const jobs = new Map(), busy = new Map(), polling = new Set(), billing = new Map();
  // Remove cached graphs for the two retired revisions from persistent
  // storage. Keep the history, receipts, user's inputs and completed MP4s.
  // Never touch a lease until its release has been confirmed.
  let removed=0;
  function retireCache(file){
    try{fs.unlinkSync(file);removed++;}
    catch(error){if(error.code!=='ENOENT')console.warn('Vast cache cleanup pending',error.code);}
  }
  for (const entry of fs.readdirSync(dir,{withFileTypes:true})) {
    const name=entry.name;
    if(entry.isFile() && /^\.oj-availability-[0-9.-]+-v\d+$/.test(name))retireCache(path.join(dir,name));
    if (!entry.isDirectory() || !uuid.test(name)) continue;
    const file = path.join(dir,name,'job.json');
    if (fs.existsSync(file)) {
      const j = JSON.parse(fs.readFileSync(file));
      if (j.id !== name) throw Error('Identitas catatan Vast.ai tidak cocok.');
      if(/^openjutsu-advanced-standard\.1\+vast-rife60\.[12]$/.test(j.spec?.revision) &&
          (!j.started || j.releasedAt) && !j.upload)retireCache(path.join(dir,name,'graph.json'));
      jobs.set(j.id,j);
    }
  }
  if(removed)console.info('Retired Vast cache files removed',removed);
  // Only a restored lease needs a handoff window. Give an existing worker
  // three heartbeat intervals before trusting a stale host snapshot. This
  // never alters the lease, its timer, explicit stops or confirmed delivery.
  const resumed=new WeakSet();
  const reconnectUntil=clock()+60000;
  for(const j of jobs.values()){
    if(j.started && !j.releasedAt && !j.verified && !terminal.has(j.state) &&
        !['releasing','unconfirmed'].includes(j.state)){
      resumed.add(j);
      if(watch)console.info('Vanta lease restored',JSON.stringify({job:j.id.slice(0,8),stage:j.state,pinned:!!j.runtimeHash}));
    }
  }
  const reconnecting=j=>resumed.has(j) && clock()<reconnectUntil;
  const performance=createPerformanceHistory(dir,jobs.values());
  if(watch){
    // Verify restoration on startup without logging job, source or host IDs.
    const history=performance.list();
    const loads=history.filter(r=>r.failure==='vram' && nativeRows(r.spec)).slice(0,8).map(r=>r.spec);
    const limits=loads.map(s=>({rows:nativeRows(s),observedRevision:s.revision,
      blockedThrough:failedNativeClass({...s,revision:nativeRevision},history)}));
    console.info('Alissonerdx memory guard',JSON.stringify({revision:nativeRevision,limits}));
  }
  // A probe can become unavailable after the first running observation.
  // Keep that safety limit without claiming the host is still running.
  function contactDeadline(j) {
    if(j.state!=='boot' || j.lastWorker || j.verified)return Infinity;
    const since=!j.fetchAt && j.startRequestedAt ? j.startRequestedAt : j.runningSince ?? j.unresolvedSince;
    return since==null ? Infinity : since+FIRST_CONTACT_LIMIT;
  }
  function releaseCheckAt(j) {
    const contact=contactDeadline(j);
    const afterStart=j.startRequestedAt && !j.fetchAt;
    return Math.min(j.deadline,afterStart || !resumed.has(j)?contact:Math.max(reconnectUntil,contact));
  }
  function contactDetail(j) {
    if(j.fetchAt)return 'Permintaan program render diterima, tetapi program belum mengirim kabar.';
    const status=unresolvedStates.has(j.startup) || ['network','throttled'].includes(j.startup)
      ? startupText(j.startup)+'. ' : '';
    return status+'Vanta belum menerima permintaan program render dari mesin.';
  }
  // Schedule release independently of the 20-second status poll and the browser.
  // The same timer handles approved extensions and automatic renewals.
  // An extension only moves the stop time of this instance. Never create a new one.
  const timers=new Map();
  function armRelease(j) {
    if(!watch)return;
    clearTimeout(timers.get(j.id));
    timers.delete(j.id);
    if(!j.started || !j.deadline || j.releasedAt || terminal.has(j.state) || j.state==='unconfirmed')return;
    const fire=()=>{
      // A callback or a new loading phase can invalidate the contact deadline.
      if(clock()<releaseCheckAt(j))return armRelease(j);
      if(renewDue(j))return;
      if(busy.has(j.id) || polling.has(j.id)){
        timers.set(j.id,setTimeout(fire,250).unref());
        return;
      }
      timers.delete(j.id);
      // The regular monitor retries a failed release against the same instance.
      void reconcile(j).catch(()=>{});
    };
    timers.set(j.id,setTimeout(fire,Math.min(2147483647,Math.max(0,releaseCheckAt(j)-clock()))).unref());
  }
  if(watch)for(const j of jobs.values())armRelease(j);
  function save(j, patch={}) {
    const priorCheck=watch && j.started ? releaseCheckAt(j) : null;
    if(j.unresolvedSince!=null && (patch.fetchAt!=null || patch.lastWorker!=null || patch.startRequestedAt!=null))
      patch.unresolvedSince=null;
    if (patch.state && patch.state!==j.state) {
      const now=clock();
      if (j.phaseStarted!=null && timedPhases.has(j.state)) {
        j.phaseMs ??= {};
        j.phaseMs[j.state]=(j.phaseMs[j.state] || 0)+Math.max(0,now-j.phaseStarted);
      }
      j.stateChangedAt=now;
      if (patch.state==='releasing' && j.state==='render' && patch.error && j.progress?.segment) {
        const {segment,segments,value,max,stepMs,at}=j.progress;
        j.lastRenderProgress={segment,segments,value,max,stepMs,at};
      }
      j.progress=null;
      j.phaseStarted=timedPhases.has(patch.state)?now:null;
    }
    if(patch.startup && patch.startup!==j.startup){
      patch.startupAt=clock();
      patch.startupLog=[...(j.startupLog || []),{code:patch.startup,at:patch.startupAt}].slice(-24);
      if(j.started)console.info('Vanta Akatz startup',JSON.stringify({job:j.id.slice(0,8),revision:j.spec?.revision,code:patch.startup}));
    }
    Object.assign(j,patch);
    const root = path.join(dir,j.id);
    fs.mkdirSync(root,{recursive:true,mode:0o700});
    fs.writeFileSync(path.join(root,'job.new'), JSON.stringify(j),{mode:0o600,flush:true});
    fs.renameSync(path.join(root,'job.new'),path.join(root,'job.json'));
    jobs.set(j.id,j);
    if('deadline' in patch || patch.releasedAt || patch.state==='unconfirmed' ||
       (priorCheck!=null && priorCheck!==releaseCheckAt(j)))armRelease(j);
    if(j.releasedAt && (patch.state || patch.releasedAt || patch.chargesAt))
      performance.record(j);
    if(j.started && (patch.state || patch.progress || patch.instance || patch.lastChargeQuery || patch.deadline || 'alertKind' in patch || patch.releaseAttempts || patch.startupAt || patch.preparation || patch.resources || patch.lastProbe)) onChange();
    return j;
  }
  function saveGraph(record, graph) {
    const root=path.join(dir,record.id);
    fs.mkdirSync(root,{recursive:true,mode:0o700});
    fs.writeFileSync(path.join(root,'graph.json'),JSON.stringify(graph),{mode:0o600,flush:true});
    return save(record);
  }
  function createSource({id,spec,photo,video,graph,mediaExpires}) {
    return saveGraph({id,state:'source',created:clock(),spec,photo,video,mediaExpires},graph);
  }
  function source(id) {
    const record=jobs.get(id);
    if(!record || (record.mediaExpires ?? record.created+RETENTION)<=clock())
      throw bad('Masa simpan referensi berakhir. Pilih kembali foto dan video.',410);
    return record;
  }
  function sameReferences(j,sourceId) {
    if(!sourceId || j.state==='source')return false;
    if(j.sourceId===sourceId)return true;
    // A re-upload can have a new source ID. Match both verified digests, never filenames.
    const src=jobs.get(sourceId);
    return Boolean(src?.photo?.sha256 && src.video?.sha256 &&
      j.photo?.sha256===src.photo.sha256 && j.video?.sha256===src.video.sha256);
  }
  function pastGenericRefusal(j) {
    const r=j?.lastRejection;
    return j?.definitelyRejected && !j.instance && r?.issue==='invalidRequest' &&
      r.code==='invalid_args' && r.status===400 && !r.field && !r.subcode &&
      (!r.offerId || r.offerId===j.offer?.id) &&
      j.error==='Vast.ai menolak pengaturan sewa (400 invalid_args).';
  }
  // A new search creates another quote ID. Keep the declined ask out of
  // fresh searches for the same source for just one normal quote lifetime.
  function rejectedOffers(sourceId) {
    const skip=new Set(),cutoff=clock()-QUOTE_LIFE;
    if(!sourceId)return skip;
    for(const j of jobs.values()){
      if(!sameReferences(j,sourceId) || !currentMarket(j.spec) || j.instance)continue;
      const r=j.lastRejection;
      if(!(r?.at>cutoff))continue;
      if(j.rejectedAskIds?.includes(r.offerId))
        for(const id of j.rejectedAskIds)skip.add(id);
      // Before this fix, wrapped messages bypassed the skip list altogether.
      if(pastGenericRefusal(j) && r.offerId)skip.add(r.offerId);
    }
    return skip;
  }
  // Distinct leases on the same physical machine, even across profiles, upload
  // IDs and fresh ask IDs. Only OS-tool failures count. Forget them once the
  // machine passes that stage again or the 24-hour observation window closes.
  function toolRisks() {
    const cutoff=clock()-24*3600000;
    const history=[...jobs.values()].filter(j=>currentMarket(j.spec) && j.started &&
      j.instance && j.releasedAt>cutoff && j.offer?.machineId).sort((a,b)=>a.releasedAt-b.releasedAt);
    const failures=new Map(), risks=new Map();
    for(const j of history){
      const machine=String(j.offer.machineId);
      if(j.verified || j.preparation?.installMs || j.startupLog?.some(x=>x.code==='source')){
        failures.delete(machine);
        risks.delete(machine);
      }else if(j.state==='failed' && j.releaseReason==='worker' &&
          /^(?:Pemasangan alat (?:sistem|dari Ubuntu)|Pembaruan daftar paket|Unduhan alat sistem|Pemasangan lokal alat sistem|Pemeriksaan alat sistem|Alat sistem belum lengkap)\b/.test(j.error || '')){
        if(!failures.has(machine))failures.set(machine,new Set());
        const seen=failures.get(machine);
        seen.add(String(j.instance));
        if(seen.size>=2)risks.set(machine,j.releasedAt);
      }
    }
    return risks;
  }

  function memoryBlock(spec){
    if(spec.revision!==nativeRevision)return 0;
    const history=[...performance.list()];
    // Another tab can confirm a quote between the worker error and release.
    for(const j of jobs.values()){
      if(j.state==='releasing' && j.releaseReason==='worker' && j.started){
        const pending={...j,state:'failed'};
        history.push({...pending,failure:failureType(pending)});
      }
    }
    return failedNativeClass(spec,history);
  }
  function checkCapacity(spec){
    if(spec.revision!==nativeRevision)return;
    const req=photoRequirements(spec);
    if(req.vramMB>req.maxVramMB)
      throw bad('Kebutuhan minimum memori Alissonerdx untuk video utuh ini melebihi semua kelas GPU yang tersedia di Vanta. GPU belum disewa.',422);
  }
  const memoryNotice='Kelas GPU ini pernah kehabisan memori untuk beban Alissonerdx yang setara atau lebih ringan. GPU belum disewa.';

  async function reviewedOptions(spec,cap,minutes,excluded,rows,budget){
    if(!currentMarket(spec))return findGpuOptions(provider,spec,cap,minutes,excluded,[],rows,budget);
    checkCapacity(spec);
    // Run the existing eligibility and price checks against a single snapshot.
    rows??=await provider.search(spec,hourlyLimit(cap,budget,spec),undefined,minutes,budget);
    const blocked=memoryBlock(spec);
    const rank=async skip=>{
      if(!blocked)return findGpuOptions(provider,spec,cap,minutes,skip,[],rows,budget);
      const omit=new Set(skip instanceof Set?skip:[skip]);
      for(const row of rows)if(row.vramClass<=blocked)omit.add(row.id);
      const ranked=await findGpuOptions(provider,spec,cap,minutes,omit,[],rows,budget);
      if(!ranked.choices)return {...ranked,availability:{...ranked.availability,nativeFailedClass:blocked}};
      const choices=ranked.choices.map(o=>({...o,comparison:{...o.comparison,nativeFailedClass:blocked}}));
      return {...ranked,choices,offer:choices[0]};
    };
    const result=await rank(excluded);
    const risks=toolRisks();
    if(!result.choices?.some(o=>risks.has(String(o.machineId))))return result;
    const skip=new Set(excluded instanceof Set?excluded:[excluded]);
    for(const o of rows)if(risks.has(String(o.machineId)))skip.add(o.id);
    const other=await rank(skip);
    const choices=result.choices.map(o=>{
      const riskAt=risks.get(String(o.machineId));
      if(!riskAt)return o;
      const alternative=other.choices?.find(x=>x.vramClass===o.vramClass);
      // Never switch to another class or rent the substitute automatically.
      if(alternative)return {...alternative,comparison:{...alternative.comparison,avoidedMachine:o.machineId}};
      return {...o,comparison:{...o.comparison,toolRiskAt:riskAt}};
    });
    return {...result,choices,offer:choices[0]};
  }

  async function marketOptions(sourceId,spec,maxMinutes) {
    checkCapacity(spec);
    // Read once. A refusal can arrive from another tab during this search.
    const rows=await provider.search(spec,Infinity,undefined,maxMinutes);
    const skip=rejectedOffers(sourceId);
    const options=()=>reviewedOptions(spec,null,maxMinutes,skip,rows);
    let result=await options();
    // A pre-upgrade generic rejection stored the selected offer on the failed
    // job itself. Prefer another ask only on the next search of that source,
    // and only when it still leaves a valid choice in the same VRAM class.
    let last;
    for(const j of jobs.values()){
      if(sameReferences(j,sourceId) && currentMarket(j.spec) && (!last || j.created>last.created))last=j;
    }
    if(pastGenericRefusal(last) && result.choices?.some(o=>o.id===last.offer?.id)){
      skip.add(last.offer.id);
      const alternative=await options();
      if(alternative.choices?.some(o=>o.vramClass===last.offer.vramClass))result=alternative;
      else skip.delete(last.offer.id);
    }
    return {...result,rejectedAskIds:skip};
  }
  function createQuote({id=randomUUID(),offer,choices,spec,graph,photo,video,motionClip,maxHour,maxBudget,maxMinutes,sourceId,mediaExpires,autoExtend=false,rejectedAskIds}) {
    const created=clock();
    const j={id,created,expires:Math.min(created+QUOTE_LIFE,mediaExpires ?? Infinity),state:'quoted',quoteVersion:1,
      ...(rejectedAskIds?.size?{rejectedAskIds:[...rejectedAskIds]}:{}),
      ...(currentMarket(spec) && autoExtend===true && maxHour==null && maxBudget==null?{autoExtend:true}:{}),
      pricing:PRICING_POLICY,spec,offer,choices,maxHour:maxHour ?? (spec.classMarket || maxBudget!=null?null:DEFAULT_MAX_HOUR),maxBudget,maxMinutes,sourceId,mediaExpires,
      photo,video,...(motionClip?{motionClip}:{}),resultSource:'vast-comfy-v1',taskId:BigInt('0x'+randomBytes(9).toString('hex')).toString().padStart(22,'0'),
      label:'vanta-e3-'+id};
    return saveGraph(j,graph);
  }
  function get(id) { return jobs.get(id); }
  function graph(j) { return JSON.parse(fs.readFileSync(path.join(dir,j.id,'graph.json'))); }
  function authorize(j, token) {
    if (!j?.tokenHash || typeof token !== 'string' || token.length !== 43) return false;
    if (j.releasedAt || clock() > j.deadline + 60000 || terminal.has(j.state)) return false;
    return timingSafeEqual(Buffer.from(j.tokenHash,'hex'),Buffer.from(digest(token),'hex'));
  }
  // After GPU release the former worker token may only check its own final receipt.
  function authorizeReceipt(j,token) {
    if(authorize(j,token))return true;
    return Boolean(j?.verified && j.receiptHash && j.receiptUntil>clock() && token?.length===43 &&
      timingSafeEqual(Buffer.from(j.receiptHash,'hex'),Buffer.from(digest(token),'hex')));
  }
  async function replaceOffer(j, reason, excludedId, checkedRows, reset) {
    const version=(j.quoteVersion || 1)+1;
    const patch={...reset};
    if(currentMarket(j.spec)){
      patch.spec={...j.spec,requirements:photoRequirements(j.spec)};
      const declined=rejectedOffers(j.sourceId);
      if(declined.size)patch.rejectedAskIds=[...new Set([...(patch.rejectedAskIds || j.rejectedAskIds || []),...declined])];
    }
    // Invalidate old approvals before a network call, including across a restart.
    save(j,{...patch,state:'expired',quoteVersion:version,expires:0,choices:null,alternatives:null,availability:null,notice:reason});
    const skip=j.rejectedAskIds ? new Set([...j.rejectedAskIds,excludedId]) : excludedId;
    let result;
    try {
      result=await reviewedOptions(j.spec,j.maxHour,j.maxMinutes,skip,checkedRows,j.maxBudget);
    } catch(error) {
      if(!reset)throw error;
      // Failure of a subsequent availability check cannot undo a rejection.
      return save(j,{alternatives:[],availability:{incomplete:true},
        notice:reason+' Pencarian ulang gagal. Cari GPU lagi dengan berkas yang sama.'});
    }
    const {offer,choices,alternatives,availability}=result;
    source(j.id);
    if (!offer) return save(j,{alternatives,availability,notice:reason+' Belum ada GPU pengganti dalam batas yang dipilih.'});
    return save(j,{state:'quoted',offer,choices,quotedAt:clock(),expires:Math.min(clock()+QUOTE_LIFE,j.mediaExpires ?? j.created+RETENTION),
      notice:reason+' Tinjau penawaran baru sebelum menekan Generate.'});
  }
  async function generate(j, version=1, refreshOnly=false, offerId) {
    if (!j) throw bad('Penawaran tidak ditemukan.',404);
    if (busy.has(j.id)) return busy.get(j.id);
    const pending=generateOnce(j,version,refreshOnly,offerId);
    busy.set(j.id,pending);
    try { return await pending; } finally { busy.delete(j.id); }
  }
  // One volume-backed studio owns these records. Match both saved references and
  // identical re-uploads. A pending create or DELETE still owns the rental.
  function activeRental(j) {
    for(const other of jobs.values()){
      if(other===j || !other.started || other.releasedAt)continue;
      if((j.sourceId && j.sourceId===other.sourceId) ||
          (j.photo?.sha256 && j.video?.sha256 && j.photo.sha256===other.photo?.sha256 &&
           j.video.sha256===other.video?.sha256))return other;
    }
    return null;
  }
  async function generateOnce(j, version, refreshOnly, offerId) {
    if (j.started) return j;
    if (!origin) throw bad('Alamat pengiriman Vanta belum tersedia.',503);
    source(j.id);
    const market=currentMarket(j.spec);
    // Never reinterpret an older approval under new rental terms, even after a restart.
    if(!market && (!akatzSpec(j.spec) || j.spec.classMarket || j.offer?.classMarket || j.spec.revision===revision || j.spec.revision===fl2vaRevision || j.spec.revision===singleRevision || j.spec.revision===nativeRevision))
      throw bad('Workflow sudah berubah. Cari GPU lagi dengan referensi tersimpan.',410);
    if(market && (j.maxBudget!=null || j.maxHour!=null))
      throw bad('Penawaran lama sudah tidak berlaku. Cari GPU lagi dengan referensi tersimpan.',409);
    if(market && !refreshOnly && (version!==(j.quoteVersion || 1) || !Number.isSafeInteger(offerId) ||
       !j.choices?.some(o=>o.id===offerId)))throw bad('Pilih GPU dari penawaran terbaru.',409);
    if (version!==(j.quoteVersion || 1)) return j;
    if(j.state==='source')throw bad('Cari GPU sebelum menekan Generate.',409);
    if(!validLeaseMinutes(j.maxMinutes,clock()))
      throw bad('Periksa batas sewa lalu cari GPU lagi dengan referensi tersimpan.',410);
    if(j.pricing!==PRICING_POLICY){
      // Existing rentals keep their agreed deadline. Unused legacy quotes require a fresh approval.
      save(j,{pricing:PRICING_POLICY,maxHour:market?null:(j.maxHour ?? DEFAULT_MAX_HOUR),state:'expired',expires:0});
      return await replaceOffer(j,'Pilih penawaran baru dengan transfer gratis.');
    }
    const selected=offerId===undefined ? j.offer : (j.choices || [j.offer]).find(o=>o.id===offerId);
    if(!selected)throw bad('Pilih GPU dari penawaran terbaru.',409);
    if(j.spec.revision===nativeRevision && selected.vramClass<=memoryBlock(j.spec))return await replaceOffer(j,memoryNotice);
    const cap=hourlyLimit(j.maxHour,j.maxBudget,j.spec);
    if (refreshOnly || j.state==='expired' || j.expires<=clock() || !fitsLimits(selected,cap) || !fitsPhotoHardware(selected,j.spec) ||
        !fitsBudget(selected,j.maxMinutes,j.maxBudget,clock()))
      return await replaceOffer(j,'Penawaran sebelumnya perlu diperbarui.');
    if (j.state!=='quoted') throw bad('Status penawaran tidak sesuai.',409);
    const existing=activeRental(j);
    if(existing)return existing;
    if(!market && j.spec.motionBytes && j.maxBudget!=null && !selected.estimate?.safety)
      return await replaceOffer(j,'Pemeriksaan waktu dan biaya sudah diperbarui.');
    const credit=(market || j.spec.motionBytes) && preflight?await preflight(j):undefined;
    if(j.expires<=clock())return await replaceOffer(j,'Penawaran kedaluwarsa saat memeriksa referensi.');
    let targeted;
    try { targeted=await provider.search(j.spec,cap,selected,j.maxMinutes,j.maxBudget); }
    catch(e){
      if(e.providerIssue!=='quoteChanged')throw e;
      return await replaceOffer(j,e.message,selected.id);
    }
    let match=matchSelection(targeted,selected,cap,j.rejectedAskIds);
    if(!match.offer && targeted.some(o=>String(o.machineId)===String(selected.machineId)))
      return await replaceOffer(j,match.reason);
    if(!match.offer){
      // A targeted query can miss inventory visible in the normal search. Check the
      // same selection once there before showing alternatives, without a second lease.
      const inventory=await provider.search(j.spec,cap,undefined,j.maxMinutes,j.maxBudget);
      const retry=matchSelection(inventory,selected,cap,j.rejectedAskIds);
      if(!retry.offer){
        const reason=inventory.some(o=>String(o.machineId)===String(selected.machineId))?retry.reason:match.reason;
        return await replaceOffer(j,reason,undefined,inventory);
      }
      match=retry;
    }
    if(j.expires<=clock())return await replaceOffer(j,'Penawaran kedaluwarsa saat diperiksa.');
    const current=match.offer;
    // A refusal in another tab may have arrived during either search. Check
    // both IDs after all awaits, before committing to a paid request.
    if(market){
      const skip=rejectedOffers(j.sourceId);
      if(skip.has(selected.id) || skip.has(current.id))
        return await replaceOffer(j,'Vast.ai sudah menolak penawaran ini.');
    }
    if(!fitsPhotoHardware(current,j.spec) || (market && current.vramClass!==selected.vramClass))
      return await replaceOffer(j,'Memori atau disk mesin berubah. Referensi tetap tersimpan.',current.id);
    const offer=market?current:estimateOffer(current,j.spec,provider.jobHistory?.());
    if(!fitsBudget(offer,j.maxMinutes,j.maxBudget,clock()))
      return await replaceOffer(j,market?'Batas sewa tidak lagi sesuai. Periksa penawaran baru.':'Estimasi terbaru melebihi anggaran atau waktu yang tersedia.');
    const guard=!market && j.maxBudget!=null?offer.estimate?.safety:null;
    // The initial lease timer is a safety stop, not a predicted bill.
    if(market && Number.isFinite(credit) && credit<=0)
      throw bad('GPU belum disewa. Saldo Vast.ai habis.',409);
    if(!market && Number.isFinite(credit) && credit<(guard?Math.min(j.maxBudget,guard.guardedCost):offer.estimatedCost))
      throw bad('GPU belum disewa. Saldo Vast.ai kurang dari perkiraan biaya penyelesaian video ini.',409);
    if(guard && limitedMargin(offer,j.maxMinutes,j.maxBudget,clock()) &&
        !limitedMargin(selected,j.maxMinutes,j.maxBudget,j.quotedAt??j.created))
      return await replaceOffer(j,'Waktu cadangan berkurang saat GPU diperiksa ulang.');
    if(guard && (offer.estimatedCost>selected.estimate.safety.guardedCost ||
        offer.estimatedSeconds>selected.estimate.safety.guardedSeconds))
      return await replaceOffer(j,'Waktu atau biaya penyelesaian naik saat GPU diperiksa ulang.');
    if(guard && (selected.estimate.safety.totalCost==null || guard.totalCost>selected.estimate.safety.totalCost))
      return await replaceOffer(j,'Estimasi total hingga GPU dilepas berubah. Periksa biaya terbaru.');
    source(j.id);
    // Recheck after all awaits. No asynchronous work may separate this test
    // and the durable renting record, even across two different quote IDs.
    const concurrent=activeRental(j);
    if(concurrent)return concurrent;
    const riskAt=market && toolRisks().get(String(offer.machineId));
    if(riskAt && riskAt!==selected.comparison?.toolRiskAt)
      return await replaceOffer(j,'Persiapan mesin ini baru saja gagal lagi. GPU belum disewa.');
    const token=randomBytes(32).toString('base64url');
    const started=clock(), deadline=started+rentalWindowMs(offer,j.maxMinutes,j.maxBudget,started);
    if(guard && deadline-started<offer.estimatedSeconds*1000)
      return await replaceOffer(j,'Waktu mesin tidak cukup untuk menyelesaikan MP4.',offer.id);
    if(market && !(deadline>started))throw bad('Periksa kembali batas sewa GPU.',409);
    if((market||j.spec.motionBytes) && j.mediaExpires!=null &&
       j.mediaExpires<=(market?deadline:started+(guard?.guardedSeconds??offer.estimatedSeconds)*1000))
      throw bad('GPU belum disewa. Referensi akan kedaluwarsa terlalu cepat. Unggah ulang foto dan video.',410);
    if(offer.availableUntil!=null && offer.availableUntil<deadline)
      return await replaceOffer(j,'Sisa waktu mesin sudah kurang dari batas sewa yang dipilih.');
    if(!market && offer.availableUntil!=null && offer.availableUntil<started+offer.estimatedSeconds*1000)
      return await replaceOffer(j,'Sisa waktu mesin lebih pendek dari estimasi sampai MP4 diterima.',offer.id);
    // Do not silently turn a within-lease quote into a likely extension
    // when a refreshed listing or new performance sample changes its ETA.
    if(!market && selected.estimatedSeconds<=j.maxMinutes*60 && offer.estimatedSeconds>j.maxMinutes*60)
      return await replaceOffer(j,'Estimasi terbaru melewati batas sewa awal.');
    // A lost response must reconcile this intent. It must never start a second lease.
    const hostDeadline=!!guard && deadline-started<j.maxMinutes*60000 && deadline===offer.availableUntil-guard.releaseSeconds*1000;
    // A different lease may have failed while inventory was revalidated.
    if(j.spec.revision===nativeRevision && offer.vramClass<=memoryBlock(j.spec))return await replaceOffer(j,memoryNotice);
    // Freeze the actual (revalidated) selection before a single paid call.
    const runtimeHash=pinRuntime?.({...j,offer});
    save(j,{state:'renting',started,deadline,offer,choices:null,tokenHash:digest(token),runtimeHash,notice:null,
      hostDeadline,budgetDeadline:!hostDeadline && deadline-started<j.maxMinutes*60000,monitorWorker:true,pendingFirstStart:true});
    try {
      const instance=await provider.rent(offer,j.label,origin+'/api/vast-worker/'+j.id,token,j.spec,j.shortCommand===true);
      save(j,{instance,...(j.state==='renting'?{state:'boot',startup:j.startup || 'checking'}:{})});
    } catch(e) {
      // Worker contact outranks a late error. Reconcile the original label
      // instead of clearing an active worker's token or offering another GPU.
      if(j.instance || j.fetchAt || j.lastWorker || j.startup){
        if(j.state==='renting')save(j,{state:'reconcile'});
        return j;
      }
      const invalid=e.providerStatus===400 && e.providerCode==='invalid_args';
      const rejection=invalid ? {status:400,code:'invalid_args',subcode:e.providerSubcode,issue:e.providerIssue,
        field:e.providerField,messageCode:e.providerMessageCode,detailSource:e.detailSource,offerId:offer.id,
        machineId:Number.isSafeInteger(offer.machineId)?offer.machineId:undefined,
        shortCommand:!!j.shortCommand,at:clock()} : null;
      if(rejection)console.warn('Vanta Akatz rental rejected',JSON.stringify({job:j.id.slice(0,8),...rejection}));
      const unavailable=[404,410].includes(e.providerStatus);
      // A definite refusal without an actionable parameter is safe to
      // re-quote. Reconciliation, account and field failures stay separate.
      const generic=e.providerIssue==='invalidRequest' && !e.providerField && !e.providerSubcode;
      const refresh=market && invalid && (generic || ['invalidOffer','unspecifiedRejection'].includes(e.providerIssue));
      const shorten=market && invalid && e.providerIssue==='commandLength' && !j.shortCommand;
      if (j.state==='renting' && (unavailable || refresh || shorten)) {
        const reason=unavailable?'Vast.ai mengonfirmasi GPU sudah tidak tersedia.':
          shorten?e.message+' Vanta sudah menyiapkan perintah yang lebih pendek.':e.message;
        // One durable update invalidates the old approval and revokes the token
        // before any read-only search. Never replay a PUT on a different offer.
        return await replaceOffer(j,reason,shorten?undefined:offer.id,undefined,{
          started:null,deadline:null,tokenHash:null,budgetDeadline:null,hostDeadline:false,
          monitorWorker:false,pendingFirstStart:false,
          ...(rejection?{lastRejection:rejection}:{}),
          ...(shorten?{shortCommand:true}:{}),
          ...(refresh?{rejectedAskIds:[...(j.rejectedAskIds || []),offer.id]}:{})
        });
      }
      if ([400,401,402,403,404,410,422,429].includes(e.providerStatus)) {
        save(j,{state:'failed',error:e.message,releasedAt:clock(),tokenHash:null,definitelyRejected:true,
          ...(rejection?{lastRejection:rejection}:{})});
      } else if (j.state==='renting') save(j,{state:'reconcile'});
    }
    return j;
  }
  function startup(j,code) {
    if(!j.started || j.verified || j.releasedAt || clock()>=j.deadline ||
      !['renting','reconcile','boot','setup'].includes(j.state))return;
    if(code==='fetch' && !j.lastWorker){
      save(j,{startup:code,fetchAt:j.fetchAt || clock(),runningSince:j.runningSince ?? clock()});
    }else if(bootFailures.has(code)){
      save(j,{startup:code,state:'releasing',error:startupText(code)+'. Vanta meminta pelepasan GPU.'});
    }else if(workerStages.has(code)){
      save(j,{state:'setup',startup:code,lastWorker:clock(),progressAt:clock()});
    }
    syncAlert(j);
  }
  function heartbeat(j,report){
    if(!j.started || j.releasedAt || j.verified || j.state==='releasing' || clock()>=j.deadline)return;
    const now=clock(),patch={heartbeatAt:now,lastWorker:now,...sampledMemory(j,report)};
    if(['boot','renting','reconcile'].includes(j.state))Object.assign(patch,{state:'setup',startup:'setup'});
    const usage=usageSample(report?.resources,j.offer?.gpuCount??1,now);
    if(usage)patch.resources=usage;
    if(report && (j.state==='setup' || patch.state==='setup')){
      const {bytes,cached,done,total}=report;
      if([bytes,cached,done,total].every(n=>Number.isSafeInteger(n) && n>=0) &&
         total>0 && total<=32 && done<=total && cached<=done && bytes<1e12){
        const prev=j.preparation;
        if(!prev || (total===prev.total && bytes>=prev.bytes && done>=prev.done && cached>=prev.cached)){
          // The model downloads and installer overlap. Either timer can arrive after the last byte.
          const next={...prev,bytes,cached,done,total};
          for(const key of ['installMs','modelMs']){
            const ms=report[key];
            if(!next[key] && Number.isSafeInteger(ms) && ms>0 && ms<=86400000 &&
               (key!=='modelMs' || done===total))next[key]=ms;
          }
          if(!next.runtimeKind && ['prepared','fallback','standard'].includes(report.runtimeKind))
            next.runtimeKind=report.runtimeKind;
          // Cumulative files completed by multipart download, not active connections.
          if(Number.isSafeInteger(report.parallel) && report.parallel>0 && report.parallel<=Math.min(2,done-cached))
            next.parallel=Math.max(next.parallel||0,report.parallel);
          // Rate is measured on model traffic only. Ignore short intervals and late reports.
          if(prev && prev.done<total && j.downloadAt && now-j.downloadAt>=5000 && bytes>=prev.bytes){
            next.mbps=Math.round((bytes-prev.bytes)*8/(now-j.downloadAt)/1000);
          }
          if(!prev || bytes>prev.bytes || next.mbps===0)patch.downloadAt=now;
          if(!prev || Object.keys(next).some(key=>next[key]!==prev[key])){
            patch.preparation=next;
            if(!prev || bytes>prev.bytes || done>prev.done || next.installMs!==prev.installMs || next.modelMs!==prev.modelMs)
              patch.progressAt=now;
          }
        }
      }
    }
    save(j,patch);
    syncAlert(j);
  }
  function event(j, stage, detail, report) {
    if (!phases.has(stage)) throw bad('Tahap worker tidak valid.');
    if (j.state === 'returning' || j.state === 'releasing' || j.verified) return;
    if (j.state==='unconfirmed' || clock()>=j.deadline) return;
    if(stage==='transfer' && report?.sampledMiB)Object.assign(j,sampledMemory(j,report));
    if (stage === 'failed') save(j,{state:'releasing',releaseReason:'worker',error:(detail || 'Worker melaporkan kegagalan.').slice(0,380)});
    else {
      if(stage==='transfer' && j.spec?.revision===singleRevision && Number.isSafeInteger(report?.outfitFrames)
          && report.outfitFrames>=0 && report.outfitFrames<=j.spec.frames)
        j.outfitFrames=report.outfitFrames;
      const step=report?.value, total=report?.max;
      const valid=['render','rife'].includes(stage) && Number.isSafeInteger(step) && Number.isSafeInteger(total) &&
        total>0 && total<=10000000 && step>=0 && step<=total;
      let progress=j.state===stage ? j.progress : null;
      if(valid) progress={value:step,max:total,at:clock()};
      else if(report?.reset) progress=null;
      if(stage==='render' && Number.isSafeInteger(report?.segment) && Number.isSafeInteger(report?.segments) &&
          report.segment>0 && report.segment<=report.segments && report.segments<=10000)
        progress={...progress,segment:report.segment,segments:report.segments,at:clock()};
      const advanced=stage!==j.state || progress?.segment!==j.progress?.segment ||
        progress?.value!==j.progress?.value || progress?.max!==j.progress?.max;
      // Time only the current sampler. Setup, decoding and RIFE have different speeds.
      if(stage==='render' && progress?.segment && (valid || report?.reset)){
        const prev=j.state===stage && j.progress?.segment===progress.segment?j.progress:null;
        if(prev && !report?.reset && !advanced)progress=prev;
        else {
          const same=prev && !report?.reset && (!prev.max || prev.max===total) && step>(prev.value ?? 0);
          progress.baseline=same && prev.baseline ? prev.baseline : {at:progress.at,value:progress.value ?? 0};
          const count=progress.value-progress.baseline.value;
          if(count>=2 && progress.at>progress.baseline.at)
            progress.stepMs=(progress.at-progress.baseline.at)/count;
        }
      }
      // Retain only validated counters if the worker disappears during a step.
      if(advanced && (stage!==j.state || stage==='render' || stage==='rife'))
        console.info('Vanta Akatz progress',JSON.stringify({job:j.id.slice(0,8),revision:j.spec?.revision,stage,
          segment:progress?.segment,segments:progress?.segments,value:progress?.value,max:progress?.max}));
      save(j,{state:stage,lastWorker:clock(),progress,...(stage==='setup' && j.state!=='setup'?{startup:'setup'}:{}),...(advanced?{progressAt:clock()}:{})});
      syncAlert(j);
    }
  }
  function cancel(j) {
    if (!j?.started || terminal.has(j.state) || j.verified) return;
    save(j,{state:'releasing',releaseReason:'owner',error:'Render dihentikan oleh pemilik.'});
  }
  // An inactive host alone cannot distinguish first boot from an owner's Stop.
  function canStart(j) {
    return akatzSpec(j.spec) && j.state==='boot' && j.startup==='inactive' && j.started && j.instance && !j.releasedAt &&
      !j.fetchAt && !j.lastWorker && !j.runningSince && !j.startRequestedAt && !j.verified &&
      j.deadline-clock()>30000 && clock()-j.startupAt>=20000 && fitsLimits(j.offer,hourlyLimit(j.maxHour,j.maxBudget,j.spec));
  }
  function firstStartPending(j,row) {
    // Only complete an outstanding request to run. A legacy lease, an unknown
    // desired state or any earlier run/stop still requires owner intervention.
    return j.pendingFirstStart===true && row?.intended_status==='running' &&
      row.id===j.instance && row.label===j.label && machineState(row)==='inactive' &&
      !['stopped','stopping','exited','error','offline'].includes(row.cur_state) &&
      row.machine_id!=null && String(row.machine_id)===String(j.offer.machineId) &&
      row.dph_total!=null && String(row.dph_total).trim()!=='' &&
      Number(row.dph_total)>=0 && Number(row.dph_total)<=j.offer.hour &&
      hasZeroRates(row);
  }
  async function startExisting(j,instance,automatic=false) {
    const current=()=>instance===j.instance && canStart(j);
    if(!current())throw bad('Status mesin berubah. Periksa progres terbaru.',409);
    const rows=await provider.listLabel(j.label);
    const row=rows.find(r=>r.id===instance && r.label===j.label);
    if(!current() || machineState(row)!=='inactive' || (automatic && !firstStartPending(j,row)) ||
        (row.machine_id!=null && String(row.machine_id)!==String(j.offer.machineId)) ||
        (row.dph_total!=null && !(Number(row.dph_total)>=0 && Number(row.dph_total)<=j.offer.hour)) ||
        ((j.spec.classMarket || j.spec.motionBytes) && !hasZeroRates(row)) || hasPaidTransfer(row) ||
        [row.inet_down_cost,row.inet_up_cost].some(x=>x!=null && !/^0+(\.0+)?$/.test(String(x).trim())))
      throw bad('Status atau tarif mesin berubah. Tidak ada perintah Start yang dikirim.',409);
    // Persist before the PUT. A lost reply or a concurrent click cannot start it again.
    const now=clock();
    save(j,{startRequestedAt:now,startup:'starting',lastProbe:now,pendingFirstStart:false});
    syncAlert(j);
    try { await provider.start(instance); }
    catch {
      if(j.state==='boot' && !j.fetchAt && !j.lastWorker)save(j,{startUnconfirmed:true});
    }
    syncAlert(j);
    return j;
  }
  function alertFor(j) {
    if(!j.started || j.releasedAt)return null;
    if(j.releaseIssueAt)return {kind:'release',at:j.releaseIssueAt,title:'Pelepasan GPU belum dikonfirmasi',
      message:'Biaya mungkin masih berjalan. Vanta terus mencoba melepas GPU. Periksa status mesin di Vast.ai.'};
    if(j.verified || j.state==='releasing' || j.state==='returning' || clock()>=j.deadline)return null;
    if(!j.autoExtend && j.instance && j.deadline-clock()<=DECISION_LEAD && !hasExtensionWindow(j))
      return {kind:'leaseLimit',at:j.deadline-DECISION_LEAD,title:'Batas sewa mesin hampir habis',
        message:'Mesin ini tidak tersedia untuk tambahan 10 menit. Vanta akan melepasnya saat batas sewa tercapai.'};
    if(!j.lastWorker){
      if(canStart(j))return {kind:'inactive',at:j.startupAt,title:'Mesin belum aktif',
        message:'Nyalakan mesin yang sama atau hentikan sewa. Batas waktu tetap berjalan. Biaya disk bisa tetap dikenakan.'};
      if(j.startRequestedAt && !j.fetchAt && (j.startUnconfirmed || clock()-j.startRequestedAt>=SILENT_WARNING))
        return {kind:'startup',at:j.startRequestedAt,title:'Menunggu konfirmasi Start',
          message:contactDetail(j)+' Jika program belum terhubung 5 menit setelah Start, Vanta akan melepas GPU.'};
      if(j.runningSince!=null && clock()-j.runningSince>=SILENT_WARNING)
        return {kind:'startup',at:j.runningSince,title:j.fetchAt?'Program belum selesai dimuat':'Program render belum terhubung',
          message:contactDetail(j)+' Vanta akan meminta pelepasan GPU saat batas koneksi 5 menit tercapai.'};
      if(j.unresolvedSince!=null && clock()-j.unresolvedSince>=SILENT_WARNING)
        return {kind:'startup',at:j.unresolvedSince,title:'Status mesin belum terkonfirmasi',
          message:contactDetail(j)+' Vanta akan meminta pelepasan GPU jika status tetap tidak jelas selama 5 menit.'};
      if(['image','disk','driver','throttled','blocked','network'].includes(j.startup))
        return {kind:'machine',at:j.startupAt,title:startupText(j.startup),message:'Periksa status mesin. Batas sewa tetap berlaku.'};
      if(clock()-j.started>=PROGRESS_WARNING)
        return {kind:'machine',at:j.started,title:'Mesin belum siap setelah 10 menit',message:startupText(j.startup)+'. Batas sewa tetap berlaku.'};
      return null;
    }
    if(!j.monitorWorker || !j.lastWorker)return null;
    if(clock()-j.lastWorker>=SILENT_WARNING)
      return {kind:'offline',at:j.lastWorker,title:'Koneksi program render terputus',
        message:j.state==='setup'?'Jika koneksi tidak pulih selama 5 menit sejak kontak terakhir, Vanta akan meminta pelepasan GPU.':
          'Sudah 2 menit tanpa kabar. Sewa masih berjalan. Periksa progres sebelum memutuskan berhenti.'};
    // A repeated sampler step is a sign of life, not new progress.
    const at=Math.max(j.progressAt || 0,j.progress?.unit==='bytes'?j.progress.at || 0:0,j.stateChangedAt || j.started);
    if(clock()-at>=PROGRESS_WARNING)
      return {kind:'progress',at,title:'Progres belum berubah selama 10 menit',
        message:'Program masih terhubung. Periksa tahap yang sedang berjalan dan biaya sewa.'};
    return null;
  }
  function syncAlert(j){
    const alert=alertFor(j);
    if((j.alertKind || null)!==(alert?.kind || null))save(j,{alertKind:alert?.kind || null});
    if(alert)onAlert(j,alert);
  }
  function releaseAllowanceMs(j){
    return j.maxBudget==null?0:(j.offer?.releaseSeconds??j.offer?.estimate?.safety?.releaseSeconds??0)*1000;
  }
  function hasExtensionWindow(j) {
    return j.offer?.availableUntil==null || j.deadline+EXTENSION+releaseAllowanceMs(j)<=j.offer.availableUntil;
  }
  function automaticLease(j){
    return j?.autoExtend===true && activeMarket(j) && j.offer?.classMarket===true &&
      j.maxBudget==null && j.maxHour==null && j.started && j.instance && !j.releasedAt &&
      !j.verified && !j.pendingProof && !j.error && timedPhases.has(j.state) &&
      (!j.upload || j.upload.offset<j.upload.total);
  }
  function renewalBlock(j,now){
    if(!hasExtensionWindow(j))return 'Mesin tidak tersedia untuk 10 menit tambahan.';
    if(j.state==='boot'){
      if(now>=contactDeadline(j))return 'Batas koneksi program render tercapai.';
      const active=['creating','scheduling','loading','starting','running','fetch'].includes(j.startup);
      return active && now-Math.max(j.lastProbe||0,j.fetchAt||0)<SILENT_WARNING &&
        now-(j.startupAt || j.started)<PROGRESS_WARNING ? null : 'Mesin belum menunjukkan aktivitas terbaru.';
    }
    if(!j.lastWorker || now-j.lastWorker>=SILENT_WARNING)return 'Koneksi ke mesin belum pulih.';
    // A heartbeat alone can outlive a stuck render. Accept long GPU kernels
    // with actual utilization, model bytes, or new progress in the current stage.
    const gpuActive=['render','rife','encode'].includes(j.state) &&
      j.resources?.gpus?.some(g=>g.use>0) && now-j.resources.at<SILENT_WARNING;
    const last=Math.max(j.progressAt||0,j.stateChangedAt||j.started,
      j.progress?.unit==='bytes'?j.progress.at||0:0);
    return gpuActive || now-last<PROGRESS_WARNING ? null : 'Tidak ada kemajuan yang terukur selama 10 menit.';
  }
  function leaseNotice(j){
    if(!automaticLease(j))return null;
    const now=clock(),left=j.deadline-now;
    if(left<=0 || left>EXTENSION)return null;
    // A short initial rental can already be inside the reminder window
    // before Vast has returned its first status. Wait for that status.
    if(j.state==='boot' && j.startup==='checking' && !j.lastProbe && !j.fetchAt)return null;
    const leadMinutes=left<=DECISION_LEAD?5:10;
    const renewed=j.extensions>0 && leadMinutes===10;
    const reason=renewed?null:renewalBlock(j,now);
    const kind=reason?'blocked':renewed?'renewed':'reminder';
    return {kind,deadline:j.deadline,leadMinutes,minutes:EXTENSION/60000,
      extraRental:roundUp(EXTENSION/3600000*j.offer.hour),...(reason?{reason}:{})};
  }
  function renewDue(j){
    // Synchronous with save() so the deadline timer, worker and reconciliation
    // cannot extend the same boundary twice. Never catch up a missed long outage.
    if(!j?.autoExtend)return false;
    const now=clock();
    if(now<j.deadline || now-j.deadline>=30000 || !automaticLease(j) || renewalBlock(j,now))return false;
    const deadline=j.deadline+EXTENSION;
    save(j,{deadline,extensions:(j.extensions||0)+1});
    onLease(j,leaseNotice(j));
    return true;
  }
  function decisionOffer(j) {
    if (j?.autoExtend || (j && !hasExtensionWindow(j))) return null;
    if (j?.upload && j.upload.offset===j.upload.total) return null;
    if (!j?.instance || j.releasedAt || j.verified || ![...timedPhases,'returning'].includes(j.state)) return null;
    const left=j.deadline-clock();
    if (left<=0 || left>DECISION_LEAD) return null;
    const additional=EXTENSION/3600000*j.offer.hour;
    const newDeadline=j.deadline+EXTENSION;
    return {deadline:j.deadline,newDeadline,minutes:EXTENSION/60000,extraRental:roundUp(additional),
      projectedTotal:roundUp((newDeadline-j.started+releaseAllowanceMs(j))/3600000*j.offer.hour+j.offer.transferEstimate)};
  }
  function decide(j, action, deadline) {
    if (!['extend','stop'].includes(action) || !Number.isSafeInteger(deadline)) throw bad('Pilihan perpanjangan tidak valid.');
    if (j.lastDecision?.deadline===deadline && j.lastDecision.action===action) return j;
    const offer=decisionOffer(j);
    if (!offer || offer.deadline!==deadline) throw bad('Status render berubah. Periksa status terbaru.',409);
    if (action==='stop') cancel(j);
    return save(j,{lastDecision:{deadline,action,at:clock()},
      ...(action==='extend'?{deadline:offer.newDeadline,budgetDeadline:false,extensions:(j.extensions || 0)+1,
        ...(j.maxBudget!=null?{maxBudget:Math.max(j.maxBudget,offer.projectedTotal)}:{})}:{})});
  }
  function publicJob(j) {
    const end = j.releasedAt || clock();
    const billedMs = j.started && !j.definitelyRejected && j.state!=='unconfirmed' ? Math.max(0,end-j.started) : 0;
    const phaseMs={...j.phaseMs};
    if (j.phaseStarted!=null && timedPhases.has(j.state))
      phaseMs[j.state]=(phaseMs[j.state] || 0)+Math.max(0,end-j.phaseStarted);
    const startup=j.startup?{code:j.startup,label:startupText(j.startup),at:j.startupAt,
      checkedAt:j.lastProbe,fetchAt:j.fetchAt,preparation:j.preparation,
      log:(j.startupLog || []).map(x=>({at:x.at,label:startupText(x.code)}))}:null;
    return {id:j.id,state:j.state,startup,alert:alertFor(j),
      ...(Number.isSafeInteger(j.outfitFrames ?? j.motionClip?.outfitFrames)?{outfitFrames:j.outfitFrames ?? j.motionClip.outfitFrames}:{}),
      ...(j.state==='failed' && j.releasedAt && currentMarket(j.spec) && pastGenericRefusal(j)
        ? {priorRentalRefusal:true} : {}),
      ...(j.autoExtend?{autoExtend:true,leaseNotice:leaseNotice(j)}:{}),
      resources:j.resources,sampledMiB:j.sampledMiB,forecast:activeMarket(j)?null:liveForecast(j,phaseMs,end),lastContact:j.lastWorker || null,releaseAttempts:j.releaseAttempts || 0,reportedAt:Math.max(j.state==='boot'?j.lastProbe || 0:0,j.startupAt || 0,j.stateChangedAt || 0,j.lastWorker || 0,j.phaseStarted || 0,j.started || 0),progress:j.progress,decision:decisionOffer(j),extensions:j.extensions || 0,quoteVersion:j.quoteVersion || 1,notice:j.notice,alternatives:j.alternatives,
      sourceId:j.sourceId ?? j.id,mediaExpires:j.mediaExpires ?? j.created+RETENTION,pricing:j.pricing,maxHour:j.maxHour ?? (j.spec.classMarket || j.maxBudget!=null?null:DEFAULT_MAX_HOUR),availability:j.availability,
      maxBudget:j.maxBudget,budgetDeadline:j.budgetDeadline,hostDeadline:j.hostDeadline,
      rentalWindowMs:j.started?j.deadline-j.started:rentalWindowMs(j.offer,j.maxMinutes,j.maxBudget,clock()),phaseMs,created:j.created,expires:j.expires,offer:j.offer,choices:j.choices,spec:j.spec,maxMinutes:j.maxMinutes,
      started:j.started,deadline:j.deadline,instance:j.instance,releasedAt:j.releasedAt,lastRenderProgress:j.lastRenderProgress,
      error:j.error,billedMs,estimatedRental:billedMs/3600000*j.offer.hour,charges:j.charges,chargesAt:j.chargesAt,
      chargeStatus:j.chargeStatus,chargeCheckedAt:j.lastChargeQuery,deliveredMs:deliveryElapsed(j),
      output:j.verified?{...j.verified,url:'/api/vast/jobs/'+j.id+'/video',expires:Date.parse(j.finishedAt)+RETENTION}:null};
  }
  function enforceDeadlines(j) {
    renewDue(j);
    const now=clock();
    if(now>=j.deadline && !j.verified && j.state!=='releasing'){
      const limit=j.hostDeadline?'Batas ketersediaan mesin':j.budgetDeadline?'Batas waktu berdasarkan anggaran sewa':'Batas waktu sewa';
      const pending=j.state==='transfer' && (!j.upload || j.upload.offset<j.upload.total);
      save(j,{state:'releasing',leaseExpired:true,error:limit+' tercapai'+(pending?' sebelum MP4 terkirim lengkap.':'.')});
    }
    if(!reconnecting(j) && j.monitorWorker && j.state==='setup' && j.lastWorker && now-j.lastWorker>=FIRST_CONTACT_LIMIT)
      save(j,{state:'releasing',error:'Program terputus selama 5 menit saat persiapan. Vanta meminta pelepasan GPU.'});
    if(now>=contactDeadline(j) && now>=releaseCheckAt(j)){
      const since=j.startRequestedAt && !j.fetchAt?' setelah Start':'';
      const limit=j.unresolvedSince!=null?'pemeriksaan status mesin':'koneksi';
      save(j,{state:'releasing',error:contactDetail(j)+' Batas '+limit+' 5 menit'+since+' tercapai. Vanta meminta pelepasan GPU.'});
    }
  }
  async function reconcile(j) {
    if (j.state === 'unconfirmed' && clock() - (j.orphanCheck || 0) < 300000) return;
    if (!j.started || terminal.has(j.state) || busy.has(j.id) || polling.has(j.id)) return;
    polling.add(j.id);
    try {
      // Resume across a restart after S3 accepted the verified file but before the local receipt was committed.
      if (!j.upload && j.pendingProof && !j.verified && clock()<j.deadline && await resultExists(j))
        save(j,{verified:j.pendingProof,pendingProof:null,state:'releasing',error:null});
      enforceDeadlines(j);
      if (!j.instance) {
        const matches = await provider.listLabel(j.label);
        if (!matches.length) {
          if (!j.missingSince) save(j,{missingSince:clock()});
          if(j.state==='releasing' && !j.releaseIssueAt)save(j,{releaseIssueAt:clock()});
          // The account has repeatedly confirmed no matching lease since the uncertain create.
          if (clock() - j.missingSince > 10*60000 && clock() >= j.deadline)
            save(j,{state:'unconfirmed',error:'Vast.ai belum menemukan sewa ini. Vanta tetap memeriksa nomor pemesanan.',orphanCheck:clock()});
          return;
        }
        save(j,{instance:matches[0].id,pendingFirstStart:false,...(machineState(matches[0])==='running' && j.runningSince==null && !j.lastWorker?{runningSince:clock()}:{}),
          ...(['renting','reconcile'].includes(j.state)?{state:'boot'}:{})});
        enforceDeadlines(j);
      }
      if(j.state!=='releasing' && j.state!=='unconfirmed' && !j.verified &&
          (j.state==='boot' ? !j.lastProbe || clock()-j.lastProbe>=20000 : clock()-(j.lastProbe || j.started)>=60000)){
        const lastWorker=j.lastWorker,fetchAt=j.fetchAt;
        let instance,probeError;
        try{
          if(j.state==='boot' && provider.probeInstance){
            instance=await provider.probeInstance(j.instance,j.label);
            if(instance!==null && (instance?.id!==j.instance || instance.label!==j.label)){
              instance=undefined;
              probeError='unavailable';
            }
          }else{
            const rows=await provider.listLabel(j.label);
            instance=rows.find(row=>row.id===j.instance);
          }
        }catch(e){probeError=[401,403].includes(e?.providerStatus)?'blocked':'unavailable';}
        const now=clock(),code=probeError || machineState(instance);
        const patch={lastProbe:now};
        // A live callback takes precedence over a stale marketplace snapshot.
        if(j.state==='boot' && !j.lastWorker && !j.fetchAt){
          if(['running','stopped','stopping','exited','offline','error'].includes(code) ||
             ['running','stopped','stopping','exited','offline','error'].includes(instance?.cur_state) ||
             ['stopped','stopping','destroyed'].includes(instance?.intended_status))
            patch.pendingFirstStart=false;
          // An unknown state must neither start the running clock nor leave
          // a silent paid lease open until the full rental limit. A late
          // snapshot cannot reset an already-expired clock.
          if(unresolvedStates.has(code)){
            patch.startup=code;
            if(j.runningSince==null && !j.startRequestedAt)
              patch.unresolvedSince=j.unresolvedSince ?? now;
          }else if(now<releaseCheckAt(j)){
            patch.startup=code==='inactive' && j.startRequestedAt?'starting':code;
            if(j.unresolvedSince!=null)patch.unresolvedSince=null;
            if(code==='running')patch.runningSince=j.runningSince ?? now;
            else if(['creating','scheduling','loading','starting'].includes(code))patch.runningSince=null;
          }
        }
        // Only an explicit paid rate on the confirmed lease warrants an
        // immediate release. A partial status response is not a price change.
        if((j.spec.classMarket || j.spec.motionBytes) && instance?.label===j.label && hasPaidTransfer(instance) && !j.verified && j.state!=='releasing'){
          patch.state='releasing';
          patch.error='Vast.ai melaporkan transfer berbayar. Vanta meminta pelepasan GPU.';
        }
        save(j,patch);
        // The probe can straddle the cutoff, a cancellation or a worker callback.
        // Re-read the job before any command, never act on its pre-probe state.
        enforceDeadlines(j);
        if(!reconnecting(j) && canStart(j) && firstStartPending(j,instance)){
          try { await startExisting(j,j.instance,true); }
          catch { /* Cannot reconfirm the selected host. Keep manual Start available. */
            save(j,{pendingFirstStart:false});
          }
          enforceDeadlines(j);
        }
        if(!reconnecting(j) && !j.verified && j.state!=='releasing' && !probeError && lastWorker===j.lastWorker && fetchAt===j.fetchAt &&
            (['disk','image','driver'].includes(code) && j.state==='boot' && !j.fetchAt ||
            now-(j.lastWorker || j.fetchAt || j.started)>60000 && (!instance ||
            ['exited','offline','stopped','error'].includes(code))))
          save(j,{state:'releasing',error:startupText(code)+'. Vanta meminta pelepasan GPU.'});
      }
      if (j.state==='releasing' || j.state==='unconfirmed' || j.verified) {
        if(watch)console.info('Vanta lease release requested',JSON.stringify({job:j.id.slice(0,8),
          reason:j.verified?'delivered':j.leaseExpired?'limit':j.releaseReason || 'safety',
          restored:resumed.has(j),attempt:(j.releaseAttempts||0)+1}));
        await provider.destroy(j.instance);
        save(j,{state:j.verified?'done':'failed',releasedAt:clock(),tokenHash:null,releaseIssueAt:null,alertKind:null});
      }
    } catch(error) {
      if(j.state==='releasing' || j.state==='unconfirmed' || j.verified){
        save(j,{releaseIssueAt:j.releaseIssueAt || clock(),releaseAttempts:(j.releaseAttempts || 0)+1});
        // Do not spend another 20 s of lease time waiting for the regular
        // poll on a brief transport failure. Only retry closing this instance.
        const {instance,releaseAttempts}=j;
        if(watch && instance && j.state==='releasing' && releaseAttempts<=2 &&
            (!error.providerStatus || error.providerStatus>=500)){
          setTimeout(()=>{
            if(j.instance===instance && !j.releasedAt && j.state==='releasing' && j.releaseAttempts===releaseAttempts)
              void reconcile(j).catch(()=>{});
          },releaseAttempts===1?1000:3000).unref();
        }
      }
      throw error;
    } finally {
      polling.delete(j.id);
      syncAlert(j);
    }
  }
  // Reading a bill must never start a worker, reclaim a lease, or change the render outcome.
  async function refreshCharges(j,manual=false) {
    if (!j.started || !j.instance || !j.releasedAt || !provider.charges) return j;
    if (billing.has(j.id)) return billing.get(j.id);
    const now=clock(),age=now-j.releasedAt;
    // The first nonzero report can still be partial. Recheck it during
    // settlement without making additional requests for older rentals.
    const interval=manual ? 5000 : j.chargeStatus==='denied' || age>=3600000 ?
      3600000 : j.charges==null && age<600000 ? 60000 : 300000;
    if (j.lastChargeQuery && now-j.lastChargeQuery<interval) return j;
    const read=async()=>{
      let amount,status;
      try {
        amount=await provider.charges(j.instance,j.started);
        status=amount==null?'pending':'reported';
      } catch(error) {
        status=[401,403].includes(error?.providerStatus)?'denied':'unavailable';
        console.warn('Vanta Akatz billing',JSON.stringify({job:j.id.slice(0,8),revision:j.spec?.revision,status,http:error?.providerStatus ?? error?.status,reason:error?.providerIssue}));
      }
      if(jobs.get(j.id)!==j) return j; // History retention can expire during the query.
      const checked=clock();
      return save(j,{lastChargeQuery:checked,chargeStatus:status,
        ...(amount!=null?{charges:amount,chargesAt:checked}:{})});
    };
    billing.set(j.id,read());
    try { return await billing.get(j.id); }
    finally { billing.delete(j.id); }
  }
  async function tick() {
    const now=clock();
    await Promise.all([...jobs.values()].map(async j=>{
      if (j.state==='quoted' && now>=j.expires && !busy.has(j.id)) save(j,{state:'expired'});
      if ((terminal.has(j.state) || j.state==='source') && now-(j.releasedAt || j.created)>RETENTION && !busy.has(j.id)) {
        fs.rmSync(path.join(dir,j.id),{recursive:true,force:true});jobs.delete(j.id);return;
      }
      try { await reconcile(j); } catch { /* Retry against the same lease. */ }
      if (!j.upload && j.releasedAt && j.pendingProof && !j.verified) {
        try {
          const proof=j.pendingProof;
          if (await resultExists(j) && j.pendingProof===proof)
            save(j,{verified:proof,pendingProof:null,state:'done',error:null});
        } catch { /* Storage recovery does not extend the lease. */ }
      }
      if (!polling.has(j.id)) await refreshCharges(j);
    }));
  }
  return {createQuote,createSource,source,marketOptions,get,graph,authorize,authorizeReceipt,generate,event,heartbeat,startup,cancel,startExisting,decide,decisionOffer,leaseNotice,renewDue,save,publicJob,reconcile,tick,refreshCharges,
    performanceHistory:performance.list,
    list:()=>[...jobs.values()].sort((a,b)=>b.created-a.created)};
}
