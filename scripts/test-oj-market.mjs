import test from 'node:test';
import {mkdtempSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {createVastJobs} from '../vast/jobs.js';
import {ojRecipe} from '../vast/openjutsu.js';
import assert from 'node:assert/strict';
import {createVastProvider,offerInfo,findGpuOptions,needs,fitsBudget,rentalWindowMs} from '../vast/provider.js';
import {fitsPhotoHardware} from '../vast/photo-grid.js';
import {ojBands,vramClass} from '../vast/oj-market.js';

const spec={openJutsu:true,unprobed:true,native1080:true,photoGrid:true,motionBytes:9e9};
const sample={id:1,machine_id:31,cpu_arch:'amd64',gpu_arch:'nvidia',gpu_name:'Test GPU',gpu_ram:24564,num_gpus:1,
  cpu_ram:65536,cpu_cores_effective:8,cpu_cores:64,inet_down:2000,inet_up:200,disk_space:150,disk_bw:1000,
  verification:'verified',reliability:.97,cuda_max_good:13,compute_cap:890,inet_down_cost:0,inet_up_cost:0,dph_total:.4};
const row=(id,gpu_ram=24564,hour=.4,extra={})=>({...sample,id,machine_id:id+100,gpu_ram,dph_total:hour,...extra});
const candidate=raw=>offerInfo(raw,spec);
const noHistory=()=>{throw Error('Legacy history must never affect OpenJutsu')};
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
function checkNoHostCapacityFilter(q){
  for(const key of ['cpu_ram','cpu_cores_effective','cpu_cores'])assert.equal(Object.hasOwn(q,key),false,key);
}
function checkQuery(q){
  assert.equal(q.num_gpus.eq,1);
  assert.ok(q.gpu_ram.gte>=23500 && q.gpu_ram.lte<=98304 && q.gpu_ram.gte<=q.gpu_ram.lte);
  checkNoHostCapacityFilter(q);
  assert.ok([2000,500].includes(q.inet_down.gte));
  assert.equal(q.inet_up.gte,200);assert.equal(q.disk_bw.gte,1000);
  assert.equal(q.disk_space.gte,150);assert.equal(q.allocated_storage,150);
  assert.equal(q.compute_cap.gte,890);assert.equal(q.cuda_max_good.gte,13);
  assert.equal(q.verified.eq,true);assert.equal(q.reliability.gte,.97);
  assert.equal(q.inet_up_cost.eq,0);assert.equal(q.inet_down_cost.eq,0);
  assert.equal(q.gpu_arch.eq,'nvidia');assert.equal(q.cpu_arch.eq,'amd64');
  assert.equal(q.type,'on-demand');assert.equal(q.rentable.eq,true);assert.equal(q.rented.eq,false);
}

test('nominal VRAM classes stay in 24–96 GiB, including driver deductions and the exact top boundary',()=>{
  assert.deepEqual([16384,23499,23500,24564,28672,32000,32560,40960,48640,65536,81920,96000,97800,98304,98305,131072,NaN]
    .map(vramClass), [null,null,24,24,28,32,32,40,48,64,80,96,96,96,null,null,null]);
  const bands=ojBands();
  assert.equal(bands[0].gte,23500);assert.equal(bands.at(-1).lte,96*1024);
  for(let i=1;i<bands.length;i++)assert.equal(bands[i-1].lte+1,bands[i].gte);
  for(const settings of [spec,{openJutsu:true}, {...spec,photoGrid:false,native1080:false,resolution:'480p'}]){
    const limits=needs(settings);
    assert.equal(limits.ramGiB,undefined);assert.equal(limits.cores,undefined);
    assert.equal(limits.diskGB,150);assert.equal(limits.maxVramGiB,96);
    assert.ok(offerInfo({...sample,gpu_ram:98304},settings));
    assert.equal(offerInfo({...sample,gpu_ram:98305},settings),null);
  }
  const longest=needs({...spec,unprobed:false,sourceWidth:1080,sourceHeight:1920,nativeWidth:1088,nativeHeight:1920,
    frames:2880,peakFrames:141,h3Segments:28,outputFrames:7200});
  assert.equal(longest.diskGB,150);
  assert.equal(longest.ramGiB,undefined);assert.equal(longest.cores,undefined);
});

test('missing or downgraded required specs fail both on ingest and on a saved offer',async()=>{
  const eligible=candidate(sample);
  assert.ok(fitsPhotoHardware(eligible,spec));
  for(const patch of [
    {gpu_ram:16384},{gpu_ram:98305},{gpu_ram:131072},{gpu_ram:NaN},{num_gpus:2},{num_gpus:true},{gpu_arch:'amd'},
    {cpu_arch:'arm64'},
    {disk_space:149},{disk_bw:999.9},{inet_down:1999},{inet_up:199},{inet_down_cost:.2},{inet_up_cost:null},
    {internet_down_cost_per_tb:.01},{cuda_max_good:12.9},{compute_cap:889},{reliability:.9699},
    {reliability2:.92},{reliability2:.99,reliability:.95},{reliability:true},
    {verified:false},{verification:'unverified'},{verification:null},{is_bid:true},
    {rented:true},{rentable:false},{search:{totalHour:.5,gpuCostPerHour:.49,diskHour:.02}}
  ])assert.equal(candidate({...sample,...patch}),null,JSON.stringify(patch));
  for(const key of ['disk_space','disk_bw','inet_down','inet_up','verification','reliability','compute_cap','cuda_max_good','gpu_arch'])
    assert.equal(candidate({...sample,[key]:undefined}),null,key);
  const bad=[{openJutsu:false},{verified:false},{gpuCount:2},{vramClass:48},{vram:96.01},{vramClass:128,vram:128},
    {id:null},{machineId:0},{name:''},{vram:'24'},
    {cpuArch:'arm64'},{diskBW:999},{disk:149},{up:199},{down:1999},{cuda:12},{computeCap:880},{reliability:.96}];
  for(const patch of bad)assert.equal(fitsPhotoHardware({...eligible,...patch},spec),false,JSON.stringify(patch));
  assert.equal((await choose(bad.map(p=>({...eligible,...p})))).offer,undefined);
});

const noHostStats={cpu_ram:undefined,cpu_cores_effective:undefined,cpu_cores:undefined};
test('small, zero or missing host capacity is allowed from search through a saved quote and recheck',async()=>{
  const fleet=[
    row(1,24564,.19,{cpu_ram:32768,cpu_cores_effective:2}),
    row(2,24564,.22),row(3,32560,.24,noHostStats),
    row(4,49120,.33,{cpu_ram:0,cpu_cores_effective:0,cpu_cores:0}),
    row(5,24564,.05,{...noHostStats,inet_down_cost:.01}),
    row(6,32560,.08,{...noHostStats,cpu_arch:'arm64'})
  ];
  const {market,calls}=mockMarket(q=>fleet.filter(r=>!q.machine_id||r.machine_id===q.machine_id.eq));
  const result=await findGpuOptions(market,spec,null,60);
  assert.deepEqual(result.choices.map(o=>[o.vramClass,o.id]),[[24,1],[32,3],[48,4]]);
  const measured={...spec,unprobed:false,sourceWidth:1920,sourceHeight:1080,nativeWidth:1920,nativeHeight:1088,
    frames:2880,peakFrames:141,h3Segments:28};
  for(const choice of result.choices){
    const saved=JSON.parse(JSON.stringify(choice));
    assert.ok(fitsPhotoHardware(saved,measured));
    const inspected=await market.search(measured,null,saved,60);
    assert.deepEqual(inspected.map(o=>o.id),[saved.id]);
  }
  assert.equal(calls.filter(q=>q.machine_id).length,3);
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

test('one cheapest hourly ask in every qualified class, no old history, time prediction, or five-item cap',async()=>{
  const rows=[
    row(1,24564,.25,{search:{totalHour:.42,gpuCostPerHour:.25,diskHour:.17}}),
    row(2,24564,.40),
    row(3,24564,.41,{reliability:1,disk_bw:4500,dlperf:900}),
    row(4,24564,.40,{reliability:.99}),
    row(5,32560,.7),row(6,32560,.55),
    row(7,40960,.62),row(8,49120,.32),row(9,65536,.33),row(10,81920,.81),row(11,98304,.95)
  ].map(candidate);
  for(const order of [rows,rows.slice().reverse(),[...rows.slice(3),...rows.slice(0,3)]]){
    const q=await choose(order,null,30,.15);
    assert.deepEqual(q.choices.map(o=>o.vramClass),[24,32,40,48,64,80,96]);
    assert.deepEqual(q.choices.map(o=>o.id),[4,6,7,8,9,10,11]);
    assert.equal(q.offer,q.choices[0]);assert.equal(q.offer.comparison.nearby,3);
    for(const o of q.choices)for(const name of ['estimate','estimatedCost','estimatedSeconds','recommendation','minutes'])
      assert.equal(Object.hasOwn(o,name),false,name);
  }
  assert.deepEqual((await choose(rows,.4)).choices.map(o=>o.vramClass),[24,48,64]);
});

test('OpenJutsu searches and rechecks the full VRAM range without a default hourly ceiling',async()=>{
  const fleet=[row(1,24564,.81),row(2,24564,.65),row(3,98304,2.49),row(4,98305,.01)];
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

test('the first response covers all classes and IDs are counted independently of eligibility',async()=>{
  const {market,calls}=mockMarket(q=>[
    row(1,32560,.49,{id:'1'}),row(1,32560,.49),row(2,97887,.99),
    row(3,32560,.29,{id:'invalid'}),row(4,32560,.11,{inet_up:12}),
    row(5,24564,.11,{disk_bw:50}),row(6,24564,.11,{duration:50})
  ].filter(r=>byVram(q,r)));
  const result=await findGpuOptions(market,spec,null,60);
  assert.equal(calls.length,1);
  assert.deepEqual(calls[0].gpu_ram,{gte:23500,lte:98304});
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
  assert.deepEqual(calls.map(q=>q.inet_down.gte),[2000,500,500]);
  calls.forEach(checkNoHostCapacityFilter);
  assert.equal(result.offer,undefined);
  assert.deepEqual(result.availability.scan.otherRates,{checked:2,paid:1,missing:1});
  assert.equal(result.availability.scan.received,0);
  assert.deepEqual(result.alternatives,[]);
});

test('fallback rejections use the active download floor and still flag incompatible GPUs',async()=>{
  const {market}=mockMarket(q=>q.inet_down.gte===2000?[]:[
    row(1,24564,.2,{...noHostStats,inet_down:500,compute_cap:860}),
    row(2,24564,.2,{...noHostStats,inet_down:501,duration:45}),
    row(3,32560,.3,{...noHostStats,inet_down:499})]);
  const result=await findGpuOptions(market,spec,null,60);
  assert.equal(result.offer,undefined);
  assert.deepEqual(result.availability.scan.rejected,{transfer:0,invalid:0,network:1,disk:0,availability:1,hardware:1});
});

const slower=row(1,97887,.45,{inet_down:601.8,inet_up:1058.3});
const preferred=row(2,32560,.82,{inet_down:2000});
test('free 96 GB host appears only on a complete empty first pass. Both floors and all other requirements hold',async()=>{
  const {market,calls}=mockMarket(q=>q.inet_down.gte===2000?[]:[
    slower,row(3,24564,.52,{inet_down:500}),row(4,24564,.4,{inet_down:499.99}),
    row(5,32560,.3,{inet_down:700,inet_up:199}),row(6,32560,.2,{inet_down:1000,inet_up_cost:.1}),
    row(7,32560,.2,{inet_down:1000,disk_bw:999}),row(8,24564,.91,{inet_down:1500}),
    row(9,98305,.1,{inet_down:1800}),row(10,32560,.3,{inet_down:1200,inet_down_cost:null})]);
  const q=await findGpuOptions(market,spec,null,60);
  assert.deepEqual(calls.map(x=>x.inet_down.gte),[2000,500]);
  calls.forEach(checkQuery);
  assert.deepEqual(q.choices.map(o=>[o.vramClass,o.down]),[[24,500],[96,601.8]]);
  for(const o of q.choices){
    assert.equal(o.downloadFallback,true);
    assert.equal(o.comparison.scan.downloadFallback,true);
    assert.ok(fitsPhotoHardware(o,spec));
    assert.equal(fitsPhotoHardware({...o,down:499.99},spec),false);
    assert.equal(fitsPhotoHardware({...o,downloadFallback:false},spec),false);
    assert.equal(o.transferEstimate,0);
  }
});

test('one fast offer anywhere suppresses all slower classes, even if it appears during fallback',async()=>{
  for(const arrivedLate of [false,true]){
    const {market,calls}=mockMarket(q=>arrivedLate && q.inet_down.gte===2000?[]:[slower,preferred]);
    const result=await findGpuOptions(market,spec,null,60);
    assert.deepEqual(result.choices.map(o=>o.id),[2]);
    assert.equal(calls.length,arrivedLate?2:1);
    assert.equal(result.offer.comparison.scan.downloadFallback,false);
  }
});

test('when the normal scan is incomplete or malformed no download fallback is authorized',async()=>{
  const {market,calls}=mockMarket(q=>q.gpu_ram.gte>23500?429:Array(64).fill({...slower,inet_down:399}));
  const result=await findGpuOptions(market,spec,null,60);
  assert.equal(result.offer,undefined);
  assert.equal(result.availability.scan.throttled,true);
  assert.ok(calls.every(q=>q.inet_down.gte===2000));
  const invalid=mockMarket(()=>[null]);
  const raw=await invalid.market.search(spec,null,undefined,60);
  assert.equal(raw.audit.malformed,1);
  assert.equal(invalid.calls.length,1);
});

test('Generate rechecks all classes and requires a new choice on slowdown or recovery of the preferred tier',async t=>{
  const dir=mkdtempSync(join(tmpdir(),'oj-recheck-'));
  t.after(()=>rmSync(dir,{recursive:true,force:true}));
  let fleet=[slower];
  const {market,calls}=mockMarket(q=>fleet.filter(r=>r.inet_down>=q.inet_down.gte));
  const rented=[];
  const jobs=createVastJobs({provider:{...market,rent:async offer=>{rented.push(offer);return 101;}},
    dir,origin:'https://example.org',watch:false});
  const plan=ojRecipe();
  const q=await findGpuOptions(market,plan.spec,null,60);
  const j=jobs.createQuote({...plan,...q,maxMinutes:60});
  fleet=[slower,preferred];
  await jobs.generate(j,1,false,1);
  assert.deepEqual(j.choices.map(o=>o.id),[2]);
  assert.equal(rented.length,0);
  assert.ok(calls.every(q=>!q.machine_id));
  fleet=[slower];
  await jobs.generate(j,j.quoteVersion,true);
  assert.equal(j.offer.downloadFallback,true);
  fleet=[{...slower,inet_down:512}];
  await jobs.generate(j,j.quoteVersion,false,1);
  assert.equal(rented.length,0);
  assert.equal(j.offer.down,512);
  fleet=[{...slower,inet_down:512,...noHostStats}];
  await jobs.generate(j,j.quoteVersion,false,1);
  assert.deepEqual(rented.map(o=>o.down),[512]);
  calls.forEach(checkQuery);
});

test('saturated pages do not partition by effective core count when prices and speeds tie',async()=>{
  const fleet=Array.from({length:64},(_,i)=>row(i+1,i%2?24564:24565,.25,{cpu_cores_effective:i+1}));
  const {market,calls}=mockMarket(q=>fleet.filter(r=>byVram(q,r)).slice(0,q.limit));
  const {offer}=await findGpuOptions(market,spec,null,60);
  assert.equal(offer.comparison.eligible,64);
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
  fleet.push(row(151,32560,.30),row(152,98304,.5),row(153,98305,.01));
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
  assert.deepEqual(await market.search(spec,.5,{...q.offer,vram:128},30,.35),[]);
  assert.equal(calls.length,n);
  for(const query of calls){
    checkQuery(query);
    assert.ok(query.dph_total.lte===.5||query.dph_total.lt<=.5);
  }
});

test('partial inventory and contradictory listings never look complete or free',async()=>{
  const {market,calls}=mockMarket(q=>q.gpu_ram.gte>23500?429:q.gpu_ram.gte===23500?
    [null,row(1),row(1,24564,.4,{inet_up_cost:.1}),row(2),row(2,24564,.45),row(3),row(4,131072,.01),
      row(5),row(5,32560),row(6),row(6,24564,.4,{inet_down:500}),row(7,131072),row(7),...Array.from({length:55},()=>row(3))]:[]);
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
