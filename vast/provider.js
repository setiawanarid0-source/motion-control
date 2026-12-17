import {setTimeout as delay} from 'node:timers/promises';
import {inventoryPages} from './inventory.js';
import {fitsGpu,fitsGpuQuote,gpuBands,gpuChoices,gpuReleaseSeconds,vramClass} from './gpu-market.js';
import {valueOrder,matchReport} from './motion-choice.js';
import {createHash} from 'node:crypto';
import {deflateSync} from 'node:zlib';
import {photoRequirements,fitsPhotoHardware} from './photo-grid.js';
import {bootstrap,machineState} from './startup.js';
import {estimateOffer, MEMORY_PROFILE} from './estimate.js';
export {estimateOffer, MEMORY_PROFILE};
const BASE = 'https://console.vast.ai/api/';
export const DISK_GB = 100;
export const DEFAULT_MAX_HOUR = 0.40;
export const DEFAULT_MINUTES = 60;
export function validLeaseMinutes(minutes, now=Date.now()) {
  return Number.isSafeInteger(minutes) && minutes>0 && Number.isFinite(new Date(now+minutes*60000).getTime());
}
export const PRICING_POLICY = 'hourly-free-transfer';
// The VRAM-class search uses the owner's selected offer as the price authorization.
// The legacy hourly default applies only to other workflows. Infinity never
// enters a saved quote or a Vast request body.
export function hourlyLimit(maxHour,maxBudget,spec) {
  return maxHour ?? (spec?.classMarket===true || maxBudget>0 ? Infinity : DEFAULT_MAX_HOUR);
}
export function rentalWindowMs(offer,maxMinutes,maxBudget,now=Date.now()) {
  const requested=maxMinutes*60000;
  if(maxBudget==null)return requested;
  if(offer.classMarket===true){
    const funded=Math.floor(maxBudget*3600000/offer.hour)-gpuReleaseSeconds*1000;
    return Math.max(0,Math.min(requested,funded));
  }
  // Request release early enough for the provider to close the lease.
  const closeMs=(offer.estimate?.safety?.releaseSeconds??0)*1000;
  const hostMs=offer.estimate?.safety && offer.availableUntil!=null?offer.availableUntil-now-closeMs:Infinity;
  return Math.max(0,Math.min(requested,Math.floor(maxBudget*3600000/offer.hour)-closeMs,hostMs));
}
// For a total budget, delivery must precede the cutoff. Preserve the
// inclusive time comparison on older hourly-only photo quotes.
function beforeCutoff(offer,maxMinutes,maxBudget) {
  const seconds=offer.estimatedSeconds;
  return maxBudget==null?seconds<=maxMinutes*60:seconds>0 && seconds<maxMinutes*60;
}
export function fitsBudget(offer,maxMinutes,maxBudget,now=Date.now()) {
  if(offer.classMarket===true){
    // No predicted completion time. Check that the host can cover the actual
    // authorized window and that there is money left after the release margin.
    if(!validLeaseMinutes(maxMinutes,now) || !(offer.hour>0 && Number.isFinite(offer.hour)) ||
       (maxBudget!=null && !(maxBudget>0 && Number.isFinite(maxBudget))))return false;
    const ms=rentalWindowMs(offer,maxMinutes,maxBudget,now);
    return ms>0 && (offer.availableUntil==null || offer.availableUntil>=now+ms);
  }
  if(offer.estimate?.memory?.failed)return false;
  if(maxBudget==null)return !offer.estimate?.photoGrid || beforeCutoff(offer,maxMinutes,maxBudget);
  // Reserve the time needed to close the instance. The uncertainty in the
  // render forecast is shown separately and never changes the deadline.
  return maxBudget>0 && Number.isFinite(maxBudget) && offer.estimatedCost<=maxBudget &&
    beforeCutoff(offer,maxMinutes,maxBudget) && completionCost(offer)<=maxBudget &&
    offer.estimatedSeconds*1000<=rentalWindowMs(offer,maxMinutes,maxBudget,now);
}
const completionCost=o=>o.estimate?.safety?.totalCost??o.estimatedCost;
export function limitedMargin(o,minutes,budget,now=Date.now()){
  const s=o.estimate?.safety;
  return !!s && budget!=null && (s.guardedCost>budget || s.guardedSeconds>=minutes*60 ||
    s.guardedSeconds*1000>rentalWindowMs(o,minutes,budget,now));
}
const nominal16 = 15800, nominal24 = 23500; // Listings report usable MiB, e.g. a 4090 often reports 24564.

function freeTransfer(offer) {
  return offer?.ingress === 0 && offer.egress === 0 && offer.transferEstimate === 0;
}

export function fitsLimits(offer, maxHour) {
  return freeTransfer(offer) && [1,2].includes(offer.gpuCount ?? 1) && offer.cpuArch === 'amd64' &&
    (!offer.classMarket || fitsGpu(offer)) &&
    Number.isFinite(offer.hour) && offer.hour > 0 && offer.hour <= maxHour;
}

function compareOffers(a,b) {
  return (b.dlperf || 0) - (a.dlperf || 0) || (b.memoryBandwidth || 0) - (a.memoryBandwidth || 0) ||
    a.hour - b.hour || b.down - a.down || a.id - b.id;
}

// Keep price and ETA in their original units. Historical errors only
// break ties, so an incomplete bill never turns into a promised discount.
function stability(o){
  const p=o.estimate.performance;
  return (p.successes+1)/(p.successes+p.failures+2);
}
function byCompletionCost(a,b) {
  const x=a.estimate.performance,y=b.estimate.performance;
  const error=p=>Math.max(0,p.costDeltaPct||0)+Math.max(0,p.timeDeltaPct||0);
  return a.estimatedCost-b.estimatedCost || a.estimatedSeconds-b.estimatedSeconds ||
    stability(b)-stability(a) || error(x)-error(y) ||
    (b.reliability||0)-(a.reliability||0) || a.setupMinutes-b.setupMinutes ||
    (b.diskBW||0)-(a.diskBW||0) || (b.cores||0)-(a.cores||0) ||
    (b.ram||0)-(a.ram||0) || compareOffers(a,b);
}

// The lease is a priority, not permission to extend it. Keep over-time
// options visible, and warn if no offer can finish in the chosen window.
function recommend(pool,maxMinutes) {
  const now=Date.now();
  const available=pool.filter(o=>!o.availableUntil || o.availableUntil>=now+o.estimatedSeconds*1000);
  const timely=available.filter(o=>o.estimatedSeconds<=maxMinutes*60);
  const suitable=timely.length?timely:available.length?available:pool;
  const healthy=suitable.filter(o=>!o.estimate.hostFailures);
  const candidates=healthy.length?healthy:suitable;
  // Anchor all comparisons to the same cheapest eligible completion.
  // 4% less time offsets 1% more cost. Exact ties favor the faster GPU.
  const base=candidates[0];
  const units=o=>Math.round(o.estimatedCost*10000);
  const cost=units(base), seconds=base.estimatedSeconds;
  let choice=base, bestGain=0;
  for(const o of candidates){
    if(o.estimatedSeconds>=seconds)continue;
    const gain=(seconds-o.estimatedSeconds)*cost-4*(units(o)-cost)*seconds;
    if(gain>bestGain || (gain===bestGain && o.estimatedSeconds<choice.estimatedSeconds)){
      choice=o;
      bestGain=gain;
    }
  }
  choice.recommendation=suitable[0]!==base?'risk':choice===pool[0]?'cost':
    choice===base && timely.length?'lease':'speed';
  choice.fitsLease=timely.length>0;
  return choice;
}

// A previously seen offer is still eligible. Keep both ends of the
// time/cost frontier even if the five cheapest offers are all slow.
const byDelivery=(a,b)=>a.estimatedSeconds-b.estimatedSeconds || completionCost(a)-completionCost(b) ||
  a.estimate.hostFailures-b.estimate.hostFailures || a.estimate.safety.guardedSeconds-b.estimate.safety.guardedSeconds ||
  (b.availableUntil??Infinity)-(a.availableUntil??Infinity) ||
  byCompletionCost(a,b);
function motionChoices(pool,seen,checked,spec){
  const fastest=pool[0];
  const cheapest=pool.reduce((a,b)=>completionCost(b)<completionCost(a)?b:a);
  // The old revision selected by speed alone.
  const ordering=spec.native1080?valueOrder(spec):null;
  const selected=ordering?pool.reduce((a,b)=>ordering.compare(a,b)<=0?a:b):fastest;
  // Speed wins within the submitted hard limits for legacy quotes. Preserve a one-click
  // alternative at the duration target even on a crowded price frontier.
  const blocks=Math.max(1,Math.ceil(Math.round((spec.duration??spec.frames/24)*10)/50));
  const target=(15+5*blocks)/100;
  const withinTarget=pool.find(o=>completionCost(o)<=target);
  const picks=new Set([selected,fastest,cheapest]);
  if(withinTarget)picks.add(withinTarget);
  let best=completionCost(fastest);
  for(const o of pool){
    if(picks.size>=5)break;
    if(completionCost(o)<best){picks.add(o);best=completionCost(o);}
  }
  // Retain backups on different machines if there are few trade-offs.
  for(const o of pool){
    if(picks.size>=5)break;
    picks.add(o);
  }
  selected.recommendation=selected===fastest?(fastest===cheapest?'cost':'speed'):selected===cheapest?'saving':'balance';
  selected.fitsLease=true;
  selected.comparison={checked,eligible:pool.length,...(ordering?{
    secondsPerCent:ordering.secondsPerCent,savedSeconds:cheapest.estimatedSeconds-selected.estimatedSeconds,
    extraCost:Math.round((completionCost(selected)-completionCost(cheapest))*10000)/10000,
    savedCost:Math.round((completionCost(fastest)-completionCost(selected))*10000)/10000,
    extraSeconds:selected.estimatedSeconds-fastest.estimatedSeconds}: {})};
  const choices=[selected,...pool.filter(o=>o!==selected && picks.has(o))];
  return {offer:selected,choices,repeated:choices.every(o=>seen.has(o.machineId+':'+(o.gpuCount??1)))};
}

// Compare successive free searches without exposing host identifiers or
// treating a new ask ID, ordering, or a duplicate API page as new inventory.
function marketSnapshot(rows,native=false) {
  const digest=values=>createHash('sha256').update(JSON.stringify([...new Set(values)].sort())).digest('hex').slice(0,20);
  const host=o=>[o.machineId,o.gpuCount??1,o.name,o.vram].join(':');
  return {hosts:digest(rows.map(host)),prices:digest(rows.map(o=>[host(o),o.hour].join(':'))),
    speeds:digest(rows.map(o=>[host(o),o.memoryBandwidth,o.down,o.up,o.diskBW,...(native?[Math.round((o.availableUntil??0)/60000),o.ram]:[])].join(':')))};
}
function compareOutsideLimits(priced){
  const fastest=priced.slice().sort(byDelivery)[0];
  return [...new Set([fastest,priced[0]])].map(o=>({
    labels:[o===priced[0]?'Paling hemat':'',o===fastest?'Tercepat':''].filter(Boolean),
    name:o.name,gpuCount:o.gpuCount,seconds:o.estimatedSeconds,total:completionCost(o)
  }));
}

// Keep each host / card-count combination once, even if Vast changes its listing ID.
function shortlist(rows, recent, spec, history, maxMinutes, maxBudget) {
  const keys=new Set(), seen=new Set(recent);
  const priced=rows.map(o=>estimateOffer(o,spec,history)).sort((a,b)=>completionCost(a)-completionCost(b) || byCompletionCost(a,b));
  const motion=spec.motionBytes && maxBudget!=null;
  const review=spec.native1080 && motion?matchReport(priced,maxMinutes,maxBudget):null;
  const unique=(motion?priced.slice().sort(byDelivery):priced).filter(o=>{
    if(!fitsBudget(o,maxMinutes,maxBudget))return false;
    const key=o.machineId+':'+(o.gpuCount ?? 1);
    if(keys.has(key))return false;
    keys.add(key);
    return true;
  });
  if(!unique.length){
    if(review)return {alternatives:[],availability:{checked:priced.length,...review}};
    const comparisons=spec.motionBytes && maxBudget!=null && priced.length>1?compareOutsideLimits(priced):undefined;
    const close=priced.find(o=>o.estimate.safety && o.estimatedCost<=maxBudget && beforeCutoff(o,maxMinutes,maxBudget));
    if(close){
      const g=close.estimate.safety;
      return {alternatives:[],availability:{checked:priced.length,comparisons,near:{total:close.estimatedCost,
        seconds:close.estimatedSeconds,releaseSeconds:g.releaseSeconds,totalCost:g.totalCost,
        guardedSeconds:g.guardedSeconds,guardedCost:g.guardedCost}}};
    }
    const timely=priced.find(o=>beforeCutoff(o,maxMinutes,maxBudget));
    const fastest=priced.filter(o=>maxBudget==null||completionCost(o)<=maxBudget).sort((a,b)=>a.estimatedSeconds-b.estimatedSeconds)[0];
    // If even the least expensive completion exceeds both limits, report
    // one concrete pair of estimates. Never raise the limits or rent it.
    const example=spec.photoGrid && priced.length && !timely && !fastest
      ? {total:completionCost(priced[0]),seconds:priced[0].estimatedSeconds}:null;
    return {alternatives:[],availability:{checked:priced.length,comparisons,...(example?{example}:{}),lowestTotal:timely && completionCost(timely),
      lowestSeconds:timely?.estimatedSeconds,shortestSeconds:fastest?.estimatedSeconds,shortestTotal:fastest && completionCost(fastest)}};
  }
  if(motion)return motionChoices(unique,seen,priced.length,spec);
  const fresh=unique.filter(o=>!seen.has(o.machineId+':'+(o.gpuCount ?? 1)));
  const pool=fresh.length?fresh:unique;
  // Reserve space for a useful comparison even if the fastest option or
  // lowest hourly rate is outside the five lowest totals. Preserve price order.
  const fastest=pool.reduce((a,b)=>b.estimatedSeconds<a.estimatedSeconds?b:a);
  const lowestRate=pool.reduce((a,b)=>b.hour<a.hour?b:a);
  const other=pool.find(o=>o.gpuCount!==pool[0].gpuCount);
  // Surface the cheapest way to finish in the initial lease, without
  // rejecting a longer ETA or changing the user's chosen duration.
  const withinLease=pool.find(o=>o.estimatedSeconds<=maxMinutes*60);
  const recommended=recommend(pool,maxMinutes);
  const picks=new Set([recommended,pool[0],fastest,lowestRate]);
  if(withinLease)picks.add(withinLease);
  if(other && picks.size<5)picks.add(other);
  for(const o of pool){
    if(picks.size>=5)break;
    picks.add(o);
  }
  const best=[recommended,...pool.filter(o=>o!==recommended && picks.has(o))];
  return {offer:best[0],choices:best,repeated:!fresh.length};
}

// Only rank after price, hardware, transfer and repeat-search checks.
export async function findGpuOptions(provider, spec, maxHour, maxMinutes, excludedId, recent=[], checkedRows, maxBudget) {
  maxHour=hourlyLimit(maxHour,maxBudget,spec);
  const excluded=excludedId instanceof Set ? excludedId : new Set([excludedId]);
  let scan;
  const eligible = (rows,cap) => {
    scan=rows.audit;
    return rows.filter(o=>!excluded.has(o.id) && fitsLimits(o,cap) && fitsPhotoHardware(o,spec)).sort(compareOffers);
  };
  const search = async cap => eligible(await provider.search(spec,cap,undefined,maxMinutes,maxBudget),cap);
  const selected=checkedRows ? eligible(checkedRows,maxHour) : await search(maxHour);
  if(spec.classMarket===true){
    const available=selected.filter(o=>fitsBudget(o,maxMinutes,maxBudget));
    if(available.length)return gpuChoices(available,scan);
    return {availability:{checked:selected.length,scan,incomplete:!!scan?.incomplete,
      market:marketSnapshot(selected,true)},alternatives:[]};
  }
  if(selected.length){
    const result=shortlist(selected,recent,spec,provider.jobHistory?.(),maxMinutes,maxBudget);
    if(result.availability && maxBudget!=null)result.availability.market=marketSnapshot(selected,spec.native1080);
    if(scan){
      if(result.availability)Object.assign(result.availability,{scan,incomplete:scan.incomplete});
      else if(result.offer?.comparison)result.offer.comparison.scan=scan;
    }
    return result;
  }
  if(maxBudget!=null){
    if(scan)return {availability:{checked:0,scan,incomplete:scan.incomplete,market:marketSnapshot([])},alternatives:[]};
    const transfer=await provider.transferSummary?.(spec,maxHour,excludedId,maxMinutes).catch(()=>null);
    return {availability:{checked:0,transfer,market:marketSnapshot([])},alternatives:[]};
  }

  const [wider,comparison]=await Promise.allSettled([
    search(Infinity),
    provider.transferSummary?.(spec,maxHour,excludedId,maxMinutes)
  ]);
  const candidates=wider.status==='fulfilled'?wider.value:[];
  const available=candidates.filter(o=>o.hour<=maxHour);
  if(available.length)return shortlist(available,recent,spec,provider.jobHistory?.(),maxMinutes);

  const availability={
    transfer:comparison.status==='fulfilled'?comparison.value:null,
    incomplete:wider.status==='rejected' || comparison.status==='rejected'
  };
  const cheapest=candidates.sort((a,b)=>a.hour-b.hour || compareOffers(a,b))[0];
  console.info('Vanta Akatz GPU no match', JSON.stringify({revision:spec.revision,maxHour,...availability,lowestHour:cheapest?.hour}));
  if(!cheapest)return {availability,alternatives:[]};
  const alternative=estimateOffer(cheapest,spec,provider.jobHistory?.());
  if(spec.photoGrid && alternative.estimatedSeconds>maxMinutes*60)return {availability,alternatives:[]};
  return {availability,alternatives:[{
    name:alternative.name, gpuCount:alternative.gpuCount, hour:alternative.hour, minutes:alternative.minutes, estimatedCost:alternative.estimatedCost,
    ingress:alternative.ingress, egress:alternative.egress, maxHour:Math.ceil(alternative.hour*10000)/10000, maxMinutes
  }]};
}
const IMAGE = 'pytorch/pytorch:2.9.1-cuda13.0-cudnn9-runtime';
const nonnegative = x => x != null && Number.isFinite(Number(x)) && Number(x) >= 0;

export function needs(spec) {
  if(spec.classMarket===true || spec.photoGrid)return photoRequirements(spec);
  // Native frames are spooled to disk. Interpolated frames go straight to FFmpeg.
  const frameBytes=(spec.nativeWidth??spec.width)*(spec.nativeHeight??spec.height)*12;
  // The official Relay sampling node requests a 17 GiB activation workspace.
  return {vramMB:spec.samBytes?nominal24:nominal16,
    diskGB:Math.max(DISK_GB, 70+Math.ceil((frameBytes*spec.frames+(spec.samBytes??spec.photoEncoderBytes??0))/1e9))};
}

// A missing rate cannot be quoted as free.
const isZero = value => value === 0 || (typeof value === 'string' && /^0+(?:\.0+)?$/.test(value.trim()));
const transferFields=['inet_down_cost','inet_up_cost','internet_down_cost_per_tb','internet_up_cost_per_tb'];
export function hasZeroRates(row) {
  // Both primary rates are mandatory. Never ignore a conflicting secondary quote.
  return isZero(row?.inet_down_cost) && isZero(row?.inet_up_cost) &&
    transferFields.every(k=>!Object.hasOwn(row,k) || isZero(row[k]));
}
export function hasPaidTransfer(row){
  return transferFields.some(k=>Number(row?.[k])>0);
}
const rateValue=x=>typeof x==='number' || (typeof x==='string' && /^\d*\.?\d+$/.test(x.trim())) ? Number(x) : NaN;
function rentalRate(row){
  // Both supported totals already include all GPUs and allocated_storage.
  // Never multiply by GPU count or add disk a second time.
  const q=row.search;
  const total=rateValue(q && Object.hasOwn(q,'totalHour')?q.totalHour:row.dph_total);
  if(!(total>0 && Number.isFinite(total)))return NaN;
  if(!q)return total;
  const disk=Object.hasOwn(q,'diskHour')?rateValue(q.diskHour):0;
  const gpu=Object.hasOwn(q,'gpuCostPerHour')?rateValue(q.gpuCostPerHour):0;
  if(!(disk>=0 && gpu>=0 && gpu+disk<=total+1e-8))return NaN;
  return total;
}

// Vast reports remaining availability in seconds. This is independent of the render ETA.
// Some responses omit both fields. In that case the marketplace duration filter still applies.
function availableUntil(row, now) {
  const relative=row.duration==null?Infinity:now+Math.floor(Number(row.duration)*1000);
  const absolute=row.end_date==null?Infinity:Math.floor(Number(row.end_date)*1000);
  return Math.min(relative,absolute);
}

export function offerInfo(o, spec, minutes=DEFAULT_MINUTES, now=Date.now()) {
  if (!o || typeof o!=='object')return null;
  const market=spec.classMarket===true;
  const until=availableUntil(o,now);
  if (!hasZeroRates(o) || !(until>=now+minutes*60000)) return null;
  // totalHour already covers every card and the requested disk for this offer.
  const gpuCount=Number(o.num_gpus);
  const n = needs(spec), hour = rentalRate(o);
  const coreCount=o.cpu_cores_effective ?? o.cpu_cores;
  if(market && (rateValue(o.num_gpus)!==1 || o.is_vm_deverified===true ||
      !(o.verified===true || o.verification==='verified') ||
      [o.reliability,o.reliability2].some(v=>v!=null && !(rateValue(v)>=n.reliability && rateValue(v)<=1))))return null;
  if((market || spec.motionBytes) && (o.rented===true || o.rentable===false || o.verified===false || o.is_bid===true ||
      (o.verification!=null && o.verification!=='verified') ||
      (!market && (o.reliability2??o.reliability)!=null && !(Number(o.reliability2??o.reliability)>=.97)) ||
      !(Number(o.inet_down)>0) ||
      (!market && !(Number(coreCount)>0)) || !String(o.gpu_name??'').trim()))return null;
  if (!['amd64','x86_64'].includes(String(o.cpu_arch).toLowerCase()) || /\bGB10\b/i.test(o.gpu_name) ||
      !Number.isSafeInteger(o.id) || !o.machine_id || ![1,2].includes(gpuCount) ||
      Number(o.gpu_ram) < n.vramMB || Number(o.disk_space) < n.diskGB ||
      (!market && n.ramGiB && !(Number.isFinite(Number(o.cpu_ram)) && Number(o.cpu_ram)>=n.ramGiB*1024)) ||
      (!market && !nonnegative(coreCount)) ||
      ![o.gpu_ram,o.disk_space,o.inet_down].every(nonnegative) ||
      !(hour > 0) || !Number.isFinite(hour)) return null;
  // For VRAM classes, RAM and CPU counts are optional hardware details.
  const memory=market?rateValue(o.cpu_ram):Number(o.cpu_ram), cores=Number(coreCount);
  const offer = {
    ...(market?{classMarket:true,vramClass:vramClass(Number(o.gpu_ram),o.gpu_name),verified:true,
      gpuArch:String(o.gpu_arch).toLowerCase(),cuda:Number(o.cuda_max_good),computeCap:Number(o.compute_cap),
      releaseSeconds:gpuReleaseSeconds}:{}),
    ...(Number.isFinite(until)?{availableUntil:until}:{}),
    id:o.id, gpuCount, memoryProfile:MEMORY_PROFILE, compact16:Number(o.gpu_ram)<nominal24, cpuArch:'amd64',
    machineId:o.machine_id, name:o.gpu_name, vram:Number(o.gpu_ram)/1024,
    ram:Number.isFinite(memory) && memory>0 ? memory/1024 : null,
    cores:market && !(Number.isFinite(cores) && cores>0)?null:cores,
    cpu:o.cpu_name || '', disk:n.diskGB, diskBW:nonnegative(o.disk_bw)&&Number(o.disk_bw)>0?Number(o.disk_bw):null, dlperf:Number(o.dlperf)||null,
    memoryBandwidth:Number(o.gpu_mem_bw)||null, region:o.geolocation || o.country_code || '',
    ingress:0, egress:0, transferEstimate:0, down:Number(o.inet_down), up:Number(o.inet_up)||null,
    reliability:Number(o.reliability2 ?? o.reliability)||null, hour, storageHour:o.search?.diskHour!=null?Number(o.search.diskHour):null
  };
  return market && !fitsGpu(offer,n)?null:offer;
}

// Vast limits the length of inline commands (400/3471). Pack the same
// bootstrap once. Python's standard library is available before installation.
const packedBoot=deflateSync(Buffer.from(bootstrap),{level:9}).toString('base64url');
function launchArgs(viaEnv) {
  // Only use a separate flag on a newly approved request after a confirmed
  // length rejection. Base64url avoids shell metacharacters and '=' in flags.
  const source=viaEnv ? "__import__('os').environ.pop('VANTA_BOOT')" : "'"+packedBoot+"'";
  return ['python3','-c',`exec(__import__('zlib').decompress(__import__('base64').urlsafe_b64decode(${source}+'===')))`];
}

// Match only whitelisted diagnostics. A provider message may echo secrets.
// Never copy the message, arbitrary fields or the submitted command to a job.
function invalidRental(data) {
  const details=['msg','message','detail'].map(key=>{
    const text=typeof data[key]==='string'?data[key].slice(0,512).trim():'';
    // A gateway may prepend context, omit the colon, or wrap an unavailable
    // ask in an HTTP 400. Only interpret a single, bounded numeric diagnostic.
    const codes=[...text.matchAll(/\b(400|403|404|410)\/(\d{4})\b/g)];
    const code=codes.length===1?codes[0]:undefined;
    const subcode=code?.[1]==='400'?code[2]:undefined;
    const messageCode=code && !subcode?code[0]:undefined;
    const description=subcode?text.slice(code.index+code[0].length).replace(/^[\s:–-]+/,''):text;
    const field=/^invalid args:\s*['"]?(id|args|env|disk|image|label|runtype|target_state|cancel_unavail)['"]?(?=\s|:|$)/i.exec(description)?.[1]?.toLowerCase();
    return {key,subcode,messageCode,field,lengthError:/^invalid args:\s*len\(args\)\s*>/i.test(description),present:!!text};
  });
  // A specific restriction takes precedence over a generic wrapper. Never
  // infer a command limit from a 403, a prefix alone or an unrelated number.
  const detail=details.find(d=>d.messageCode==='403/3586') ||
    details.find(d=>d.field || d.lengthError || ['3467','3471'].includes(d.subcode) ||
      ['404/3603','410/3907'].includes(d.messageCode)) ||
    details.find(d=>d.subcode || d.messageCode) || details.find(d=>d.present);
  const {subcode,messageCode,field}=detail || {};
  const ref=subcode?'400/'+subcode:messageCode || '400 invalid_args';
  let issue='invalidRequest', reason='Vast.ai menolak pengaturan sewa';
  if(messageCode==='403/3586'){
    issue='accountRestriction';
    reason='Vast.ai membatasi akun ini untuk menyewa mesin milik sendiri';
  }else if(messageCode==='404/3603' || messageCode==='410/3907'){
    issue='invalidOffer';
    reason='Penawaran yang dipilih sudah tidak tersedia di Vast.ai';
  }else if(subcode==='3467' || (!subcode && !messageCode && field==='id')){
    issue='invalidOffer';
    reason='Vast.ai menolak ID penawaran ini';
  }else if(subcode==='3471' || (!subcode && !messageCode && detail?.lengthError)){
    issue='commandLength';
    reason='Perintah awal melebihi batas panjang Vast.ai';
  }else if(field){
    reason+=' untuk parameter '+field;
  }else{
    // checkRentReply already excluded contradictory contract information.
    // Unrecognized text (even a code) cannot turn a definite refusal into
    // a started render. Invalidate the ask and require a new selection.
    issue='unspecifiedRejection';
    reason=detail?'Vast.ai menolak permintaan sewa ini':
      'Vast.ai menolak permintaan sewa tanpa menyebutkan parameternya';
  }
  return Object.assign(Error(reason+' ('+ref+').'),{status:400,providerStatus:400,
    providerCode:'invalid_args',providerSubcode:subcode,providerMessageCode:messageCode,providerIssue:issue,
    providerField:field,detailSource:detail?.key || 'none'});
}

function checkRentReply(response,data) {
  // A malformed or contradictory reply is not proof that no lease exists.
  const malformed=!data || typeof data!=='object' || Array.isArray(data) ||
    (Object.hasOwn(data,'success') && typeof data.success!=='boolean') ||
    (data.error!=null && typeof data.error!=='string');
  const invalid=response.status===400 && data?.error==='invalid_args';
  const conflict=response.ok ? (data?.success===false || !!data?.error) :
    (data?.new_contract!=null || data?.success===true || (!data?.error && data?.success!==false) ||
      (invalid && (data.contract_id!=null || data.instance_id!=null)));
  if(malformed || conflict)
    throw Object.assign(Error('Pemesanan GPU belum terkonfirmasi.'),{status:502});
  if(invalid)throw invalidRental(data);
}

export function createVastProvider(getKey, request = fetch, jobHistory=()=>[], waitForSlot=delay) {
  async function api(method, path, body, signal=AbortSignal.timeout(30000)) {
    const key = getKey();
    if (!key) throw Object.assign(Error('Hubungkan akun Vast.ai untuk mencari GPU.'), {status:503});
    let response;
    try {
      response = await request(BASE + path, {method, redirect:'manual', signal,
        headers:{Authorization:'Bearer '+key,'Content-Type':'application/json'}, ...(body?{body:JSON.stringify(body)}:{})});
    } catch (cause) {
      throw Object.assign(Error('Vanta gagal terhubung ke API Vast.ai.', {cause}), {status:502,providerIssue:'network'});
    }
    if (response.status >= 300 && response.status < 400) {
      throw Object.assign(Error('Alamat API Vast.ai mengembalikan pengalihan.'), {status:502,providerIssue:'redirect'});
    }
    const renting=method==='PUT' && path.startsWith('v0/asks/');
    const data = await response.json().catch(()=>({}));
    if(renting)checkRentReply(response,data);
    if (!response.ok || data.success === false) {
      const code = renting ? (['auth_error','no_such_ask','invalid_price','no_ssh_key_for_vm'].includes(data.error)?data.error:'') :
        String(data.error || '').replace(/[^A-Za-z0-9_-]/g,'').slice(0,64);
      // Vast also reports an invalid user key as HTTP 404. It does not mean an instance is gone.
      const status = code==='auth_error' && response.status===404 ? 401 : response.status;
      const message = {401:'Kunci API ditolak oleh Vast.ai.',402:'Saldo Vast.ai tidak cukup.',403:'Akses ditolak oleh Vast.ai. Periksa izin API key.',
        404:'Penawaran atau instance Vast.ai sudah tidak tersedia.',410:'Penawaran GPU sudah diambil.',429:'Vast.ai sedang membatasi permintaan.'}[status];
      const err = Error(message || 'Permintaan Vast.ai gagal (' + response.status + (code?' · '+code:'') + ').');
      err.providerStatus = status;
      err.providerCode = code;
      err.status = status >= 400 && status < 500 ? status : 502;
      throw err;
    }
    return data;
  }
  function listingFilters(spec,maxHour,minutes) {
    const n = needs(spec);
    const market=spec.classMarket===true;
    return {type:'on-demand',verified:{eq:true},rentable:{eq:true},rented:{eq:false},num_gpus:market?{eq:1}:{in:[1,2]},
      cpu_arch:{eq:'amd64'},gpu_arch:{eq:'nvidia'},gpu_ram:{gte:n.vramMB,...(market?{lte:n.maxVramMB}:{})},
      ...(!market && n.ramGiB?{cpu_ram:{gte:n.ramGiB*1024}}:{}),
      ...(market?{inet_down:{gte:n.down},inet_up:{gte:n.up},external:{eq:true}}:{}),
      compute_cap:{gte:n.computeCap??890},cuda_max_good:{gte:n.cuda??13.0},
      disk_space:{gte:n.diskGB},reliability:{gte:n.reliability??.97},allocated_storage:n.diskGB,
      duration:{gte:minutes*60},limit:100,order:[['dph_total','asc']],...(Number.isFinite(maxHour)?{dph_total:{lte:maxHour}}:{})};
  }
  async function listings(body) {
    const data = await api('POST','v0/bundles',body);
    if (!Array.isArray(data.offers)) throw Error('Vast.ai tidak mengembalikan daftar penawaran.');
    return data.offers;
  }
  function transferCounts(rows,maxHour,excludedId,minutes) {
    const now=Date.now();
    let checked=0, paid=0, missing=0;
    for(const row of rows){
      if(!row || typeof row!=='object')continue;
      const hour=rentalRate(row);
      if(row.id===excludedId || !(hour>0 && hour<=maxHour) || !(availableUntil(row,now)>=now+minutes*60000))continue;
      checked++;
      if(hasPaidTransfer(row))paid++;
      else if(!hasZeroRates(row))missing++;
    }
    return {checked,paid,missing};
  }
  async function transferSummary(spec,maxHour,excludedId,minutes=DEFAULT_MINUTES) {
    const query=listingFilters(spec,maxHour,minutes);
    const rows=spec.classMarket===true?await gpuListings({...query,limit:64}):await listings(query);
    return transferCounts(rows,maxHour,excludedId,minutes);
  }
  // Space out all class market reads for this account, including a second
  // tab, stale-offer recovery and the final price recheck. Never replay rent.
  let pendingLookup=Promise.resolve(),nextLookup=0;
  function gpuListings(query){
    const task=pendingLookup.then(async()=>{
      const wait=nextLookup-Date.now();
      if(wait>0)await waitForSlot(wait);
      nextLookup=Date.now()+1100;
      try{return await listings(query);}
      catch(error){
        if(error.providerStatus===429)nextLookup=Date.now()+3000;
        throw error;
      }
    });
    pendingLookup=task.then(()=>{},()=>{});
    return task;
  }
  async function search(spec, maxHour, target, minutes=DEFAULT_MINUTES, maxBudget) {
    const market=spec.classMarket===true;
    maxHour ??= market?Infinity:DEFAULT_MAX_HOUR;
    const body={...listingFilters(spec,maxHour,minutes),inet_down_cost:{eq:0},inet_up_cost:{eq:0}};
    // A listing ID addresses the rental endpoint. Re-query inventory by the host and GPU count.
    if(target){
      body.machine_id={eq:target.machineId};
      if(market && (target.gpuCount!==1 || !vramClass(target.vram*1024,target.name)))return [];
      body.num_gpus={eq:target.gpuCount ?? 1};
    }
    // A single page sorted by hourly price can exclude faster cards within the hourly limit.
    let queries=[body];
    if(!market && !target)for(const count of [1,2]){
      queries.push({...body,num_gpus:{eq:count},order:[['dlperf','desc'],['gpu_mem_bw','desc']]});
    }
    // Network-heavy cold starts can favor hosts absent from the price and compute pages.
    if(!market && !target)queries.push({...body,order:[['inet_down','desc'],['dlperf','desc']]});
    // Look beyond the price and DLPerf pages for high-throughput machines.
    if(!market && spec.motionBytes && maxBudget>0){
      if(!target){
        queries.push({...body,order:[['gpu_mem_bw','desc'],['inet_down','desc'],['disk_bw','desc']]});
        // Include verified external hosts. Performance per dollar is only a
        // discovery order. Rank the combined inventory by time and full cost.
        queries.push({...body,external:{eq:true},order:[['dlperf_per_dphtotal','desc'],['disk_bw','desc']]});
      }
      // A fast host can finish before the requested maximum, even at a low hourly rate.
      queries.push({...body,duration:{gte:1,lt:minutes*60},order:[['gpu_mem_bw','desc'],['inet_down','desc']]});
    }
    let batches,audit;
    if(market){
      // Preserve the upper bound on every page, including targeted rechecks.
      // Short listings count only when their stated uptime covers the budget-limited lease.
      const bands=target?[body.gpu_ram]:gpuBands();
      const short=maxBudget>0 && maxHour*minutes/60>maxBudget;
      ({queries,batches,audit}=await inventoryPages(body,gpuListings,minutes,{bands,short}));
    }else if(spec.native1080 && !target && maxBudget>0){
      ({queries,batches,audit}=await inventoryPages(body,listings,minutes));
    }else{
      batches=await Promise.allSettled(queries.map(listings));
    }
    const offers = new Map(), blocked=new Set(), now=Date.now();
    const seen=new Map(), rates=new Set(), below=new Set(), n=needs(spec);
    const invalid=new Set();
    let malformed=0;
    if (batches.every(batch=>batch.status==='rejected')) throw batches[0].reason;
    function collectOffers(rows,query) {
      for (let row of rows) {
        if(market){
          // Canonical decimal IDs from a JSON gateway must deduplicate with
          // numeric IDs. A malformed row counts as received, never as rentable.
          const id=row?.id;
          if(typeof id==='string' && /^[1-9][0-9]{0,15}$/.test(id))row={...row,id:Number(id)};
          if(!Number.isSafeInteger(row?.id) || row.id<=0){malformed++;continue;}
        }
        if(!row || typeof row!=='object')continue;
        // Contradictory pages must not turn a paid or unpriced ask into a free one.
        const price=rentalRate(row);
        if(audit && Number.isSafeInteger(row.id)){
          seen.set(row.id,row);
          if(!hasZeroRates(row))rates.add(row.id);
          if(Number(row.gpu_ram)<n.vramMB)below.add(row.id);
        }
        if(!hasZeroRates(row) || !Number.isFinite(price) ||
            (offers.has(row.id) && offers.get(row.id).hour!==price)){
          if(market && hasZeroRates(row))invalid.add(row.id);
          blocked.add(row.id);
          offers.delete(row.id);
          continue;
        }
        if(blocked.has(row.id))continue;
        const short=query.duration.lt!=null;
        const offer = offerInfo(row,spec,short || audit?0:minutes,now);
        if(market){
          // The same ask may appear in a parent and a partition. A changed
          // GPU or a failed minimum invalidates the ask on every page.
          const prior=offers.get(row.id);
          if(!offer || !fitsBudget(offer,minutes,maxBudget,now) || (prior &&
              (prior.machineId!==offer.machineId || prior.name!==offer.name || prior.vram!==offer.vram))){
            if(prior && offer)invalid.add(row.id);
            blocked.add(row.id);
            offers.delete(row.id);
            continue;
          }
        }
        if(short && (!offer?.availableUntil || offer.availableUntil<=now))continue;
        if (fitsLimits(offer,maxHour) && (!target || String(offer.machineId)===String(target.machineId)))
          offers.set(offer.id,offer);
      }
    }
    for(const [index,batch] of batches.entries()){
      if(batch.status==='fulfilled')collectOffers(batch.value,queries[index]);
    }
    if(market && !target && !offers.size && !audit.incomplete){
      // Use the same comparison whenever the primary search yields no usable
      // offers. Keep the original blocklist and verify all prices locally.
      const comparison={...listingFilters(spec,maxHour,minutes),limit:64};
      audit.requests++;
      let rows;
      try{
        rows=await gpuListings(comparison);
      }catch(error){
        audit.incomplete=true;
        audit.failed++;
        audit.throttled=error.providerStatus===429;
      }
      if(rows){
        audit.otherRates=transferCounts(rows,maxHour,null,minutes);
        if(rows.length>=comparison.limit){
          audit.incomplete=true;
          audit.full++;
          audit.capped++;
        }
        if(rows.some(hasZeroRates))collectOffers(rows,comparison);
      }
    }
    if((market || spec.motionBytes) && target && blocked.has(target.id))
      throw Object.assign(Error(market?'Spesifikasi atau tarif mesin berubah.':
        'Tarif mesin, disk, atau transfer gratis tidak bisa dikonfirmasi.'),{providerIssue:'quoteChanged',status:409});
    const failed=batches.find((batch,i)=>batch.status==='rejected' && queries[i].duration.lt==null);
    if(!offers.size && failed && !audit)throw failed.reason;
    const result=[...offers.values()].sort(compareOffers);
    if(audit){
      const free=[...seen.keys()].filter(id=>!rates.has(id));
      const low=free.filter(id=>below.has(id)&&!offers.has(id)).length;
      if(market){
        // Count each distinct listing once, using only a primary reason.
        // In particular a rejected page is not an empty marketplace.
        const rejected={invalid:malformed,transfer:0,hardware:0,network:0,disk:0,availability:0};
        let closest;
        for(const [id,row] of seen){
          if(offers.has(id))continue;
          if(rates.has(id))rejected.transfer++;
          else if(invalid.has(id))rejected.invalid++;
          else if(!(row.disk_space>=n.diskGB))rejected.disk++;
          else if(!vramClass(Number(row.gpu_ram),row.gpu_name))rejected.hardware++;
          else if(!(row.inet_down>=n.down && row.inet_up>=n.up)){
            rejected.network++;
            const down=rateValue(row.inet_down),up=rateValue(row.inet_up);
            // Only diagnose a single shortfall if the other direction qualifies.
            const direction=up>=n.up && down>0 && down<n.down?'down':
              down>=n.down && up>0 && up<n.up?'up':null;
            if(direction && (!closest || Math.min(down,up)>closest[closest.direction]))
              closest={vramClass:vramClass(Number(row.gpu_ram),row.gpu_name),down,up,direction,required:n[direction]};
          }
          else if(!(availableUntil(row,now)>=now+rentalWindowMs({classMarket:true,hour:rentalRate(row)},minutes,maxBudget,now)))rejected.availability++;
          else rejected.hardware++;
        }
        result.audit={...audit,received:seen.size+malformed,free:free.length,low,compatible:result.length,
          rejected,malformed,
          ...(closest && !result.length?{closest}:{})};
        return result;
      }
      // Compare the former formula on the *same* 1080 grid. Do not infer
      // how many listings were on Vast outside the returned pages.
      const previous=needs({...spec,native1080:false});
      const extra=result.filter(row=>row.vram*1024<previous.vramMB).length;
      result.audit={...audit,received:seen.size,free:free.length,low,compatible:result.length,
        previousClass:previous.vramGiB,extra};
    }
    return result;
  }
  async function rent(offer, label, callback, token, spec, viaEnv=false) {
    if((spec?.classMarket===true || offer?.classMarket) && !fitsGpuQuote(offer,spec ? needs(spec) : undefined))
      throw Error('Spesifikasi GPU berubah. Cari GPU lagi.');
    if (!freeTransfer(offer)) throw Error('Tarif transfer gratis belum dikonfirmasi untuk GPU ini.');
    if(!Number.isFinite(offer.hour) || offer.hour<=0 || !(offer.disk>0) ||
       (offer.storageHour!=null && !(offer.storageHour>=0 && offer.storageHour<=offer.hour)))
      throw Error('Tarif mesin dan disk belum terkonfirmasi.');
    // Only our job capability is sent to the machine. No owner session, account key or bucket credentials.
    const env='-e VANTA_JOB_URL='+callback+' -e VANTA_JOB_TOKEN='+token+(viaEnv?' -e VANTA_BOOT='+packedBoot:'');
    const data = await api('PUT','v0/asks/'+offer.id,{image:IMAGE,disk:offer.disk,label,runtype:'args',
      target_state:'running',cancel_unavail:true,env,
      // Use one line with no whitespace. Hosts can normalize newlines in
      // container arguments before execution. No credentials in the command.
      args:launchArgs(viaEnv)});
    if (!Number.isSafeInteger(data.new_contract) || data.new_contract<=0) throw Error('Nomor instance belum dikonfirmasi Vast.ai.');
    return data.new_contract;
  }
  async function listLabel(label,signal) {
    const query = new URLSearchParams({select_filters:JSON.stringify({label:{eq:label}}),select_cols:'["id","label","actual_status","intended_status"]'});
    const basic=query.get('select_cols');
    query.set('select_cols',JSON.stringify([...JSON.parse(basic),'status_msg','cur_state','machine_id','dph_total','inet_down_cost','inet_up_cost']));
    let data;
    try { data=await api('GET','v1/instances/?'+query,undefined,signal); }
    catch(e) {
      if(![400,422].includes(e.providerStatus))throw e;
      query.set('select_cols',basic);
      data=await api('GET','v1/instances/?'+query,undefined,signal);
    }
    if (!Array.isArray(data.instances)) throw Error('Daftar instance belum terkonfirmasi.');
    return data.instances.filter(x=>x.label === label && Number.isSafeInteger(x.id));
  }
  // The inventory list can lag during container creation. Look up the
  // confirmed lease first, then cross-check ambiguous snapshots by label.
  // Bound both reads together so a failing API cannot hold the release lock.
  async function probeInstance(id,label) {
    if(!Number.isSafeInteger(id) || id<=0 || !label)throw Error('Identitas sewa tidak valid.');
    const budget=AbortSignal.timeout(8000);
    let row,missing=false;
    try {
      const data=await api('GET','v0/instances/'+id,undefined,AbortSignal.timeout(4000));
      const instance=data.instances;
      if(instance?.id===id && instance.label===label){
        row=instance;
        if(hasPaidTransfer(row) || machineState(row)!=='unavailable')return row;
      }
    }catch(error){
      if([401,403,429].includes(error.providerStatus))throw error;
      missing=error.providerStatus===404 && error.providerCode==='not_found';
    }
    const match=(await listLabel(label,budget)).find(x=>x.id===id);
    if(match)return match;
    if(row)return row;
    if(missing)return null;
    throw Error('Status sewa Vast.ai belum terkonfirmasi.');
  }
  async function start(id) {
    if(!Number.isSafeInteger(id) || id<=0)throw Error('Nomor mesin tidak valid.');
    const data=await api('PUT','v0/instances/'+id,{state:'running'});
    if(data.success!==true)throw Error('Vast.ai belum mengonfirmasi permintaan Start.');
  }
  async function destroy(id) {
    try {
      const data = await api('DELETE','v0/instances/'+id);
      if (data.success !== true) throw Error('Penghentian instance belum dikonfirmasi.');
    } catch(e) {
      // A proxy's HTTP 404/410 alone does not establish that billing ended.
      if(e.providerStatus!==404 || e.providerCode!=='not_found')throw e;
    }
  }
  async function accountCredit() {
    let user;
    try { user=await api('GET','v0/users/current'); }
    catch (error) {
      if(error.providerIssue!=='redirect')throw error;
      // Only use the known Vast origin, never the Location header with our bearer token.
      user=await api('GET','v0/users/current/');
    }
    // The user record can contain a separate accounting balance as well as prepaid credit.
    const field=Object.hasOwn(user,'credit')?'credit':'balance';
    const value=user[field];
    if((typeof value!=='number' && !(typeof value==='string' && /^-?\d+(?:\.\d+)?$/.test(value.trim()))) ||
       !Number.isFinite(Number(value))) throw Error('Nilai kredit tidak tersedia.');
    return {amount:Number(value),field};
  }
  async function instanceCharges(id, start, end) {
    const day = Math.floor(start/86400000)*86400;
    const query = new URLSearchParams({select_filters:JSON.stringify({day:{gte:day,lte:Math.floor(end/1000)},type:{in:['instance']}}),format:'table',latest_first:'true',limit:'100'});
    let total = 0, matched = false;
    const seen=new Set();
    do {
      // Match the Vast CLI's canonical path. Never forward the API key to a redirect.
      const data = await api('GET','v0/charges/?'+query);
      if (!Array.isArray(data.results)) throw Object.assign(Error('Laporan tagihan tidak lengkap.'),{providerIssue:'format'});
      for (const v of data.results) {
        if (v?.type && v.type!=='instance') continue;
        if (id!==null && v?.source!=='instance-'+id) continue;
        if (id===null && v?.type!=='instance' && !/^instance-\d+$/.test(v?.source))
          throw Error('Jenis tagihan tidak tersedia.');
        if (!['number','string'].includes(typeof v.amount) || !String(v.amount).trim() || !nonnegative(v.amount))
          throw Object.assign(Error('Nilai tagihan tidak valid.'),{providerIssue:'amount'});
        matched=true;
        total+=Number(v.amount);
      }
      if (!data.next_token) break;
      if (seen.has(data.next_token)) throw Object.assign(Error('Halaman tagihan berulang.'),{providerIssue:'pagination'});
      seen.add(data.next_token);
      query.set('after_token',data.next_token);
    } while(true);
    return matched || id===null ? total : null;
  }
  const charges=(id,start)=>instanceCharges(id,start,Date.now());
  const dailyCharges=now=>instanceCharges(null,now,now);
  return {search,transferSummary,jobHistory,rent,listLabel,probeInstance,start,destroy,charges,accountCredit,dailyCharges};
}
