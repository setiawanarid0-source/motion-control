const BASE = 'https://console.vast.ai/api/';
export const DISK_GB = 100;
export const DEFAULT_MAX_HOUR = 0.40;
export const MAX_MINUTES = 60;
export const PRICING_POLICY = 'hourly-free-transfer';
export const MEMORY_PROFILE = 'e3-disk-rife-v1';
const nominal16 = 15800, nominal24 = 23500; // Listings report usable MiB, e.g. a 4090 often reports 24564.
const segmentsFor = frames => 1 + Math.ceil(Math.max(0, frames-124)/119);


function freeTransfer(offer) {
  return offer?.ingress === 0 && offer.egress === 0 && offer.transferEstimate === 0;
}

export function fitsLimits(offer, maxHour, maxMinutes) {
  return freeTransfer(offer) && offer.cpuArch === 'amd64' && Number.isFinite(offer.hour) && offer.hour>0 && offer.hour<=maxHour &&
    Number.isFinite(offer.estimatedCost) && offer.estimatedCost>0 && offer.minutes>0 && offer.minutes<=maxMinutes;
}

function compareOffers(a,b) {
  return a.minutes - b.minutes || a.estimatedCost - b.estimatedCost || a.id - b.id;
}
// Broader results only inform a new search. The owner's limits still govern the quote.
export async function findGpuOptions(provider, spec, maxHour, maxMinutes, excludedId) {
  const search = async cap => (await provider.search(spec,cap))
    .filter(o=>o.id!==excludedId && fitsLimits(o,cap,Infinity)).sort(compareOffers);
  const affordable=await search(maxHour);
  if(affordable[0]?.minutes<=maxMinutes) return {offer:affordable[0]};

  const [wider,comparison]=await Promise.allSettled([
    search(Infinity),
    affordable.length ? null : provider.transferSummary?.(spec,maxHour,excludedId)
  ]);
  const candidates=[...affordable,...(wider.status==='fulfilled'?wider.value:[])];
  const offer=candidates.filter(o=>fitsLimits(o,maxHour,maxMinutes)).sort(compareOffers)[0];
  if(offer)return {offer};
  const cheapestFirst=(a,b)=>a.hour-b.hour || compareOffers(a,b);
  const sameRate=candidates.filter(o=>o.hour<=maxHour).sort(compareOffers)[0];
  const sameTime=candidates.filter(o=>o.minutes<=maxMinutes).sort(cheapestFirst)[0];
  const alternatives=[sameRate,sameTime].filter(o=>o && o.minutes<=MAX_MINUTES);
  if(!alternatives.length){
    const closest=candidates.filter(o=>o.minutes<=MAX_MINUTES).sort(cheapestFirst)[0];
    if(closest)alternatives.push(closest);
  }
  const availability={
    fastestMinutes:sameRate?.minutes,
    transfer:comparison.status==='fulfilled'?comparison.value:null,
    incomplete:wider.status==='rejected' || comparison.status==='rejected'
  };
  // Keep a diagnostic for empty searches without storing account, media or host identifiers.
  console.info('Vanta E v3 GPU no match', JSON.stringify({maxHour,maxMinutes,...availability,
    lowestHourInTime:sameTime?.hour}));
  return {availability,alternatives:alternatives.map(o=>({
    name:o.name, hour:o.hour, minutes:o.minutes, estimatedCost:o.estimatedCost, ingress:o.ingress, egress:o.egress,
    maxHour:o.hour>maxHour?Math.ceil(o.hour*10000)/10000:maxHour, maxMinutes:Math.max(maxMinutes,o.minutes)
  }))};
}
const IMAGE = 'pytorch/pytorch:2.9.1-cuda13.0-cudnn9-runtime';
const coldGB = 51; // Image, dependencies and the pinned H3 / RIFE weights, on an empty host.
const nonnegative = x => x != null && Number.isFinite(Number(x)) && Number(x) >= 0;

export function needs(spec) {
  // Offloaded model pages, OS/encoder headroom, plus decoded/guide buffers for one H3 window.
  // Only native frames are spooled to disk. Interpolated 60 FPS frames go straight to FFmpeg.
  const frameBytes=spec.width*spec.height*12, window=Math.min(124,Math.max(56,spec.frames));
  return {ramMB: Math.ceil(40000+frameBytes*(window*3+24)/1e6), vramMB:nominal16,
    diskGB:Math.max(DISK_GB, 70+Math.ceil(frameBytes*spec.frames/1e9))};
}

// A missing rate cannot be quoted as free.
const isZero = value => value === 0 || (typeof value === 'string' && /^0+(?:\.0+)?$/.test(value.trim()));
function hasZeroRates(row) {
  return isZero(row.inet_down_cost) && isZero(row.inet_up_cost);
}

export function offerInfo(o, spec, history=[]) {
  if (!hasZeroRates(o)) return null;
  const n = needs(spec), hour = Number(o.search?.totalHour ?? o.dph_total);
  if (!['amd64','x86_64'].includes(String(o.cpu_arch).toLowerCase()) || /\bGB10\b/i.test(o.gpu_name) ||
      !Number.isSafeInteger(o.id) || !o.machine_id || Number(o.num_gpus) !== 1 ||
      Number(o.gpu_ram) < n.vramMB || Number(o.cpu_ram) < n.ramMB || Number(o.disk_space) < n.diskGB ||
      ![o.gpu_ram,o.cpu_ram,o.disk_space,o.inet_down,o.cpu_cores_effective ?? o.cpu_cores].every(nonnegative) ||
      !(hour > 0) || !Number.isFinite(hour)) return null;
  const vram = Number(o.gpu_ram)/1024, memory = Number(o.cpu_ram)/1024, down = Number(o.inet_down);
  const units = Math.max(.25, spec.width * spec.height / (1080 * 1920));
  // Download speed on marketplace listings is Mbps. Allow for shared upstream and installation.
  const setupMinutes = 4 + coldGB * 8000 / Math.max(10,down * .65) / 60;
  const relativeSpeed = Math.max(.55,Math.min(2.5,Number(o.gpu_mem_bw || 1000)/1000));
  const segments=segmentsFor(spec.frames), compact16=Number(o.gpu_ram)<nominal24;
  // A fallback planning model, not a hardware benchmark. Smaller cards may move more weights.
  const offloadFactor=compact16?1.35:1;
  const fallback=(segments*4.5+spec.duration*.15)*units/relativeSpeed*offloadFactor;
  const samples=history.filter(j=>j.state==='done' && j.verified && j.offer?.memoryProfile===MEMORY_PROFILE &&
    j.offer.name===o.gpu_name && j.offer.compact16===compact16 && j.spec.width===spec.width && j.spec.height===spec.height &&
    segmentsFor(j.spec.frames)===segments && Math.abs(j.spec.frames-spec.frames)<=spec.frames*.05 &&
    j.phaseMs?.render>0 && j.phaseMs?.rife>0).map(j=>(j.phaseMs.render+j.phaseMs.rife+(j.phaseMs.encode||0))/60000)
    .filter(v=>Number.isFinite(v) && v>0).sort((a,b)=>a-b);
  const mid=Math.floor(samples.length/2);
  const renderMinutes=samples.length?(samples[mid]+samples[Math.floor((samples.length-1)/2)])/2:fallback;
  const estimate={samples:samples.length,segments,coldGB,down,relativeSpeed,offloadFactor};
  const minutes = Math.ceil(setupMinutes + renderMinutes);
  return {id:o.id, memoryProfile:MEMORY_PROFILE,compact16,estimate,cpuArch:'amd64', setupMinutes, renderMinutes, machineId:o.machine_id, name:o.gpu_name, vram, ram:memory, cores:Number(o.cpu_cores_effective ?? o.cpu_cores),
    cpu:o.cpu_name || '', disk:n.diskGB, diskBW:Number(o.disk_bw)||null, dlperf:Number(o.dlperf)||null,
    region:o.geolocation || o.country_code || '', ingress:0, egress:0, down, up:Number(o.inet_up)||null,
    reliability:Number(o.reliability2 ?? o.reliability)||null, hour, storageHour:Number(o.search?.diskHour ?? o.storage_total_cost)||0,
    minutes, estimatedCost:Math.ceil(minutes/60*hour*10000)/10000, transferEstimate:0};
}

export function createVastProvider(getKey, request = fetch, jobHistory=()=>[]) {
  async function api(method, path, body) {
    const key = getKey();
    if (!key) throw Object.assign(Error('Hubungkan akun Vast.ai untuk mencari GPU.'), {status:503});
    let response;
    try {
      response = await request(BASE + path, {method, redirect:'manual', signal:AbortSignal.timeout(30000),
        headers:{Authorization:'Bearer '+key,'Content-Type':'application/json'}, ...(body?{body:JSON.stringify(body)}:{})});
    } catch (cause) {
      throw Object.assign(Error('Vanta gagal terhubung ke API Vast.ai.', {cause}), {status:502});
    }
    if (response.status >= 300 && response.status < 400) {
      throw Object.assign(Error('Alamat API Vast.ai mengembalikan pengalihan.'), {status:502});
    }
    const data = await response.json().catch(()=>({}));
    if (!response.ok || data.success === false) {
      const code = String(data.error || '').replace(/[^A-Za-z0-9_-]/g,'').slice(0,64);
      // Vast also reports an invalid user key as HTTP 404. It does not mean an instance is gone.
      const status = code==='auth_error' && response.status===404 ? 401 : response.status;
      const message = {401:'Kunci API ditolak oleh Vast.ai.',402:'Saldo Vast.ai tidak cukup.',403:'Akses ditolak oleh Vast.ai. Periksa izin API key.',
        404:'Penawaran atau instance Vast.ai sudah tidak tersedia.',410:'Penawaran GPU sudah diambil.',429:'Vast.ai sedang membatasi permintaan.'}[status];
      const err = Error(message || 'Permintaan Vast.ai gagal (' + response.status + (code?' · '+code:'') + ').');
      err.providerStatus = status;
      err.status = status >= 400 && status < 500 ? status : 502;
      throw err;
    }
    return data;
  }
  function listingFilters(spec,maxHour) {
    const n = needs(spec);
    return {type:'on-demand',verified:{eq:true},rentable:{eq:true},rented:{eq:false},num_gpus:{eq:1},
      cpu_arch:{eq:'amd64'},gpu_arch:{eq:'nvidia'},gpu_ram:{gte:n.vramMB},compute_cap:{gte:890},cpu_ram:{gte:n.ramMB},
      cuda_max_good:{gte:13.0},disk_space:{gte:n.diskGB},reliability:{gte:.97},allocated_storage:n.diskGB,
      limit:100,order:[['dph_total','asc']],...(Number.isFinite(maxHour)?{dph_total:{lte:maxHour}}:{})};
  }
  async function listings(body) {
    const data = await api('POST','v0/bundles',body);
    if (!Array.isArray(data.offers)) throw Error('Vast.ai tidak mengembalikan daftar penawaran.');
    return data.offers;
  }
  // Only counts leave this comparison. Paid or unpriced listings cannot enter the rental path.
  async function transferSummary(spec,maxHour,excludedId) {
    const rows=await listings(listingFilters(spec,maxHour));
    let checked=0, paid=0, missing=0;
    for(const row of rows){
      const hour=Number(row.search?.totalHour ?? row.dph_total);
      if(row.id===excludedId || !(hour>0 && hour<=maxHour))continue;
      checked++;
      if(Number(row.inet_down_cost)>0 || Number(row.inet_up_cost)>0)paid++;
      else if(!hasZeroRates(row))missing++;
    }
    return {checked,paid,missing};
  }
  async function search(spec, maxHour, id, maxMinutes=Infinity) {
    maxHour ??= DEFAULT_MAX_HOUR;
    const body={...listingFilters(spec,maxHour),inet_down_cost:{eq:0},inet_up_cost:{eq:0},...(id?{id:{eq:id}}:{})};
    // A single page sorted by hourly price can exclude faster cards within the hourly limit.
    const orders = [body.order];
    if (!id) orders.push([['gpu_mem_bw','desc'],['inet_down','desc']]);
    const batches = await Promise.allSettled(orders.map(order=>listings({...body,order})));
    const offers = new Map();
    if (batches.every(batch=>batch.status==='rejected')) throw batches[0].reason;
    const history=jobHistory();
    for (const batch of batches) {
      if (batch.status!=='fulfilled') continue;
      for (const row of batch.value) {
        const offer = offerInfo(row,spec,history);
        if (fitsLimits(offer,maxHour,maxMinutes) && (!id || offer.id===id))
          offers.set(offer.id,offer);
      }
    }
    const failed=batches.find(batch=>batch.status==='rejected');
    if(!offers.size && failed)throw failed.reason;
    return [...offers.values()].sort(compareOffers);
  }
  async function rent(offer, label, callback, token) {
    if (!freeTransfer(offer)) throw Error('Tarif transfer gratis belum dikonfirmasi untuk GPU ini.');
    // Only our job capability is sent to the machine. No owner session, account key or bucket credentials.
    const bootstrap = 'import os,urllib.request as u,runpy,pathlib,time\n' +
      'p=pathlib.Path("/tmp/vanta-worker.py")\n' +
      'for attempt in range(12):\n try:\n  req=u.Request(os.environ["VANTA_JOB_URL"]+"/worker.py",headers={"Authorization":"Bearer "+os.environ["VANTA_JOB_TOKEN"]})\n  p.write_bytes(u.urlopen(req,timeout=60).read());break\n except OSError:\n  if attempt==11: raise\n  time.sleep(5)\n' +
      'runpy.run_path(str(p),run_name="__main__")';
    const data = await api('PUT','v0/asks/'+offer.id,{image:IMAGE,disk:offer.disk,label,runtype:'args',
      target_state:'running',cancel_unavail:true,env:'-e VANTA_JOB_URL='+callback+' -e VANTA_JOB_TOKEN='+token,
      args:['python','-c',bootstrap]});
    if (!Number.isSafeInteger(data.new_contract)) throw Error('Nomor instance belum dikonfirmasi Vast.ai.');
    return data.new_contract;
  }
  async function listLabel(label) {
    const query = new URLSearchParams({select_filters:JSON.stringify({label:{eq:label}}),select_cols:'["id","label","actual_status","intended_status"]'});
    const data = await api('GET','v1/instances/?'+query);
    if (!Array.isArray(data.instances)) throw Error('Daftar instance belum terkonfirmasi.');
    return data.instances.filter(x=>x.label === label && Number.isSafeInteger(x.id));
  }
  async function destroy(id) {
    try {
      const data = await api('DELETE','v0/instances/'+id);
      if (data.success !== true) throw Error('Penghentian instance belum dikonfirmasi.');
    } catch(e) { if (e.providerStatus !== 404 && e.providerStatus !== 410) throw e; }
  }
  async function charges(id, start) {
    const day = Math.floor(start/86400000)*86400;
    const query = new URLSearchParams({select_filters:JSON.stringify({day:{gte:day,lte:Math.floor(Date.now()/1000)},type:{in:['instance']}}),limit:'100'});
    let total = 0, matched = false;
    do {
      const data = await api('GET','v0/charges?'+query);
      if (!Array.isArray(data.results)) return null;
      for (const v of data.results) if (v.source === 'instance-'+id && nonnegative(v.amount)) {matched=true;total+=Number(v.amount);}
      if (!data.next_token) break;
      query.set('after_token',data.next_token);
    } while(true);
    return matched ? total : null;
  }
  return {search,transferSummary,rent,listLabel,destroy,charges};
}
