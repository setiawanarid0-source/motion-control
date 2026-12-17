import test from 'node:test';
import {randomUUID} from 'node:crypto';
import {fl2vaQuote} from '../vast/fl2va.js';
import {execFileSync} from 'node:child_process';
import {bootstrap} from '../vast/startup.js';
import {mkdtempSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {createVastJobs} from '../vast/jobs.js';
import {texturePlan} from '../vast/original-e.js';
import assert from 'node:assert/strict';
import {createVastProvider,offerInfo,findGpuOptions,needs,fitsBudget,rentalWindowMs} from '../vast/provider.js';
import {fitsPhotoHardware,photoRequirements} from '../vast/photo-grid.js';
import {gpuBands,vramClass} from '../vast/gpu-market.js';

function akatzPlan(overrides={}){
  const {spec,graph}=texturePlan({photoWidth:768,photoHeight:1366,sourceWidth:478,sourceHeight:854,
    frames:360,hasAudio:true,...overrides});
  return {spec:{...spec,classMarket:true},graph,autoExtend:true};
}
const {spec}=akatzPlan();
const sample={id:1,machine_id:31,cpu_arch:'amd64',gpu_arch:'nvidia',gpu_name:'Test GPU',gpu_ram:24564,num_gpus:1,
  cpu_ram:65536,cpu_cores_effective:8,cpu_cores:64,inet_down:1000,inet_up:1000,disk_space:140,disk_bw:400,
  verification:'verified',reliability:.95,cuda_max_good:13,compute_cap:890,inet_down_cost:0,inet_up_cost:0,dph_total:.4};
const row=(id,gpu_ram=24564,hour=.4,extra={})=>({...sample,id,machine_id:id+100,gpu_ram,dph_total:hour,...extra});
const candidate=raw=>offerInfo(raw,spec);
const noHistory=()=>{throw Error('Legacy history must never affect Akatz')};
const choose=(offers,maxHour=null,maxMinutes=30,maxBudget=.35)=>
  findGpuOptions({search:async()=>offers,jobHistory:noHistory},spec,maxHour,maxMinutes,null,[],undefined,maxBudget);

function mockMarket(search){
  const calls=[];
  const market=createVastProvider(()=>'test',async (url,{method,body})=>{
    assert.equal(method,'POST');
    assert.match(url,/\/bundles$/);
    const q=JSON.parse(body);
    calls.push(q);
    const offers=search(q);
    return offers===429?Response.json({error:'throttled'},{status:429}):Response.json({offers});
  },noHistory,async()=>{});
  return {market,calls};
}
const byVram=(q,r)=>r.gpu_ram>=q.gpu_ram.gte && r.gpu_ram<=q.gpu_ram.lte;
function checkHostFilters(q){
  for(const key of ['cpu_ram','cpu_cores_effective','cpu_cores','disk_bw'])assert.equal(Object.hasOwn(q,key),false,key);
}
function checkQuery(q){
  assert.equal(q.num_gpus.eq,1);
  assert.ok(q.gpu_ram.gte>=15800 && q.gpu_ram.lte<=95999 && q.gpu_ram.gte<=q.gpu_ram.lte);
  checkHostFilters(q);
  assert.equal(q.inet_down.gte,500);
  assert.equal(q.inet_up.gte,500);
  assert.equal(q.disk_space.gte,140);assert.equal(q.allocated_storage,140);
  assert.equal(q.compute_cap.gte,800);assert.equal(q.cuda_max_good.gte,13);
  assert.equal(q.gpu_name,undefined);
  assert.equal(q.verified.eq,true);assert.equal(q.reliability.gte,.95);
  assert.equal(q.inet_up_cost.eq,0);assert.equal(q.inet_down_cost.eq,0);
  assert.equal(q.gpu_arch.eq,'nvidia');assert.equal(q.cpu_arch.eq,'amd64');
  assert.equal(q.type,'on-demand');assert.equal(q.rentable.eq,true);assert.equal(q.rented.eq,false);
}

test('only nominal 16 GB joins the prior 24 to sub-96 GB classes',()=>{
  assert.deepEqual([12288,15799,15800,16000,16376,16384,16385,20480,23499].map(vramClass),
    [null,null,16,16,16,16,null,null,null]);
  assert.deepEqual([23500,24564,28672,32000,32560,40960,48640,65536,81920,90112,96000,97887,98304,98305,131072,NaN]
    .map(vramClass), [24,24,28,32,32,40,48,64,80,88,null,null,null,null,null,null]);
  for(const name of ['A40','NVIDIA L40','L40S'])assert.equal(vramClass(46068,name),48,name);
  for(const name of ['Test GPU','RTX A4000','L40Super'])assert.equal(vramClass(46068,name),45,name);
  assert.equal(vramClass(40960,'A40'),40);
  const bands=gpuBands();
  assert.deepEqual(bands[0],{gte:15800,lte:16384});
  assert.equal(bands[1].gte,23500);assert.equal(bands.at(-1).lte,95999);
  for(let i=2;i<bands.length;i++)assert.equal(bands[i-1].lte+1,bands[i].gte);
  for(const settings of [spec,akatzPlan({frames:6,hasAudio:false}).spec,akatzPlan({photoWidth:1920,photoHeight:1080}).spec]){
    const limits=needs(settings);
    assert.equal(limits.vramMB,15800);
    assert.equal(limits.ramGiB,undefined);assert.equal(limits.cores,undefined);
    assert.equal(limits.diskGB,140);assert.equal(limits.diskBW,undefined);assert.equal(limits.maxVramMB,95999);
    assert.equal(limits.reliability,.95);
    assert.equal(limits.down,500);assert.equal(limits.up,500);
    assert.equal(limits.computeCap,800);assert.equal(limits.cuda,13);
    for(const gpu_ram of [15800,16376,16384])
      assert.equal(offerInfo({...sample,gpu_ram},settings)?.vramClass,16);
    assert.ok(offerInfo({...sample,gpu_ram:95999},settings));
    for(const gpu_name of ['RTX PRO 6000','NVIDIA RTX PRO 6000 Blackwell','Test 96GB'])
      assert.equal(offerInfo({...sample,gpu_name,gpu_ram:92160},settings),null);
    assert.ok(offerInfo({...sample,gpu_name:'RTX 6000 Ada',gpu_ram:49120},settings));
    for(const gpu_ram of [15799,16385,20480,23499,96000,97887,98304,98305])
      assert.equal(offerInfo({...sample,gpu_ram},settings),null);
  }
});

test('missing or downgraded required specs fail both on ingest and on a saved offer',async()=>{
  const eligible=candidate(sample);
  assert.ok(fitsPhotoHardware(eligible,spec));
  for(const patch of [
    {gpu_ram:15799},{gpu_ram:98305},{gpu_ram:131072},{gpu_ram:NaN},{num_gpus:2},{num_gpus:true},{gpu_arch:'amd'},
    {gpu_ram:8192,num_gpus:2,gpu_total_ram:16384},{gpu_ram:16384,num_gpus:2,gpu_total_ram:32768},
    {cpu_arch:'arm64'},
    {disk_space:139.99},{inet_down:499.99},{inet_up:499.99},{inet_down_cost:.2},{inet_up_cost:null},
    {internet_down_cost_per_tb:.01},{cuda_max_good:12.9},{compute_cap:799},{reliability:.9499},
    {reliability2:.9499},{reliability2:.99,reliability:.9499},{reliability:true},
    {verified:false},{verification:'unverified'},{verification:null},{is_bid:true},
    {rented:true},{rentable:false},{search:{totalHour:.5,gpuCostPerHour:.49,diskHour:.02}}
  ])for(const gpu_ram of [16376,24564])assert.equal(candidate({...sample,gpu_ram,...patch}),null,JSON.stringify(patch));
  for(const key of ['disk_space','inet_down','inet_up','verification','reliability','compute_cap','cuda_max_good','gpu_arch'])
    assert.equal(candidate({...sample,[key]:undefined}),null,key);
  const bad=[{classMarket:false},{verified:false},{gpuCount:2},{vramClass:48},{vram:96.01},{vramClass:128,vram:128},
    {id:null},{machineId:0},{name:''},{vram:'24'},{vramClass:16},{vram:16,vramClass:24},{vram:20,vramClass:16},
    {vram:97887/1024,vramClass:96},{vram:96,vramClass:96},
    {cpuArch:'arm64'},{disk:139.99},{up:499.99},{down:499.99},{cuda:12},{computeCap:799},{reliability:.9499}];
  for(const patch of bad)assert.equal(fitsPhotoHardware({...eligible,...patch},spec),false,JSON.stringify(patch));
  assert.equal((await choose(bad.map(p=>({...eligible,...p})))).offer,undefined);
});

const noCoreStats={cpu_cores_effective:undefined,cpu_cores:undefined};
test('16 GB competes separately by full hourly cost and must still qualify at recheck',async()=>{
  const fleet=[
    row(1,16376,.12,{gpu_name:'RTX 4060 Ti',search:{totalHour:.19,gpuCostPerHour:.12,diskHour:.07}}),
    row(2,16000,.16,{gpu_name:'RTX 5080',...noCoreStats,inet_down:500,inet_up:500}),
    row(3,24564,.22),row(4,24564,.21),
    row(5,16384,.05,{inet_up_cost:.01}),row(6,16384,.05,{inet_down_cost:.01}),
    row(7,20480,.04),row(8,8192,.03,{num_gpus:2,gpu_total_ram:16384})
  ];
  const {market,calls}=mockMarket(q=>fleet.filter(r=>byVram(q,r) && (!q.machine_id || r.machine_id===q.machine_id.eq)));
  const {choices}=await findGpuOptions(market,spec,null,60);
  assert.deepEqual(choices.map(o=>[o.vramClass,o.id,o.hour,o.comparison.eligible]),[[16,2,.16,2],[24,4,.21,2]]);
  const saved=JSON.parse(JSON.stringify(choices[0]));
  const checked=await market.search(spec,null,saved,60);
  assert.deepEqual(checked.map(o=>[o.id,o.vramClass,o.disk,o.down,o.up]),[[2,16,140,500,500]]);
  const original=fleet[1];
  for(const patch of [{inet_up_cost:.01},{inet_down_cost:.01},{reliability:.9499},
    {inet_up:499},{inet_down:499},{cuda_max_good:12.9},{compute_cap:799},{num_gpus:2},{gpu_ram:20480}]){
    fleet[1]={...original,...patch};
    await assert.rejects(market.search(spec,null,saved,60),
      e=>e.status===409 && e.providerIssue==='quoteChanged',JSON.stringify(patch));
  }
  calls.forEach(checkQuery);
});

test('Host RAM and core counts are optional across all Akatz classes and rechecks',async()=>{
  for(const gpu_ram of [16376,24564,32560,40536,49120,65536,81920,90112]){
    for(const cpu_ram of [undefined,null,0,Infinity,8*1024,54*1024,65535,65536]){
      const offer=candidate(row(1,gpu_ram,.19,{...noCoreStats,cpu_ram}));
      assert.ok(fitsPhotoHardware(offer,spec));
      assert.equal(offer.ram,Number.isFinite(cpu_ram) && cpu_ram>0?cpu_ram/1024:null);
    }
  }
  const fleet=[
    row(1,24564,.19,{cpu_ram:54*1024,cpu_cores_effective:2}),
    row(2,24564,.22),row(3,32560,.24,noCoreStats),
    row(4,49120,.33,{cpu_ram:65537,cpu_cores_effective:0,cpu_cores:0}),
    row(5,24564,.05,{...noCoreStats,cpu_ram:54*1024,inet_down_cost:.01}),
    row(6,32560,.08,{...noCoreStats,cpu_arch:'arm64'}),
    row(7,32560,.09,{cpu_ram:undefined}),row(8,49120,.1,{cpu_ram:0}),
    row(9,16376,.11,{cpu_ram:64000}),row(10,81920,.1,{cpu_ram:null}),
    row(11,32560,.01,{cpu_ram:undefined,inet_up_cost:.01})
  ];
  const {market,calls}=mockMarket(q=>fleet.filter(r=>!q.machine_id||r.machine_id===q.machine_id.eq));
  const result=await findGpuOptions(market,spec,null,60);
  assert.deepEqual(result.choices.map(o=>[o.vramClass,o.id,o.ram]),[
    [16,9,62.5],[24,1,54],[32,7,null],[48,8,null],[80,10,null]
  ]);
  const {compatible,rejected}=result.offer.comparison.scan;
  assert.equal(compatible,8);
  assert.equal(rejected.transfer,2);
  assert.equal(Object.hasOwn(rejected,'ram'),false);
  const {spec:measured}=akatzPlan({sourceWidth:1920,sourceHeight:1080,photoWidth:1920,photoHeight:1080});
  for(const choice of result.choices){
    const saved=JSON.parse(JSON.stringify(choice));
    assert.ok(fitsPhotoHardware(saved,measured));
    const inspected=await market.search(measured,null,saved,60);
    assert.deepEqual(inspected.map(o=>o.id),[saved.id]);
  }
  assert.equal(calls.filter(q=>q.machine_id).length,5);
  calls.forEach(checkQuery);
});

test('additional host RAM or cores do not win an otherwise identical hourly tie',async()=>{
  for(const extra of [{cpu_ram:262144},{cpu_cores_effective:32}]){
    const rows=[candidate(row(2,24564,.19,extra)),candidate(row(1,24564,.19))];
    for(const order of [rows,rows.slice().reverse()]){
      const {offer}=await choose(order);
      assert.equal(offer.comparison.eligible,2);
      assert.equal(offer.id,1);
    }
  }
});

test('GeForce hosts meeting 95% reliability compete by lowest free-transfer price per class',async()=>{
  // Replay observed 24 GB prices, disk speeds and reliability, plus synthetic 32 GB offers.
  const fleet=[
    row(1,24564,.240,{gpu_name:'RTX 3090',compute_cap:860,disk_bw:586,reliability:.9926}),
    row(2,24564,.426,{gpu_name:'RTX 4090',compute_cap:890,disk_bw:409,reliability:.972}),
    row(3,24564,.360,{gpu_name:'RTX 3090',compute_cap:860,disk_bw:3454,reliability:.959,reliability2:.959}),
    row(4,32560,.860,{gpu_name:'RTX 5090',compute_cap:1200,disk_bw:1600,reliability:.99}),
    row(5,32560,.810,{gpu_name:'RTX 5090',compute_cap:1200,disk_bw:400,reliability:.95,reliability2:.95}),
    row(6,24564,.110,{inet_down_cost:.01}),
    row(7,32560,.100,{inet_up_cost:.01}),
    row(8,24564,.090,{disk_space:139}),
    row(9,24564,.080,{reliability:.9499,reliability2:.99}),
    row(10,32560,.070,{reliability:.99,reliability2:.9499})
  ];
  const {market,calls}=mockMarket(q=>fleet.filter(r=>!q.machine_id || q.machine_id.eq===r.machine_id));
  const {choices}=await findGpuOptions(market,spec,null,60);
  assert.deepEqual(choices.map(o=>[o.vramClass,o.id,o.hour,o.comparison.eligible]),[
    [24,1,.240,3],[32,5,.810,2]
  ]);
  for(const raw of fleet.slice(0,5)){
    const saved=candidate(raw);
    assert.ok(fitsPhotoHardware(saved,spec));
    const [verified]=await market.search(spec,null,saved,60);
    assert.deepEqual([verified.id,verified.diskBW,verified.reliability],[raw.id,raw.disk_bw,raw.reliability]);
  }
  const original=fleet[0];
  for(const patch of [{reliability:.9499,reliability2:.99},{reliability2:.9499},
    {inet_down_cost:.01},{inet_up_cost:.01},{internet_down_cost_per_tb:.01},{internet_up_cost_per_tb:.01}]){
    fleet[0]={...original,...patch};
    await assert.rejects(market.search(spec,null,choices[0],60),
      error=>error.status===409 && error.providerIssue==='quoteChanged');
  }
  calls.forEach(checkQuery);
});

test('GeForce and data center cards compete by full hourly price within each VRAM class',async()=>{
  // Replay the observed GeForce prices and speeds, alongside synthetic data center offers.
  const fleet=[
    row(1,24564,.294,{gpu_name:'RTX 3090',compute_cap:860,inet_down:693,inet_up:683}),
    row(2,24564,.426,{gpu_name:'RTX 4090',compute_cap:890,inet_down:1095,inet_up:910}),
    row(3,24564,.493,{gpu_name:'RTX 4090',compute_cap:890,inet_down:893,inet_up:901}),
    row(4,32560,.840,{gpu_name:'RTX 5090',compute_cap:1200,inet_down:430,inet_up:585}),
    row(5,32560,.973,{gpu_name:'RTX 5090',compute_cap:1200,inet_down:614,inet_up:646}),
    row(6,32560,1.013,{gpu_name:'RTX 5090',compute_cap:1200,inet_down:689,inet_up:875}),
    row(7,40536,.49,{gpu_name:'A100 PCIE',compute_cap:800,inet_down:500,inet_up:500}),
    row(8,46068,.36,{gpu_name:'A40',compute_cap:860}),
    row(9,46068,.34,{gpu_name:'L40S',compute_cap:890,search:{totalHour:.39,gpuCostPerHour:.34,diskHour:.05}}),
    row(10,81920,.74,{gpu_name:'A100 SXM4',compute_cap:800}),
    row(11,81559,.95,{gpu_name:'H100 SXM',compute_cap:900}),
    row(12,24564,.12,{gpu_name:'RTX 3090',compute_cap:860,inet_down_cost:.01}),
    row(13,81190,.49,{gpu_name:'A100 SXM4',compute_cap:800,inet_up_cost:.01}),
    row(14,49140,.41,{gpu_name:'RTX 6000 Ada',compute_cap:890})
  ];
  const {market,calls}=mockMarket(q=>fleet.filter(r=>!q.machine_id || q.machine_id.eq===r.machine_id));
  const {choices}=await findGpuOptions(market,spec,null,60);
  assert.deepEqual(choices.map(o=>[o.vramClass,o.name,o.hour,o.comparison.eligible]),[
    [24,'RTX 3090',.294,3],[32,'RTX 5090',.973,2],[40,'A100 PCIE',.49,1],
    [48,'A40',.36,3],[80,'A100 SXM4',.74,2]
  ]);
  assert.equal(choices.find(o=>o.name==='A40').vram*1024,46068);
  for(const selected of choices){
    const checked=await market.search(spec,null,selected,60);
    assert.deepEqual(checked.map(o=>[o.id,o.hour,o.ingress,o.egress]),[[selected.id,selected.hour,0,0]]);
  }
  calls.forEach(checkQuery);
});

test('one cheapest hourly ask in every qualified class, no old history, time prediction, or five-item cap',async()=>{
  const rows=[
    row(1,24564,.25,{search:{totalHour:.42,gpuCostPerHour:.25,diskHour:.17}}),
    row(2,24564,.40),
    row(3,24564,.41,{reliability:1,disk_bw:4500,dlperf:900}),
    row(4,24564,.40,{reliability:.99}),
    row(5,32560,.7),row(6,32560,.55),
    row(7,40960,.62),row(8,49120,.32),row(9,65536,.33),row(10,81920,.81),row(11,90112,.95)
  ].map(candidate);
  for(const order of [rows,rows.slice().reverse(),[...rows.slice(3),...rows.slice(0,3)]]){
    const q=await choose(order,null,30,.15);
    assert.deepEqual(q.choices.map(o=>o.vramClass),[24,32,40,48,64,80,88]);
    assert.deepEqual(q.choices.map(o=>o.id),[4,6,7,8,9,10,11]);
    assert.equal(q.offer,q.choices[0]);assert.equal(q.offer.comparison.nearby,3);
    for(const o of q.choices)for(const name of ['estimate','estimatedCost','estimatedSeconds','recommendation','minutes'])
      assert.equal(Object.hasOwn(o,name),false,name);
  }
  assert.deepEqual((await choose(rows,.4)).choices.map(o=>o.vramClass),[24,48,64]);
});

test('Akatz searches and rechecks the full VRAM range without a default hourly ceiling',async()=>{
  const fleet=[row(1,24564,.81),row(2,24564,.65),row(3,95999,2.49),row(4,96000,.01)];
  const {market,calls}=mockMarket(q=>fleet.filter(r=>byVram(q,r) &&
    (!q.machine_id || q.machine_id.eq===r.machine_id)));
  const q=await findGpuOptions(market,spec,null,60);
  assert.deepEqual(q.choices.map(o=>o.id),[2,3]);
  assert.equal(rentalWindowMs(q.choices[1],60,undefined),3600000);
  const rechecked=await market.search(spec,null,q.choices[1],60);
  assert.deepEqual(rechecked.map(o=>o.id),[3]);
  assert.ok(calls.some(query=>query.machine_id));
  for(const query of calls){
    checkQuery(query);
    assert.equal(query.dph_total,undefined);
    assert.deepEqual(query.duration,{gte:3600});
  }
});

test('the Akatz compute and network floors do not leak into legacy searches',async()=>{
  const {market,calls}=mockMarket(()=>[]);
  await market.search({width:512,height:512,frames:24},null,undefined,60);
  assert.ok(calls.length>0);
  for(const q of calls){
    assert.equal(q.compute_cap.gte,890);
    assert.equal(q.cuda_max_good.gte,13);
    assert.equal(q.cpu_ram,undefined);
    assert.equal(q.inet_down,undefined);
    assert.equal(q.inet_up,undefined);
  }
});

test('the first response covers all classes and IDs are counted independently of eligibility',async()=>{
  const {market,calls}=mockMarket(q=>[
    row(1,32560,.49,{id:'1'}),row(1,32560,.49),row(2,81920,.99),
    row(3,32560,.29,{id:'invalid'}),row(4,32560,.11,{inet_up:12}),
    row(5,24564,.11,{disk_space:50}),row(6,24564,.11,{duration:50})
  ].filter(r=>byVram(q,r)));
  const result=await findGpuOptions(market,spec,null,60);
  assert.equal(calls.length,1);
  assert.deepEqual(calls[0].gpu_ram,{gte:15800,lte:95999});
  assert.deepEqual(result.choices.map(c=>c.id),[1,2]);
  const scan=result.offer.comparison.scan;
  assert.equal(scan.received,6);
  assert.equal(scan.compatible,2);
  assert.deepEqual(scan.rejected,{transfer:0,invalid:1,network:1,disk:1,availability:1,hardware:0});
});

test('Vast throttling is an error and never an empty result',async()=>{
  const {market,calls}=mockMarket(()=>429);
  await assert.rejects(findGpuOptions(market,spec,null,60),e=>e.providerStatus===429);
  assert.equal(calls.length,1);
});

test('empty list distinguishes unconfirmed and paid transfers without exposing those offers',async()=>{
  const {market,calls}=mockMarket(q=>q.inet_down_cost?[]:[row(1,24564,.1,{inet_down_cost:.5}),row(2,32560,.2,{inet_up_cost:undefined})]);
  const result=await findGpuOptions(market,spec,null,60);
  // The comparison sees paid and unknown rates only. Neither can be selected.
  assert.deepEqual(calls.map(q=>[q.inet_down.gte,q.inet_up.gte,q.gpu_ram.lte]),[[500,500,95999],[500,500,95999]]);
  checkQuery(calls[0]);assert.equal(calls[1].inet_down_cost,undefined);
  calls.forEach(checkHostFilters);
  assert.equal(result.offer,undefined);
  assert.deepEqual(result.availability.scan.otherRates,{checked:2,paid:1,missing:1});
  assert.equal(result.availability.scan.received,0);
  assert.deepEqual(result.alternatives,[]);
});

test('a zero-result Vast query recovers only independently verified free asks from the existing comparison',async()=>{
  const fallback=[
    row(1,24564,.294,{gpu_name:'RTX 3090',compute_cap:860,inet_down:693,inet_up:683}),
    row(2,24564,.20,{inet_up_cost:.01}),row(3,24564,.12,{inet_down_cost:null}),
    row(4,32560,.29,{gpu_name:'RTX 5090',inet_down:499}),row(5,81920,.4,{compute_cap:750}),
    row(6,24564,.11),row(6,24564,.11,{id:'6',internet_down_cost_per_tb:.05}),
    row(7,32560,.21),row(7,32560,.22),row(8,98304,.05),
    row(9,16376,.11,{cpu_ram:65535}),row(10,24564,.11,{cpu_ram:undefined})
  ];
  const {market,calls}=mockMarket(q=>q.inet_down_cost?[]:fallback);
  const result=await findGpuOptions(market,spec,null,60);
  assert.deepEqual(result.choices.map(c=>[c.id,c.hour]),[[9,.11],[10,.11]]);
  assert.equal(calls.length,2);
  const {inet_down_cost,inet_up_cost,...base}=calls[0];
  assert.deepEqual(calls[1],base);
  assert.equal(result.offer.comparison.scan.requests,2);
  assert.equal(result.offer.comparison.scan.rejected.transfer,3);
  assert.equal(result.offer.comparison.scan.rejected.invalid,1);
  assert.equal(result.offer.comparison.scan.compatible,3);
  calls.forEach(checkHostFilters);
  const blocked=mockMarket(q=>q.inet_down_cost?[{...fallback[0],inet_up_cost:.01}]:[fallback[0]]);
  assert.equal((await findGpuOptions(blocked.market,spec,null,60)).offer,undefined);
  const limited=mockMarket(q=>q.inet_down_cost?[]:429);
  const partial=await findGpuOptions(limited.market,spec,null,60);
  assert.ok(partial.availability.incomplete && partial.availability.scan.throttled);
  assert.equal(limited.calls.length,2);
});

test('A locally rejected page still checks new free offers and never revives a blocked ID',async()=>{
  const free=row(2,24564,.25,{inet_down:2800,inet_up:2150,disk_bw:undefined});
  const {market,calls}=mockMarket(q=>q.inet_down_cost
    ?[row(1,20480,.1),row(3,24564,.12,{inet_up_cost:.5})]
    :[row(1,24564,.1),free,row(3,24564,.12),row(4,24564,.08,{inet_down_cost:.05})]);
  const result=await findGpuOptions(market,spec,null,60);
  assert.deepEqual(result.choices.map(o=>o.id),[2]);
  assert.equal(calls.length,2);
  assert.equal(result.offer.comparison.scan.requests,calls.length);
  assert.equal(result.offer.comparison.scan.incomplete,false);
});

test('A full page of paid comparisons cannot certify there are no free GPUs',async()=>{
  const paid=Array.from({length:64},(_,i)=>row(i+1,24564,.1,{inet_up_cost:.5}));
  const {market,calls}=mockMarket(q=>q.inet_down_cost?[]:[...paid,row(65)].slice(0,q.limit));
  const result=await findGpuOptions(market,spec,null,60);
  assert.equal(calls.length,2);
  assert.equal(result.offer,undefined);
  assert.equal(result.availability.incomplete,true);
  const {full,capped,otherRates}=result.availability.scan;
  assert.deepEqual([full,capped,otherRates.paid],[1,1,64]);
});

test('network rejections use both floors and still distinguish incompatible GPUs and short availability',async()=>{
  const {market}=mockMarket(()=>[
    row(1,24564,.2,{...noCoreStats,inet_down:1000,compute_cap:750}),
    row(2,24564,.2,{...noCoreStats,inet_down:1001,duration:45}),
    row(3,32560,.3,{...noCoreStats,inet_down:499}),row(4,24564,.15,{inet_up:499})]);
  const result=await findGpuOptions(market,spec,null,60);
  assert.equal(result.offer,undefined);
  assert.deepEqual(result.availability.scan.rejected,{transfer:0,invalid:0,network:2,disk:0,availability:1,hardware:1});
});

test('a single pass compares all speeds from 500 Mbps and refuses excluded rows even if Vast ignores filters',async()=>{
  const fleet=[
    row(1,24564,.25),row(2,24564,.45,{inet_down:4300,inet_up:4000}),
    row(3,32560,.31,{inet_down:1101.8,inet_up:1058.3}),row(4,49120,.61,{inet_down:2000}),
    row(5,24564,.05,{inet_down:499.99}),row(6,32560,.05,{inet_down:3000,inet_up:499.99}),
    row(7,32560,.05,{inet_down:1700,inet_up_cost:.1}),row(8,24564,.05,{inet_down_cost:null}),
    row(9,96000,.01),row(10,97887,.01),row(11,98304,.01),row(12,98305,.01)];
  for(const order of [fleet,fleet.slice().reverse()]){
    const {market,calls}=mockMarket(()=>order);
    const q=await findGpuOptions(market,spec,null,60);
    assert.equal(calls.length,1);
    checkQuery(calls[0]);
    assert.deepEqual(q.choices.map(o=>[o.vramClass,o.id,o.down,o.up]),[[24,1,1000,1000],[32,3,1101.8,1058.3],[48,4,2000,1000]]);
    assert.equal(q.offer.comparison.eligible,2);
    assert.equal(q.offer.comparison.scan.compatible,4);
    for(const o of q.choices){
      assert.ok(fitsPhotoHardware(o,spec));
      assert.equal(o.transferEstimate,0);
      assert.equal(o.downloadFallback,undefined);
    }
  }
});

test('a cheaper 500 Mbps host wins over gigabit hosts but even one direction below 500 fails recheck',async()=>{
  const fleet=[
    row(1,24564,.11,{inet_down:500,inet_up:500}),
    row(2,24564,.09,{inet_down:499.99,inet_up:5000}),
    row(3,24564,.10,{inet_down:5000,inet_up:499.99}),
    row(4,24564,.19,{inet_down:1000,inet_up:1000})
  ];
  const {market,calls}=mockMarket(q=>fleet.filter(o=>!q.machine_id || o.machine_id===q.machine_id.eq));
  const result=await findGpuOptions(market,spec,null,60);
  assert.deepEqual(result.choices.map(o=>o.id),[1]);
  assert.equal(result.offer.comparison.scan.rejected.network,2);
  Object.assign(fleet[0],{inet_up:499.99,dph_total:.09});
  await assert.rejects(market.search(spec,null,result.offer,60),
    e=>e.status===409 && e.providerIssue==='quoteChanged');
  assert.deepEqual(calls.map(q=>q.machine_id?.eq),[undefined,101]);
  calls.forEach(checkQuery);
});

test('a near miss reports the limiting direction and never enters the choices',async()=>{
  for(const direction of ['down','up']){
    const {market}=mockMarket(q=>q.inet_down_cost?[row(1,24564,.3,{['inet_'+direction]:499.9})]:[]);
    const result=await findGpuOptions(market,spec,null,60);
    assert.equal(result.offer,undefined);
    const {closest}=result.availability.scan;
    assert.equal(closest.direction,direction);assert.equal(closest[direction],499.9);
    assert.equal(closest.required,500);assert.equal(closest.vramClass,24);
  }
});

test('partial and malformed scans do not start another speed tier',async()=>{
  const {market,calls}=mockMarket(q=>q.gpu_ram.gte>15800?429:Array(64).fill({...sample,inet_down:399}));
  const result=await findGpuOptions(market,spec,null,60);
  assert.equal(result.offer,undefined);
  assert.equal(result.availability.scan.throttled,true);
  assert.equal(calls.length,2);calls.forEach(checkQuery);
  const invalid=mockMarket(()=>[null]);
  const raw=await invalid.market.search(spec,null,undefined,60);
  assert.equal(raw.audit.malformed,1);
  assert.equal(invalid.calls.length,2);
  assert.equal(raw.audit.requests,2);
  for(const q of invalid.calls)assert.deepEqual([q.inet_down.gte,q.inet_up.gte],[500,500]);
});

function mockJobs(t,fleet){
  const dir=mkdtempSync(join(tmpdir(),'gpu-recheck-'));
  t.after(()=>rmSync(dir,{recursive:true,force:true}));
  const {market,calls}=mockMarket(q=>fleet.filter(r=>!q.machine_id || r.machine_id===q.machine_id.eq));
  const rented=[];
  const jobs=createVastJobs({provider:{...market,rent:async offer=>{rented.push(offer);return 101;}},
    dir,origin:'https://example.org',watch:false});
  return {market,calls,jobs,rented};
}

const badArgs=(msg,extra={})=>Response.json({success:false,error:'invalid_args',msg,...extra},{status:400});
const invalidId="error 400/3467: Invalid args: 'id' is required and must be a valid offer ID";
const tooLong='error 400/3471: Invalid args: len(args) > 1024';

// Exercise the actual adapter and durable job store, with no network or real key.
async function rentalFixture(t,respond) {
  const dir=mkdtempSync(join(tmpdir(),'gpu-invalid-'));
  t.after(()=>rmSync(dir,{recursive:true,force:true}));
  const fleet=[row(42,24564,.30),row(77,24564,.35)];
  const puts=[],reads=[];
  const provider=createVastProvider(()=>'fixture-secret',async(url,init)=>{
    const body=JSON.parse(init.body);
    if(init.method==='POST' && url.endsWith('/bundles')){
      reads.push(body);
      return Response.json({offers:fleet.filter(r=>!body.machine_id || body.machine_id.eq===r.machine_id)});
    }
    assert.equal(init.method,'PUT');
    const id=Number(/\/asks\/(\d+)$/.exec(url)[1]);
    puts.push({id,body});
    return respond(puts.length);
  },noHistory,async()=>{});
  const config={dir,origin:'https://example.org',watch:false,provider};
  const jobs=createVastJobs(config),plan=akatzPlan();
  const offers=await findGpuOptions(provider,plan.spec,null,60);
  const j=jobs.createQuote({...plan,...offers,maxMinutes:60,sourceId:'media',
    photo:{key:'kept.jpg'},video:{key:'kept.mp4'}});
  return {jobs,j,puts,reads,fleet,provider,graph:plan.graph,restart:()=>createVastJobs(config)};
}

test('unclassified 400s with a message and missing success return choices instead of a failed video',async t=>{
  const logged=[];
  t.mock.method(console,'warn',(...args)=>logged.push(args));
  for(const reply of [
    {success:false,error:'invalid_args',msg:'Invalid args'},
    {success:false,error:'invalid_args',msg:'Invalid args: fixture-secret VANTA_JOB_TOKEN'},
    {error:'invalid_args',msg:'Invalid request'},
    {error:'invalid_args'},
    {error:'invalid_args',success:false,msg:{reason:'fixture-secret'}}
  ]){
    const f=await rentalFixture(t,n=>n===1?Response.json(reply,{status:400}):Response.json({new_contract:123}));
    const {j,jobs,puts}=f;
    await Promise.all([jobs.generate(j,1,false,42),jobs.generate(j,1,false,42)]);
    assert.equal(j.state,'quoted',j.error);assert.equal(j.quoteVersion,2);
    assert.equal(j.lastRejection.offerId,42);assert.equal(j.lastRejection.machineId,142);
    assert.deepEqual(j.choices.map(o=>o.id),[77]);assert.equal(puts.length,1);
    assert.equal(jobs.publicJob(j).estimatedRental,0);assert.equal(jobs.publicJob(j).billedMs,0);
    assert.ok(!j.started && !j.instance && !j.deadline && !j.tokenHash && !j.error);
    assert.deepEqual(jobs.graph(j),f.graph);
    assert.match(j.notice,/400 invalid_args/);assert.doesNotMatch(j.notice,/kedaluwarsa|sudah diambil/);
    assert.doesNotMatch(JSON.stringify([logged,j,jobs.publicJob(j)]),/fixture-secret|VANTA_JOB_TOKEN/);
    const fresh=f.restart(),q=fresh.get(j.id);
    await assert.rejects(fresh.generate(q,1,false,42),{status:409});
    await assert.rejects(fresh.generate(q,2,false,42),{status:409});
    assert.equal(puts.length,1);assert.equal(q.sourceId,'media');
    await fresh.generate(q,2,false,77);
    assert.deepEqual(puts.map(o=>o.id),[42,77]);assert.equal(q.state,'boot');
    assert.equal(q.deadline-q.started,3600000);
    assert.equal(q.offer.hour,.35);assert.equal(q.offer.transferEstimate,0);
    assert.deepEqual(puts[1].body.args,puts[0].body.args);
  }
});

test('message and detail variants handle a known ask or length rejection and keep field errors specific',async t=>{
  for(const [payload,issue] of [
    [{message:invalidId},'invalidOffer'],
    [{msg:'Invalid args',detail:tooLong},'commandLength'],
    [{msg:'Invalid args',message:"Invalid args: 'disk' fixture-secret"},'invalidRequest'],
    [{detail:'Invalid args: env fixture-secret'},'invalidRequest']
  ]){
    const {jobs,j,puts}=await rentalFixture(t,()=>badArgs(undefined,payload));
    await jobs.generate(j,1,false,42);
    assert.equal(puts.length,1);assert.equal(j.lastRejection.issue,issue);
    if(issue==='invalidRequest'){
      assert.equal(j.state,'failed');assert.match(j.error,/parameter (disk|env)/);
    }else{
      assert.equal(j.state,'quoted');assert.equal(j.offer.id,issue==='invalidOffer'?77:42);
      assert.equal(!!j.shortCommand,issue==='commandLength');
    }
    assert.doesNotMatch(JSON.stringify(j),/fixture-secret/);
  }
});

test('a refusal does not block other media or resurrect the ask on a fresh search of the same source',async t=>{
  const f=await rentalFixture(t,()=>badArgs('Invalid args'));
  await f.jobs.generate(f.j,1,false,42);
  const jobs=f.restart();
  const next=await jobs.marketOptions('media',f.j.spec,60);
  assert.deepEqual([...next.rejectedAskIds],[42]);
  assert.deepEqual(next.choices.map(o=>o.id),[77]);
  const normal=await jobs.marketOptions('other',f.j.spec,60);
  assert.equal(normal.offer.id,42);
  const stale=jobs.createQuote({...akatzPlan(),...normal,maxMinutes:60,sourceId:'media'});
  await jobs.generate(stale,1,false,42);
  assert.equal(stale.offer.id,77);assert.ok(!stale.started);
  assert.equal(f.puts.length,1);
  jobs.save(jobs.get(f.j.id),{lastRejection:{...f.j.lastRejection,at:Date.now()-301000}});
  assert.equal((await jobs.marketOptions('media',f.j.spec,60)).offer.id,42);
});

test('the stored generic failure from the prior release prefers a new ask once, never hiding a whole tier',async t=>{
  const f=await rentalFixture(t,()=>assert.fail('read-only recovery'));
  f.jobs.save(f.j,{state:'failed',started:Date.now()-600000,releasedAt:Date.now()-599000,
    error:'Vast.ai menolak pengaturan sewa (400 invalid_args).',definitelyRejected:true,
    lastRejection:{code:'invalid_args',issue:'invalidRequest',status:400,at:Date.now()-599000}});
  const jobs=f.restart(),snapshot=JSON.stringify(jobs.get(f.j.id));
  const backup=f.fleet.pop();
  f.fleet.push(row(53,32560,.60));
  let result=await jobs.marketOptions('media',f.j.spec,60);
  assert.deepEqual(result.choices.map(o=>o.id),[42,53]);assert.equal(result.rejectedAskIds.size,0);
  f.fleet.push(backup);
  const reads=f.reads.length;
  result=await jobs.marketOptions('media',f.j.spec,60);
  assert.equal(f.reads.length,reads+1);assert.deepEqual(result.choices.map(o=>o.id),[77,53]);
  assert.equal(result.rejectedAskIds.has(42),true);
  const fresh=jobs.createQuote({...akatzPlan(),...result,maxMinutes:60,sourceId:'media'});
  assert.deepEqual(fresh.rejectedAskIds,[42]);assert.equal(jobs.publicJob(fresh).estimatedRental,0);
  assert.equal((await jobs.marketOptions('media',f.j.spec,60)).offer.id,42);
  assert.equal(JSON.stringify(jobs.get(f.j.id)),snapshot);
  assert.equal(f.puts.length,0);
});

test('a rejected ask in another tab stays blocked if it reappears in the fallback search',async t=>{
  const f=await rentalFixture(t,()=>badArgs('Invalid args'));
  const {jobs,j,provider,puts}=f;
  const other=jobs.createQuote({...akatzPlan(),offer:j.offer,choices:j.choices,maxMinutes:60,sourceId:j.sourceId});
  const search=provider.search;
  let once=true;
  provider.search=async(...args)=>{
    if(once && args[2]){
      once=false;
      await jobs.generate(j,1,false,42);
      return [];
    }
    return search(...args);
  };
  await jobs.generate(other,1,false,42);
  assert.equal(puts.length,1);
  assert.equal(other.state,'quoted');assert.equal(other.offer.id,77);
  assert.ok(!other.started);assert.deepEqual(other.rejectedAskIds,[42]);
});

test('ambiguous contract information never offers a second paid request',async t=>{
  for(const extra of [{instance_id:123},{contract_id:234},{new_contract:123},{success:true}]){
    const {j,jobs,puts,reads}=await rentalFixture(t,()=>badArgs('Invalid args',extra));
    await jobs.generate(j,1,false,42);
    assert.equal(j.state,'reconcile');assert.ok(j.tokenHash && j.started && !j.releasedAt);
    await jobs.generate(j,1,false,42);
    assert.equal(puts.length,1);assert.equal(reads.length,2);
  }
});

test('400/3467 keeps the source and requires a new selection, including after restart',async t=>{
  const f=await rentalFixture(t,n=>n===1?badArgs(invalidId):Response.json({success:true,new_contract:123}));
  const {jobs,j,puts}=f;
  await Promise.all([jobs.generate(j,1,false,42),jobs.generate(j,1,false,42)]);
  assert.deepEqual(puts.map(x=>x.id),[42]);
  assert.equal(j.state,'quoted');assert.equal(j.quoteVersion,2);assert.match(j.notice,/400\/3467/);
  assert.deepEqual(j.choices.map(o=>o.id),[77]);assert.equal(j.lastRejection.issue,'invalidOffer');
  assert.equal(j.tokenHash,null);assert.ok(!j.started && !j.instance && !j.deadline);
  assert.equal(jobs.publicJob(j).billedMs,0);assert.equal(jobs.publicJob(j).estimatedRental,0);
  assert.deepEqual(jobs.graph(j),f.graph);
  assert.deepEqual([j.photo.key,j.video.key,j.sourceId],['kept.jpg','kept.mp4','media']);
  const next=f.restart(),saved=next.get(j.id);
  for(const [version,id] of [[1,42],[2,42],[2,undefined]])
    await assert.rejects(next.generate(saved,version,false,id),{status:409});
  assert.equal(puts.length,1);
  await Promise.all([next.generate(saved,2,false,77),next.generate(saved,2,false,77)]);
  assert.deepEqual(puts.map(x=>x.id),[42,77]);assert.equal(saved.instance,123);
  assert.equal(saved.deadline-saved.started,3600000);
  assert.equal(saved.offer.hour,.35);assert.equal(saved.offer.transferEstimate,0);
});

test('a refused ask cannot slip back through a subsequent same-host recheck',async t=>{
  const f=await rentalFixture(t,()=>badArgs(invalidId));
  const {jobs,j,puts,fleet}=f;
  fleet[1].machine_id=fleet[0].machine_id;
  await jobs.generate(j,1,false,42);
  assert.equal(j.offer.id,77);
  fleet.pop();
  await jobs.generate(j,2,false,77);
  assert.equal(puts.length,1);assert.ok(!j.started);assert.equal(j.state,'expired');
  assert.equal(j.choices,null);
});

test('definite 400 without details offers alternatives without claiming the original ask expired',async t=>{
  const {jobs,j,puts}=await rentalFixture(t,()=>badArgs(undefined));
  await jobs.generate(j,1,false,42);
  assert.match(j.notice,/tanpa menyebutkan/);assert.doesNotMatch(j.notice,/kedaluwarsa|sudah tidak tersedia/);
  assert.equal(j.offer.id,77);assert.equal(puts.length,1);assert.ok(!j.started);
  await jobs.generate(j,2,false,77);
  assert.equal(j.state,'expired');assert.equal(j.choices,null);assert.ok(!j.started);
  assert.equal(puts.length,2);
});

test('an unavailable search after a confirmed rejection does not become an uncertain lease',async t=>{
  const f=await rentalFixture(t,()=>{
    f.provider.search=async()=>{throw Error('fixture-secret')};
    return badArgs(invalidId);
  });
  await f.jobs.generate(f.j,1,false,42);
  assert.equal(f.j.state,'expired');assert.ok(f.j.availability.incomplete);
  assert.match(f.j.notice,/Pencarian ulang gagal/);assert.ok(!f.j.started);
  assert.equal(f.puts.length,1);assert.equal(f.j.quoteVersion,2);
  assert.doesNotMatch(JSON.stringify(f.j),/fixture-secret/);
});

test('400/3471 shortens only the command after new approval, with identical Python and no automatic retries',async t=>{
  const {jobs,j,puts,restart}=await rentalFixture(t,()=>badArgs(tooLong));
  await jobs.generate(j,1,false,42);
  assert.equal(puts.length,1);assert.ok(!j.started);assert.match(j.notice,/400\/3471/);
  assert.equal(j.state,'quoted');assert.equal(j.offer.id,42);
  const next=restart(),saved=next.get(j.id);
  await assert.rejects(next.generate(saved,1,false,42),{status:409});
  await next.generate(saved,2,false,42);
  assert.equal(puts.length,2);assert.equal(saved.state,'failed');assert.equal(saved.definitelyRejected,true);
  assert.equal(next.publicJob(saved).estimatedRental,0);
  for(const [i,{body}] of puts.entries()){
    assert.equal(body.runtype,'args');assert.equal(body.cancel_unavail,true);assert.equal(body.disk,140);
    assert.equal(body.label,j.label);assert.equal(body.image,puts[0].body.image);
    assert.deepEqual(body.args.slice(0,2),['python3','-c']);
    assert.ok(body.args[2].length < (i?200:1400));
    assert.doesNotMatch(body.args[2],/\s|VANTA_JOB_TOKEN/);
    assert.doesNotMatch(JSON.stringify(body),/fixture-secret/);
    const env=Object.fromEntries(body.env.split('-e ').filter(Boolean).map(x=>x.trim().split('=')));
    assert.equal(!!env.VANTA_BOOT,!!i);
    // Capture the bytes at exec without running the worker or starting a network connection.
    const decoded=execFileSync('python3',['-I','-c',
      'import sys; exec(sys.argv[1],{"exec":sys.stdout.buffer.write})',body.args[2]],{env:{PATH:process.env.PATH,...env}});
    assert.deepEqual(decoded,Buffer.from(bootstrap));
  }
  await next.generate(saved,saved.quoteVersion,false,42);assert.equal(puts.length,2);
});

test('account and field-specific rejections retain safe codes, never raw provider data or a second order',async t=>{
  const warnings=[];
  t.mock.method(console,'warn',(...args)=>warnings.push(args));
  for(const [msg,expected] of [
    ['error 400/3899: Invalid args: env fixture-secret',/env .*400\/3899/],
    ['error 403/3586: fixture-secret',/akun.*403\/3586/],
    ['proxy: error 400/3899: Invalid args: label fixture-secret',/label .*400\/3899/],
  ]){
    const {jobs,j,puts,reads}=await rentalFixture(t,()=>badArgs(msg));
    await jobs.generate(j,1,false,42);
    assert.equal(j.state,'failed');assert.equal(j.definitelyRejected,true);
    assert.equal(jobs.publicJob(j).billedMs,0);assert.match(j.error,expected);
    assert.equal(reads.length,2);assert.equal(puts.length,1);
    assert.doesNotMatch(JSON.stringify([j,jobs.publicJob(j),warnings]),/fixture-secret|VANTA_JOB_TOKEN/);
  }
  assert.match(JSON.stringify(warnings),/3899/);
});

test('wrapped and unrecognized invalid_args retire the exact ask without replay, including after restart',async t=>{
  const warnings=[];
  t.mock.method(console,'warn',(...args)=>warnings.push(args));
  for(const [msg,issue,expected] of [
    ['prefix error 400/3467: fixture-secret','invalidOffer',/400\/3467/],
    ['error 403/3467: Invalid args: id fixture-secret','unspecifiedRejection',/403\/3467/],
    ['error 400/3601: fixture-secret','unspecifiedRejection',/400\/3601/],
    ['error 404/3603: no_such_ask fixture-secret','invalidOffer',/404\/3603/],
    ['error 410/3907: no_such_ask fixture-secret','invalidOffer',/410\/3907/],
    ['gateway 400/3899 - fixture-secret','unspecifiedRejection',/400\/3899/],
    ['fixture-secret 999/0000','unspecifiedRejection',/400 invalid_args/],
    ['errors 400/3471 and 400/3467 fixture-secret','unspecifiedRejection',/400 invalid_args/]
  ]){
    const {jobs,j,puts,reads,restart}=await rentalFixture(t,()=>badArgs(msg));
    await Promise.all([jobs.generate(j,1,false,42),jobs.generate(j,1,false,42)]);
    assert.equal(j.state,'quoted');assert.equal(j.quoteVersion,2);
    assert.equal(j.lastRejection.issue,issue);
    assert.equal(j.lastRejection.detailSource,'msg');
    assert.equal(jobs.publicJob(j).billedMs,0);assert.match(j.notice,expected);
    assert.ok(!j.started && !j.tokenHash && !j.instance && !j.shortCommand);
    assert.deepEqual(j.choices.map(o=>o.id),[77]);
    assert.equal(reads.length,3);assert.equal(puts.length,1);
    const fresh=restart(),saved=fresh.get(j.id);
    await assert.rejects(fresh.generate(saved,1,false,42),{status:409});
    await assert.rejects(fresh.generate(saved,2,false,42),{status:409});
    assert.equal(puts.length,1);
    assert.doesNotMatch(JSON.stringify([j,jobs.publicJob(j),warnings]),/fixture-secret|VANTA_JOB_TOKEN/);
  }
});

test('FL2VA refuses a 32 GB ask, preserves 175 frames and pose, requires fresh approval and never auto-rents',async t=>{
  const {jobs,fleet,puts,restart}=await rentalFixture(t,n=>n===1?
    badArgs('Vast gateway: error 404/3603: no_such_ask'):Response.json({success:true,new_contract:505}));
  const plan=fl2vaQuote(texturePlan({photoWidth:1152,photoHeight:2048,sourceWidth:360,sourceHeight:640,
    frames:175,hasAudio:true}),18);
  plan.spec.requirements=photoRequirements(plan.spec);
  fleet.push(row(81,32560,.89,{gpu_name:'RTX 5090'}),row(82,32560,.94,{gpu_name:'RTX 5090'}));
  const o=await jobs.marketOptions('saved',plan.spec,60);
  const j=jobs.createQuote({...plan,...o,autoExtend:true,maxMinutes:60,sourceId:'saved',photo:{key:'kept'},video:{key:'same'}});
  const graph=jobs.graph(j);
  await jobs.generate(j,1,false,81);
  assert.deepEqual(puts.map(x=>x.id),[81]);
  assert.equal(j.lastRejection.messageCode,'404/3603');assert.equal(j.lastRejection.offerId,81);
  assert.deepEqual(j.choices.map(x=>x.id),[42,82]);
  assert.equal(j.spec.eProfile,'e-fl2va-1');assert.equal(j.spec.frames,175);assert.equal(j.spec.anchorFrame,18);
  assert.deepEqual(jobs.graph(j),graph);
  assert.equal(jobs.publicJob(j).estimatedRental,0);
  const next=restart(),saved=next.get(j.id);
  assert.equal(saved.sourceId,'saved');assert.equal(saved.photo.key,'kept');assert.equal(saved.video.key,'same');
  await assert.rejects(next.generate(saved,1,false,81),{status:409});
  assert.equal(puts.length,1);
  await next.generate(saved,2,false,82);
  assert.deepEqual(puts.map(x=>x.id),[81,82]);assert.equal(saved.instance,505);
  assert.equal(saved.deadline-saved.started,3600000);
});

test('a pre-fix refused offer with a recorded ID is also excluded for re-uploads of both original files',async t=>{
  const {jobs,j,puts,restart}=await rentalFixture(t,()=>assert.fail('unexpected rental'));
  const photo={sha256:'1'.repeat(64)},video={sha256:'2'.repeat(64)};
  jobs.save(j,{photo,video,state:'failed',started:Date.now()-3000,releasedAt:Date.now()-2000,
    error:'Vast.ai menolak pengaturan sewa (400 invalid_args).',definitelyRejected:true,
    lastRejection:{code:'invalid_args',issue:'invalidRequest',status:400,at:Date.now()-2100,
      offerId:42,machineId:142,shortCommand:false,detailSource:'msg'}});
  const again=jobs.createSource({...akatzPlan(),id:randomUUID(),photo,video});
  const other=jobs.createSource({...akatzPlan(),id:randomUUID(),photo,video:{sha256:'3'.repeat(64)}});
  const next=restart(),saved=next.get(j.id),before=JSON.stringify(saved);
  assert.equal(next.publicJob(saved).priorRentalRefusal,true);
  for(const update of [{instance:1},{state:'reconcile'},{definitelyRejected:false},{releasedAt:null},
    {lastRejection:{...saved.lastRejection,field:'disk'}}]){
    assert.ok(!next.publicJob({...saved,...update}).priorRentalRefusal);
  }
  for(const id of ['media',again.id]){
    const q=await next.marketOptions(id,j.spec,60);
    assert.equal(q.offer.id,77);assert.deepEqual([...q.rejectedAskIds],[42]);
  }
  assert.equal((await next.marketOptions(other.id,j.spec,60)).offer.id,42);
  assert.equal(JSON.stringify(saved),before);
  next.save(saved,{lastRejection:{...saved.lastRejection,at:Date.now()-600000}});
  assert.equal((await next.marketOptions(again.id,j.spec,60)).offer.id,77);
  assert.equal(puts.length,0);
});

test('a wrapped length limit, a field and a contract use separate handling',async t=>{
  for(const [payload,state,issue] of [
    [{msg:'proxy: '+tooLong},'quoted','commandLength'],
    [{msg:'wrapper 400/3471: fixture-secret',instance_id:99},'reconcile',undefined],
    [{msg:'403/3586: fixture-secret',new_contract:77},'reconcile',undefined],
    [{msg:'gateway: error 400/3899: Invalid args: disk fixture-secret'},'failed','invalidRequest'],
    [{msg:'unclassified 400/3899',detail:'Invalid args: env fixture-secret'},'failed','invalidRequest']
  ]){
    const {jobs,j,puts}=await rentalFixture(t,()=>badArgs(undefined,payload));
    await jobs.generate(j,1,false,42);
    assert.equal(j.state,state);assert.equal(j.lastRejection?.issue,issue);
    assert.equal(!!j.shortCommand,issue==='commandLength');
    assert.equal(puts.length,1);
    assert.doesNotMatch(JSON.stringify([j,jobs.publicJob(j)]),/fixture-secret/);
  }
});

test('contradictory and unreadable rental replies preserve the original label until confirmed',async t=>{
  for(const reply of [
    ()=>badArgs(invalidId,{success:true}),()=>badArgs(invalidId,{new_contract:123}),
    ()=>badArgs(invalidId,{success:'false'}),()=>badArgs(invalidId,{error:['invalid_args']}),
    ()=>new Response('not JSON',{status:400}),()=>Response.json({},{status:400}),
    ()=>Response.json({success:false,error:'invalid_args',msg:invalidId}),
    ()=>Response.json({success:true,new_contract:0}),()=>{throw Error('uncertain')},
  ]){
    const {jobs,j,puts,provider}=await rentalFixture(t,reply);
    const label=j.label;
    await jobs.generate(j,1,false,42);await jobs.generate(j,1,false,42);
    assert.equal(j.state,'reconcile');assert.ok(j.started && j.tokenHash && !j.releasedAt);
    provider.listLabel=async()=>[{id:123,label,actual_status:'running'}];
    await jobs.tick();
    assert.equal(j.instance,123);assert.equal(puts.length,1);assert.equal(j.label,label);
  }
});

test('a worker callback or a stop while the rental reply is pending takes precedence over a new search',async t=>{
  for(const action of ['fetch','setup','stop','stopUnknown']){
    const f=await rentalFixture(t,()=>{
      if(action.startsWith('stop'))f.jobs.cancel(f.j);
      else if(action==='fetch')f.jobs.startup(f.j,'fetch');
      else f.jobs.heartbeat(f.j);
      if(action==='stopUnknown')throw Error('timeout');
      return badArgs(invalidId);
    });
    await f.jobs.generate(f.j,1,false,42);
    assert.equal(f.puts.length,1);assert.equal(f.reads.length,2);assert.equal(f.j.quoteVersion,1);
    if(action==='stop'){
      assert.equal(f.j.state,'failed');assert.equal(f.j.definitelyRejected,true);
      assert.equal(f.jobs.publicJob(f.j).billedMs,0);
    }else{
      assert.ok(f.j.tokenHash && !f.j.releasedAt);
      assert.equal(f.j.state,{fetch:'reconcile',setup:'setup',stopUnknown:'releasing'}[action]);
    }
  }
});

test('Generate accepts the selected A100 at the 500 Mbps and SM 8.0 floors even when faster hosts appear',async t=>{
  const fleet=[row(1,40536,.29,{gpu_name:'A100 PCIE',compute_cap:800,inet_down:2100,inet_up:1800})];
  const {market,calls,jobs,rented}=mockJobs(t,fleet);
  const plan=akatzPlan();
  const q=await findGpuOptions(market,plan.spec,null,60);
  const j=jobs.createQuote({...plan,...q,maxMinutes:60});
  Object.assign(fleet[0],noCoreStats,{inet_down:500,inet_up:500});
  fleet.push(row(2,32560,.82,{inet_down:4000,inet_up:3000}));
  await jobs.generate(j,1,false,1);
  assert.deepEqual(rented.map(o=>[o.id,o.computeCap,o.down,o.up]),[[1,800,500,500]]);
  assert.deepEqual(calls.map(q=>q.machine_id?.eq),[undefined,101]);
  calls.forEach(checkQuery);
});

test('a changed disk price or transfer charge on the chosen RTX 3090 requires a fresh selection',async t=>{
  const plan=akatzPlan();
  for(const patch of [
    {search:{totalHour:.30,gpuCostPerHour:.27,diskHour:.03}},
    {inet_down_cost:.01},{inet_up_cost:.01},{internet_up_cost_per_tb:.01}
  ]){
    const fleet=[
      row(1,24564,.27,{gpu_name:'RTX 3090',compute_cap:860,inet_down:693,inet_up:683,
        search:{totalHour:.294,gpuCostPerHour:.27,diskHour:.024}}),
      row(2,24564,.426,{gpu_name:'RTX 4090',compute_cap:890})
    ];
    const {market,calls,jobs,rented}=mockJobs(t,fleet);
    const quote=await findGpuOptions(market,plan.spec,null,60);
    assert.equal(quote.offer.hour,.294);
    const j=jobs.createQuote({...plan,...quote,maxMinutes:60});
    Object.assign(fleet[0],patch);
    await jobs.generate(j,1,false,1);
    assert.equal(j.quoteVersion,2);
    assert.deepEqual(j.choices.map(o=>[o.name,o.hour]),patch.search?[['RTX 3090',.30]]:[['RTX 4090',.426]]);
    await assert.rejects(jobs.generate(j,1,false,1),e=>e.status===409);
    assert.deepEqual(rented,[]);
    calls.forEach(checkQuery);
  }
});

test('Slow, zero and missing disk speeds allow the cheapest eligible host through search and Generate recheck',async t=>{
  const plan=akatzPlan();
  for(const [before,after] of [[50,undefined],[undefined,0],[0,50]]){
    const fleet=[row(1,24564,.19,{disk_bw:before}),row(2,24564,.23,{disk_bw:3000})];
    const {market,calls,jobs,rented}=mockJobs(t,fleet);
    const quote=await findGpuOptions(market,plan.spec,null,60);
    assert.deepEqual([quote.offer.id,quote.offer.diskBW,quote.offer.comparison.eligible],[1,before||null,2]);
    const j=jobs.createQuote({...plan,...quote,maxMinutes:60});
    fleet[0].disk_bw=after;
    await jobs.generate(j,1,false,1);
    assert.deepEqual(rented.map(o=>[o.id,o.disk,o.diskBW]),[[1,140,after||null]]);
    assert.deepEqual(calls.map(q=>q.machine_id?.eq),[undefined,101]);
    calls.forEach(checkQuery);
  }
});

test('Vast quote and rental request allocate 140 GB even on a larger host with no reported disk speed',async()=>{
  const offers=[
    row(1,24564,.11,{disk_space:139.99}),
    row(2,24564,.12,{disk_space:undefined}),
    row(3,24564,.14,{disk_space:500,disk_bw:undefined,search:{totalHour:.18,gpuCostPerHour:.14,diskHour:.04}}),
    row(4,32560,.22)
  ];
  const {market,calls}=mockMarket(()=>offers);
  const {offer,choices}=await findGpuOptions(market,spec,null,60);
  assert.deepEqual(choices.map(o=>[o.id,o.disk,o.diskBW]),[[3,140,null],[4,140,400]]);
  assert.equal(offer.comparison.scan.rejected.disk,2);
  assert.equal(offer.hour,.18);
  assert.equal(offer.storageHour,.04);
  calls.forEach(checkQuery);
  const requests=[];
  const rental=createVastProvider(()=>'test',async(url,{method,body})=>{
    requests.push([method,new URL(url).pathname,JSON.parse(body).disk]);
    return Response.json({new_contract:123});
  });
  assert.equal(await rental.rent(offer,'test','https://example.org','test'),123);
  assert.deepEqual(requests,[['PUT','/api/v0/asks/3',140]]);
});

test('Akatz prices and rechecks enough disk for the actual long-clip spools without changing the other filters',async()=>{
  const full={photoWidth:1080,photoHeight:1920,sourceWidth:1080,sourceHeight:1920};
  assert.equal(needs(akatzPlan({...full,frames:1440}).spec).diskGB,140);
  const {spec:long}=akatzPlan({...full,frames:2880});
  const limits=needs(long);
  assert.equal(limits.diskGB,171);
  assert.equal(limits.vramMB,15800);assert.equal(limits.maxVramMB,95999);
  assert.equal(limits.down,500);assert.equal(limits.up,500);
  assert.equal(limits.ramGiB,undefined);assert.equal(limits.cores,undefined);
  const fleet=[row(1,16376,.18,{disk_space:170}),row(2,16376,.19,{disk_space:171}),
    row(3,24564,.22,{disk_space:250,inet_down:500,inet_up:500,cpu_ram:undefined,disk_bw:undefined,...noCoreStats})];
  const {market,calls}=mockMarket(q=>fleet.filter(r=>!q.machine_id || q.machine_id.eq===r.machine_id));
  const {choices}=await findGpuOptions(market,long,null,60);
  assert.deepEqual(choices.map(o=>[o.id,o.vramClass,o.disk]),[[2,16,171],[3,24,171]]);
  const rentals=[];
  const provider=createVastProvider(()=>'test',async(url,{method,body})=>{
    rentals.push([method,new URL(url).pathname,JSON.parse(body).disk]);
    return Response.json({new_contract:123});
  });
  for(const choice of choices){
    const [checked]=await market.search(long,null,choice,60);
    assert.equal(checked.id,choice.id);assert.equal(checked.disk,171);
    await assert.rejects(provider.rent({...checked,disk:140},'test','test','test',long),/Spesifikasi/);
    assert.equal(await provider.rent(checked,'test','test','test',long),123);
  }
  assert.deepEqual(rentals,[['PUT','/api/v0/asks/2',171],['PUT','/api/v0/asks/3',171]]);
  for(const q of calls){
    assert.equal(q.allocated_storage,171);assert.equal(q.disk_space.gte,171);
    checkHostFilters(q);
  }
});

test('An expired selection, retired workflow or old pricing approval never starts a rental',async t=>{
  const {market,jobs,rented}=mockJobs(t,[row(11,16376,.29),row(22,24564,.35)]);
  const plan=akatzPlan();
  const choices=await findGpuOptions(market,plan.spec,null,60);
  const current={...plan,...choices,maxMinutes:60};
  for(const patch of [
    {spec:{...plan.spec,revision:'retired.1'}},
    {spec:{...plan.spec,classMarket:false}},
    {maxBudget:.3},{maxHour:.5}
  ]){
    const j=jobs.createQuote({...current,...patch});
    await assert.rejects(jobs.generate(j,1,false,22),e=>[409,410].includes(e.status));
    assert.equal(j.started,undefined);
  }
  const j=jobs.createQuote(current);
  await assert.rejects(jobs.generate(j,1,false),e=>e.status===409);
  await assert.rejects(jobs.generate(j,1,false,33),e=>e.status===409);
  jobs.save(j,{expires:0});
  await jobs.generate(j,1,false,22);
  assert.equal(j.quoteVersion,2);
  await assert.rejects(jobs.generate(j,1,false,22),e=>e.status===409);
  assert.deepEqual(rented,[]);
});

test('A saved 150 GB allocation needs a new selection even if the same machine still qualifies',async t=>{
  const {market,calls,jobs,rented}=mockJobs(t,[row(1,24564,.29,{disk_space:200,disk_bw:1000})]);
  const plan=akatzPlan();
  const old={...candidate(row(1,24564,.29,{disk_space:200,disk_bw:1000})),disk:150};
  await assert.rejects(market.rent(old,'test','https://example.org','test'),/Spesifikasi/);
  const j=jobs.createQuote({...plan,offer:old,choices:[old],maxMinutes:60});
  await jobs.generate(j,1,false,1);
  assert.equal(rented.length,0);
  assert.equal(j.quoteVersion,2);
  assert.equal(j.offer.disk,140);
  assert.equal(j.offer.id,1);
  await assert.rejects(jobs.generate(j,1,false,1),e=>e.status===409);
  assert.equal(rented.length,0);
  await jobs.generate(j,2,false,1);
  assert.deepEqual(rented.map(o=>o.disk),[140]);
  calls.forEach(checkQuery);
});

test('Saved Akatz RAM limits do not block cheaper hosts or a change of RAM at Generate recheck',async t=>{
  const plan=akatzPlan();
  const stale={...plan.spec,requirements:{...needs(plan.spec),ramGiB:64}};
  for(const [before,after] of [[54,undefined],[undefined,32],[64,54]]){
    const fleet=[row(1,49120,.19,{cpu_ram:before==null?undefined:before*1024}),row(2,49120,.23)];
    const {market,calls,jobs,rented}=mockJobs(t,fleet);
    const quote=await findGpuOptions(market,stale,null,60);
    assert.equal(quote.offer.id,1);
    const j=jobs.createQuote({...plan,...quote,spec:stale,maxMinutes:60});
    fleet[0].cpu_ram=after==null?undefined:after*1024;
    await jobs.generate(j,1,false,1);
    assert.deepEqual(rented.map(o=>[o.id,o.ram]),[[1,after??null]]);
    assert.deepEqual(calls.map(q=>q.machine_id?.eq),[undefined,101]);
    calls.forEach(checkQuery);
  }
});

test('Generate never rents an ineligible GPU, CUDA, VRAM, disk or network choice or its replacement automatically',async t=>{
  const plan=akatzPlan();
  for(const saved of [true,false]){
    for(const [raw,stored] of [
      [{gpu_ram:97887},{vram:97887/1024,vramClass:96}],
      [{disk_space:139.99},{disk:139.99}],
      [{reliability:.9499,reliability2:.99},{reliability:.9499}],
      [{reliability:.99,reliability2:.9499},{reliability:.9499}],
      [{inet_down:499.99},{down:499.99}],
      [{inet_up:499.99},{up:499.99}],
      [{cuda_max_good:12.9},{cuda:12.9}],
      [{compute_cap:799},{computeCap:799}]
    ]){
      const fleet=[row(1,24564,.19)];
      const {market,calls,jobs,rented}=mockJobs(t,fleet);
      const q=await findGpuOptions(market,plan.spec,null,60);
      if(saved)Object.assign(q.offer,stored,{downloadFallback:true});
      const j=jobs.createQuote({...plan,...q,maxMinutes:60});
      Object.assign(fleet[0],raw);
      fleet.push(row(2,32560,.31));
      await jobs.generate(j,1,false,1);
      assert.deepEqual(j.choices.map(o=>o.id),[2]);
      assert.equal(j.quoteVersion,2);assert.equal(rented.length,0);
      assert.equal(calls.some(q=>q.machine_id),!saved);
      calls.forEach(checkQuery);
      await assert.rejects(jobs.generate(j,1,false,1),e=>e.status===409);
      assert.equal(rented.length,0);
      await assert.rejects(market.rent({...q.offer,...stored},'test','test','test'),/Spesifikasi/);
    }
  }
});

test('saturated pages do not partition by optional RAM, disk speed or effective core count',async()=>{
  const fleet=Array.from({length:64},(_,i)=>row(i+1,i%2?24564:24565,.25,
    {cpu_ram:i?i*1024:undefined,cpu_cores_effective:i+1,disk_bw:i}));
  const {market,calls}=mockMarket(q=>fleet.filter(r=>byVram(q,r)).slice(0,q.limit));
  const {offer}=await findGpuOptions(market,spec,null,60);
  assert.equal(offer.comparison.eligible,64);
  assert.ok(calls.length>1);
  calls.forEach(checkQuery);
});

test('legacy budget and lease constrain billed time only, no extrapolated render deadline',async()=>{
  const o=candidate(sample);
  assert.equal(rentalWindowMs(o,60,.2),1795000);
  assert.equal(rentalWindowMs(o,30,2),1800000);
  assert.equal(rentalWindowMs(o,30,null),1800000);
  assert.equal(fitsBudget(o,1,.001),true);
  assert.equal(fitsBudget(o,1,.00001),false);
  assert.equal(fitsBudget({...o,availableUntil:1794999},60,.2,0),false);
  assert.equal(fitsBudget({...o,availableUntil:1795000},60,.2,0),true);
  const {market,calls}=mockMarket(q=>q.duration.lt?[row(2,24564,.4,{duration:1900}),row(3,32560,.4,{duration:1700})]:[]);
  const listed=await market.search(spec,null,undefined,60,.2);
  assert.deepEqual(listed.map(o=>o.id),[2]);calls.forEach(checkQuery);
});

test('search, capped-page partitions and recheck all preserve VRAM bounds, rate and storage',async()=>{
  const fleet=Array.from({length:120},(_,i)=>row(i+1,24564,.21+i*.001));
  fleet.push(row(151,32560,.30),row(152,95999,.5),row(153,96000,.01),row(154,97887,.01));
  const {market,calls}=mockMarket(q=>fleet.filter(r=>byVram(q,r) && (!q.machine_id||q.machine_id.eq===r.machine_id) &&
    r.dph_total>=(q.dph_total?.gte??0) && r.dph_total<(q.dph_total?.lt??Infinity) && r.dph_total<=(q.dph_total?.lte??Infinity)).slice(0,q.limit));
  const q=await findGpuOptions(market,spec,.5,30,null,[],undefined,.35);
  assert.deepEqual(q.choices.map(o=>o.id),[1,151,152]);
  assert.equal(q.offer.comparison.scan.incomplete,false);
  assert.equal(q.offer.comparison.scan.compatible,122);
  const rechecked=await market.search(spec,.5,q.choices.at(-1),30,.35);
  assert.deepEqual(rechecked.map(o=>o.id),[152]);
  const n=calls.length;
  assert.deepEqual(await market.search(spec,.5,{...q.offer,gpuCount:2},30,.35),[]);
  assert.deepEqual(await market.search(spec,.5,{...q.offer,vram:96000/1024,vramClass:96},30,.35),[]);
  assert.deepEqual(await market.search(spec,.5,{...q.offer,vram:128},30,.35),[]);
  assert.equal(calls.length,n);
  for(const query of calls){
    checkQuery(query);
    assert.ok(query.dph_total.lte===.5||query.dph_total.lt<=.5);
  }
});

test('full pages of identical 16 and 24 GB asks cannot hide larger cards',async()=>{
  const sizes=[16376,24564,32560,40536,46068,81920];
  const fleet=sizes.flatMap((size,group)=>Array.from({length:group<sizes.length-1?65:1},(_,i)=>
    row(100*group+i+1,size,.15+group/10,{gpu_name:['RTX 5080','RTX 3090','RTX 5090','A100','A40','H100'][group]})));
  const {market,calls}=mockMarket(q=>fleet.filter(r=>byVram(q,r)).slice(0,q.limit));
  const {choices}=await findGpuOptions(market,spec,null,60);
  assert.deepEqual(choices.map(o=>o.vramClass),[16,24,32,40,48,80]);
  assert.deepEqual(calls.slice(1,4).map(q=>q.gpu_ram),[
    {gte:23500,lte:31743},{gte:31744,lte:95999},{gte:15800,lte:16384}
  ]);
  assert.equal(choices[0].comparison.scan.incomplete,true);
  assert.ok(calls.length<=1+2*gpuBands().length);
  calls.forEach(checkQuery);
});

test('partial inventory and contradictory listings never look complete or free',async()=>{
  const {market,calls}=mockMarket(q=>q.gpu_ram.gte>15800?429:
    [null,row(1),row(1,24564,.4,{inet_up_cost:.1}),row(2),row(2,24564,.45),row(3),row(4,131072,.01),
      row(5),row(5,32560),row(6),row(6,24564,.4,{inet_up:499}),row(7,131072),row(7),...Array.from({length:55},()=>row(3))]);
  const selected=await findGpuOptions(market,spec,.5,30,null,[],undefined,.35);
  assert.deepEqual(selected.choices.map(o=>o.id),[3]);
  assert.equal(selected.offer.comparison.scan.incomplete,true);
  assert.equal(selected.offer.comparison.scan.failed,1);
  assert.equal(selected.offer.comparison.scan.throttled,true);
  assert.equal(calls.length,2);
  assert.equal(selected.offer.comparison.scan.received,8);
  assert.equal(selected.offer.comparison.scan.rejected.transfer,1);
  await assert.rejects(market.rent({...selected.offer,vram:128},'test','test','test'),/Spesifikasi/);
  calls.forEach(checkQuery);
});

const minute=60000;
async function rentalClock(t,{autoExtend=true,watch=false}={}){
  let now=Date.now();
  const events=[],actions=[],plan=akatzPlan(),offer=offerInfo(row(1,24564,.42),plan.spec);
  const dir=mkdtempSync(join(tmpdir(),'gpu-renew-'));
  t.after(()=>rmSync(dir,{recursive:true,force:true}));
  const opts={dir,origin:'https://example.org',clock:()=>now,watch,onLease:(_,d)=>events.push(d),
    provider:{search:async()=>[offer],rent:async()=>{actions.push('rent');return 7;},
      listLabel:async()=>[{id:7,actual_status:'running'}],destroy:async id=>actions.push(['release',id,now])}};
  const jobs=createVastJobs(opts);
  const j=jobs.createQuote({...plan,offer,choices:[offer],maxMinutes:60,autoExtend});
  await jobs.generate(j,1,false,1);
  assert.equal(j.deadline,j.started+60*minute);
  return {j,jobs,actions,events,at:ms=>now=j.started+ms,restart:()=>createVastJobs(opts)};
}

test('Automatic Akatz renewals reuse one rental, persist across restart and end as soon as the MP4 is verified',async t=>{
  const {j,jobs,actions,events,at,restart}=await rentalClock(t);
  const mark=(ms,step)=>{at(ms);jobs.event(j,'render','',{segment:2,segments:9,value:step,max:8});return jobs.publicJob(j);};
  assert.equal(mark(50*minute-1,1).leaseNotice,null);
  const first=mark(50*minute,2);
  assert.equal(first.leaseNotice.kind,'reminder');
  assert.equal(first.leaseNotice.leadMinutes,10);
  assert.equal(first.decision,null);
  assert.equal(mark(55*minute,3).leaseNotice.leadMinutes,5);
  mark(60*minute-1,4);
  assert.equal(jobs.renewDue(j),false);
  at(60*minute);
  await jobs.reconcile(j);
  assert.equal(jobs.renewDue(j),false);
  assert.deepEqual(events.map(d=>[d.kind,d.leadMinutes,d.deadline]),[['renewed',10,j.started+70*minute]]);
  const next=restart(),k=next.get(j.id);
  assert.equal(k.deadline,j.started+70*minute);
  assert.equal(k.extensions,1);
  at(65*minute);
  next.event(k,'rife','',{value:30,max:80});
  assert.equal(next.leaseNotice(k).leadMinutes,5);
  const now=at(70*minute-1);
  next.save(k,{state:'transfer',lastWorker:now,progress:{unit:'bytes',value:2,max:3,at:now},upload:{offset:2,total:3}});
  at(70*minute);
  assert.equal(next.renewDue(k),true);
  await next.reconcile(k);
  assert.equal(events.length,2);
  assert.equal(k.extensions,2);
  assert.equal(k.deadline,j.started+80*minute);
  assert.deepEqual(actions,['rent']);
  const end=at(72*minute);
  next.save(k,{verified:{bytes:3},state:'releasing',upload:null,finishedAt:new Date(end).toISOString()});
  await next.reconcile(k);
  at(80*minute);
  await next.reconcile(k);
  assert.equal(next.leaseNotice(k),null);
  assert.equal(k.state,'done');
  assert.deepEqual(actions,['rent',['release',7,end]]);
});

test('A blocked, stale, completed, cancelled or legacy rental cannot trigger a new paid period',async t=>{
  for(const scenario of ['host','offline','stalled','uploaded','cancel','failed','legacy','late']){
    const {j,jobs,actions,events,at}=await rentalClock(t,{autoExtend:scenario!=='legacy'});
    at(49*minute);
    jobs.event(j,'render','',{value:2,max:10});
    at(59*minute+59000);
    if(scenario==='stalled')jobs.heartbeat(j,{});
    else if(scenario!=='offline')jobs.event(j,'render','',{value:3,max:10});
    if(scenario==='host')j.offer.availableUntil=j.started+70*minute-1;
    if(scenario==='uploaded')jobs.save(j,{state:'transfer',upload:{offset:3,total:3}});
    if(scenario==='cancel')jobs.cancel(j);
    if(scenario==='failed')jobs.event(j,'failed','test error');
    if(scenario==='legacy')assert.ok(jobs.decisionOffer(j));
    if(['offline','stalled','host'].includes(scenario))assert.equal(jobs.leaseNotice(j)?.kind,'blocked',scenario);
    const end=at(60*minute+(scenario==='late'?30000:0));
    assert.equal(jobs.renewDue(j),false,scenario);
    await jobs.reconcile(j);
    assert.equal(events.length,0,scenario);
    assert.deepEqual(actions,['rent',['release',7,end]],scenario);
  }
});

test('The existing deadline timer renews without an open page or another status poll',async t=>{
  t.mock.timers.enable({apis:['setTimeout']});
  const {j,jobs,at,events,actions}=await rentalClock(t,{watch:true});
  at(48*minute);
  jobs.event(j,'render','',{value:2,max:8});
  at(60*minute-1000);
  jobs.heartbeat(j,{resources:{gpus:[{use:85,usedMiB:19000,totalMiB:24000}]}});
  at(60*minute);
  t.mock.timers.tick(60*minute);
  assert.equal(j.deadline,j.started+70*minute);
  assert.equal(events.length,1);
  assert.deepEqual(actions,['rent']);
  const end=at(70*minute);
  t.mock.timers.tick(10*minute);
  await Promise.resolve();
  assert.equal(events.length,1);
  assert.deepEqual(actions,['rent',['release',7,end]]);
});

test('Model download bytes allow the same extension during setup even before the first render step',async t=>{
  const {j,jobs,at,events}=await rentalClock(t);
  at(45*minute);
  jobs.heartbeat(j,{done:0,total:5,cached:0,bytes:100});
  at(60*minute-1);
  jobs.heartbeat(j,{done:0,total:5,cached:0,bytes:9500});
  at(60*minute);
  assert.equal(jobs.renewDue(j),true);
  assert.equal(events.length,1);
  assert.equal(j.state,'setup');
});
// Replay separate workers on the same physical host without sending a paid request.
function toolIncident(jobs, instance, changes={}){
  const plan=akatzPlan();
  const offer=candidate(row(42,24564,.30));
  const j=jobs.createQuote({...plan,offer,choices:[offer],maxMinutes:60,sourceId:'source-'+instance});
  const now=Date.now();
  jobs.save(j,{state:'setup',started:now-610000,deadline:now+900000,instance});
  jobs.event(j,'failed','Pemasangan alat sistem gagal (batas waktu terlampaui). Vanta meminta pelepasan GPU.');
  jobs.save(j,{state:'failed',releasedAt:now-3000,...changes});
  return j;
}

test('two OS setup failures across E profiles prefer another host without a second search or paid retry',async t=>{
  const {jobs,j,puts,reads,fleet,restart}=await rentalFixture(t,()=>{throw Error('unexpected rent')});
  const initial=toolIncident(jobs,1001,{releasedAt:Date.now()-3600000});
  assert.equal((await jobs.marketOptions('new-source',spec,60)).offer.id,42);
  toolIncident(jobs,1002,{spec:{...initial.spec,revision:'akatz-v1.5-pika-fl2va.1+vast-rife60.1',eProfile:'e-fl2va-1'}});
  const restored=restart(),before=reads.length;
  fleet.push(row(91,24564,.28,{machine_id:142}),row(92,32560,.65));
  const options=await restored.marketOptions('other-upload',spec,60);
  assert.equal(reads.length,before+1);
  assert.deepEqual(options.choices.map(o=>o.id),[77,92]);
  assert.equal(options.offer.comparison.avoidedMachine,142);
  assert.equal(options.choices[1].comparison.avoidedMachine,undefined);
  const changed=await restored.generate(restored.get(j.id),1,false,42);
  assert.equal(changed.state,'quoted');
  assert.equal(changed.quoteVersion,2);
  assert.equal(changed.offer.id,77);
  assert.match(changed.notice,/belum disewa/);
  assert.equal(puts.length,0);
  assert.equal(restored.get(initial.id).instance,1001);
  assert.equal(restored.get(initial.id).state,'failed');
});

test('no silent upgrade or paid transfer if only an affected host is available',async t=>{
  const {jobs,puts,fleet}=await rentalFixture(t,()=>Response.json({success:true,new_contract:1005}));
  const one=toolIncident(jobs,1001);
  const two=toolIncident(jobs,1002,{error:'Unduhan alat sistem dari Ubuntu gagal (batas waktu terlampaui).'});
  fleet[1].inet_down_cost=.5;
  const quoted=await jobs.marketOptions('other',spec,60);
  assert.deepEqual(quoted.choices.map(o=>o.id),[42]);
  assert.equal(quoted.offer.comparison.toolRiskAt,two.releasedAt);
  assert.equal(puts.length,0);
  const pick=jobs.createQuote({...akatzPlan(),...quoted,maxMinutes:60,sourceId:'other'});
  await jobs.generate(pick,1,false,42);
  assert.equal(pick.instance,1005);
  assert.equal(pick.deadline-pick.started,3600000);
  assert.equal(puts.length,1);
  assert.equal(one.instance,1001);
});

test('the OS setup warning expires, clears after successful preparation and ignores unrelated errors',async t=>{
  const {jobs,puts}=await rentalFixture(t,()=>{throw Error('unexpected rent')});
  toolIncident(jobs,1000,{releasedAt:Date.now()-86400001});
  toolIncident(jobs,1001,{releasedAt:Date.now()-8000});
  toolIncident(jobs,1001,{releasedAt:Date.now()-7000});
  toolIncident(jobs,1002,{error:'Proses ComfyUI berhenti (kode -15).'});
  toolIncident(jobs,1003,{releaseReason:'owner'});
  toolIncident(jobs,1004,{releasedAt:null,state:'releasing'});
  assert.equal((await jobs.marketOptions('before',spec,60)).offer.id,42);
  toolIncident(jobs,1005,{error:'Pemasangan lokal alat sistem gagal (kode 100).'});
  assert.equal((await jobs.marketOptions('after',spec,60)).offer.id,77);
  toolIncident(jobs,1006,{releasedAt:Date.now()-500,error:'Pengambilan ComfyUI gagal.',startupLog:[{code:'source'}]});
  assert.equal((await jobs.marketOptions('passed',spec,60)).offer.id,42);
  assert.equal(puts.length,0);
});
