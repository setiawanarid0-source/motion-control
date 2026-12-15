// No network, GPU, user media or real billing. Run with node --test scripts/test-oj-metrics.mjs.
import {test} from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import {ojRecipe,ojRevision} from '../vast/openjutsu.js';
import {trackOJ,reportOJ} from '../vast/oj-metrics.js';
import {createPerformanceHistory} from '../vast/performance.js';
import {createVastJobs,RETENTION} from '../vast/jobs.js';

const epoch=1700000000000;
function temp(t){
  const dir=fs.mkdtempSync(path.join(os.tmpdir(),'vanta-oj-'));
  t.after(()=>fs.rmSync(dir,{force:true,recursive:true}));
  return dir;
}
function job(){
  return {id:'private-id',state:'quoted',tokenHash:'private-hash',
    offer:{name:'RTX 4090',gpuCount:1,ram:80,cores:16,cpu:'Intel(R) Xeon(R) CPU @ 2.70GHz',
      gpuArch:'nvidia',cpuArch:'amd64',computeCap:890,cuda:13.1,machineId:273,vramClass:24,vram:24,
      memoryProfile:'standard',down:1200,up:300,disk:120,diskBW:880,hour:.55,region:'private-location'},
    spec:{...ojRecipe({role:'private-person'}).spec,photoName:'private-photo.png',videoName:'private.mp4',
      inputBytes:500000,unprobed:false,sourceWidth:1920,sourceHeight:1080,sourceFps:30,sourceFrames:300,
      frames:240,width:1920,height:1088,h3Segments:2,h3ModelFrames:282,h3Padding:3,peakFrames:141,
      duration:10,hasAudio:false,outputFrames:600}};
}
function save(j,patch,ms){
  trackOJ(j,patch,epoch+ms);
  Object.assign(j,patch);
}
test('only bounded cumulative numeric observations are checkpointed',t=>{
  const dir=temp(t), j=job();
  save(j,{state:'renting',started:epoch},0);
  reportOJ(j,{ojMetrics:{h3Ms:801,samMs:100,h3StepsMs:[40,40],h3SegmentsMs:[700,101],samSegmentsMs:[70,30],
    minFreeDiskMiB:60000,samplesPartial:true,modelBytes:100000000,modelMs:2000,downloadMbps:9999,
    uploadMbps:9000,peakVramMiB:19000,photoWidth:802,photoHeight:1200,hasAudio:true}});
  reportOJ(j,{ojMetrics:{h3Ms:800,h3StepsMs:[80],h3SegmentsMs:[650],samSegmentsMs:[80,20,-10],
    failureCode:'private-error',prompt:'private-prompt',peakCpuCores:Infinity,samplesPartial:false,
    decodeMs:'666',minFreeDiskMiB:61000,peakVramMiB:1200,encodeMs:4e9,peakGpuPercent:101,
    peakRamMiB:-1,inputMs:0.9}});
  reportOJ(j,{ojMetrics:{h3StepsMs:Array(2881).fill(1),h3SegmentsMs:Array(481).fill(1)}});
  reportOJ(j,{ojMetrics:{h3StepsMs:[1,{toString:'private'}],h3SegmentsMs:[12,0]}});
  save(j,{state:'setup',resources:{ramMiB:20000,cpuCores:2.2,freeDiskMiB:42000,gpus:[{use:93,usedMiB:20000}]}},1000);
  save(j,{state:'render',sampledMiB:{h3:[21234]},resources:{ramMiB:1000,freeDiskMiB:55000}},4000);
  save(j,{state:'releasing',finishedAt:new Date(epoch+8000).toISOString(),verified:{bytes:5000000,token:'private-receipt'},
    phaseMs:{render:2500,transfer:1000,url:'private-url'},preparation:{total:2,done:2,cached:0,private:1}},8000);
  save(j,{state:'done',releasedAt:epoch+8234},8234);
  assert.doesNotMatch(JSON.stringify(j.ojMetrics),/private|Mbps|inputMs|decodeMs|encodeMs/);
  const history=createPerformanceHistory(dir,[j]);
  const [row]=history.openJutsu().records;
  assert.equal(history.list().length,0);
  assert.equal(row.spec.revision,ojRevision);
  assert.equal(row.spec.ojDigest,j.spec.ojDigest);
  assert.equal(row.spec.roleSelected,true);
  assert.equal(row.spec.steps,6);
  assert.equal(row.spec.outputFps,60);
  assert.equal(row.spec.overlapFrames,39);
  assert.equal(row.spec.hasAudio,false);
  assert.equal(row.spec.photoWidth,802);
  assert.equal(row.spec.models.length,JSON.parse(fs.readFileSync(new URL('../vast/openjutsu/models.json',import.meta.url))).length);
  assert.ok(row.spec.models.every(m=>/^[a-f0-9]{64}$/.test(m.sha256) && !m.name.includes('/')));
  const worker=fs.readFileSync(new URL('../vast/worker.py',import.meta.url),'utf8');
  assert.ok(worker.includes(row.spec.rifeSha256) && worker.includes(row.spec.rife+'.zip'));
  assert.equal(row.offer.machineId,273);
  assert.equal(row.offer.vramClass,24);
  assert.equal(row.offer.cpu,j.offer.cpu);
  assert.equal(row.offer.cuda,13.1);
  assert.equal(row.elapsed,8000);
  assert.equal(row.leaseMs,8234);
  assert.equal(row.releaseMs,234);
  assert.equal(row.setupMs,4000);
  assert.equal(row.failure,null);
  assert.equal(row.chargeStatus,'pending');
  assert.equal(row.charges,null);
  assert.deepEqual(row.metrics,{samMs:100,h3Ms:801,h3StepsMs:[40,40],h3SegmentsMs:[700,101],samSegmentsMs:[70,30],
    minFreeDiskMiB:42000,samplesPartial:true,modelBytes:100000000,modelMs:2000,peakVramMiB:21234,
    peakRamMiB:20000,peakCpuCores:2.2,peakGpuPercent:93,downloadMbps:400,uploadMbps:40});
  assert.ok(row.preparation.complete && row.preparation.cold);
  assert.doesNotMatch(JSON.stringify(row),/private|https?:|\\.mp4|\\.png/);
});

test('quarantines old observations and never learns from quotes or raw failure messages',t=>{
  const dir=temp(t);
  const old=job();
  Object.assign(old,{started:epoch-1000,phaseMs:{},state:'done',releasedAt:epoch,verified:{bytes:1024}});
  const legacy={...old,spec:{width:1920,height:1088,frames:240,revision:'legacy-v1'}};
  fs.writeFileSync(path.join(dir,'performance-v1.json'),JSON.stringify([old,legacy]));
  const h=createPerformanceHistory(dir,[job()]);
  assert.deepEqual(h.list(),[legacy]);
  assert.equal(h.openJutsu().total,0);
  const outcomes=[
    ['timeout',{leaseExpired:true}],['host_deadline',{leaseExpired:true,hostDeadline:true}],
    ['budget',{leaseExpired:true,budgetDeadline:true}],['cancelled',{error:'Render dihentikan oleh pemilik.'}],
    ['rejected',{definitelyRejected:true}],['vram',{error:'CUDA out of memory: private-path'}],
    ['sam',{},'sam'],['other',{},'private-prompt']
  ];
  for(const [i,[reason,patch,code]] of outcomes.entries()){
    const j=job();
    save(j,{started:epoch+i,state:'renting'},i);
    save(j,{state:'render'},1000);
    reportOJ(j,{ojMetrics:{failureCode:code,samplesPartial:true,h3Ms:50}});
    save(j,{state:'releasing',error:'private-error https://private',...patch},2000);
    h.record(j);
    assert.equal(h.openJutsu().records[0].state,'releasing');
    save(j,{state:'failed',releasedAt:epoch+3000},3000);
    h.record(j);
    const {records:[row],total}=h.openJutsu();
    assert.equal(total,i+1);
    assert.equal(row.verified,false);
    assert.deepEqual(row.failure,{stage:'render',reason});
    assert.equal(row.chargeStatus,reason==='rejected'?'not_rented':'pending');
    assert.doesNotMatch(JSON.stringify(row),/private/);
  }
  assert.equal(h.list().length,1);
  assert.equal(h.openJutsu({offset:'2',limit:'1'}).records[0].failure.reason,'vram');
  assert.equal(h.openJutsu({limit:9999}).limit,100);
  assert.equal(h.openJutsu({offset:-1,limit:{toString:1}}).limit,25);
  assert.equal(createPerformanceHistory(dir,[]).openJutsu().total,outcomes.length);
});

test('transient volume failures retry the latest snapshot independently of release',t=>{
  const dir=temp(t),j=job(),folder=path.join(dir,'openjutsu-history-v1');
  fs.writeFileSync(folder,'temporarily unavailable');
  const h=createPerformanceHistory(dir,[]);
  save(j,{started:epoch,state:'renting'},0);
  save(j,{state:'unconfirmed'},1000);
  assert.equal(h.record(j),false);
  save(j,{state:'failed',releasedAt:epoch+2000},2000);
  assert.equal(h.record(j),false);
  fs.unlinkSync(folder);
  h.retry();
  const fresh=createPerformanceHistory(dir,[]);
  assert.equal(fresh.openJutsu().total,1);
  assert.equal(fresh.openJutsu().records[0].state,'failed');
});

test('checkpoints through restart, updates late billing in place and outlives the media files',async t=>{
  const dir=temp(t);
  let now=epoch,amount=null;
  const restart=()=>createVastJobs({dir,provider:{charges:async()=>amount,destroy:async()=>{}},clock:()=>now});
  let jobs=restart();
  const {offer,spec}=job();
  let j=jobs.createQuote({offer,spec,graph:{},maxBudget:1,maxMinutes:60});
  jobs.save(j,{started:now,state:'renting',deadline:now+3600000,instance:123});
  jobs.save(j,{state:'boot'});
  now+=2000;
  jobs.heartbeat(j,{ojMetrics:{inputMs:53,peakVramMiB:23840}});
  now+=3000;
  jobs.event(j,'render','',{ojMetrics:{samMs:700}});
  jobs=restart();
  j=jobs.get(j.id);
  assert.equal(j.ojMetrics.inputMs,53);
  assert.equal(j.ojMetrics.samMs,700);
  now+=5000;
  jobs.event(j,'rife','',{ojMetrics:{h3Ms:3000}});
  now+=3000;
  jobs.event(j,'transfer','',{ojMetrics:{rifeMs:2550,encodeMs:150,exportMs:3000}});
  now+=1000;
  jobs.save(j,{state:'returning',finishedAt:new Date(now).toISOString()});
  jobs.save(j,{state:'releasing',verified:{bytes:1000000}});
  const latest=()=>jobs.ojHistory().records[0];
  assert.equal(latest().state,'releasing');
  now+=2000;
  await jobs.reconcile(j);
  assert.equal(latest().state,'done');
  assert.equal(latest().metrics.uploadMbps,8);
  assert.equal(latest().metrics.rifeMs,2550);
  assert.equal(latest().elapsed,14000);
  assert.equal(latest().releaseMs,2000);
  await jobs.refreshCharges(j,true);
  assert.equal(latest().lastChargeQuery,now);
  assert.equal(latest().chargeStatus,'pending');
  for(const price of [0,.031]){
    now+=6000;
    amount=price;
    await jobs.refreshCharges(j,true);
    assert.equal(latest().charges,price);
    assert.equal(latest().chargeStatus,'reported');
    assert.equal(jobs.ojHistory().total,1);
  }
  now+=RETENTION+1;
  await jobs.tick();
  jobs=restart();
  assert.equal(jobs.get(j.id),undefined);
  assert.equal(jobs.performanceHistory().length,0);
  assert.equal(jobs.ojHistory().total,1);
  assert.equal(latest().charges,.031);
});

test('an output recovered after a timeout and release retry replaces the failed attempt',async t=>{
  const dir=temp(t);
  let now=epoch,attempts=0;
  const provider={async destroy(){
    if(!attempts++)throw Error('private-provider-error');
  }};
  const jobs=createVastJobs({dir,provider,clock:()=>now});
  const {offer,spec}=job();
  const j=jobs.createQuote({offer,spec,graph:{},maxBudget:1,maxMinutes:60});
  jobs.save(j,{started:now,state:'renting',deadline:now+3600000,instance:123});
  now+=10000;
  jobs.save(j,{state:'transfer'});
  now+=2000;
  jobs.save(j,{state:'returning',finishedAt:new Date(now).toISOString(),
    pendingProof:{bytes:1000000,hash:'private-receipt'}});
  now=j.deadline;
  await jobs.tick();
  assert.equal(jobs.ojHistory().records[0].state,'releasing');
  now+=1000;
  await jobs.tick();
  const [failed]=jobs.ojHistory().records;
  assert.deepEqual(failed.failure,{stage:'returning',reason:'timeout'});
  assert.equal(failed.releaseAttempts,1);
  assert.equal(failed.metrics.uploadMbps,undefined);
  const restarted=createVastJobs({dir,provider,clock:()=>now,resultExists:async()=>true});
  await restarted.tick();
  const {records:[done],total}=restarted.ojHistory();
  assert.equal(total,1);
  assert.equal(done.state,'done');
  assert.equal(done.failure,null);
  assert.equal(done.elapsed,12000);
  assert.equal(done.metrics.uploadMbps,4);
  assert.doesNotMatch(JSON.stringify(done),/private/);
  assert.equal(attempts,2);
});
