// OpenJutsu discovery policy. Input decoding happens only on the rented worker.
// Reserve a 120 s Full HD source, timeline, checkpoints, weights and export
// before knowing its duration. The worker checks the actual source after fetch.
export const ojMinimum = Object.freeze({
  // The former 96 GB bin began at 96,000 MiB, including cards below 96 * 1024.
  vramGiB:16, vramMB:15800, maxVramMB:96000-1,
  ramGiB:64, diskGB:140, down:500, up:500, diskBW:400,
  // Admit Ampere and newer. Driver support for the CUDA 13 worker image
  // is independent of the card's compute capability (Vast uses SM x 100).
  reliability:.95, computeCap:800, cuda:13, activationGiB:17, provisional:true
});
export const ojReleaseSeconds=5;

// Vast reports usable MiB; nominal bins allow driver deductions and rounded
// decimal listings (e.g. 32560 and 32000 are the same 32 GB class). Keep
// unusual smaller sizes in their own classes and exclude the entire 96 GB bin.
const common=[24,32,40,48,64,80];
// Vast reports usable memory after device reservations. Add just the 16 GB
// tier, keeping the original threshold for the existing 24+ GB inventory.
const band16=Object.freeze({gte:ojMinimum.vramMB,lte:16*1024});
const nominal24=23500;
const ecc48Min=44*1024;
const lowMb=gb=>gb===24?nominal24:Math.min(gb*1000,(gb-1)*1024);
export function vramClass(mib,name){
  if(!Number.isFinite(mib) || mib<ojMinimum.vramMB || mib>ojMinimum.maxVramMB)return null;
  // Device reservations may leave less than 96,000 MiB usable on a nominal 96 GB card.
  if(typeof name==='string' && /\b(?:96[\s_-]*Gi?B|RTX[\s_-]*PRO[\s_-]*6000)\b/i.test(name))return null;
  if(mib<nominal24)return mib<=band16.lte?16:null;
  // ECC can leave only 46,068 MiB usable on a nominal 48 GB A40 or L40.
  // Group these cards by capacity, retaining the reported MiB for the recheck.
  if(mib>=ecc48Min && mib<=48*1024 && typeof name==='string' &&
     /(?:^|[\s_-])(?:A40|L40S?)(?:$|[\s_-])/i.test(name))return 48;
  return common.find(gb=>mib>=lowMb(gb) && mib<=gb*1024) ??
    Math.max(24,Math.round(mib/1024));
}

// A saturated scan can split on nominal VRAM class boundaries.
// Final grouping always uses the actual per-card VRAM from the returned row.
export function ojBands(){
  // Include ECC-reduced A40/L40 cards in the partition above a full 40 GB page.
  const first=common.map(gb=>gb===48?ecc48Min:lowMb(gb));
  return [band16,...first.map((gte,i)=>({gte,lte:first[i+1]?first[i+1]-1:ojMinimum.maxVramMB}))];
}

export function fitsOJ(o,n=ojMinimum){
  const atLeast=(x,limit)=>Number.isFinite(x) && x>=limit;
  return !!o && o.openJutsu===true && o.gpuCount===1 && o.verified===true &&
    Number.isSafeInteger(o.id) && o.id>0 && Number.isSafeInteger(Number(o.machineId)) && o.machineId>0 &&
    typeof o.name==='string' && o.name.trim().length>0 && Number.isFinite(o.vram) &&
    o.cpuArch==='amd64' && o.gpuArch==='nvidia' && o.releaseSeconds===ojReleaseSeconds &&
    o.vramClass!=null && o.vramClass===vramClass(o.vram*1024,o.name) &&
    atLeast(o.vram*1024,n.vramMB) && o.vram*1024<=n.maxVramMB &&
    atLeast(o.ram,n.ramGiB) &&
    atLeast(o.disk,n.diskGB) && atLeast(o.diskBW,n.diskBW) &&
    atLeast(o.down,n.down) && atLeast(o.up,n.up) &&
    atLeast(o.computeCap,n.computeCap) && atLeast(o.cuda,n.cuda) &&
    atLeast(o.reliability,n.reliability) && o.reliability<=1;
}

// The host can have more free space. The quoted allocation, however, must
// match the amount priced by Vast. Do not reuse a larger pre-upgrade quote.
export function fitsOJQuote(o,n=ojMinimum){
  return o?.disk===ojMinimum.diskGB && fitsOJ(o,n);
}

// No render samples yet. Higher prices within 5% remain comparisons only.
// Rank by whole-machine hour including disk. Reliability and hardware break
// ties without inventing an H3 benchmark, an ETA or a per-video price.
function byHour(a,b){
  return a.hour-b.hour || b.reliability-a.reliability ||
    (b.memoryBandwidth||0)-(a.memoryBandwidth||0) || (b.dlperf||0)-(a.dlperf||0) ||
    b.diskBW-a.diskBW || b.down-a.down || b.up-a.up || a.id-b.id;
}
export function ojChoices(rows,scan){
  const groups=new Map();
  for(const row of rows){
    if(!groups.has(row.vramClass))groups.set(row.vramClass,[]);
    groups.get(row.vramClass).push(row);
  }
  const choices=[...groups.values()].map(group=>{
    const first=group.sort(byHour)[0];
    const nearby=group.filter(o=>o.hour<=first.hour*1.05).length-1;
    return {...first,comparison:{eligible:group.length,nearby,...(scan?{scan}:{})}};
  }).sort((a,b)=>a.vramClass-b.vramClass);
  return {offer:choices[0],choices,repeated:false};
}
