// Offline, deterministic E3 comparison. The provider is an in-memory list.
// One anonymized timing trace is used for projection, not as a live quote.
import {estimateOffer, findGpuOptions, offerInfo} from '../vast/provider.js';

export function video(frames){
  return {width:1080,height:1926,frames,duration:frames/24,outputFrames:Math.floor(frames*5/2)};
}

export function host(id,hour,count=1,extra={}){
  return offerInfo({id,machine_id:id,num_gpus:count,cpu_arch:'amd64',cpu_cores_effective:12,
    gpu_name:'RTX 5080',gpu_ram:16376,disk_space:220,inet_down:1600,inet_up:500,
    inet_down_cost:0,inet_up_cost:0,dph_total:hour,...extra},video(206));
}

// Successful 12 Dec 2026 reference. Only the stage timings are material.
// The last 12 seconds approximate the handoff to Vanta and release.
export const referenceRun={state:'done',verified:{fps:60},spec:video(206),offer:host(1,.2772),
  phaseMs:{boot:90180,setup:536333,render:1305261,rife:84248,transfer:12000}};

export function compare(rows,spec,history=[],cap=.4,minutes=60){
  return findGpuOptions({search:async()=>rows,jobHistory:()=>history},spec,cap,minutes);
}

// Synthetic listing details reproduce the rounded totals and ETAs of the
// 15 s comparison on Dec 13. No live offer IDs or measured render history.
export function comparison15s(){
  return {spec:{...video(360),height:1920},rows:[
    host(1,.2852,1,{inet_down:445.4}),
    host(2,.74255,1,{gpu_name:'RTX 5090',gpu_ram:32560,gpu_mem_bw:1460,inet_down:4275}),
    host(3,.4317,1,{gpu_name:'RTX 4090',gpu_ram:24565,gpu_mem_bw:980,inet_down:829.7}),
    host(4,.84479,2,{gpu_name:'RTX 4090',gpu_ram:24565,gpu_mem_bw:980,inet_down:841})
  ]};
}

export function projections(dualRate=.285){
  const data=[];
  for(const frames of [168,206,480,720,1080,1440]){
    const spec=video(frames);
    for(const gpuCount of [1,2]){
      // The two-GPU option and its rate are hypothetical. Hold setup constant
      // to isolate the effect of concurrent RIFE on the same host.
      const row=estimateOffer(host(1,gpuCount===1 ? .2772 : dualRate,gpuCount),spec,[referenceRun]);
      const {segments,modelFrames,outputFrames}=row.estimate;
      data.push({seconds:spec.duration.toFixed(2),gpuCount,segments,modelFrames,outputFrames,
        usdPerHour:row.hour,estimatedSeconds:row.estimatedSeconds,usd:row.estimatedCost});
    }
  }
  return data;
}

if(import.meta.main)console.table(projections());
