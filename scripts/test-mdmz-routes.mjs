import {test} from 'node:test';
import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import express from 'express';
import {createVastStudio} from '../vast/routes.js';
import {offerInfo} from '../vast/provider.js';
import {texturePlan} from '../vast/original-e.js';
import {mdmzQuote,mdmzModels,mdmzDelivery,mdmzPromptMode,previousMdmzRevision} from '../vast/mdmz.js';
import {currentMarket} from '../vast/jobs.js';
import {checkpoint,failureSummary} from '../vast/single-diagnostics.js';

test('Comfy CPU fixture is the production 720p graph, with unmodified handoff to RIFE',()=>{
  const staged=texturePlan({photoWidth:72,photoHeight:128,sourceWidth:96,sourceHeight:128,frames:24,hasAudio:true});
  const fixture=JSON.parse(fs.readFileSync('vast/runtime/mdmz-check.json'));
  assert.deepEqual({...mdmzQuote(staged,720),models:mdmzModels.map(m=>m.path),memoryProfile:'e3-disk-rife-v1'},fixture);
});

for(const res of [720,1080])test('MDMZ '+res+'p quote is bound to the exact approved mode and prompt',async t=>{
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
  const studio=createVastStudio({dataDir:root,env:{VANTA_VAST_ORIGIN:'https://example.org'},
    provider,media:storage,results:storage,watch:false,encrypt:String,decrypt:String,
    callbackRequest:(url,opts)=>fetch(base+'/w/'+new URL(url).pathname.split('/').slice(-2).join('/'),opts)});
  const app=express();
  app.use(express.json());app.use('/w',studio.worker);app.use('/o',studio.owner);
  const server=app.listen(0,'127.0.0.1');
  await new Promise(resolve=>server.once('listening',resolve));
  t.after(()=>server.close());
  const base='http://127.0.0.1:'+server.address().port;
  const input={photoWidth:720,photoHeight:1280,sourceWidth:1280,sourceHeight:720,frames:360,hasAudio:res===1080};
  const staged=texturePlan(input);
  const source=studio.jobs.createSource({...staged,id:randomUUID(),photo:{key:'p',size:5,sha256:'f'.repeat(64)},
    video:{key:'v',size:5,sha256:'c'.repeat(64)}});
  const terms={workflow:'akatz',classMarket:true,autoExtend:true,photoMotion:'mdmz',mdmzResolution:res,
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
  assert(!currentMarket({...q.spec,revision:previousMdmzRevision}));
  assert(!currentMarket({...q.spec,mdmzPromptMode:undefined}));
  const order=patch=>post('jobs/'+q.id+'/generate',{quoteVersion:q.quoteVersion,offerId:42,...patch});
  for(const patch of [{mdmzResolution:res===720?1080:720},{mdmzPrompt:'different'},{mdmzPromptMode:undefined},{mdmzPromptMode:'manual'},{anchorFrame:0},
      {mdmzResolution:undefined},{photoMotion:'single'},{photoMotion:undefined}]){
    for(const refreshOnly of [true,false])assert.ok([400,409].includes((await order({...patch,refreshOnly})).status));
  }
  assert.equal(orders,0);
  const accepted=await order({});
  assert.equal(accepted.status,202,await accepted.text());
  assert.equal(orders,1);
  const read=name=>fetch(base+'/w/'+q.id+'/'+name,{headers:{Authorization:'Bearer '+token}});
  const m=await (await read('manifest')).json();
  assert.deepEqual(m.models,mdmzModels);
  assert.deepEqual(m.graph,mdmzDelivery(mdmzQuote(staged,res).graph,q.spec));
  assert.deepEqual(studio.jobs.graph(source),staged.graph);
  for(const name of ['mdmz_nodes.py','workflow_inputs.py','compact_nodes.py','worker.py'])
    assert.equal(await (await read(name)).text(),fs.readFileSync('vast/'+name,'utf8'));
  assert.equal((await read('single_scene.py')).status,404);
  const nodeCount=Object.keys(m.graph).length;
  const edgeCount=Object.values(m.graph).flatMap(n=>Object.values(n.inputs)).filter(Array.isArray).length;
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
