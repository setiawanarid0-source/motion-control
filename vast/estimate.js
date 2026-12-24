import {failureType} from './performance.js';
import {tracksMemory} from './native-memory.js';
import {H3_WINDOW_FRAMES as windowFrames, h3ModelFrames} from '../minimax-h3-motion.js';

export const MEMORY_PROFILE = 'e3-disk-rife-v1';
const baseColdGB=51;
// Eight verified H3 Relay + SAM 3.1 + RIFE files, measured without a cache.
// Vast's disk_bw is read bandwidth in decimal MB/s, not download speed.
const relayWeightsGB=46.4;
const samBytes=1745546848;
const extraBytes=s=>s?.motionBytes??s?.samBytes??s?.photoEncoderBytes??0;
const weightsGB=s=>relayWeightsGB+(extraBytes(s)-samBytes)/1e9;
const minute=60000;
const positive=x=>Number.isFinite(x) && x>0;
const stride=windowFrames-5;
const segmentsFor=frames=>1+Math.ceil(Math.max(0,frames-windowFrames)/stride);

function median(values){
  const sorted=values.slice().sort((a,b)=>a-b);
  return (sorted[Math.floor(sorted.length/2)]+sorted[Math.floor((sorted.length-1)/2)])/2;
}

// New quotes record the actual H3 lengths. Historical E v3 measurements
// without this value used a shorter final segment on the 17n+5 grid.
// Padding takes H3 time, but is trimmed before RIFE sees the frames.
function work(spec) {
  const segments=spec.h3Segments??segmentsFor(spec.frames);
  const last=spec.frames-(segments-1)*stride;
  const modelFrames=spec.h3ModelFrames ?? ((segments-1)*windowFrames+Math.max(56,h3ModelFrames(last)));
  const outputFrames=Math.floor(spec.frames*5/2);
  const pixels=spec.width*spec.height;
  // Track the generation grid separately from the cropped MP4 and RIFE's
  // internal 128-pixel alignment. No second-card discount on serial Relay.
  const grid=!!spec.photoGrid;
  const w=grid?spec.nativeWidth:spec.width,h=grid?spec.nativeHeight:spec.height;
  return {frames:spec.frames,segments,modelFrames,outputFrames,pixels,relay:!spec.directE && !!(spec.samBytes||spec.motionBytes),motion:!spec.directE && !!spec.motionBytes,
    photoGrid:grid,renderPixels:w*h,rifePixels:grid?Math.ceil(w/128)*Math.ceil(h/128)*16384:pixels};
}

// Planning anchor from one completed E3 16 GB run (12 Dec 2026). No media,
// account or machine identifiers are required. Other cards are projections.
const reference={...work({frames:206,width:1080,height:1926}),h3:21.75435,rife:1.40413};

// Only share phases with an identified 60 FPS worker. An older E or
// Relay render never supplies a pose, H3, failure or lease-margin sample.
function phaseHistory(history,offer,spec){
  if(!spec.motionBytes)return [];
  return history.filter(({offer:o,spec:s,state,verified,phaseMs:p,elapsed})=>
    state==='done' && verified && positive(elapsed) && o?.memoryProfile===MEMORY_PROFILE &&
    o.compact16===offer.compact16 && (o.gpuCount??1)===(offer.gpuCount??1) &&
    positive(s?.frames) && positive(s.width) && positive(s.height) &&
    positive(p?.render) && positive(p.rife) && positive(p.transfer) &&
    Number.isFinite(p.encode??0) && (p.encode??0)>=0 &&
    (s.legacyRife60===true || s.revision===spec.revision && s.motionBytes===spec.motionBytes ||
      s.samBytes===samBytes && /^akatz-v1\.5-relay2-(photo-grid\.1|sam31-96ea3407)\+vast-rife60\.1$/.test(s.revision) ||
      /^akatz-native-1080-turbo8-(baseline-motion-v3|motion-calibration-v1)\+vast-rife60\.2(\.photo-identity\.1)?$/.test(s.revision)));
}

const sameMachine=(offer,j)=>offer.machineId && String(j.offer.machineId)===String(offer.machineId) && j.offer.name===offer.name;
function preferLocal(rows,offer){
  const local=rows.filter(j=>sameMachine(offer,j));
  return local.length?local:rows;
}
const withinFactorTwo=ratio=>ratio>=.5 && ratio<=2;
// One comparable host gets one vote against two votes for the cold plan.
// A matching machine has its own measured throughput. Never transfer a
// cache hit or a partial download to the next lease.
function calibratedSetup(offer,spec,peers,cold){
  const candidates=preferLocal(peers.filter(j=>{
    const p=j.preparation;
    const payload=p?.bytes/1e9/weightsGB(j.spec);
    return positive(j.phaseMs.boot) && positive(j.phaseMs.setup) && positive(j.offer.down) &&
      (sameMachine(offer,j) || withinFactorTwo(offer.down/j.offer.down)) &&
      (p ? p.complete && p.cold && payload>=.95 && payload<=1.1
        : sameMachine(offer,j));
  }),offer);
  if(!candidates.length)return {minutes:cold};
  const gb=weightsGB(spec);
  const times=candidates.map(j=>{
    const p=j.phaseMs, data=j.preparation;
    const setup=Math.max(p.setup,j.elapsed-p.render-p.rife-(p.encode||0)-p.transfer-p.boot);
    const model=Math.min(setup,data?.modelMs || setup);
    const install=Math.min(setup,data?.installMs || 0);
    const other=setup-Math.max(model,install);
    const sourceGB=data?data.bytes/1e9:weightsGB(j.spec);
    // Use the measured seconds per GB, penalizing slower networking.
    // A faster advertised link alone cannot promise a faster model server.
    const scaled=model*gb/sourceGB*Math.max(1,j.offer.down/offer.down);
    const wire=gb*8e6/offer.down, disk=positive(offer.diskBW)?gb*1e6/offer.diskBW:0;
    return (p.boot+other+Math.max(install,scaled,wire,disk))/minute;
  });
  const local=!!sameMachine(offer,candidates[0]);
  const weight=local?1:times.length/(times.length+2);
  return {minutes:cold*(1-weight)+median(times)*weight,samples:times.length,local};
}

function planRender(offer, target, rows, peers) {
  const dual=offer.gpuCount===2;
  const {segments,modelFrames,outputFrames,pixels}=target;
  const comparable=rows.filter(j=>j.offer.name===offer.name && j.offer.compact16===offer.compact16 &&
    positive(j.spec?.width) && positive(j.spec.height) && positive(j.spec.frames) &&
    positive(j.phaseMs?.render) && positive(j.phaseMs.rife) &&
    Number.isFinite(j.phaseMs.encode??0) && (j.phaseMs.encode??0)>=0);
  const sameCount=comparable.filter(j=>(j.offer.gpuCount??1)===(offer.gpuCount??1));
  const sameSize=sameCount.filter(j=>j.spec.width*j.spec.height===pixels && work(j.spec).renderPixels===target.renderPixels &&
    work(j.spec).rifePixels===target.rifePixels && j.spec.frames===target.frames &&
    work(j.spec).modelFrames===modelFrames);
  const onMachine=rows=>preferLocal(rows,offer);
  const exact=onMachine(sameSize);
  if(exact.length){
    // Dual-card wall time already includes concurrent RIFE and CPU encoding.
    const durations=exact.map(({phaseMs:p})=>(p.render+p.rife+(p.encode||0))/minute);
    return {samples:exact.length,renderMinutes:median(durations),
      tailMinutes:median(exact.map(({phaseMs:p})=>(p.rife+(p.encode||0))/minute))};
  }

  // Compare projected H3 work and 60 FPS output separately. A dual-card RIFE
  // measurement contains only the residual wait. It cannot price serial RIFE.
  // For two cards the tail depends on the number of segments. Across
  // segment counts prefer a measured serial pass and project its overlap.
  const dualPeers=dual?sameCount.filter(j=>(j.spec.h3Segments??segmentsFor(j.spec.frames))===segments):[];
  const serial=comparable.filter(j=>(j.offer.gpuCount??1)===1);
  const sameDual=dualPeers.length>0;
  const measured=onMachine(sameDual?dualPeers:serial);
  const h3Rows=measured.length?measured:onMachine(sameCount);
  // The per-card bandwidth is a rough proxy only. The listing's aggregate
  // DLPerf and vCPU count are not H3 throughput multipliers.
  const speed=offer.name==='RTX 5080'?1:Math.max(.55,Math.min(2.5,(offer.memoryBandwidth||1000)/1000));
  const factor=target.renderPixels/reference.renderPixels/speed;
  const rifeFactor=target.rifePixels/reference.rifePixels/speed;
  // Cold motion forecast only. Budget ten control blocks alongside fifty H3
  // blocks, plus one 1024px analysis pass. Replace with measurements once available.
  const poseMinutes=target.motion && !h3Rows.length ? (target.frames+1)*.18/60/speed : 0;
  const h3=h3Rows.length?median(h3Rows.map(j=>{
    const src=work(j.spec);
    return j.phaseMs.render/minute*(target.renderPixels/src.renderPixels)*(modelFrames/src.modelFrames);
  })):reference.h3*modelFrames/reference.modelFrames*factor/(offer.compact16?1:1.35)*(target.motion?1.2:1)+poseMinutes;
  // E v3 used overlapped RIFE on two cards. Only serial tails can be
  // compared with the current Motion Control worker.
  const shared=measured.length?[]:onMachine(peers.filter(j=>j.offer.name===offer.name &&
    (!dual || (!j.spec.directE && (j.spec.samBytes || j.spec.motionBytes))) &&
    withinFactorTwo(target.rifePixels/work(j.spec).rifePixels) &&
    withinFactorTwo(outputFrames/work(j.spec).outputFrames)));
  const tailRows=measured.length?measured:shared;
  const rife=tailRows.length?median(tailRows.map(j=>{
    const src=work(j.spec);
    return (j.phaseMs.rife+(j.phaseMs.encode||0))/minute*(target.rifePixels/src.rifePixels)*(outputFrames/src.outputFrames);
  })):reference.rife*outputFrames/reference.outputFrames*rifeFactor;
  // No second GPU work until the first segment is ready. Reserve the last
  // RIFE pass and limit overlap to time actually available after segment one.
  const overlap=!target.relay && dual && !sameDual && segments>1 ?
    Math.min(h3*(modelFrames-windowFrames)/modelFrames,rife*(segments-1)/segments) : 0;
  return {samples:0,scaledSamples:measured.length,h3Samples:h3Rows.length,fromSingle:dual && !sameDual && measured.length>0,
    ...(shared.length?{sharedRifeSamples:shared.length}:{}),...(poseMinutes?{poseMinutes}:{}),
    h3,rife,overlap,sameDual,renderMinutes:h3+rife-overlap};
}

export function estimateOffer(offer, spec, history=[]) {
  const {down,compact16,hour}=offer;
  // Add exactly the relevant models to each cold-start projection.
  const coldGB=baseColdGB+Math.ceil(extraBytes(spec)/1e8)/10;
  const readGB=spec.motionBytes ? Math.ceil(weightsGB(spec)*10)/10 : relayWeightsGB;
  const target=work(spec);
  // A single full timeline has no measured continuation or overlap time.
  if(['e-single-1','alissonerdx-native-v1'].includes(spec.eProfile))history=history.filter(j=>j.spec?.revision===spec.revision);
  const peers=phaseHistory(history,offer,spec);
  // Do not treat measurements from RGB editing as pose-control measurements.
  history=history.filter(j=>j.spec?.motionBytes===spec.motionBytes && !!j.spec?.samBytes===!!spec.samBytes &&
    !!j.spec?.photoGrid===!!spec.photoGrid && (!spec.motionBytes || j.spec?.revision===spec.revision));
  const prior=history.filter(j=>j.state==='done' && j.verified && j.offer?.memoryProfile===MEMORY_PROFILE);
  const host=prior.filter(j=>offer.machineId && String(j.offer.machineId)===String(offer.machineId) && j.offer.name===offer.name &&
    (!spec.motionBytes || ((j.offer.gpuCount??1)===(offer.gpuCount??1) && j.offer.compact16===offer.compact16)));
  const downloadMinutes=gb=>gb*8000/Math.max(10,down*.65)/60;
  const setups=host.filter(j=>positive(j.phaseMs?.boot) && positive(j.phaseMs.setup) &&
      (!spec.motionBytes || !j.preparation || j.preparation.cold && j.preparation.complete))
    .map(j=>{
      const p=j.phaseMs;
      // Include measured time from the rent request to boot. Do not add
      // render, delivery, release or delayed billing time a second time.
      const prep=p.boot+p.setup;
      const complete=positive(j.elapsed) && positive(p.render) && positive(p.rife) && positive(p.transfer);
      const missingBytes=Math.max(0,extraBytes(spec)-extraBytes(j.spec));
      const observed=(complete?Math.max(prep,j.elapsed-p.render-p.rife-(p.encode||0)-p.transfer):prep)/minute;
      // A fast historical setup must not conceal slower storage or networking
      // on the same host today. Count the slower of the two concurrent steps.
      const slowerLink=spec.motionBytes && positive(j.offer.down) && down<j.offer.down
        ? downloadMinutes(coldGB)-coldGB*8000/Math.max(10,j.offer.down*.65)/60:0;
      const slowerDisk=spec.motionBytes && positive(offer.diskBW) && j.offer.diskBW>offer.diskBW
        ? readGB*1000*(1/offer.diskBW-1/j.offer.diskBW)/60:0;
      return observed+downloadMinutes(missingBytes/1e9)+Math.max(0,slowerLink,slowerDisk);
    });
  // Initial Relay planning only. Ranged weights are read for SHA-256 checks
  // and again for loading. Model a single pass (cache may serve later reads).
  // Reads and downloads can overlap. Never add both or penalize a measured host.
  const diskReadMinutes=spec.photoGrid && !setups.length && positive(offer.diskBW)
    ? readGB*1000/offer.diskBW/60 : 0;
  const networkMinutes=downloadMinutes(coldGB);
  const setup=setups.length?{minutes:median(setups)}:calibratedSetup(offer,spec,peers,4+Math.max(networkMinutes,diskReadMinutes));
  const setupMinutes=setup.minutes;
  // Free traffic still takes rented time. Include the upload and MP4 check;
  // never include delays settling a bill or archiving after GPU release.
  const deliveries=host.filter(j=>positive(j.phaseMs?.transfer) && positive(j.spec?.frames) &&
    positive(j.spec.width) && positive(j.spec.height)).map(j=>{
    const src=work(j.spec);
    const slowdown=spec.motionBytes && positive(offer.up) && positive(j.offer.up)?Math.max(1,j.offer.up/offer.up):1;
    return j.phaseMs.transfer/minute*(target.outputFrames*target.pixels)/(src.outputFrames*src.pixels)*slowdown;
  });
  // If unmeasured, allow 5 seconds for handoff and 12 Mb/s of 1080p video
  // at 65% of the listing's uplink. A missing uplink assumes 100 Mb/s.
  const coldDelivery=(5+target.outputFrames/60*12*target.pixels/(1080*1920)/(.65*(positive(offer.up)?offer.up:100)))/60;
  const sharedDeliveries=deliveries.length?[]:preferLocal(peers.filter(j=>
    withinFactorTwo(target.pixels*target.frames/(j.spec.width*j.spec.height*j.spec.frames)) &&
    (sameMachine(offer,j) || positive(j.offer.up) && positive(offer.up) && withinFactorTwo(offer.up/j.offer.up))),offer);
  const projected=sharedDeliveries.map(j=>{
    const size=target.pixels*target.frames/(j.spec.width*j.spec.height*j.spec.frames);
    const link=positive(j.offer.up) && positive(offer.up)?Math.max(1,j.offer.up/offer.up):1;
    return j.phaseMs.transfer/minute*size*link;
  });
  const deliveryMinutes=deliveries.length?median(deliveries):projected.length?
    (sameMachine(offer,sharedDeliveries[0])?median(projected):(2*coldDelivery+projected.length*median(projected))/(2+projected.length)):coldDelivery;
  const {renderMinutes,...render}=planRender(offer,target,prior,peers);
  const comparable=j=>j.offer?.memoryProfile===MEMORY_PROFILE && (j.offer.gpuCount??1)===(offer.gpuCount??1) &&
    j.offer.name===offer.name && j.offer.compact16===compact16 && j.spec?.width===spec.width && j.spec.height===spec.height &&
    (j.spec.h3Segments??segmentsFor(j.spec.frames))===target.segments && Math.abs(j.spec.frames-spec.frames)<=spec.frames*.05;
  // Interrupted renders contribute warnings only, never a time to completion.
  const failed=history.filter(j=>j.state==='failed' && !j.verified && j.phaseMs?.render>0 && comparable(j));
  const missedMinutes=failed.filter(j=>failureType(j)==='timeout' &&
    j.started && j.deadline>j.started).reduce((m,j)=>Math.max(m,Math.round((j.deadline-j.started)/minute)),0);
  const interrupted=failed.some(j=>failureType(j)==='interrupted');
  // A failure on a different machine, manual cancellation, insufficient
  // balance or a lease timeout does not establish a hardware problem here.
  const sameHost=j=>offer.machineId && String(j.offer?.machineId)===String(offer.machineId) &&
    (j.offer.gpuCount??1)===(offer.gpuCount??1) && j.offer.name===offer.name;
  const successes=host.filter(j=>sameHost(j) && positive(j.spec?.frames) && positive(j.spec?.width) &&
    positive(j.spec?.height) && positive(j.phaseMs?.render) && positive(j.phaseMs.rife));
  const lastGood=successes.reduce((at,j)=>Math.max(at,j.started||0),0);
  const incidents=history.filter(j=>j.offer?.memoryProfile===MEMORY_PROFILE && sameHost(j) &&
    ['technical','interrupted','vram'].includes(failureType(j)));
  const hostFailures=incidents.filter(j=>j.started>lastGood).length;
  // Only compare like-for-like outcomes with their own original prediction.
  // Historical charges may arrive late. Never substitute a missing bill
  // with zero or multiply a new offer's rate by an old job's price.
  const similar=successes.filter(comparable);
  const times=similar.filter(j=>positive(j.elapsed) && positive(j.offer.estimatedSeconds))
    .map(j=>j.elapsed/(1000*j.offer.estimatedSeconds));
  const bills=similar.filter(j=>Number.isFinite(j.charges) && j.charges>=0 && positive(j.offer.estimatedCost))
    .map(j=>j.charges/j.offer.estimatedCost);
  const deviation=values=>values.length?Math.round((median(values)-1)*1000)/10:null;
  const performance={successes:successes.length,failures:incidents.length,
    timeSamples:times.length,timeDeltaPct:deviation(times),billSamples:bills.length,costDeltaPct:deviation(bills)};
  // A sample is evidence of a successful class, never a capacity ceiling.
  // Restrict OOM suppression to a matching card, host and render shape.
  const matches=tracksMemory(spec)?history.filter(j=>j.offer?.name===offer.name &&
    j.offer.memoryProfile===MEMORY_PROFILE && (j.offer.gpuCount??1)===(offer.gpuCount??1) &&
    Math.floor((j.offer.vram??0)+.5)===Math.floor(offer.vram+.5) &&
    j.spec?.nativeWidth===spec.nativeWidth && j.spec.nativeHeight===spec.nativeHeight &&
    j.spec.peakFrames===spec.peakFrames && j.spec.h3Segments===spec.h3Segments &&
    j.spec.photoWidth===spec.photoWidth && j.spec.photoHeight===spec.photoHeight):[];
  const proven=matches.filter(j=>j.verified && j.state==='done');
  const peaks=proven.flatMap(j=>j.sampledMiB?.h3??[]).filter(positive);
  const memory=tracksMemory(spec)?{
    successes:proven.length,observedMiB:peaks.length?Math.max(...peaks):null,
    failed:matches.some(j=>sameHost(j)&&failureType(j)==='vram'&&
      j.started>proven.filter(sameHost).reduce((t,p)=>Math.max(t,p.started),0))}:null;
  const estimate={...render,...(memory?{memory}:{}),...(spec.photoGrid?{photoGrid:true,renderPixels:target.renderPixels,rifePixels:target.rifePixels}:{}),hostFailures,performance,setupSamples:setups.length,deliverySamples:deliveries.length,
    ...(setup.samples?{sharedSetupSamples:setup.samples,sharedSetupLocal:setup.local,modelGB:readGB}:{}),
    ...(projected.length?{sharedDeliverySamples:projected.length}:{}),
    segments:target.segments,modelFrames:target.modelFrames,outputFrames:target.outputFrames,
    ...(diskReadMinutes>networkMinutes?{diskReadMinutes,readGB}:{}),
    coldGB,down,missedMinutes,interrupted};
  // Round only once to a second. Never turn a few seconds of delivery into
  // a full extra minute of credit, or charge twice for a two-card host.
  const estimatedSeconds=Math.ceil((setupMinutes+renderMinutes+deliveryMinutes)*60-1e-8);
  const minutes=Math.ceil(estimatedSeconds/60);
  if(spec.motionBytes){
    // Keep the central ETA intact. Compare completed runs to today's ETA,
    // not to a stale forecast whose error may already have been corrected.
    const exact=similar.filter(j=>j.spec.frames===spec.frames && positive(j.elapsed));
    const p90=values=>values.sort((a,b)=>a-b)[Math.ceil(values.length*.9)-1] || 0;
    const lead=exact.length<3?Math.max(30,Math.ceil(estimatedSeconds*.05)):15;
    const reserveSeconds=Math.max(lead,Math.ceil(p90(exact.map(j=>j.elapsed))/1000)-estimatedSeconds);
    const releaseSeconds=Math.max(5,Math.ceil(p90(exact.map(j=>j.releaseMs).filter(positive))/1000));
    const guardedSeconds=estimatedSeconds+reserveSeconds;
    const totalCost=Math.ceil((estimatedSeconds+releaseSeconds)*hour/3600*10000-1e-8)/10000;
    const guardedCost=Math.ceil((guardedSeconds+releaseSeconds)*hour/3600*10000-1e-8)/10000;
    estimate.safety={samples:exact.length,reserveSeconds,releaseSeconds,guardedSeconds,totalCost,guardedCost};
  }
  return {...offer,estimate,setupMinutes,renderMinutes,deliveryMinutes,estimatedSeconds,minutes,
    estimatedCost:Math.ceil(estimatedSeconds*hour/3600*10000-1e-8)/10000};
}

// A forecast never authorizes a rental, an extension, or a change of machine.
// Use fresh sampler measurements for the current window. Future windows retain
// their share of observed setup/decoding time and the padded frame count.
export function liveForecast(job, phases, now) {
  const {offer:o,state,progress:p,spec}=job;
  if(!job.started || job.releasedAt || job.verified || !(job.deadline>now) ||
     !positive(o?.hour) || !positive(o.estimatedSeconds) || !job.lastWorker ||
     now-job.lastWorker>120000 || now-Math.max(job.progressAt||0,job.stateChangedAt||0,job.started)>600000)
    return null;
  const spent=now-job.started, handoff=o.deliveryMinutes*minute, render=o.renderMinutes*minute;
  const tail=(o.estimate?.tailMinutes ?? (o.estimate?.rife-(o.estimate?.overlap||0)))*minute;
  const windowLength=['e-fl2va-1','e-single-1','alissonerdx-native-v1'].includes(spec?.eProfile)?spec.peakFrames:windowFrames;
  let left, basis='plan';
  if(state==='setup'){
    left=o.setupMinutes*minute-spent;
    if(left<=0)return null;
    left+=render+handoff;
  } else if(state==='render'){
    if(p?.stepMs>0 && p.segment>0 && p.segments===(spec.h3Segments??segmentsFor(spec.frames)) && p.max>=p.value){
      const target=work(spec);
      const prior=(p.segment-1)*windowLength;
      const current=Math.min(windowLength,target.modelFrames-prior);
      const future=Math.max(0,target.modelFrames-prior-current);
      const stepLeft=(p.max-p.value)*p.stepMs-(now-p.at);
      if(stepLeft<0 && p.value<p.max)return null;
      const projected=(render-tail)/target.modelFrames;
      const measured=p.max*p.stepMs/current;
      // Include pre-sampling and decoding, which a step timer alone omits.
      const pace=prior && p.baseline?.value===0 && job.phaseStarted ?
        Math.max(measured,(p.baseline.at-job.phaseStarted)/prior) : Math.max(projected,measured);
      left=Math.max(0,stepLeft)+future*pace+tail+handoff;
      basis='steps';
    } else if(spec.photoGrid && p?.segment>1 && p.segment<=p.segments && p.segments===spec.h3Segments){
      // The sampler restarts at each Relay window. Until two new steps have
      // completed, project from finished windows instead of reverting to the
      // cold quote. Use padded model frames so a short tail is not a full pass.
      const start=p.baseline?.at;
      if(p.baseline?.value!==0 || !positive(job.phaseStarted) || !(start>job.phaseStarted && start<=now))return null;
      const prior=(p.segment-1)*windowLength;
      const remaining=(work(spec).modelFrames-prior)*(start-job.phaseStarted)/prior-(now-start);
      if(remaining<=0)return null;
      left=remaining+tail+handoff;
      basis='windows';
    } else {
      const remaining=render-tail-(phases.render||0);
      if(remaining<=0)return null;
      left=remaining+tail+handoff;
    }
  } else if(state==='rife' || state==='transfer'){
    const elapsed=phases[state] || 0;
    const plan=state==='rife'?tail:handoff;
    let remain=plan-elapsed;
    if(p?.max>p?.value && p.value>0 && elapsed>=2000 && (state==='transfer' || o.gpuCount!==2)){
      // Dual RIFE reports frames produced *before* entering this phase.
      remain=(p.at-job.phaseStarted)*(p.max-p.value)/p.value-(now-p.at);
      basis=state;
    }
    if(remain<=0)return null;
    left=remain+(state==='rife'?handoff:0);
  }
  if(!positive(left) || !Number.isFinite(new Date(now+left).getTime()))return null;
  const finishAt=now+Math.ceil(left);
  return {basis,finishAt,exceedsLease:finishAt>job.deadline,
    total:Math.ceil((spent+left)*o.hour/3600000*1e4-1e-8)/1e4};
}
