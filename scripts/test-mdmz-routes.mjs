import {test} from 'node:test';
import assert from 'node:assert/strict';
import {randomUUID,createHash} from 'node:crypto';
import {execFileSync} from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import express from 'express';
import {createVastStudio} from '../vast/routes.js';
import {offerInfo} from '../vast/provider.js';
import {texturePlan} from '../vast/original-e.js';
import {mdmzQuote,mdmzModels,mdmzDelivery,mdmzPromptMode,previousMdmzRevision} from '../vast/mdmz.js';
import {optimizedQuote,optimizedDelivery,optimizedMdmz} from '../vast/mdmz-469.js';
import {pins,sourcePack} from '../vast/mdmz-469-sources.mjs';
import {currentMarket,createVastJobs} from '../vast/jobs.js';
import {checkpoint,failureSummary} from '../vast/single-diagnostics.js';

test('MDMZ pre-render supervisor and system tool isolation',()=>{
  execFileSync('python3',['-B','scripts/test-mdmz-setup.py'],{timeout:30000});
});

test('MDMZ 469 release archives match all worker repositories, revisions and checksums',()=>{
  const {repos}=JSON.parse(fs.readFileSync('vast/runtime/deps.json'));
  const workerPins=execFileSync('python3',['-B','-c',`
import json, sys
from unittest.mock import Mock
sys.modules['requests'] = Mock()
from vast import worker
job = {'spec': {'revision': 'mdmz-h3-469-v1+vast-rife60.1', 'eProfile': 'mdmz-469-v1', 'h3Segments': 1}}
names = ['ComfyUI', *worker.node_repos(job)]
print(json.dumps([[name, *worker.REPOS[name], worker.ARCHIVES[worker.REPOS[name][1]]] for name in names]))
`],{encoding:'utf8'});
  assert.deepEqual(pins.map(([name,,sha])=>[name,...repos[name],sha]),JSON.parse(workerPins));
});

test('Comfy CPU fixture is the production 720p graph, with unmodified handoff to RIFE',()=>{
  const staged=texturePlan({photoWidth:72,photoHeight:128,sourceWidth:96,sourceHeight:128,frames:24,hasAudio:true});
  const fixture=JSON.parse(fs.readFileSync('vast/runtime/mdmz-check.json'));
  assert.deepEqual({...mdmzQuote(staged,720),models:mdmzModels.map(m=>m.path),memoryProfile:'e3-disk-rife-v1'},fixture);
});

// Replay the pre-render protocol only. A fake clock and a closed provider
// mean no account, instance, model or external endpoint is needed.
function setupLease(t,res=720,mode='mdmz') {
  const dir=fs.mkdtempSync(path.join(os.tmpdir(),'mdmz-prep-'));
  t.after(()=>fs.rmSync(dir,{recursive:true,force:true}));
  const staged=texturePlan({photoWidth:720,photoHeight:1280,sourceWidth:478,sourceHeight:854,frames:175,hasAudio:true});
  const {spec,graph}=res?(mode==='mdmz469'?optimizedQuote:mdmzQuote)(staged,res):staged;
  let now=2_000_000,releases=0;
  const instance={id:7,actual_status:'exited',status_msg:'PRIVATE https://private.invalid/secret'};
  const config={dir,clock:()=>now,provider:{listLabel:async()=>[instance],
    destroy:async id=>{assert.equal(id,7);releases++;}}};
  const jobs=createVastJobs(config);
  const j=jobs.createQuote({spec,graph,offer:{gpuCount:1},maxMinutes:60});
  instance.label=j.label;
  jobs.save(j,{started:now,deadline:now+3600000,state:'boot',monitorWorker:true,instance:7});
  const advance=ms=>{now+=ms;};
  jobs.startup(j,'fetch');
  jobs.event(j,'setup');
  for(const code of ['packages','apt-index','apt-download','apt-install'])jobs.startup(j,code);
  advance(5800);
  jobs.heartbeat(j,{bytes:123,done:0,cached:0,total:7,resources:{ramMiB:1200,freeDiskMiB:90000}});
  return {j,jobs,advance,instance,releases:()=>releases,restore:()=>{
    const restored=createVastJobs(config);
    return restored.publicJob(restored.get(j.id));
  }};
}

for(const mode of ['mdmz','mdmz469'])for(const res of [720,1080])test(mode+' '+res+'p persists last setup evidence across an abrupt container exit',async t=>{
  const {jobs,j,advance,restore,releases}=setupLease(t,res,mode);
  assert.equal(optimizedMdmz(j.spec),mode==='mdmz469');
  advance(115938);
  await jobs.reconcile(j);
  await jobs.reconcile(j);
  const result=restore();
  assert.equal(releases(),1);
  assert.equal(result.state,'failed');
  assert.equal(result.startup.failure.stage,'apt-install');
  assert.equal(result.startup.failure.reason,'exited');
  assert.equal(result.startup.failure.silenceSec,115);
  assert.equal(result.startup.failure.freeDiskMiB,90000);
  assert.match(result.error,/Memasang alat sistem/);
  assert.match(result.error,/exited/);
  assert.doesNotMatch(JSON.stringify(result),/PRIVATE|private\.invalid|out of memory|SIGKILL/i);
  assert(!result.diagnostics);
});

test('MDMZ separates an exit code from a confirmed OOM, and tolerates a stale host status',async t=>{
  for(const killed of [false,true]){
    const {jobs,j,instance,advance,restore,releases}=setupLease(t);
    instance.status_msg='exited with code 137 '+(killed?'OOMKilled: true':'OOMKilled: false')+' PRIVATE';
    advance(55000);
    await jobs.reconcile(j);
    assert.equal(releases(),0);
    advance(65000);
    await jobs.reconcile(j);
    const result=restore();
    assert.equal(result.startup.failure.exitCode,137);
    assert.equal(!!result.startup.failure.oomKilled,killed);
    assert.equal(/OOM/.test(result.error),killed);
    assert(!JSON.stringify(result).includes('PRIVATE'));
  }
});

test('A known setup failure survives a late callback and precedes release',async t=>{
  const {jobs,j,restore,releases}=setupLease(t);
  jobs.event(j,'failed','Proses persiapan berhenti.',{setupFault:{kind:'process',signal:9,oomDelta:0,
    secret:'PRIVATE',exitCode:9999}});
  jobs.event(j,'failed','PRIVATE');
  jobs.startup(j,'models');
  jobs.cancel(j);
  assert.equal(restore().startup.failure.signal,9);
  assert.equal(releases(),0);
  await jobs.reconcile(j);
  assert.equal(releases(),1);
  const result=restore();
  assert.equal(result.startup.failure.stage,'apt-install');
  assert.match(result.error,/SIGKILL/);
  assert.doesNotMatch(JSON.stringify(result.startup.failure),/PRIVATE|exitCode|oomKilled/);
});

test('MDMZ owner receives an actionable model error without raw provider or worker fields',async t=>{
  const {jobs,j,restore}=setupLease(t);
  jobs.startup(j,'models');
  jobs.event(j,'failed','Gagal saat unduhan model.',{setupFault:{kind:'model',model:6,problem:'http',http:503,
    details:'PRIVATE',endpoint:'https://private.invalid'}});
  await jobs.reconcile(j);
  const result=restore();
  assert.match(result.error,/Model ke-6.*HTTP 503/);
  assert.doesNotMatch(JSON.stringify(result),/PRIVATE|private\.invalid/);
});

test('MDMZ setup records silence without inventing a provider exit',async t=>{
  const {jobs,j,advance,restore}=setupLease(t);
  advance(300000);
  await jobs.reconcile(j);
  assert.equal(restore().startup.failure.reason,'silent');
  assert.doesNotMatch(restore().error,/exited|SIGKILL/);
});

test('No setup diagnostics on cancellation, after execution starts or on E',async t=>{
  for(const what of ['owner','render','E']){
    const {jobs,j,advance,restore}=setupLease(t,what==='E'?0:720);
    if(what==='owner')jobs.cancel(j);
    if(what==='render')jobs.event(j,'render');
    advance(115938);
    await jobs.reconcile(j);
    const result=restore();
    assert(!result.startup.failure);
    if(what!=='owner')assert.equal(result.error,'Program pada mesin Vast.ai berhenti. Vanta meminta pelepasan GPU.');
  }
});

for(const mode of ['mdmz','mdmz469'])for(const res of [720,1080])test(mode+' '+res+'p quote is bound to the exact approved mode and prompt',async t=>{
  const root=fs.mkdtempSync(path.join(os.tmpdir(),'mdmz-test-'));
  t.after(()=>fs.rmSync(root,{recursive:true,force:true}));
  let searches=0,orders=0,token;
  // All provider and blob operations are in-process fixtures. HTTP stays on loopback.
  const provider={
    search:async spec=>{
      searches++;
      return [offerInfo({id:42,machine_id:84,cpu_arch:'amd64',num_gpus:1,gpu_arch:'nvidia',
        gpu_name:'RTX 5090',gpu_ram:32560,cpu_ram:128*1024,cpu_cores_effective:16,
        disk_space:220,inet_down:750,inet_down_cost:0,inet_up:750,inet_up_cost:0,
        compute_cap:1200,cuda_max_good:13,verification:'verified',reliability:.99,dph_total:.53},spec)];
    },
    rent:async (_o,_l,_url,bearer)=>{orders++;token=bearer;return 123;}
  };
  const storage={ready:true,verify:async f=>f};
  const bodies=pins.map(([name])=>Buffer.from(name));
  const mdmzPack=sourcePack(root,bodies.map((b,i)=>[pins[i][0],b.length,createHash('sha256').update(b).digest('hex')]));
  const start=()=>createVastStudio({dataDir:root,mdmzPack,env:{VANTA_VAST_ORIGIN:'https://example.org'},
    provider,media:storage,results:storage,watch:false,encrypt:String,decrypt:String,
    callbackRequest:(url,opts)=>fetch(base+'/w/'+new URL(url).pathname.split('/').slice(-2).join('/'),opts)});
  let studio=start();
  const app=express();
  app.use(express.json());app.use('/w',(req,res,next)=>studio.worker(req,res,next));app.use('/o',studio.owner);
  const server=app.listen(0,'127.0.0.1');
  await new Promise(resolve=>server.once('listening',resolve));
  t.after(()=>server.close());
  const base='http://127.0.0.1:'+server.address().port;
  const input={photoWidth:720,photoHeight:1280,sourceWidth:1280,sourceHeight:720,frames:360,hasAudio:res===1080};
  const staged=texturePlan(input);
  const source=studio.jobs.createSource({...staged,id:randomUUID(),photo:{key:'p',size:5,sha256:'f'.repeat(64)},
    video:{key:'v',size:5,sha256:'c'.repeat(64)}});
  const terms={workflow:'akatz',classMarket:true,autoExtend:true,photoMotion:mode,mdmzResolution:res,
    mdmzPromptMode};
  const post=(route,data)=>fetch(base+'/o/'+route,{method:'POST',headers:{'X-Vanta-Action':'vast','Content-Type':'application/json'},
    body:JSON.stringify({...terms,...data})});
  const quote=(patch={})=>post('quotes',{sourceId:source.id,...patch});
  for(const patch of [{mdmzResolution:768},{mdmzResolution:'720'},{mdmzResolution:undefined},
      {anchorFrame:0},{photoMotion:'single'},{photoMotion:false}]){
    assert.equal((await quote(patch)).status,400,JSON.stringify(patch));
  }
  for(const patch of [{mdmzPromptMode:undefined},{mdmzPromptMode:'manual'},{mdmzPrompt:''},
      {mdmzPrompt:'subject_definitions:\nA\nretention_analysis:\nB'},{mdmzPrompt:[]}]){
    assert.equal((await quote(patch)).status,409,JSON.stringify(patch));
  }
  assert.equal(searches,0);
  const response=await quote(), q=await response.json();
  assert.equal(response.status,201,JSON.stringify(q));
  assert.deepEqual([q.spec.width,q.spec.height,q.spec.fps,q.spec.outputFrames],[res,res*16/9,60,900]);
  assert.equal(q.spec.mdmzPromptMode,'qwen-photo-v1');
  assert(!('mdmzPrompt' in q.spec));
  assert(currentMarket(q.spec));
  assert.equal(optimizedMdmz(q.spec), mode==='mdmz469');
  assert(!currentMarket({...q.spec,eProfile:mode==='mdmz'?'mdmz-469-v1':'mdmz-v1'}));
  assert(!currentMarket({...q.spec,revision:previousMdmzRevision}));
  assert(!currentMarket({...q.spec,mdmzPromptMode:undefined}));
  const order=patch=>post('jobs/'+q.id+'/generate',{quoteVersion:q.quoteVersion,offerId:42,...patch});
  for(const patch of [{mdmzResolution:res===720?1080:720},{mdmzPrompt:'different'},{mdmzPromptMode:undefined},{mdmzPromptMode:'manual'},{anchorFrame:0},
      {mdmzResolution:undefined},{photoMotion:mode==='mdmz'?'mdmz469':'mdmz'},{photoMotion:'single'},{photoMotion:undefined}]){
    for(const refreshOnly of [true,false])assert.ok([400,409].includes((await order({...patch,refreshOnly})).status));
  }
  assert.equal(orders,0);
  const optimized=mode==='mdmz469';
  if(optimized){
    const blocked=async reason=>{
      const r=await order({});
      assert.equal(r.status,503);
      assert.equal((await r.json()).error,'GPU belum disewa. Paket '+reason+' untuk MDMZ Optimasi 469.');
      assert.equal(orders,0);
      assert.equal(studio.jobs.get(q.id).state,'quoted');
    };
    for(const [i,sha] of mdmzPack.digests.entries()){
      const file=mdmzPack.file(sha);
      const label=pins[i][0].split('/').at(-1);
      await blocked(label+' tidak ditemukan');
      fs.writeFileSync(file,Buffer.alloc(0));
      await blocked(label+' tidak lengkap');
      fs.writeFileSync(file,Buffer.alloc(bodies[i].length));
      await blocked(label+' gagal verifikasi isi');
      fs.writeFileSync(file,bodies[i]);
    }
  }
  const accepted=await order({});
  assert.equal(accepted.status,202,await accepted.text());
  assert.equal(orders,1);
  const read=name=>fetch(base+'/w/'+q.id+'/'+name,{headers:{Authorization:'Bearer '+token}});
  const m=await (await read('manifest')).json();
  assert.deepEqual(m.models,mdmzModels);
  assert.deepEqual(m.mdmz469Sources,optimized?mdmzPack.digests:undefined);
  const resource='source-469/'+mdmzPack.digests[0];
  assert.equal((await fetch(base+'/w/'+q.id+'/'+resource)).status,403);
  assert.equal((await read('source-469/'+'f'.repeat(64))).status,404);
  for(const [i,sha] of mdmzPack.digests.entries()){
    const response=await read('source-469/'+sha);
    assert.equal(response.status,optimized?200:404);
    if(optimized){
      assert.match(response.headers.get('cache-control'),/no-store/);
      assert.deepEqual(Buffer.from(await response.arrayBuffer()),bodies[i]);
    }
  }
  const expected=optimized?optimizedDelivery(optimizedQuote(staged,res).graph,q.spec):
    mdmzDelivery(mdmzQuote(staged,res).graph,q.spec);
  assert.deepEqual(m.graph,expected);
  const extra=await read('mdmz_469.py');
  assert.equal(extra.status,optimized?200:404);
  if(optimized)assert.equal(await extra.text(),fs.readFileSync('vast/mdmz_469.py','utf8'));
  assert.deepEqual(studio.jobs.graph(source),staged.graph);
  for(const name of ['mdmz_nodes.py','workflow_inputs.py','compact_nodes.py','worker.py'])
    assert.equal(await (await read(name)).text(),fs.readFileSync('vast/'+name,'utf8'));
  assert.equal((await read('single_scene.py')).status,404);
  // A service restart during sampling must retain the original worker,
  // sampler and authorization. An old job must not acquire the new module.
  const before=studio.jobs.get(q.id);
  studio.jobs.event(before,'render','',{value:3,max:20,segment:1,segments:1});
  studio=start();
  const resumed=studio.jobs.get(q.id);
  assert.equal(resumed.state,'render');
  assert.equal(resumed.progress.value,3);
  assert.equal(resumed.deadline,before.deadline);
  assert.equal(resumed.instance,before.instance);
  assert.deepEqual(await (await read('manifest')).json(),m);
  assert.equal((await read(resource)).status,optimized?200:404);
  assert.equal((await read('mdmz_469.py')).status,optimized?200:404);
  studio.jobs.event(resumed,'render','',{value:4,max:20,segment:1,segments:1});
  assert.equal(resumed.progress.value,4);
  assert.equal(orders,1);
  const nodeCount=Object.keys(m.graph).length;
  const edgeCount=Object.values(m.graph).flatMap(n=>Object.values(n.inputs)).filter(Array.isArray).length;
  const sampler=checkpoint(q,{v:1,phase:'execute',seq:2,node:'469',kind:'VantaMdmz469',
    reason:'tensor',nodeCount,edgeCount,observed:0,finished:[],edges:[],source:'mdmz_469.py',
    line:1,plan:{'469':'VantaMdmz469'}},1,true).nodeTrace;
  assert.equal(sampler.kind,optimized?'VantaMdmz469':null);
  assert.equal(sampler.plan['469'],optimized?'VantaMdmz469':undefined);
  assert.deepEqual(sampler.location,optimized?['mdmz_469.py',1]:undefined);
  const trace=checkpoint(q,{v:1,phase:'execute',seq:2,node:'86',kind:'TextGenerate',port:'image',
    reason:'tensor',nodeCount,edgeCount,observed:1,finished:['496'],edges:[['496',0,'86','image',null,null,null]],
    plan:{'85':'CLIPLoader','86':'TextGenerate','87':'StringConcatenate'},prompt:'PRIVATE'},1,true).nodeTrace;
  assert.match(failureSummary(trace),/496\[0\] → image/);
  assert.equal(trace.kind,'TextGenerate');
  assert(!JSON.stringify(trace).includes('PRIVATE'));
  const {nodeTrace}=checkpoint(q,{v:1,phase:'execute',seq:4,node:'464',kind:'MiniMaxH3ReferenceToVideo',
    port:'ref_videos.ref_video_0',reason:'tensor',nodeCount,edgeCount,observed:1,
    finished:['970'],edges:[['1103',0,'464','ref_videos.ref_video_0',null,null,null]],
    plan:{'970':'VantaMdmzVideo','503':'SAM3_Detect','1021':'UnloadAllModels'},extra:'private'},1,true);
  assert.equal(nodeTrace.plan['503'],'SAM3_Detect');
  assert.match(failureSummary(nodeTrace),/1103\[0\] → ref_videos.ref_video_0/);
  assert.ok(!JSON.stringify(nodeTrace).includes('private'));
});
