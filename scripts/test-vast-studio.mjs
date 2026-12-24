import assert from 'node:assert/strict';
import { test } from 'node:test';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import { execFile, execFileSync } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { Readable } from 'node:stream';
import express from 'express';
import { h3PhotoPlan } from '../minimax-h3-motion.js';
import {photoLayout,photoRequirements,fitsPhotoHardware} from '../vast/photo-grid.js';
import {samModel,revision as poseRevision,priorMotionPlan as relayPlan,relayWindows,relayDelivery,photoRelayRevision,fixedRelayRevision} from '../vast/relay.js';
import { compactGraph, nativeGraph, models, verifyOutput, originalEGraph, revision, photoEncoderBytes } from '../vast/workflow.js';
import { turbo8GraphForInputs, turbo8TemporalPlan } from '../h3-akatz-turbo8.js';
import { createVastProvider, offerInfo, estimateOffer, needs, fitsLimits, findGpuOptions, fitsBudget, rentalWindowMs } from '../vast/provider.js';
import { machineState } from '../vast/startup.js';
import { createVastJobs } from '../vast/jobs.js';
import { createVastStudio } from '../vast/routes.js';
import { compare, comparison15s, host, projections, referenceRun, video } from './simulate-vast-cost.mjs';

const hash = bytes => createHash('sha256').update(bytes).digest('hex');
const spec = {frames:6,duration:.25,outputFrames:15,width:1080,height:1080,hasAudio:false};
const listing = {id:42,machine_id:64,cpu_arch:'amd64',num_gpus:1,gpu_name:'GPU Fixture',gpu_ram:96000,cpu_ram:256000,disk_space:220,
  cpu_cores_effective:16,inet_down:750,inet_down_cost:0,inet_up_cost:0,dph_total:.55};
const offer = estimateOffer(offerInfo(listing,spec),spec);
const root = t => {const dir=fs.mkdtempSync(path.join(os.tmpdir(),'vanta-vast-test-'));t.after(()=>fs.rmSync(dir,{recursive:true,force:true}));return dir;};
const quote = () => ({offer,spec,graph:{},photo:{},video:{},maxMinutes:30,maxHour:1});

test('Vast worker resumes and checks model downloads',()=>{
  execFileSync('python3',['-B','scripts/test-vast-download.py'],{stdio:'pipe'});
  execFileSync('python3',['-B','scripts/test-vast-compact.py'],{stdio:'pipe'});
  execFileSync('python3',['-B','scripts/test-e-worker.py'],{stdio:'pipe'});
});

test('a capped guide avoids a full tensor clone but partial slices still take effect',()=>{
  const frames=206;
  const g=nativeGraph({...h3PhotoPlan(1080,1926),inferenceProfile:'akatz-v1.5-native4-ref2v',fps:24,totalFrames:frames,hasAudio:true,seed:1});
  const compact=()=>compactGraph(g,{frames,outputFrames:515},true);
  const part=compact();
  assert.equal(part[1000].inputs.frame_load_cap,124);
  assert.deepEqual(part[1005].inputs['ref_videos.ref_video_1'],['1003',0]);
  assert.deepEqual(part[1003].inputs.image1,['1000',0]);
  assert.deepEqual(part[1001].inputs.image,['1000',0]);
  assert.equal(part[1042].inputs.amount,37);
  assert.equal(part[1006],undefined);
  assert.equal(part[1040].inputs.frame_load_cap,87);
  assert.equal(part[1041].inputs.batch_index,86);
  assert.equal(part[490].inputs.output_frames,515);
  for(const id of [1011,1051,1047])assert.deepEqual(part[id],g[id]);
  for(const [n,id,start,count] of [[0,1014,0,124],[1,1054,5,82]]){
    const writer=part['vast_part_'+n].inputs;
    assert.equal(part[id],undefined);
    assert.deepEqual(part[id+1].inputs.image,g[id].inputs.image);
    assert.deepEqual([writer.start_frame,writer.frame_count],[start,count]);
  }
  g[1006].inputs.length=123;
  assert.deepEqual(compact()[1006],g[1006]);
  g[1006].inputs.length=124;g[1006].inputs.batch_index=1;
  assert.deepEqual(compact()[1006],g[1006]);
});

// Fingerprints from the original 4970111b RunningHub builder before adding
// RIFE. Only replace the two receipt-based LoRA loaders with the Vast ones.
test('Turbo8 texture E matches 10 Dec #135 for both photo grids, audio and long continuations',()=>{
  for(const [width,height,totalFrames,hasAudio,digest] of [
    [862,1536,206,true,'28b2f6fd996430eac6c3b9aa163cf4e285ba84e8f81e7b753c1382250b25e3f6'],
    [1080,1080,48,true,'26cfbab6fc2e34c754c30ad9f8249929f4c15bb44e973251b04c53b47b17876d'],
    [1620,2880,504,false,'8056c5ff71b6d326130d18db7ee21637f6dba9316319b0636de05f3605ab811f'],
    [768,1366,1440,true,'f1d446ac7f5e7d7d92a6ba3ae8529a7edea3f3f160360ef70f88b4234bbf22be']
  ]){
    const source={...h3PhotoPlan(width,height),fps:24,totalFrames,hasAudio};
    assert.equal(hash(JSON.stringify(originalEGraph(source))),digest);
  }
});

test('the photo caption and the original video guide go directly to each texture E segment',()=>{
  const files={imageName:'photo.png',videoName:'guide.mp4',localModels:true,
    characterLoraFile:'character.safetensors',turboLoraFile:'turbo.safetensors'};
  for(const frames of [6,124,125,168,206,243,244,360,362,363,504,720,1440]){
    const source={...h3PhotoPlan(862,1536),fps:24,totalFrames:frames,hasAudio:true,expressionCues:[8,4,4,4]};
    const baseline=turbo8GraphForInputs({...files,source:{...source,akatzRecipe:'turbo8'}});
    const windows=turbo8TemporalPlan({...source,akatzRecipe:'turbo8-texture'}).segments;
    const staged=nativeGraph(source), cfg={frames,outputFrames:Math.floor(frames*2.5)};
    for(const graph of [staged,compactGraph(staged,cfg,true),compactGraph(staged,cfg,false)]){
      for(const id of [85,86,87])assert.deepEqual(graph[id],baseline[id]);
      assert.equal(Object.values(graph).filter(n=>n.class_type==='TextGenerate').length,1);
      assert.deepEqual(graph[86].inputs.image,['30',0]);
      assert.equal(graph[86].inputs.video,undefined);
      assert.deepEqual(graph[87].inputs.string_b,['86',0]);
      assert.match(graph[87].inputs.string_a,/Do not borrow the video performer identity/);
      assert.match(graph[87].inputs.string_a,/blinks.*smiles/);
      assert.equal(graph[8].inputs.shift_video,6);
      assert.equal(graph[8].inputs.shift_audio,3);
      assert.deepEqual(graph[32].inputs.image,['33',0]);
      assert.deepEqual(graph[33].inputs.image,['30',0]);
      assert.equal(graph[33].inputs.width,1080);
      assert.equal(graph[33].inputs.height,1924);
      assert.equal(Object.keys(graph).some(id=>id.startsWith('photo_prompt_')),false);
      for(const {base,inputFrames} of windows){
        const {inputs}=graph[base+5];
        assert.equal(inputs.length,124);
        assert.deepEqual(inputs.prompt,['87',0]);
        assert.deepEqual(inputs['ref_images.ref_image_1'],['32',0]);
        assert.deepEqual(inputs['ref_videos.ref_video_1'],[String(base+3),0]);
        assert.equal(graph[base+2].inputs.amount,Math.max(1,124-inputFrames));
      }
    }
  }
});

test('the verified caption model is included once in texture E setup and disk planning',()=>{
  const files=models.filter(m=>m.path==='text_encoders/qwen3.5_9b_w4a8_gptq.safetensors');
  assert.equal(files.length,1);
  assert.ok(files[0].url.endsWith('/'+files[0].path));
  assert.equal(files[0].sha256,'4cc6a1543ad2061806da46f35f90cadb4801dcba246c44782cf42ec0feb6407c');
  assert.equal(photoEncoderBytes,7343591088);
  const v={...spec,photoEncoderBytes};
  const planned=estimateOffer(offer,v);
  assert.equal(planned.estimate.coldGB,58.4);
  assert.ok(planned.setupMinutes>offer.setupMinutes);
  assert.equal(planned.renderMinutes,offer.renderMinutes);
  assert.equal(planned.hour,offer.hour);
  assert.equal(needs(v).diskGB,needs(spec).diskGB);
  const long=video(1440);
  assert.ok(needs({...long,photoEncoderBytes}).diskGB>needs(long).diskGB);
});

test('Texture E native weights, five-frame continuity and a single true RIFE output for several durations',()=>{
  for (const frames of [6,167,168,480,504,1440]) for (const audio of [false,true]) {
    const g=nativeGraph({...h3PhotoPlan(1080,1920),inferenceProfile:'akatz-v1.5-native4-ref2v',fps:24,totalFrames:frames,hasAudio:audio,seed:1});
    const small=compactGraph(g,{frames,outputFrames:Math.floor(frames*2.5)},true);
    const regular=compactGraph(g,{frames,outputFrames:Math.floor(frames*2.5)});
    assert.equal(small[490].inputs.batch_size,1);assert.equal(regular[490].inputs.batch_size,2);
    assert.equal(small[490].class_type,'VantaRifeEncode');assert.equal(small[490].inputs.audio,audio);
    const parts=Object.keys(small).filter(id=>small[id].class_type==='VantaStoreSegment').sort((a,b)=>Number(a.slice(10))-Number(b.slice(10)));
    assert.equal(estimateOffer(offer,{...spec,frames}).estimate.segments,parts.length);
    for(let i=1;i<parts.length;i++){
      const id=small[parts[i]].inputs.images[0]-15;
      assert.deepEqual(small[id].inputs.skip_first_frames,[parts[i-1],1]);
      assert.equal(small[parts[i-1]].inputs.next_start,g[id].inputs.skip_first_frames ?? g[id].inputs.batch_index);
    }
    for(const n of Object.values(small))for(const v of Object.values(n.inputs))if(Array.isArray(v))assert.ok(small[v[0]]);
    const final=g[490],rife=g[final.inputs.images[0]];
    assert.equal(final.inputs.frame_rate,60);assert.equal(rife.class_type,'RIFEInterpolation');
    assert.equal(rife.inputs.source_fps,24);assert.equal(rife.inputs.target_fps,60);assert.equal(rife.inputs.model_name,'flownet.pkl');
    assert.equal(Boolean(final.inputs.audio),audio);assert.equal(g[6].class_type,'LoraLoader');assert.equal(g[7].class_type,'LoraLoader');
    assert.match(g[6].inputs.lora_name,/fl2v_turbo_8step/);assert.match(g[7].inputs.lora_name,/character_swap_v1.5/);
    assert.equal(g[41].inputs.steps,8);assert.equal(Object.values(g).filter(n=>n.class_type==='VHS_VideoCombine').length,1);
    for(const n of Object.values(g)){
      assert.ok(!/^(RH|CompressImages|MathExpression)/.test(n.class_type));
      if(n.class_type==='MiniMaxH3MotionContext'){assert.equal(n.inputs.context_length,'5');assert.equal(n.inputs.hold,'pinned');}
      for(const value of Object.values(n.inputs))if(Array.isArray(value))assert.ok(g[value[0]]);
    }
  }
  const example={...spec,width:1080,height:1922,frames:480,outputFrames:1200,duration:20};
  assert.equal('ramMB' in needs(example),false);
  const gpu={...listing,cpu_ram:60000,gpu_ram:24564,dph_total:.4};
  assert.ok(offerInfo(gpu,example));assert.equal(offerInfo({...gpu,gpu_ram:16376},example).compact16,true);
  assert.equal(offerInfo({...gpu,gpu_ram:12280},example),null);
  const o=offerInfo(gpu,example);
  const completed={state:'done',verified:true,spec:example,offer:o,phaseMs:{render:1200000,rife:120000}};
  const estimated=estimateOffer(o,example,[completed,{...completed,state:'failed'}]);
  assert.equal(estimated.estimate.samples,1);assert.equal(estimated.renderMinutes,22);
  assert.equal(estimateOffer({...o,name:'other'},example,[completed]).estimate.samples,0);
  assert.ok(models.every(m=>m.sha256.length===64));assert.ok(needs({...example,frames:1440}).diskGB>needs(spec).diskGB);
});

test('Vast adapter uses filtered on-demand searches and sends only a job capability to the exact selected offer',async()=>{
  const calls=[];const api=createVastProvider(()=>'owner-key',async(url,init)=>{
    const body=init.body && JSON.parse(init.body);calls.push({url,body,method:init.method,headers:init.headers});
    const data=url.includes('/bundles')?{offers:[listing]}:url.includes('/asks/')?{success:true,new_contract:123}:
      url.includes('/charges')?{results:[{type:'instance',source:'instance-123',amount:1.2},{type:'instance',source:'instance-124',amount:90}]}:{success:true};
    return Response.json(data);
  });
  assert.equal((await api.search(spec,1))[0].hour,.55);assert.equal(calls[0].body.allocated_storage,100);
  assert.equal(calls[0].body.type,'on-demand');assert.equal(calls[0].method,'POST');assert.equal(calls.length,4);
  assert.deepEqual(calls.map(c=>c.body.num_gpus),[{in:[1,2]},{eq:1},{eq:2},{in:[1,2]}]);
  assert.deepEqual(calls[3].body.order[0],['inet_down','desc']);
  assert.equal(await api.rent(offer,'vanta-e3-test','https://example.org/api/vast-worker/id','job-token'),123);
  assert.match(calls[4].url,/asks\/42$/);assert.ok(!JSON.stringify(calls[4].body).includes('owner-key'));
  await api.search(spec,.65,{...offer,gpuCount:2});
  assert.equal('id' in calls[5].body,false);
  assert.deepEqual(calls[5].body.machine_id,{eq:listing.machine_id});
  assert.deepEqual(calls[5].body.num_gpus,{eq:2});
  assert.deepEqual(calls[5].body.dph_total,{lte:.65});
  assert.equal(await api.charges(123,Date.now()),1.2);await api.destroy(123);assert.match(calls.at(-1).url,/instances\/123$/);
  await api.start(123);
  assert.equal(calls.at(-1).method,'PUT');assert.match(calls.at(-1).url,/v0\/instances\/123$/);
  assert.deepEqual(calls.at(-1).body,{state:'running'});
  await assert.rejects(api.start('123'),/valid/);
});

test('billing follows pages, never counts other machines or malformed values and detects loops',async()=>{
  let mode='ok',calls=0;
  const api=createVastProvider(()=>'key',async(url,init)=>{
    calls++;assert.equal(init.method,'GET');
    const request=new URL(url);
    assert.equal(request.origin+request.pathname,'https://console.vast.ai/api/v0/charges/');
    assert.equal(request.searchParams.get('format'),'table');
    assert.equal(init.redirect,'manual');
    const page=request.searchParams.get('after_token');
    if(!page)return Response.json({results:[{source:'instance-1230',amount:99}],next_token:'next'});
    assert.equal(page,'next');
    return Response.json({results:[{type:'instance',source:'instance-123',amount:mode==='blank'?' ':'0.15'}],
      next_token:mode==='loop'?'next':null});
  });
  assert.equal(await api.charges(123,Date.now()),.15);assert.equal(calls,2);
  mode='blank';await assert.rejects(api.charges(123,Date.now()),/valid/);
  mode='loop';await assert.rejects(api.charges(123,Date.now()),/berulang/);
  assert.equal(calls,6);
});

test('charge requests refuse redirects without passing owner credentials to another address',async()=>{
  let calls=0;
  const api=createVastProvider(()=>'key',async(url,init)=>{
    calls++;assert.equal(init.redirect,'manual');
    return Response.redirect('https://example.com/',302);
  });
  await assert.rejects(api.charges(123,Date.now()),{providerIssue:'redirect'});
  assert.equal(calls,1);
});

test('Vast billing retries promptly after release, coalesces refreshes and retains the last good bill',async t=>{
  let now=1e12,calls=0;
  const provider={charges:async id=>{
    assert.equal(id,123);calls++;
    if(calls<3)return null;
    if(calls===3)return .15;
    throw Object.assign(Error('private provider error'),{providerStatus:403});
  }};
  const jobs=createVastJobs({dir:root(t),provider,origin:'https://example.org',clock:()=>now});
  const j=jobs.createQuote(quote());
  jobs.save(j,{started:now-2000,instance:123,state:'done',verified:{fps:60},finishedAt:new Date(now).toISOString()});
  await jobs.refreshCharges(j,true);assert.equal(calls,0);
  jobs.save(j,{releasedAt:now});
  await jobs.tick();assert.equal(j.chargeStatus,'pending');
  now+=20000;await jobs.tick();assert.equal(calls,1);
  now+=40000;await jobs.tick();assert.equal(calls,2);
  now+=6000;await Promise.all([jobs.refreshCharges(j,true),jobs.refreshCharges(j,true)]);
  assert.equal(calls,3);assert.equal(j.charges,.15);
  const at=j.chargesAt;
  now+=10000;await jobs.refreshCharges(j,true);
  const result=jobs.publicJob(j);
  assert.equal(result.chargeStatus,'denied');assert.equal(result.charges,.15);assert.equal(result.chargesAt,at);
  assert.equal(result.state,'done');assert.equal(result.output.fps,60);assert.equal(result.error,undefined);
  assert.doesNotMatch(JSON.stringify(result),/private provider error/);
});

test('a nonzero Vast charge is reconciled again during the first hour without another rental',async t=>{
  let now=1e12,reads=0;
  const jobs=createVastJobs({dir:root(t),origin:'https://example.org',clock:()=>now,provider:{
    charges:async id=>{assert.equal(id,123);return ++reads===1 ? .253 : .321;}
  }});
  const j=jobs.createQuote(quote());
  jobs.save(j,{started:now-1315000,releasedAt:now,instance:123,state:'done',
    verified:{fps:60},finishedAt:new Date(now).toISOString()});
  await jobs.tick();assert.equal(j.charges,.253);
  now+=299999;await jobs.tick();assert.equal(reads,1);
  now++;await jobs.tick();assert.equal(j.charges,.321);assert.equal(reads,2);
  assert.equal(j.state,'done');assert.equal(jobs.publicJob(j).output.fps,60);
  now=j.releasedAt+3600000;await jobs.tick();assert.equal(reads,2);
  now+=300000;await jobs.tick();assert.equal(reads,3);
});

test('hourly limit covers all GPUs plus disk, with lower and higher user limits and new hosts on repeat',async()=>{
  const rows=Array.from({length:7},(_,i)=>({...listing,id:10+i,machine_id:20+i,num_gpus:i===6?2:1,
    dlperf:80-i,search:{totalHour:i===0?.28:.40,diskHour:.03},gpu_ram:16376,cpu_ram:null}));
  rows.push({...rows[6],id:17,machine_id:27,dlperf:150,search:{totalHour:.55}},
    {...rows[0],id:18,dlperf:60},{...rows[1],id:19,machine_id:29,num_gpus:3},
    {...rows[6],id:20,machine_id:30,gpu_ram:8192,gpu_total_ram:16384},
    {...rows[6],id:21,machine_id:31,inet_up_cost:.01});
  const api=createVastProvider(()=>'fixture',async()=>Response.json({offers:rows}));
  const page=(max,recent=[])=>findGpuOptions(api,spec,max,60,null,recent);
  const keys=options=>options.choices.map(o=>o.machineId+':'+o.gpuCount);
  assert.deepEqual(keys(await page(.30)),['20:1']);
  const a=await page(.40);
  assert.deepEqual(keys(a),['20:1','21:1','22:1','23:1','26:2']);
  const dual=a.choices.at(-1);
  assert.equal(dual.hour,.4);
  assert.equal(dual.estimatedCost,Math.ceil(dual.estimatedSeconds/3600*.4*10000)/10000);
  assert.equal(dual.minutes,a.choices[1].minutes);
  const b=await page(.4,keys(a));
  assert.deepEqual(keys(b),['24:1','25:1']);
  const c=await page(.4,[...keys(a),...keys(b)]);
  assert.equal(c.repeated,true);assert.deepEqual(keys(c),keys(a));
  assert.equal((await page(.55)).offer.id,10);
  assert.ok((await page(.55,keys(a))).choices.some(o=>o.id===17));
  const history=[{offer:a.offer,spec,verified:true,state:'done',phaseMs:{render:240000,rife:60000}}];
  assert.equal(estimateOffer(dual,spec,history).estimate.samples,0);
});

test('Generate checks the quoted host, resolves rotating ask IDs and books at most once',async t=>{
  for(const count of [1,2])for(const mode of ['same','rotated','market']){
    const requests=[],leases=[];
    const original={...listing,num_gpus:count,dph_total:.38};
    const latest={...original,id:mode==='same'?original.id:89,dph_total:.37};
    const provider=createVastProvider(()=>'fixture',async(url,init)=>{
      if(init.method==='PUT'){
        leases.push(url.split('/').at(-1));
        return Response.json({new_contract:770});
      }
      const body=JSON.parse(init.body);
      requests.push(body);
      assert.ok(!body.id);
      if(body.machine_id){
        assert.deepEqual(body.machine_id,{eq:original.machine_id});
        assert.deepEqual(body.num_gpus,{eq:count});
        if(mode==='market')return Response.json({offers:[]});
      }
      return Response.json({offers:[{...latest,id:1,machine_id:1234,dph_total:.10},latest]});
    });
    const jobs=createVastJobs({dir:root(t),origin:'https://example.org',provider});
    const j=jobs.createQuote({...quote(),maxHour:.4,offer:estimateOffer(offerInfo(original,spec),spec)});
    await jobs.generate(j,1,false,original.id);
    await jobs.generate(j,1,false,original.id);
    assert.equal(j.state,'boot');assert.equal(j.instance,770);
    assert.equal(j.offer.machineId,original.machine_id);
    assert.deepEqual(leases,[String(latest.id)]);
    assert.equal(requests.length,mode==='market'?5:1);
  }
});

test('a changed selection needs approval even when a different GPU is cheaper or market results are stale',async t=>{
  let rentals=0;
  for(const change of [{machineId:12},{gpuCount:2},{name:'Other'},{hour:.56},{disk:90},{vram:16},{ingress:.01},{egress:.02}]){
    const other={...offer,id:22,hour:.25,...change};
    const provider={search:async(_s,_h,target)=>target?[other]:change.machineId?[other]:[offer],
      rent:async()=>++rentals};
    const jobs=createVastJobs({dir:root(t),origin:'https://example.org',provider});
    const j=jobs.createQuote(quote());
    await jobs.generate(j);
    assert.equal(j.started,undefined);assert.equal(j.quoteVersion,2);
  }
  assert.equal(rentals,0);
});

test('only a stored choice may rent, once, after rechecking price, identity and card count',async t=>{
  const single={...offer,hour:.29},dual={...offer,id:43,machineId:99,gpuCount:2,hour:.55};
  let live=dual;
  const rentals=[];
  const provider={search:async()=>[single,live],rent:async o=>{rentals.push(o);return 120;}};
  const config={dir:root(t),origin:'https://example.org',provider};
  let jobs=createVastJobs(config);
  const make=()=>jobs.createQuote({...quote(),maxHour:.6,offer:single,choices:[single,dual]});
  const id=make().id;
  jobs=createVastJobs(config);
  const j=jobs.get(id);
  for(const invalid of [500,'43',null,{id:43,hour:.01}])
    await assert.rejects(jobs.generate(j,1,false,invalid),/penawaran terbaru/);
  for(const change of [{hour:.56},{hour:.61},{machineId:100},{gpuCount:1},{egress:.01},{name:'Other'}]){
    live={...dual,...change};
    const updated=await jobs.generate(make(),1,false,dual.id);
    assert.equal(updated.quoteVersion,2);assert.ok(!updated.started);
  }
  assert.equal(rentals.length,0);
  live={...dual,hour:.50};
  await Promise.all([jobs.generate(j,1,false,43),jobs.generate(j,1,false,42)]);
  assert.deepEqual(rentals.map(o=>[o.id,o.gpuCount,o.hour]),[[43,2,.50]]);
  assert.equal(jobs.publicJob(j).offer.id,43);
  assert.equal(jobs.publicJob(j).choices,null);
});

test('GPU selection checks host architecture, transfer and price without computing a forecast',async()=>{
  const candidates=[
    {...listing,id:1,cpu_arch:'arm64',gpu_name:'GB10'},
    {...listing,id:2,cpu_arch:undefined}, {...listing,id:3,gpu_name:'NVIDIA GB10'},
    {...listing,id:4,inet_down_cost:.01}, {...listing,id:5,inet_down:10},
    {...listing,id:6,dph_total:.4,inet_down:500}, {...listing,id:7,dph_total:.6,inet_down:2000}
  ];
  const api=createVastProvider(()=>'fixture',async(_url,init)=>{
    assert.equal(JSON.parse(init.body).cpu_arch.eq,'amd64');
    return Response.json({offers:candidates});
  });
  const list=await api.search(spec,.55);
  assert.deepEqual(list.map(o=>o.id),[6,5]);
  assert.ok(list.every(o=>!('minutes' in o) && !('estimatedCost' in o)));
  assert.deepEqual((await api.search(spec,null)).map(o=>o.id),[6]);
  assert.equal(fitsLimits({...offer,estimatedCost:.80,hour:.4},.4),true);
  assert.equal(fitsLimits({...offer,estimatedCost:.20,hour:.401},.4),false);
  assert.equal(fitsLimits({...offer,cpuArch:undefined},1),false);
});

test('search, recheck and rental only accept explicit free network traffic both ways',async()=>{
  for(const field of ['inet_down_cost','inet_up_cost']){
    for(const value of [undefined,null,' ',false,[],.00000001,'0.01',-1]){
      assert.equal(offerInfo({...listing,[field]:value},spec),null);
    }
    assert.equal(offerInfo({...listing,[field]:'0.0000'},spec).transferEstimate,0);
  }
  const requests=[];
  const api=createVastProvider(()=>'fixture',async(_,init)=>{
    const body=JSON.parse(init.body);
    requests.push(body);
    return Response.json({offers:[{...listing,dph_total:.25,inet_up_cost:.001}]});
  });
  assert.deepEqual(await api.search(spec,1,offer),[]);
  const miss=await findGpuOptions(api,spec,.3,60);
  assert.deepEqual(miss.alternatives,[]);
  assert.deepEqual(miss.availability.transfer,{checked:1,paid:1,missing:0});
  assert.ok(requests.every(body=>!('cpu_ram' in body)));
  const comparisons=requests.filter(body=>!body.inet_down_cost);
  assert.equal(comparisons.length,1);
  assert.deepEqual(comparisons[0].dph_total,{lte:.3});
  for(const body of requests.filter(body=>body!==comparisons[0])){
    assert.deepEqual(body.inet_down_cost,{eq:0});assert.deepEqual(body.inet_up_cost,{eq:0});
  }
  const reads=requests.length;
  await assert.rejects(api.rent({...offer,egress:.01},'test','unused','unused'),/transfer/);
  assert.equal(requests.length,reads);
});

test('network search adds eligible fast hosts, never changes the chosen machine or permits paid data',async()=>{
  const requests=[];
  let unavailable=false;
  const api=createVastProvider(()=>'fixture',async(_,init)=>{
    const body=JSON.parse(init.body);requests.push(body);
    const highSpeed=body.order[0][0]==='inet_down';
    if(highSpeed && unavailable)return Response.json({}, {status:429});
    const host={...listing,dph_total:.31,inet_down:110};
    return Response.json({offers:highSpeed?[host,{...host,id:88,machine_id:88,inet_down:2400},
      {...host,id:99,machine_id:99,inet_down:5000,inet_down_cost:.001}]:[host]});
  });
  const result=await findGpuOptions(api,spec,.4,60);
  assert.equal(result.offer.id,88);assert.equal(result.choices.length,2);
  assert.ok(requests.every(q=>q.dph_total.lte===.4 && q.inet_down_cost.eq===0 && q.inet_up_cost.eq===0));
  unavailable=true;
  assert.equal((await findGpuOptions(api,spec,.4,60)).offer.id,listing.id);
});

test('90 minutes checks remaining host availability in seconds, never the render forecast',async t=>{
  const queries=[];let creates=0,shortened=false;
  const api=createVastProvider(()=>'fixture',async(_,init)=>{
    if(init.method==='PUT'){creates++;return Response.json({new_contract:123});}
    queries.push(JSON.parse(init.body));
    const row=(id,seconds,attrs={})=>({...listing,id,machine_id:id,duration:seconds,dph_total:.4,...attrs});
    return Response.json({offers:[
      row(91,5399),row(92,5400,{inet_down:10,cpu_ram:2048}),row(93,shortened?5200:8000,{num_gpus:2,dph_total:.39}),
      row(94,9000,{end_date:Math.floor(Date.now()/1000)+5200}),row(95,7000,{dph_total:.41}),
      row(96,9000,{inet_up_cost:.01}),row(97,0)
    ]});
  });
  const result=await findGpuOptions(api,spec,.4,90);
  assert.deepEqual(result.choices.map(o=>o.id).sort(),[92,93]);
  assert.ok(result.choices.find(o=>o.id===92).minutes>90);
  const jobs=createVastJobs({dir:root(t),provider:api,origin:'https://example.org'});
  const j=jobs.createQuote({...quote(),...result,maxMinutes:90,maxHour:.4});
  shortened=true;
  await jobs.generate(j,1,false,93);
  assert.equal(j.state,'quoted');assert.equal(j.offer.id,92);assert.equal(j.maxMinutes,90);
  assert.equal(j.started,undefined);assert.equal(creates,0);assert.equal(j.quoteVersion,2);
  assert.ok(queries.some(q=>q.machine_id?.eq===93));
  assert.ok(queries.every(q=>q.duration.gte===5400 && q.dph_total.lte===.4 && !q.cpu_ram));
  shortened=false;
  const second=jobs.createQuote({...quote(),...result,maxMinutes:90,maxHour:.4});
  await jobs.generate(second,1,false,93);
  assert.equal(second.deadline-second.started,5400000);assert.equal(creates,1);
  assert.equal(second.offer.gpuCount,2);assert.ok(queries.every(q=>q.duration.gte===5400));
});

test('wider prices and transfer comparisons keep the same 120-minute window',async()=>{
  const queries=[];
  const api=createVastProvider(()=>'fixture',async(_,init)=>{
    queries.push(JSON.parse(init.body));
    return Response.json({offers:[
      {...listing,id:1,duration:7199,dph_total:.3},
      {...listing,id:2,duration:7500,dph_total:.41},
      {...listing,id:3,duration:8000,dph_total:.35,inet_up_cost:.1}
    ]});
  });
  const result=await findGpuOptions(api,spec,.4,120);
  assert.equal(result.offer,undefined);
  assert.deepEqual(result.availability.transfer,{checked:1,paid:1,missing:0});
  assert.equal(result.alternatives[0].maxHour,.41);assert.equal(result.alternatives[0].maxMinutes,120);
  assert.ok(queries.some(q=>!q.dph_total));assert.ok(queries.some(q=>!q.inet_up_cost));
  assert.ok(queries.every(q=>q.duration.gte===7200));
});

test('when a host cannot cover another ten minutes, warn without offering an impossible extension',async t=>{
  let now=Date.now();
  const fresh={...offer,availableUntil:now+95*60000};
  const jobs=createVastJobs({dir:root(t),clock:()=>now,origin:'https://example.org',
    provider:{search:async()=>[fresh],rent:async()=>123}});
  const j=jobs.createQuote({...quote(),maxMinutes:90});await jobs.generate(j);
  now=j.deadline-300000;jobs.event(j,'render');
  assert.equal(jobs.publicJob(j).alert.kind,'leaseLimit');
  assert.equal(jobs.decisionOffer(j),null);
  assert.throws(()=>jobs.decide(j,'extend',j.deadline));
  assert.equal(j.deadline-j.started,90*60000);
});

test('low or unreported RAM and a long forecast do not block selection, recheck or the lease',async t=>{
  let historyReads=0, rentals=0, speed=120;
  const queries=[];
  const example={...spec,width:1080,height:1922,frames:480,outputFrames:1200,duration:20};
  const api=createVastProvider(()=>'fixture',async(_,init)=>{
    if(init.method==='PUT'){rentals++;return Response.json({new_contract:123});}
    const body=JSON.parse(init.body);
    queries.push(body);
    return Response.json({offers:[
      {...listing,id:11,dlperf:100,cpu_ram:body.machine_id?undefined:8192,gpu_ram:24564,inet_down:speed,dph_total:.39},
      {...listing,id:12,machine_id:65,dlperf:80,cpu_ram:undefined,gpu_ram:16376,inet_down:3000,dph_total:.35}
    ]});
  },()=>{historyReads++;return [];});
  const candidates=await api.search(example,.4);
  assert.equal(historyReads,0);
  assert.deepEqual(candidates.map(o=>o.ram),[8,null]);
  const selected=await findGpuOptions(api,example,.4,60);
  assert.equal(historyReads,1);
  assert.equal(selected.offer.id,12);
  const slower=selected.choices.find(o=>o.id===11);
  assert.ok(slower.minutes>60);
  assert.equal(slower.estimatedCost,Math.ceil(slower.estimatedSeconds/3600*.39*10000)/10000);
  assert.equal(rentals,0);
  speed=90;
  const jobs=createVastJobs({dir:root(t),provider:api,origin:'https://example.org'});
  const job=jobs.createQuote({...quote(),offer:slower,spec:example,maxHour:.4,maxMinutes:60});
  await jobs.generate(job);
  assert.equal(rentals,1);assert.equal(job.offer.ram,null);
  assert.ok(job.offer.minutes>slower.minutes);
  assert.equal(job.deadline-job.started,3600000);
  assert.ok(queries.every(q=>!('cpu_ram' in q) && q.gpu_ram.gte===15800 && q.dph_total.lte===.4));
});

test('a price alternative keeps the selected lease duration even when the forecast exceeds it',async()=>{
  const rows=[{...offer,id:2,hour:.39,down:100},
    {...offer,id:3,hour:.25,egress:.0001},{...offer,id:4,hour:.20,cpuArch:'arm64'},
    {...offer,id:5,hour:.41}];
  const caps=[];
  const provider={search:async(_spec,cap)=>{caps.push(cap);return rows;}};
  const lookup=()=>findGpuOptions(provider,spec,.35,45);
  const result=await lookup();
  assert.deepEqual(caps,[.35,Infinity]);
  assert.deepEqual(result.alternatives.map(o=>[o.hour,o.maxHour,o.maxMinutes]),[[.39,.39,45]]);
  assert.ok(result.alternatives[0].minutes>60);
  rows.push({...offer,id:7,hour:.35,down:100});caps.length=0;
  assert.equal((await lookup()).offer.id,7);assert.deepEqual(caps,[.35]);
  const offline=createVastProvider(()=>'test',async(_url,init)=>{
    if(JSON.parse(init.body).order[0][0]==='dlperf')throw Error('transport');
    return Response.json({offers:[]});
  });
  await assert.rejects(offline.search(spec,.4),/terhubung/);
});

test('a higher hourly rate requires a new search and never overrides an existing quote',async t=>{
  let rows=[{...listing,dph_total:.48},{...listing,id:88,dph_total:.39,inet_down_cost:null}];
  let rentals=0;
  const api=createVastProvider(()=>'fixture',async(_,init)=>{
    if(init.method==='PUT'){rentals++;return Response.json({new_contract:123});}
    return Response.json({offers:rows});
  });
  const miss=await findGpuOptions(api,spec,.4,60);
  assert.equal(miss.offer,undefined);
  assert.deepEqual(miss.availability.transfer,{checked:1,paid:0,missing:1});
  assert.deepEqual(miss.alternatives.map(o=>o.maxHour),[.48]);
  const accepted=await findGpuOptions(api,spec,.5,60);
  assert.equal(accepted.offer.hour,.48);
  const jobs=createVastJobs({dir:root(t),provider:api,origin:'https://example.org'});
  const job=jobs.createQuote({...quote(),maxHour:.5,offer:accepted.offer});
  rows=[{...listing,dph_total:.51}];
  await jobs.generate(job);
  assert.equal(job.state,'expired');assert.equal(job.maxHour,.5);
  assert.equal(job.alternatives[0].maxHour,.51);
  assert.equal(jobs.publicJob(job).availability.transfer.checked,0);
  assert.equal(rentals,0);
});

test('old or repriced offers cannot rent; stage measurements survive restart',async t=>{
  let now=1e12,rents=0,fresh=offer;
  const options={dir:root(t),origin:'https://example.org',clock:()=>now,
    provider:{search:async()=>[fresh],rent:async()=>++rents}};
  let jobs=createVastJobs(options);
  for(const invalid of [{...offer,hour:1.01},{...offer,cpuArch:undefined}]){
    const j=jobs.createQuote({...quote(),offer:invalid});
    const q=await jobs.generate(j);assert.equal(q.started,undefined);assert.equal(q.quoteVersion,2);
  }
  for(const invalid of [{...offer,cpuArch:'arm64'},{...offer,hour:1.1},{...offer,ingress:.02},{...offer,egress:.03},{...offer,ingress:undefined}]){
    fresh=invalid;
    const q=await jobs.generate(jobs.createQuote(quote()));assert.equal(q.state,'expired');assert.equal(q.started,undefined);
  }
  assert.equal(rents,0);fresh=offer;
  const legacy=jobs.createQuote(quote());
  jobs.save(legacy,{pricing:'hourly',offer:{...offer,ingress:.025,transferEstimate:1.33}});
  await jobs.generate(legacy);
  assert.equal(legacy.pricing,'hourly-free-transfer');assert.equal(legacy.quoteVersion,2);
  assert.equal(legacy.offer.transferEstimate,0);assert.equal(rents,0);
  let j=jobs.createQuote(quote());await jobs.generate(j);
  jobs.event(j,'setup');now+=4000;jobs.event(j,'setup');now+=6000;jobs.event(j,'render');
  jobs=createVastJobs(options);j=jobs.get(j.id);
  now+=30000;jobs.event(j,'rife');now+=2000;jobs.event(j,'encode');now+=800;jobs.event(j,'transfer');
  now+=1000;jobs.save(j,{state:'returning'});
  assert.deepEqual(jobs.publicJob(j).phaseMs,{boot:0,setup:10000,render:30000,rife:2000,encode:800,transfer:1000});
});

test('rank by reported GPU performance, prefer cheaper ties and include the performance page',async()=>{
  const fast={...listing,id:74,gpu_mem_bw:2000,inet_down:3000,dph_total:1.30};
  const fasterOffer=estimateOffer(offerInfo(fast,spec),spec);
  assert.equal(fasterOffer.estimatedCost,Math.ceil(fasterOffer.estimatedSeconds/3600*1.30*10000)/10000);
  const api=createVastProvider(()=>'fixture',async(_url,init)=>{
    const order=JSON.parse(init.body).order[0][0];
    return Response.json({offers:order==='dlperf'?[fast,{...fast,id:75,dph_total:1.31}]:[listing]});
  });
  assert.deepEqual((await api.search(spec,1.31)).map(o=>o.id),[74,75,42]);
});

test('unavailable or expired offers retain media and require a new price approval; uncertain rentals never switch',async t=>{
  for (const lostAtRent of [true,false]) {
    const other={...offer,id:77,machineId:88}, rentals=[];
    let available=lostAtRent?[offer,other]:[];
    const provider={search:async(_spec,_hour,target)=>available.filter(o=>!target || o.machineId===target.machineId),
      rent:async o=>{rentals.push(o.id);if(o.id===42)throw Object.assign(Error('unavailable'),{providerStatus:410});return 555;}};
    const config={dir:root(t),provider,origin:'https://example.org'};
    let jobs=createVastJobs(config), j=jobs.createQuote({...quote(),photo:{key:'kept'},graph:{saved:true}});
    await jobs.generate(j);
    if(!lostAtRent){
      assert.equal(j.state,'expired');assert.equal(rentals.length,0);
      available=[other];await jobs.generate(j,j.quoteVersion);
    }
    assert.equal(j.offer.id,77);assert.ok(!j.started);
    assert.equal(j.state,'quoted');assert.equal(j.photo.key,'kept');assert.deepEqual(jobs.graph(j),{saved:true});
    jobs=createVastJobs(config);j=jobs.get(j.id);
    await jobs.generate(j,1);assert.ok(!rentals.includes(77));
    await Promise.all([jobs.generate(j,j.quoteVersion),jobs.generate(j,j.quoteVersion)]);
    assert.equal(j.instance,555);assert.deepEqual(rentals,lostAtRent?[42,77]:[77]);
  }
});

test('long render can pass the former total budget and keeps its chosen time limit after restart',async t=>{
  let now=1e12,releases=0, destroyOffline=true;
  const opts={dir:root(t),clock:()=>now,origin:'https://example.org',provider:{search:async()=>[offer],
    rent:async()=>111,listLabel:async()=>[{id:111,actual_status:'running'}],charges:async()=>null,
    destroy:async()=>{releases++;if(destroyOffline)throw Error('temporarily offline');}}};
  let jobs=createVastJobs(opts),j=jobs.createQuote({...quote(),maxMinutes:90});
  await jobs.generate(j);const projected=jobs.publicJob(j);
  assert.equal(projected.rentalWindowMs,90*60000);
  assert.ok(projected.rentalWindowMs/3600000*offer.hour+offer.transferEstimate>.4);
  jobs.event(j,'render');now=j.started+offer.minutes*60000+1000;
  await jobs.tick();assert.equal(j.state,'render');assert.equal(releases,0);
  jobs=createVastJobs(opts);j=jobs.get(j.id);now=j.deadline+1;await jobs.tick();
  assert.equal(releases,1);assert.equal(j.state,'releasing');
  destroyOffline=false;await jobs.tick();assert.equal(releases,2);assert.equal(j.state,'failed');assert.match(j.error,/waktu sewa/);
});

test('Vast pool reads only prepaid credit and current UTC instance charges, with independent failures',async t=>{
  const calls=[],env={APP_MASTER_KEY:'test'};
  const key='test-only-credit-key';
  let mode='normal';
  const request=async(raw,init)=>{
    const url=new URL(raw);calls.push(url.pathname);
    assert.equal(url.origin,'https://console.vast.ai');
    assert.equal(init.headers.Authorization,'Bearer '+key);
    assert.equal(init.method,'GET');
    assert.equal(init.redirect,'manual');
    if(url.pathname==='/api/v0/users/current'){
      if(mode==='denied')return Response.json({error:'private'}, {status:403});
      if(mode==='offline')throw Error('private');
      if(mode==='balance')return Response.json({balance:2.1});
      return Response.json({credit:mode==='zero'?0:mode==='missing'?null:'3.15',balance:0,
        email:'private',ssh_key:'private',api_key:key,id:10});
    }
    assert.equal(url.pathname,'/api/v0/charges/');
    if(mode==='limited')return Response.json({error:'private'}, {status:429});
    const filters=JSON.parse(url.searchParams.get('select_filters'));
    assert.deepEqual(filters.type,{in:['instance']});
    assert.equal(filters.day.gte,Math.floor(filters.day.lte/86400)*86400);
    if(mode==='zero')return Response.json({results:[]});
    if(url.searchParams.get('after_token')==='two')return Response.json({results:[{source:'instance-11',amount:'0.19'}]});
    return Response.json({results:[{type:'instance',source:'instance-10',amount:.16,items:[{amount:.16}]},
      {type:'volume',amount:10}],next_token:'two'});
  };
  const studio=createVastStudio({dataDir:root(t),env,media:{ready:false},results:{ready:false},
    encrypt:String,decrypt:String,watch:false,request});
  const app=express();app.use('/api/vast',studio.owner);
  const server=app.listen(0,'127.0.0.1');await new Promise(resolve=>server.once('listening',resolve));t.after(()=>server.close());
  const url='http://127.0.0.1:'+server.address().port+'/api/vast/';
  assert.equal((await fetch(url+'credit')).status,409);
  env.VAST_API_KEY=key;
  assert.equal((await (await fetch(url+'status')).json()).configured,true);
  assert.equal(calls.length,0);
  const read=async value=>{
    mode=value;
    const res=await fetch(url+'credit');
    assert.equal(res.status,200);assert.match(res.headers.get('cache-control'),/no-store/);
    const data=await res.json();
    assert.deepEqual(Object.keys(data).sort(),['checkedAt','credit','creditField','creditIssue','instanceCost','usageIssue']);
    assert.doesNotMatch(JSON.stringify(data),/private|test-only|ssh_key|email/);
    assert.ok(Number.isFinite(data.checkedAt));
    return data;
  };
  const good=await read('normal');
  assert.equal(good.credit,3.15);assert.equal(good.creditField,'credit');assert.equal(good.instanceCost,.35);
  const empty=await read('zero');assert.equal(empty.credit,0);assert.equal(empty.instanceCost,0);
  const denied=await read('denied');assert.equal(denied.credit,null);assert.equal(denied.creditIssue,'denied');assert.equal(denied.instanceCost,.35);
  const partial=await read('limited');assert.equal(partial.credit,3.15);assert.equal(partial.usageIssue,'busy');assert.equal(partial.instanceCost,null);
  assert.equal((await read('offline')).creditIssue,'unavailable');
  assert.equal((await read('missing')).credit,null);
  const alt=await read('balance');assert.equal(alt.credit,2.1);assert.equal(alt.creditField,'balance');
  assert.deepEqual([...new Set(calls)].sort(),['/api/v0/charges/','/api/v0/users/current']);
  assert.equal(studio.jobs.list().length,0);
});

test('Vast credit reads share an in-flight request and discard the old response after a key change',async t=>{
  let release,reads=0,ready;
  const waiting=new Promise(resolve=>{release=resolve;});
  const started=new Promise(resolve=>{ready=resolve;});
  const studio=createVastStudio({dataDir:root(t),env:{APP_MASTER_KEY:'fixture'},media:{},results:{},
    encrypt:String,decrypt:String,watch:false,request:async(raw,init)=>{
      if(raw.includes('/instances/'))return Response.json({instances:[]});
      if(raw.includes('/charges/'))return Response.json({results:[]});
      reads++;
      if(init.headers.Authorization.endsWith('original-key')){ready();await waiting;return Response.json({credit:12});}
      return Response.json({credit:0});
    }});
  let creditRequests=0,joined;
  const pair=new Promise(resolve=>{joined=resolve;});
  const app=express();app.use(express.json());
  app.get('/credit',(_req,_res,next)=>{if(++creditRequests===2)joined();next();});
  app.use(studio.owner);
  const server=app.listen(0,'127.0.0.1');await new Promise(resolve=>server.once('listening',resolve));t.after(()=>server.close());
  const url='http://127.0.0.1:'+server.address().port;
  const set=async key=>assert.equal((await fetch(url+'/credential',{method:'POST',
    headers:{'X-Vanta-Action':'vast','Content-Type':'application/json'},body:JSON.stringify({key})})).status,200);
  await set('fixture-original-key');
  const first=fetch(url+'/credit');await started;
  const second=fetch(url+'/credit');await pair;
  await set('fixture-replacement-key');
  release();
  assert.equal((await first).status,409);assert.equal((await second).status,409);
  assert.equal((await (await fetch(url+'/credit')).json()).credit,0);
  assert.equal(reads,2);
});

test('saving a Vast credential verifies only the canonical instance URL and preserves the previous key on failure',async t=>{
  const dir=root(t), storage={ready:true}, calls=[];
  const app=express();app.use(express.json());
  const original='fixture-original-key', replacement='fixture-replacement-key';
  let reply='ok';
  const request=async(raw,init)=>{
    const url=new URL(raw);calls.push(url.pathname);
    assert.equal(url.origin,'https://console.vast.ai');
    assert.equal(url.pathname,'/api/v1/instances/');
    assert.equal(init.method,'GET');assert.equal(init.redirect,'manual');
    assert.deepEqual(JSON.parse(url.searchParams.get('select_filters')),{label:{eq:'vanta-connection-check'}});
    assert.equal(init.headers.Authorization,'Bearer '+(reply==='ok'?original:replacement));
    if(reply==='redirect')return Response.redirect('https://example.invalid/',301);
    if(reply==='invalid')return Response.json({success:false,error:'auth_error'},{status:404});
    if(reply==='offline')throw new TypeError('fetch failed');
    return Response.json({success:true,instances:[]});
  };
  const studio=createVastStudio({dataDir:dir,env:{APP_MASTER_KEY:'fixture'},media:storage,results:storage,
    encrypt:key=>'stored:'+hash(key),decrypt:value=>value.slice(7),watch:false,request});
  app.use('/api/vast',studio.owner);
  const server=app.listen(0,'127.0.0.1');await new Promise(resolve=>server.once('listening',resolve));t.after(()=>server.close());
  const base='http://127.0.0.1:'+server.address().port+'/api/vast';
  const save=key=>fetch(base+'/credential',{method:'POST',headers:{'X-Vanta-Action':'vast','Content-Type':'application/json'},body:JSON.stringify({key})});
  assert.equal((await (await fetch(base+'/status')).json()).configured,false);
  assert.deepEqual(await (await save(original)).json(),{configured:true});
  const vault=path.join(dir,'vast-e3','credential.enc');
  assert.equal(fs.readFileSync(vault,'utf8'),'stored:'+hash(original));
  assert.equal((await (await fetch(base+'/status')).json()).configured,true);
  for(const [mode,status,message] of [['invalid',401,/Kunci API ditolak/],['redirect',502,/pengalihan/],['offline',502,/gagal terhubung/]]){
    reply=mode;const res=await save(replacement);
    assert.equal(res.status,status);assert.match((await res.json()).error,message);
    assert.equal(fs.readFileSync(vault,'utf8'),'stored:'+hash(original));
  }
  assert.equal(calls.length,4);
});

test('lost create response survives restart; receipt and release retries never create another lease',async t=>{
  const dir=root(t);let now=1e12,creates=0,deletes=0;
  const provider={search:async()=>[offer],rent:async()=>{creates++;throw Error('lost response');},
    listLabel:async label=>[{label,id:54}],destroy:async()=>{if(++deletes===1)throw Error('interrupted');},charges:async()=>null};
  const options={dir,provider,origin:'https://example.org',clock:()=>now,resultExists:async()=>true};
  let jobs=createVastJobs(options);let j=jobs.createQuote(quote());await Promise.all([jobs.generate(j),jobs.generate(j)]);
  assert.equal(creates,1);assert.equal(j.state,'reconcile');jobs=createVastJobs(options);j=jobs.get(j.id);
  await jobs.tick();assert.equal(j.instance,54);await jobs.generate(j);assert.equal(creates,1);
  jobs.save(j,{state:'returning',finishedAt:new Date(now).toISOString(),pendingProof:{fps:60,bytes:300}});
  await jobs.tick();assert.equal(j.state,'releasing');assert.equal(j.verified.fps,60);
  now+=20000;await jobs.tick();assert.equal(j.state,'done');assert.equal(deletes,2);assert.equal(creates,1);
});

test('expired quote, price increase, worker failure and rental deadline',async t=>{
  let now=1e12,rate=2,destroyed=0;
  const provider={search:async()=>[{...offer,hour:rate}],rent:async()=>123,destroy:async()=>{destroyed++;},charges:async()=>0};
  const jobs=createVastJobs({dir:root(t),provider,origin:'https://example.org',clock:()=>now});
  let j=jobs.createQuote(quote());assert.match((await jobs.generate(j)).notice,/berubah/);assert.equal(j.started,undefined);
  rate=.5;j=jobs.createQuote(quote());
  await jobs.generate(j,1,true);assert.equal(j.state,'quoted');assert.ok(!j.started);
  j=jobs.createQuote(quote());now=j.expires+1;assert.equal((await jobs.generate(j)).quoteVersion,2);assert.equal(j.started,undefined);
  j=jobs.createQuote(quote());await jobs.generate(j);now=j.deadline+1;await jobs.tick();
  assert.equal(j.state,'failed');assert.equal(destroyed,1);j=jobs.createQuote(quote());await jobs.generate(j);
  jobs.event(j,'failed','Comfy gagal');await jobs.tick();assert.equal(j.error,'Comfy gagal');assert.equal(destroyed,2);
});

test('Vast staging reads metadata without decoding, converting ICC or building a guide',async t=>{
  const {prepareMedia}=await import('../vast/original-e.js');
  const dir=root(t), photo=path.join(dir,'photo.png'), video=path.join(dir,'input.mp4');
  execFileSync('python3',['-c',[
    'from PIL import Image,ImageCms','import sys',
    "profile=ImageCms.ImageCmsProfile(ImageCms.createProfile('sRGB')).tobytes()",
    "Image.new('RGB',(80,96),'green').save(sys.argv[1],icc_profile=profile)"
  ].join('\n'),photo]);
  const ff=(...args)=>execFileSync('ffmpeg',['-v','error','-nostdin','-filter_threads','1',...args],{stdio:'pipe'});
  ff('-f','lavfi','-i','testsrc2=size=96x128:rate=30:duration=1','-f','lavfi','-i','anullsrc=d=2',
    '-c:v','libx264','-threads','1','-c:a','aac',video);
  const vfr=path.join(dir,'timing.mp4');
  ff('-f','lavfi','-i','testsrc2=size=96x128:rate=30:duration=1',
    '-vf','select=not(eq(mod(n\\,3)\\,1))','-vsync','vfr','-c:v','libx264','-threads','1',vfr);
  const before=hash(fs.readFileSync(photo));
  const oldPath=process.env.PATH;
  const marker=path.join(dir,'ffmpeg-started');
  fs.writeFileSync(path.join(dir,'ffmpeg'),'#!/bin/sh\ntouch "'+marker+'"\nexit 1\n',{mode:0o700});
  process.env.PATH=dir+path.delimiter+oldPath;
  try{
    for(const media of [video,vfr]){
      const staged=await prepareMedia({path:media},{path:photo,size:fs.statSync(photo).size});
      try{
        assert.equal(staged.video,media);
        assert.equal(staged.photo,photo);
        assert.equal(staged.convertToSrgb,true);
        assert.equal(staged.spec.frames,24);
        assert.equal(staged.spec.hasAudio,media===video);
        assert.equal(hash(fs.readFileSync(photo)),before);
        assert.equal(fs.existsSync(marker),false);
      }finally{await staged.release();}
    }
  }finally{process.env.PATH=oldPath;}
});

test('Railway application builds do not run media tests or install guide-only models',()=>{
  const docker=fs.readFileSync('Dockerfile','utf8');
  assert.doesNotMatch(docker,/scripts\/test-|install-fl2va|npm (?:test|run check)|create_from_model_path/);
  assert.match(fs.readFileSync('.dockerignore','utf8'),/^scripts\/test-\*$/m);
});

test('HTTP photo/video → free quote → one lease → validated MP4 in Vanta → release; invalid media never published',async t=>{
  const dir=root(t), ff=(...args)=>execFileSync('ffmpeg',['-hide_banner','-v','error','-y','-filter_threads','1',...args],{stdio:'pipe'});
  const image=path.join(dir,'image.png'), video=path.join(dir,'video.mp4'), final=path.join(dir,'result.mp4');
  ff('-f','lavfi','-i','color=blue:size=1080x1080','-frames:v','1','-threads','1',image);
  ff('-f','lavfi','-i','testsrc2=size=96x96:rate=24','-frames:v','6','-c:v','libx264','-threads','1',video);
  ff('-f','lavfi','-i','testsrc2=size=1080x1080:rate=60','-frames:v','15','-c:v','libx264','-preset','ultrafast','-threads','1',final);
  await assert.rejects(verifyOutput(video,spec));await assert.rejects(verifyOutput(final,{...spec,hasAudio:true}));
  const blobs=new Map();let stored,token,creates=0,deletes=0;const stages=[];
  const fixtureOffer=(id,ram,hour)=>offerInfo({...listing,id,machine_id:id+100,
    gpu_arch:'nvidia',gpu_ram:ram,cpu_ram:54*1024,inet_down:500,inet_up:500,
    compute_cap:800,cuda_max_good:13,verification:'verified',reliability:.95,dph_total:hour},
    {...spec,classMarket:true});
  const lower=fixtureOffer(42,16376,.40),selected=fixtureOffer(45,24564,.48);
  let inventory=[];
  const scans=[];
  const provider={search:async(s,cap,target,minutes,budget)=>{
      assert.equal(s.classMarket,true);assert.equal(s.revision,revision);
      assert.equal(cap,Infinity);assert.equal(budget,undefined);
      scans.push({target:target?.id,minutes});
      return inventory;
    },rent:async(o,_label,_url,t)=>{assert.equal(o.id,45);creates++;token=t;return 123;},
    destroy:async()=>{assert.ok(stored);deletes++;stages.push('released');},listLabel:async()=>[],charges:async()=>null};
  const media={ready:true,putFile:async(key,file)=>{const b=fs.readFileSync(file);blobs.set(key,b);return {key,sha256:hash(b),size:b.length};},
    open:async key=>({body:Readable.from([blobs.get(key)]),contentLength:blobs.get(key).length})};
  const results={ready:true,mirror:async(_j,{sourceFile})=>{stored=fs.readFileSync(sourceFile);stages.push('stored');},
    exists:async()=>!!stored,open:async()=>({body:Readable.from([stored]),contentLength:stored.length,contentType:'video/mp4'})};
  let checkMode='ok',lastCheck;
  const studio=createVastStudio({dataDir:dir,env:{VANTA_VAST_ORIGIN:'https://example.org'},media,results,
    provider,encrypt:String,decrypt:String,watch:false,
    callbackRequest:async(url,opts)=>{
      const route=url.replace('https://example.org/api/vast-worker',base+'/w');
      lastCheck=[route,opts];
      if(checkMode==='outage')throw Error('no route');
      if(checkMode==='stripped')return fetch(route);
      const actual=await fetch(route,opts);
      if(checkMode==='truncated'){
        await actual.arrayBuffer();return new Response('incomplete');
      }
      return actual;
    }});
  const app=express();app.use(express.json());app.use('/w',studio.worker);app.use('/o',studio.owner);
  const server=app.listen(0,'127.0.0.1');await new Promise(resolve=>server.once('listening',resolve));t.after(()=>server.close());
  const base='http://127.0.0.1:'+server.address().port;
  const call=(p,opt={})=>fetch(base+p,opt);const heads={'X-Vanta-Action':'vast'};
  assert.equal((await call('/o/quotes',{method:'POST'})).status,403);
  const form=new FormData();form.set('photo',new Blob([fs.readFileSync(image)],{type:'image/png'}),'p.png');
  form.set('video',new Blob([fs.readFileSync(video)],{type:'video/mp4'}),'v.mp4');
  const receipt=await (await call('/o/sources',{method:'POST',body:form,headers:heads})).json();
  assert.equal(receipt.photoName,'p.png');assert.equal(blobs.size,2);assert.equal(creates,0);
  assert.equal(receipt.duration,.25);
  assert.deepEqual(await (await call('/o/sources/'+receipt.id)).json(),receipt);
  assert.equal((await call('/o/sources/'+randomUUID())).status,410);
  const terms={workflow:'akatz',classMarket:true,autoExtend:true};
  const again=(patch={})=>call('/o/quotes',{method:'POST',headers:{...heads,'Content-Type':'application/json'},
    body:JSON.stringify({...terms,sourceId:receipt.id,maxMinutes:60,includeAlternatives:true,...patch})});
  // Old clients and their caps must never be silently reinterpreted as an uncapped search.
  for(const patch of [{workflow:undefined},{autoExtend:false},{classMarket:false},{maxBudget:.45},{maxHour:.40}])
    assert.equal((await again(patch)).status,409,JSON.stringify(patch));
  assert.equal((await again({workflow:'retired'})).status,400);
  assert.equal((await again({sourceId:randomUUID()})).status,410);
  const archived=studio.jobs.createSource({id:randomUUID(),spec:{revision:'retired-workflow.1'},graph:{}});
  assert.equal((await call('/o/sources/'+archived.id)).status,410);
  assert.equal((await again({sourceId:archived.id})).status,410);
  for(const maxMinutes of [0,-1,'',null,true,[],1.5,'1e2','abc',Number.MAX_SAFE_INTEGER])
    assert.equal((await again({maxMinutes})).status,400);
  assert.equal(scans.length,0);
  const empty=await again();
  assert.equal(empty.status,200);const options=await empty.json();
  assert.equal(options.state,'no_match');assert.deepEqual(options.alternatives,[]);
  inventory=[lower,selected,fixtureOffer(46,24564,.44)];
  const before=await (await again({maxMinutes:120})).json();
  assert.equal(before.maxMinutes,120);assert.deepEqual(before.choices.map(o=>o.id),[42,46]);
  inventory=[lower,selected,fixtureOffer(47,24564,.49)];
  const r=await again();const q=await r.json();
  assert.equal(r.status,201,JSON.stringify(q));assert.notEqual(q.id,before.id);
  assert.deepEqual(scans.map(s=>s.minutes),[60,120,60]);
  assert.equal(q.maxMinutes,60);assert.equal(q.autoExtend,true);
  assert.equal(q.maxHour,null);assert.equal(q.maxBudget,undefined);
  assert.equal(q.sourceId,receipt.id);assert.equal(q.mediaExpires,receipt.expires);
  assert.equal(blobs.size,2);
  assert.equal(q.spec.revision,revision);
  assert.equal(q.spec.h3ModelFrames,124);assert.equal(q.spec.classMarket,true);
  assert.deepEqual(q.choices.map(o=>[o.id,o.vramClass,o.comparison.eligible,o.classMarket]),[[42,16,1,true],[45,24,2,true]]);
  assert.equal(q.offer.estimate,undefined);
  assert.equal(q.spec.frames,6);assert.equal(q.spec.outputFrames,15);assert.equal(creates,0);assert.ok(!('tokenHash' in q));
  // A quoted E v3 graph must not run under a new label or its shorter estimate.
  const staged=studio.jobs.source(receipt.id);
  const legacy={...staged.spec,cues:42};
  delete legacy.revision;delete legacy.h3ModelFrames;
  const legacyGraph={8:{inputs:{shift_video:12}}};
  const stale=studio.jobs.createQuote({...quote(),spec:legacy,graph:legacyGraph,photo:staged.photo,video:staged.video});
  const blocked=await call('/o/jobs/'+stale.id+'/generate',{method:'POST',headers:heads});
  assert.equal(blocked.status,410);
  assert.match((await blocked.json()).error,/Cari GPU lagi/);
  // Restore a fully approved direct.1 quote from disk. A changed recipe needs
  // a fresh selection even if the offer and the original lease terms still match.
  const prior=legacyTexturePlan(staged.spec);
  const directQuote=studio.jobs.createQuote({...quote(),...prior,spec:{...prior.spec,classMarket:true},
    maxHour:null,offer:selected,choices:[selected],photo:staged.photo,video:staged.video});
  studio.jobs.save(directQuote,{autoExtend:true});
  const staleResponse=await call('/o/jobs/'+directQuote.id+'/generate',{method:'POST',
    headers:{...heads,'Content-Type':'application/json'},
    body:JSON.stringify({...terms,offerId:selected.id,quoteVersion:directQuote.quoteVersion})});
  assert.equal(staleResponse.status,410);
  assert.equal(creates,0);
  assert.equal(directQuote.started,undefined);
  assert.deepEqual(studio.jobs.graph(directQuote),prior.graph);
  let downloads=0;
  media.download=async(file,destination)=>{
    assert.ok([staged.video.key,staged.photo.key].includes(file.key));downloads++;
    fs.writeFileSync(destination,blobs.get(file.key));
  };
  const refreshed=await (await again({sourceId:stale.id})).json();
  assert.equal(downloads,0,'A saved direct E receipt must not fetch the media for a quote');
  assert.equal(creates,0);assert.equal(blobs.size,2);
  assert.deepEqual(refreshed.spec,q.spec);
  assert.equal(q.spec.eProfile,undefined);
  assert.equal(q.spec.visualProfile,'e-visual-1');
  assert.equal(staged.spec.visualProfile,undefined);
  assert.deepEqual(studio.jobs.graph(studio.jobs.get(refreshed.id)),studio.jobs.graph(staged));
  assert.deepEqual(studio.jobs.graph(studio.jobs.get(q.id)),studio.jobs.graph(staged));
  assert.deepEqual(studio.jobs.graph(stale),legacyGraph);
  const baseJob='/o/jobs/'+q.id,remote='/w/'+q.id;
  const order=(patch={})=>call(baseJob+'/generate',{method:'POST',headers:{...heads,'Content-Type':'application/json'},
    body:JSON.stringify({...terms,offerId:45,quoteVersion:q.quoteVersion,...patch})});
  for(const patch of [{autoExtend:false},{classMarket:false},{offerId:undefined},{offerId:47},{quoteVersion:undefined},{quoteVersion:2}])
    assert.equal((await order(patch)).status,409,JSON.stringify(patch));
  assert.equal(creates,0);
  assert.equal(scans.filter(s=>s.target).length,0);
  // Staged receipts and the credit are re-checked immediately before rental.
  let invalid=true;
  media.verify=async file=>{
    const b=blobs.get(file.key);
    if(!b || file.size!==b.length || hash(b)!==file.sha256 || (invalid && file.key===staged.video.key))
      throw Error('private storage path');
    return file;
  };
  let halted=await order();
  assert.equal(halted.status,409);assert.match((await halted.json()).error,/memverifikasi foto dan video/);
  assert.equal(creates,0);invalid=false;
  for(checkMode of ['outage','stripped','truncated']){
    halted=await order();
    assert.equal(halted.status,503);assert.match((await halted.json()).error,/GPU belum disewa.*program render/);
    assert.equal(creates,0);assert.equal(studio.jobs.get(q.id).started,undefined);
    assert.equal((await fetch(...lastCheck)).status,403);
  }
  checkMode='ok';
  assert.equal(await studio.checkWorkerRoute(),true);
  assert.equal((await fetch(...lastCheck)).status,403);
  assert.equal((await fetch(lastCheck[0].replace('worker.py','manifest'),lastCheck[1])).status,403);
  provider.accountCredit=async()=>({amount:0});
  halted=await order();
  assert.equal(halted.status,409);assert.match((await halted.json()).error,/Saldo Vast.ai/);
  assert.equal(creates,0);
  provider.accountCredit=async()=>{throw Object.assign(Error('restricted'),{providerStatus:403});};
  assert.deepEqual(q.choices.map(o=>o.id),[42,45]);
  const orders=await Promise.all([order(),order()]);
  assert.deepEqual(orders.map(r=>r.status),[202,202]);assert.equal(creates,1);
  const other=await (await again()).json();
  const dup=await (await call('/o/jobs/'+other.id+'/generate',{method:'POST',
    headers:{...heads,'Content-Type':'application/json'},body:JSON.stringify({...terms,offerId:45,quoteVersion:other.quoteVersion})})).json();
  assert.equal(dup.rentalWindowMs,60*60000);assert.equal(dup.maxMinutes,60);
  assert.equal(dup.id,q.id);assert.equal(dup.existingRental,true);assert.equal(creates,1);
  assert.equal((await call(remote+'/manifest')).status,403);
  const auth={Authorization:'Bearer '+token};
  assert.equal((await call(remote+'/startup/packages',{method:'POST'})).status,403);
  assert.equal((await call(remote+'/worker.py',{headers:auth})).status,200);
  assert.equal((await call(remote+'/startup/fetch',{method:'POST',headers:auth})).status,400);
  assert.equal((await call(remote+'/startup/packages',{method:'POST',headers:auth})).status,204);
  for(const code of ['apt-index','apt-download','apt-retry','apt-index','apt-download','apt-install','apt-check']){
    assert.equal((await call(remote+'/startup/'+code,{method:'POST',headers:auth})).status,204);
    assert.equal(studio.jobs.get(q.id).startup,code);
  }
  const toolLog=studio.jobs.publicJob(studio.jobs.get(q.id)).startup.log.map(s=>s.label);
  assert.ok(toolLog.some(label=>label.includes('arsip resmi Ubuntu')));
  assert.ok(toolLog.some(label=>label.includes('yang sudah diunduh')));
  assert.equal(creates,1);
  assert.equal((await call(remote+'/heartbeat',{method:'POST'})).status,403);
  assert.equal((await call(remote+'/heartbeat',{method:'POST',headers:auth})).status,204);
  const controller=new AbortController();t.after(()=>controller.abort());
  const feed=await call('/o/history/events',{signal:controller.signal});
  assert.match(feed.headers.get('content-type'),/text\/event-stream/);
  const reader=feed.body.getReader(), decoder=new TextDecoder();
  assert.match(decoder.decode((await reader.read()).value),/data: snapshot/);
  try {
    const update=await call(remote+'/event',{method:'POST',headers:{...auth,'Content-Type':'application/json'},
      body:JSON.stringify({stage:'render',progress:{segment:1,segments:2,value:3,max:8}})});
    assert.equal(update.status,200);
    assert.match(decoder.decode((await reader.read()).value),/data: changed/);
    const {jobs:running}=await (await call('/o/jobs')).json();
    const active=running.find(j=>j.id===q.id);assert.equal(active.progress.value,3);assert.ok(active.reportedAt>=active.started);
  }finally{controller.abort();await reader.cancel().catch(()=>{});}
  const manifest=await (await call(remote+'/manifest',{headers:auth})).json();assert.equal(manifest.gpuCount,1);assert.equal(manifest.graph['490'].class_type,'VantaRifeEncode');assert.equal(manifest.graph['490'].inputs.output_frames,15);
  assert.equal(manifest.revision,revision);
  assert.equal(manifest.spec.motionBytes,photoEncoderBytes);
  assert.equal(manifest.spec.samBytes,undefined);
  const py=await call(remote+'/motion_nodes.py',{headers:auth});
  assert.equal(py.status,200);
  assert.match(await py.text(),/class VantaMotionMap/);
  assert.equal(manifest.spec.photoEncoderBytes,photoEncoderBytes);
  assert.equal(manifest.spec.directE,true);
  assert.deepEqual(manifest.graph[1005].inputs['ref_images.ref_image_1'],['32',0]);
  assert.deepEqual(manifest.graph[1005].inputs['ref_videos.ref_video_1'],['1003',0]);
  assert.equal(manifest.spec.originalE,true);
  assert.deepEqual(manifest.spec.guideFrames,[]);
  assert.equal(manifest.graph.timeline,undefined);
  assert.equal(manifest.graph[1000].class_type,'VHS_LoadVideo');
  assert.deepEqual(manifest.graph[1006].inputs.image,['1000',0]);
  assert.deepEqual(manifest.graph[1009].inputs.noise_seed,['1016',0]);
  assert.deepEqual(manifest.graph[1015].inputs.image,['1014',0]);
  assert.ok(manifest.spec.photoGrid);
  assert.deepEqual([manifest.spec.width,manifest.spec.height,manifest.spec.nativeWidth,manifest.spec.nativeHeight],[1080,1080,1088,1088]);
  assert.equal(manifest.spec.sourceWidth,96);
  const storedBatch=manifest.graph[manifest.graph[490].inputs.segments[0]];
  assert.equal(storedBatch.class_type,'VantaStoreSegment');
  assert.deepEqual(storedBatch.inputs.images,['1015',0]);
  assert.equal(manifest.graph[8].inputs.shift_video,6);
  assert.equal(manifest.spec.eProfile,undefined);
  assert.equal(manifest.spec.visualProfile,'e-visual-1');
  const counts=[];
  const record=t.mock.method(console,'info',(...args)=>{if(args[0]==='Vanta Akatz visual graph')counts.push(JSON.parse(args[1]));});
  try {
    for(const joins of [2,-1,'invalid',1e9]){
      const event=await call(remote+'/event',{method:'POST',headers:{...auth,'Content-Type':'application/json'},
        body:JSON.stringify({stage:'render',progress:{visualNodes:{photo:1,guide:1,joins,ignored:'never logged'}}})});
      assert.equal(event.status,200);
    }
    assert.deepEqual(counts,[{job:q.id.slice(0,8),profile:'e-visual-1',photo:1,guide:1,joins:2}]);
  } finally {record.mock.restore();}
  assert.equal((await call(remote+'/e_visual.py')).status,403);
  const visual=await call(remote+'/e_visual.py',{headers:auth});
  assert.equal(visual.status,200);
  assert.equal(await visual.text(),fs.readFileSync('vast/e_visual.py','utf8'));
  assert.deepEqual(manifest.graph,studio.jobs.graph(staged));
  assert.deepEqual(manifest.graph[86].inputs.image,['30',0]);
  assert.deepEqual(manifest.graph[1005].inputs.prompt,['87',0]);
  assert.deepEqual(manifest.models,models);
  assert.ok(manifest.models.some(m=>m.path==='loras/'+manifest.graph[7].inputs.lora_name));
  assert.equal(manifest.models.some(m=>/sam3|pose|controlnet/i.test(m.path)),false);
  assert.equal(manifest.models.some(m=>m.path.includes('qwen3.5')),true);
  assert.ok(manifest.models.some(m=>m.path==='text_encoders/'+manifest.graph[2].inputs.clip_name));
  assert.equal(manifest.hostRamGiB,selected.ram);
  assert.ok(manifest.packages.wheels.length>0);
  for(const [url,sha] of manifest.packages.wheels){
    assert.equal(new URL(url).hostname,'files.pythonhosted.org');assert.match(sha,/^[a-f0-9]{64}$/);
  }
  assert.equal((await call('/w/'+randomUUID()+'/manifest',{headers:auth})).status,403);
  const b=Buffer.from(await (await call(remote+'/photo',{headers:auth})).arrayBuffer());assert.equal(hash(b),manifest.photo.sha256);
  const send=bytes=>call(remote+'/result',{method:'PUT',headers:{...auth,'x-content-sha256':hash(bytes),'content-type':'video/mp4'},body:bytes});
  assert.equal((await send(fs.readFileSync(video))).status,422);assert.equal(stored,undefined);assert.equal(deletes,0);
  const output=fs.readFileSync(final);assert.equal((await send(output)).status,200);
  assert.deepEqual(stages,['stored','released']);assert.deepEqual(Buffer.from(await (await call(baseJob+'/video')).arrayBuffer()),output);
  assert.equal((await call(remote+'/manifest',{headers:auth})).status,403);
  const jobs=await (await call('/o/jobs')).json();const finished=jobs.jobs.find(j=>j.id===q.id);assert.equal(finished.output.frames,15);assert.equal(finished.state,'done');
  provider.charges=async id=>{assert.equal(id,123);return .15;};
  assert.equal((await call(baseJob+'/charges',{method:'POST'})).status,403);
  const billed=await (await call(baseJob+'/charges',{method:'POST',headers:heads})).json();
  assert.equal(billed.charges,.15);assert.equal(billed.chargeStatus,'reported');
  assert.deepEqual(billed.output,finished.output);assert.equal(creates,1);assert.equal(deletes,1);
  // A lease that had already started must still receive its saved direct.1
  // graph rather than the original-E graph or an extra compaction pass.
  const oldToken='x'.repeat(43);
  studio.jobs.save(directQuote,{state:'boot',started:Date.now(),deadline:Date.now()+3600000,tokenHash:hash(oldToken)});
  const priorResponse=await call('/w/'+directQuote.id+'/manifest',{headers:{Authorization:'Bearer '+oldToken}});
  assert.equal(priorResponse.status,200);
  const oldManifest=await priorResponse.json();
  assert.equal(oldManifest.revision,prior.spec.revision);
  assert.deepEqual(oldManifest.graph,legacyTextureDelivery(prior.graph,prior.spec,!!selected.compact16));
  assert.equal(creates,1);
});

import {nativeRevision,nativeProfile,nativeQuote,nativeDelivery,nativeModels} from '../vast/alissonerdx.js';
for(const photoMotion of [false,true,'shape','motion','fl2va','single','alissonerdx'])
for(const nativeResolution of photoMotion==='alissonerdx'?[undefined,768,1080]:[undefined])
test('cached Akatz upload with compatible GPU and a price change, photoMotion='+photoMotion+(nativeResolution?' '+nativeResolution+'p':''),async t=>{
  const larger=photoMotion==='alissonerdx' && nativeResolution!==768;
  const {spec,graph}=texturePlan({photoWidth:768,photoHeight:1366,sourceWidth:720,sourceHeight:1280,
    frames:360,hasAudio:true});
  const storage={ready:true,verify:async file=>file,open:async key=>({body:Readable.from([key])})};
  let downloads=0;
  storage.download=async()=>{downloads++;throw Error('quote downloaded media');};
  const rentals=[];
  let token,hour=.53;
  const provider={
    search:async current=>[offerInfo({...listing,gpu_arch:'nvidia',gpu_name:larger?'RTX 5090':'RTX 5080',gpu_ram:larger?32560:16376,
      cpu_ram:undefined,cpu_cores_effective:undefined,inet_up:500,compute_cap:1200,cuda_max_good:13,
      verification:'verified',reliability:.95,dph_total:hour},current)],
    rent:async(o,_label,_url,bearer)=>{rentals.push([o.id,o.hour,o.disk,o.ram]);token=bearer;return 123;}
  };
  const studio=createVastStudio({dataDir:root(t),env:{VANTA_VAST_ORIGIN:'https://example.org'},
    media:storage,results:storage,provider,encrypt:String,decrypt:String,watch:false,
    callbackRequest:(url,opts)=>fetch(url.replace('https://example.org/api/vast-worker',base+'/w'),opts)});
  // Simulate a source uploaded before the new selection screen was installed.
  const sourceId=randomUUID();
  const original={...spec};delete original.classMarket;
  const source=studio.jobs.createSource({id:sourceId,spec:original,graph,
    photo:{key:'photo',sha256:hash('photo'),size:5},video:{key:'video',sha256:hash('video'),size:5}});
  const app=express();app.use(express.json());app.use('/w',studio.worker);app.use('/o',studio.owner);
  const server=app.listen(0,'127.0.0.1');await new Promise(resolve=>server.once('listening',resolve));t.after(()=>server.close());
  const base='http://127.0.0.1:'+server.address().port;
  const terms={workflow:'akatz',classMarket:true,autoExtend:true};
  const post=(route,patch)=>fetch(base+'/o/'+route,{method:'POST',headers:{'X-Vanta-Action':'vast','Content-Type':'application/json'},
    body:JSON.stringify({...terms,...patch})});
  assert.equal((await post('quotes',{sourceId,photoMotion:'true'})).status,400);
  assert.equal((await post('quotes',{sourceId,photoMotion:'e-shape-motion-1'})).status,400);
  const pika=photoMotion==='fl2va', timing=pika?{anchorFrame:200}:photoMotion==='alissonerdx'?{nativeResolution,nativeRevision}:{};
  for(const invalidSize of photoMotion==='alissonerdx'?[null,0,720,'768',768.5,2160]:[768])
    assert.equal((await post('quotes',{sourceId,photoMotion,nativeResolution:invalidSize})).status,400);
  if(pika)for(const anchorFrame of [null,-1,1.2,'1',spec.frames])
    assert.equal((await post('quotes',{sourceId,photoMotion,anchorFrame})).status,400);
  const quote=await post('quotes',{sourceId,photoMotion,...timing,eProfile:'e-short-tail-1',visualProfile:photoMotion?'e-visual-1':'off'});
  const first=await quote.json();
  assert.equal(quote.status,201,JSON.stringify(first));assert.equal(first.maxMinutes,60);
  assert.equal(first.autoExtend,true);assert.equal(first.spec.classMarket,true);
  const trial=photoMotion==='motion',single=photoMotion==='single',native=photoMotion==='alissonerdx';
  assert.equal(first.spec.visualProfile,!photoMotion||trial||single?'e-visual-1':undefined);
  assert.equal(first.spec.eProfile==='e-motion-trial-1',trial);
  assert.equal(source.spec.classMarket,undefined);
  assert.deepEqual(first.choices.map(o=>[o.vramClass,o.hour]),[[larger?32:16,.53]]);
  const order=(patch={})=>post('jobs/'+first.id+'/generate',{quoteVersion:first.quoteVersion,offerId:42,photoMotion,...timing,...patch});
  for(const wrongSize of nativeResolution===768?[undefined,1080,'768']:[768])
    assert.equal((await order({nativeResolution:wrongSize})).status,409);
  if(pika)for(const anchorFrame of [undefined,0,201])
    assert.equal((await order({anchorFrame})).status,409);
  if(single){
    assert.equal(first.spec.h3Segments,1);
    assert.equal(first.spec.eProfile,singleProfile);
    assert.equal((await order({anchorFrame:0})).status,409);
  }
  if(native){
    for(const stale of [previousNative,motionTransferRevision,undefined]){
      assert.equal((await post('quotes',{sourceId,photoMotion,nativeResolution,nativeRevision:stale})).status,409);
      assert.equal((await order({nativeRevision:stale})).status,409);
    }
    assert.equal(first.spec.revision,nativeRevision);
    assert.equal(first.spec.eProfile,nativeProfile);
    assert.equal((await order({anchorFrame:0})).status,409);
    const held=studio.jobs.get(first.id), spec=held.spec;
    studio.jobs.save(held,{spec:{...spec,h3Segments:2}});
    assert.equal((await order()).status,410);
    studio.jobs.save(held,{spec});
  }
  for(const wrong of [true,false,'shape','motion','fl2va','single','alissonerdx','invalid'].filter(v=>v!==photoMotion))
    assert.equal((await order({photoMotion:wrong})).status,409);
  if(photoMotion)assert.equal((await order({photoMotion:undefined})).status,409);
  assert.deepEqual(rentals,[]);
  for(const refreshOnly of [true,false]){
    for(const patch of [{maxHour:.40},{maxBudget:.30},{autoExtend:undefined},{autoExtend:'true'}])
      assert.equal((await order({...patch,refreshOnly})).status,409,JSON.stringify(patch));
  }
  const old=studio.jobs.get(first.id);
  assert.equal(downloads,0);
  assert.equal(old.motionClip,undefined);
  assert.equal(first.outfitFrames,undefined);
  if(single || pika){
    const key=single?'sceneGuide':'motionGuide';
    assert.equal(first.spec[key],single?'photo-scene-workflow-v1':'landmarks-workflow-v1');
    const current=old.spec;
    for(const value of single?[undefined,'photo-scene-v1','photo-scene-v2','photo-scene-cpu-v1']:[undefined,'landmarks-v1','landmarks-cpu-v1']){
      studio.jobs.save(old,{spec:{...current,[key]:value}});
      assert.equal((await order()).status,410);
    }
    studio.jobs.save(old,{spec:current,motionClip:{key:'stale'}});
    assert.equal((await order()).status,409);
    studio.jobs.save(old,{motionClip:undefined});
    assert.deepEqual(rentals,[]);
  }
  if(!photoMotion){
    const current=old.spec;
    const earlier={...current};
    delete earlier.visualProfile;
    studio.jobs.save(old,{spec:earlier});
    for(const refreshOnly of [true,false])assert.equal((await order({refreshOnly})).status,410);
    assert.deepEqual(rentals,[]);
    studio.jobs.save(old,{spec:current});
  }
  studio.jobs.save(old,{autoExtend:undefined});
  for(const refreshOnly of [true,false])assert.equal((await order({refreshOnly})).status,410);
  studio.jobs.save(old,{autoExtend:true});
  hour=.55;
  const response=await order();
  const fresh=await response.json();
  assert.equal(response.status,200,JSON.stringify(fresh));
  assert.equal(fresh.quoteVersion,first.quoteVersion+1);assert.equal(fresh.offer.hour,.55);
  assert.equal((await order()).status,409);assert.deepEqual(rentals,[]);
  const accepted=await order({quoteVersion:fresh.quoteVersion});
  assert.equal(accepted.status,202,await accepted.text());
  assert.deepEqual(rentals,[[42,.55,140,null]]);
  const manifest=await (await fetch(base+'/w/'+first.id+'/manifest',{headers:{Authorization:'Bearer '+token}})).json();
  assert.equal(manifest.video.sha256,hash('video'));
  assert.equal(manifest.photo.sha256,hash('photo'));
  if(pika||single||native){
    const response=await fetch(base+'/w/'+first.id+'/video',{headers:{Authorization:'Bearer '+token}});
    assert.equal(await response.text(),'video');
    assert.equal(downloads,0);
    if(single){
      studio.jobs.event(old,'transfer','',{outfitFrames:361});
      assert.equal(studio.jobs.publicJob(old).outfitFrames,undefined);
      studio.jobs.event(old,'transfer','',{outfitFrames:359});
      assert.equal(studio.jobs.publicJob(old).outfitFrames,359);
    }
  }
  assert.equal(manifest.hostRamGiB,null);assert.equal(manifest.compact16,!larger);
  assert.deepEqual([manifest.spec.width,manifest.spec.height,manifest.spec.fps,manifest.spec.outputFrames],
    nativeResolution===768?[768,1366,60,900]:[1080,1920,60,900]);
  const expected=native?nativeQuote({graph,spec},nativeResolution):single?singleQuote({graph,spec}):pika?fl2vaQuote({graph,spec},200):trial?motionQuote({graph,spec}):textureQuote({graph,spec},photoMotion==='shape'?'e-shape-motion-1':photoMotion?'e-photo-motion-1':'original');
  assert.equal(manifest.spec.eProfile,expected.spec.eProfile);
  assert.equal(manifest.spec.visualProfile,first.spec.visualProfile);
  assert.deepEqual(manifest.graph,(native?nativeDelivery:single?singleDelivery:pika?fl2vaDelivery:trial?motionDelivery:textureDelivery)(expected.graph,expected.spec,!larger));
  assert.deepEqual(manifest.models,native?nativeModels:pika?fl2vaModels:trial?[...models.filter(m=>!m.path.includes('qwen3.5')),samModel]:
    photoMotion&&!single?[...models,samModel]:models);
  assert.deepEqual(studio.jobs.graph(source),graph);
});

test('cost decisions preserve the running job, require an explicit current approval and survive restart',async t=>{
  let now=Date.now(), rents=0, releases=0;
  const options={dir:root(t),clock:()=>now,origin:'https://example.org',
    provider:{search:async()=>[offer],rent:async()=>++rents,destroy:async()=>{releases++;},charges:async()=>null}};
  let jobs=createVastJobs(options),j=jobs.createQuote({...quote(),maxMinutes:90});await jobs.generate(j);
  const first=j.deadline;assert.equal(first-j.started,90*60000);
  now=first-300001;assert.equal(jobs.decisionOffer(j),null);
  now=first-295000;jobs.event(j,'render','',{segment:3,segments:4,value:6,max:8});
  const q=jobs.publicJob(j);
  assert.equal(q.decision.minutes,10);assert.ok(Math.abs(q.decision.extraRental-offer.hour/6)<.00011);
  assert.equal(q.progress.segment,3);assert.equal(q.progress.value,6);
  assert.equal(q.decision.projectedTotal,Math.ceil(((first+600000-j.started)/3600000*offer.hour+offer.transferEstimate)*10000)/10000);
  jobs.decide(j,'extend',first);assert.equal(j.deadline,first+600000);assert.equal(j.state,'render');
  jobs=createVastJobs(options);j=jobs.get(j.id);jobs.decide(j,'extend',first);assert.equal(j.extensions,1);
  assert.throws(()=>jobs.decide(j,'stop',first),/berubah/);
  now=first+305000;jobs.event(j,'rife');assert.equal(j.progress,null);
  jobs.decide(j,'stop',j.deadline);await jobs.tick();assert.equal(releases,1);assert.equal(rents,1);
  assert.throws(()=>jobs.decide(j,'extend',j.deadline),/berubah/);
  j=jobs.createQuote(quote());await jobs.generate(j);now=j.deadline;assert.throws(()=>jobs.decide(j,'extend',j.deadline),/berubah/);
  await jobs.tick();assert.equal(releases,2);
});

test('opted-in devices receive the actionable quote once per deadline, with retries and persistent keys',async t=>{
  const {createRentalNotifications}=await import('../vast/notifications.js');
  const dir=root(t),log=[];let failure=0;
  const send=async(sub,body,options)=>{log.push({sub,payload:JSON.parse(body),options});if(failure)throw Object.assign(Error('gone'),{statusCode:failure});};
  let service=createRentalNotifications(dir,'https://vanta.example',send);const key=service.publicKey();
  const sub={endpoint:'https://fcm.googleapis.com/fcm/send/fixture',keys:{auth:'A'.repeat(22),p256dh:key}};
  const job={id:randomUUID(),state:'render',progress:{value:7,max:8}};
  const d={deadline:Date.now()+275000,minutes:10,extraRental:.075,projectedTotal:.424};
  await service.notify(job,d);assert.equal(log.length,0);
  assert.throws(()=>service.subscribe({...sub,endpoint:'https://localhost/fixture'}));
  service.subscribe(sub);await Promise.all([service.notify(job,d),service.notify(job,d)]);
  assert.equal(log.length,1);assert.equal(log[0].payload.extra,.075);assert.equal(log[0].payload.progress.value,7);
  service=createRentalNotifications(dir,'https://vanta.example',send);assert.equal(service.publicKey(),key);
  await service.notify(job,d);assert.equal(log.length,1);
  job.state='transfer';
  await service.notify(job,d);await service.notify(job,d);
  assert.equal(log.length,2);assert.equal(log[1].payload.transfer,true);
  d.deadline+=600000;failure=410;await service.notify(job,d);
  await service.notify(job,d);assert.equal(log.length,3);
});

test('Akatz lease pushes use real progress and deduplicate across polls, phase changes and restarts',async t=>{
  const {createRentalNotifications}=await import('../vast/notifications.js');
  let now=Date.now();
  t.mock.method(Date,'now',()=>now);
  const dir=root(t),sent=[];
  const restore=()=>createRentalNotifications(dir,'https://vanta.example',async(_sub,body)=>sent.push(JSON.parse(body)));
  let service=restore();
  const job={id:randomUUID(),autoExtend:true,instance:23,spec:{classMarket:true,revision,videoName:'private-file.mp4'},
    deadline:Date.now()+600000,state:'render',progress:{segment:2,segments:3,value:5,max:8,at:Date.now()}};
  const reminder={kind:'reminder',leadMinutes:10,deadline:job.deadline,minutes:10,extraRental:.0713};
  await service.notifyLease(job,reminder);
  assert.equal(sent.length,0);
  service.subscribe({endpoint:'https://fcm.googleapis.com/fcm/send/lease',keys:{auth:'A'.repeat(22),p256dh:service.publicKey()}});
  for(const invalid of [{releasedAt:now},{verified:{bytes:1024}},{deadline:job.deadline+600000},{spec:{}}])
    await service.notifyLease({...job,...invalid},reminder);
  assert.equal(sent.length,0);
  await Promise.all([service.notifyLease(job,reminder),service.notifyLease(job,reminder)]);
  job.progress.value=6;
  await service.notifyLease(job,reminder);
  service=restore();
  job.state='rife';
  await service.notifyLease(job,reminder);
  assert.equal(sent.length,1);
  assert.match(sent[0].message,/segmen 2\/3.*langkah 5\/8/i);
  assert.equal(sent[0].expiresAt,reminder.deadline-300000);
  for(const offset of [50,75]){
    now=job.deadline;
    job.deadline+=600000;
    job.state='transfer';job.progress={unit:'bytes',value:offset,max:100};
    const renewed={...reminder,kind:'renewed',deadline:job.deadline};
    await service.notifyLease(job,renewed);
    await service.notifyLease(job,renewed);
    assert.match(sent.at(-1).message,new RegExp(offset+'% terkirim'));
  }
  const blocked={...reminder,kind:'blocked',reason:'Waktu mesin terbatas.',deadline:job.deadline};
  await service.notifyLease(job,blocked);
  await service.notifyLease(job,blocked);
  assert.match(sent.at(-1).message,/Waktu mesin terbatas/);
  assert.deepEqual(sent.map(d=>d.lease),['reminder','renewed','renewed','blocked']);
  for(const d of sent){
    assert.equal(d.jobId,job.id);assert.equal(d.workflow,'vastAkatzE3');
    assert.equal(d.warning,'lease-'+d.lease);
    assert.doesNotMatch(JSON.stringify(d),/private-file/);
    if(d.lease!=='blocked'){
      assert.match(d.title+' '+d.message,/10 menit/);
      assert.match(d.message,/US\$0,0713/);
    }
  }
  const setup={...job,id:randomUUID(),deadline:now+600000,state:'setup',progress:null,preparation:{done:3,total:8}};
  const setupReminder={...reminder,deadline:setup.deadline};
  await service.notifyLease(setup,setupReminder);
  assert.equal(sent.length,5);
  assert.match(sent.at(-1).message,/3\/8 berkas/);
  now+=300000;
  await service.notifyLease({...setup,id:randomUUID()},setupReminder);
  const lastCall={...setupReminder,leadMinutes:5};
  await service.notifyLease(setup,lastCall);
  await restore().notifyLease(setup,lastCall);
  assert.equal(sent.length,6);
  assert.equal(sent.at(-1).jobId,setup.id);
  assert.equal(sent.at(-1).leadMinutes,5);
  assert.match(sent.at(-1).title+' '+sent.at(-1).message,/5 menit/);
  const legacy={...setup,autoExtend:false};
  await service.notify(legacy,{...lastCall,projectedTotal:.499});
  await service.warn(legacy,{kind:'progress',at:now,title:'test',message:'test'});
  assert.equal(sent.length,8);
  for(const payload of sent.slice(-2)){
    assert.equal(payload.workflow,'vastAkatzE3');
    assert.equal(payload.lease,undefined);
  }
});

test('device notification shows progress and cost; only an explicit action on a live deadline requests a decision',async()=>{
  const {runInNewContext}=await import('node:vm');
  const handlers={}, notices=[], requests=[],opened=[];
  const self={location:{origin:'https://vanta.example'},addEventListener:(name,fn)=>{handlers[name]=fn;},
    registration:{showNotification:async(title,options)=>{notices.push({title,options});}},
    clients:{openWindow:async url=>opened.push(url),matchAll:async()=>[]}};
  let ok=true;
  runInNewContext(fs.readFileSync('public/vast-notifications-sw.js','utf8'),{self,URL,Date,
    fetch:async(url,options)=>{requests.push({url,options});return {ok};}});
  const data={jobId:randomUUID(),deadline:Date.now()+100000,minutes:10,extra:.1,total:.455,
    stage:'Render',progress:{segment:2,segments:3,value:5,max:8}};
  let done;
  const waitUntil=p=>{done=p;};
  handlers.push({data:{json:()=>data},waitUntil});await done;
  assert.match(notices[0].options.body,/segmen 2\/3.*langkah 5\/8/);assert.match(notices[0].options.body,/0,455/);
  const click=async(action)=>{handlers.notificationclick({action,notification:{data,close(){}},waitUntil});await done;};
  await click('');assert.equal(requests.length,0);assert.equal(opened.length,1);
  assert.equal(new URL(opened[0]).searchParams.get('workflow'),'vastAkatzE3');
  await click('extend');assert.deepEqual(JSON.parse(requests[0].options.body),{action:'extend',deadline:data.deadline});
  ok=false;await click('stop');assert.equal(opened.length,2);
  data.deadline=Date.now()-1;await click('extend');assert.equal(requests.length,2);assert.equal(opened.length,3);
  Object.assign(data,{workflow:'vastAkatzE3',deadline:Date.now()+600000});
  await click('');
  const target='https://vanta.example/?workflow=vastAkatzE3&decision='+data.jobId;
  assert.equal(opened.at(-1),target);
  for(const lease of ['reminder','renewed','blocked']){
    Object.assign(data,{lease,warning:'lease-'+lease,title:'Akatz',message:'Segmen 2/3 · langkah 5/8'});
    handlers.push({data:{json:()=>data},waitUntil});await done;
    const {options}=notices.at(-1);
    assert.equal(options.actions?.length??0,0);
    assert.match(options.body,/Segmen 2\/3 · langkah 5\/8/);
    await click('');await click('extend');
    assert.equal(opened.at(-1),target);
    assert.equal(requests.length,2);
  }
  const count=notices.length;
  handlers.push({data:{json:()=>({...data,expiresAt:Date.now()-1})},waitUntil});await done;
  assert.equal(notices.length,count);
});

test('MP4 transfer resumes after restart, validates parts, survives storage failures and limits the receipt token',async t=>{
  const dataDir=root(t),token='t'.repeat(43),headers={authorization:'Bearer '+token};
  let broken=true,badRead=true,stored,releases=0;
  const results={
    mirror:async(_j,{sourceFile})=>{if(broken)throw Error('offline');stored=fs.readFileSync(sourceFile);},
    exists:async()=>!!stored,
    open:async()=>({body:Readable.from([badRead?Buffer.alloc(stored.length):stored]),contentType:'video/mp4'})
  };
  const opts={dataDir,results,env:{},watch:false,provider:{destroy:async()=>{releases++;}},verify:async()=>({fps:60})};
  let studio=createVastStudio(opts);
  const j=studio.jobs.createQuote(quote()),deadline=Date.now()+120000;
  studio.jobs.save(j,{started:Date.now(),deadline,state:'transfer',instance:1,tokenHash:hash(token)});
  const app=express();
  app.use('/w',(req,res,next)=>studio.worker(req,res,next));
  app.use('/o',(req,res,next)=>studio.owner(req,res,next));
  const server=app.listen(0,'127.0.0.1');
  await new Promise(r=>server.once('listening',r));t.after(()=>server.close());
  const url='http://127.0.0.1:'+server.address().port;
  const remote=url+'/w/'+j.id,download=url+'/o/jobs/'+j.id+'/video';
  const bytes=Buffer.from('mp4-fixture'),sha=hash(bytes);
  const send=(from,body,part=hash(body))=>fetch(remote+'/result',{method:'PUT',body,headers:{...headers,
    'content-range':'bytes '+from+'-'+(from+body.length-1)+'/'+bytes.length,'x-content-sha256':sha,'x-part-sha256':part}});
  const status=async()=>await (await fetch(remote+'/receipt',{headers})).json();
  const first=bytes.subarray(0,4),last=bytes.subarray(4);
  assert.equal((await send(0,first)).status,202);
  assert.equal(studio.jobs.publicJob(j).progress.value,4);
  assert.equal(j.deadline,deadline);
  assert.equal((await fetch(download)).status,404);
  studio=createVastStudio(opts);
  assert.deepEqual(await status(),{received:false,offset:4,sha256:sha});
  assert.equal((await send(0,first)).status,409);
  assert.equal((await send(4,last,'0'.repeat(64))).status,422);
  assert.equal((await status()).offset,4);
  assert.equal((await send(4,last)).status,200);
  assert.equal(releases,1);
  assert.deepEqual(await status(),{received:true,sha256:sha,bytes:bytes.length});
  assert.equal((await fetch(remote+'/receipt')).status,403);
  assert.equal((await fetch(remote+'/manifest',{headers})).status,403);
  studio=createVastStudio(opts);
  const recovered=studio.jobs.get(j.id);
  assert.equal(recovered.localCopy,true);
  assert.equal((await fetch(download,{headers:{range:'bytes=0-3'}})).status,206);
  assert.deepEqual(Buffer.from(await (await fetch(download)).arrayBuffer()),bytes);
  broken=false;
  recovered.archiveRetry=0;await studio.recover(recovered);
  assert.equal(recovered.localCopy,true,'incorrect readback must not replace the local file');
  badRead=false;
  recovered.archiveRetry=0;await studio.recover(recovered);
  assert.equal(recovered.localCopy,false);
  assert.equal(recovered.state,'done');
  assert.equal(recovered.deadline,deadline);
  assert.equal(releases,1);
  assert.deepEqual(Buffer.from(await (await fetch(download)).arrayBuffer()),bytes);
  recovered.receiptUntil=Date.now()-1000;
  assert.equal((await fetch(remote+'/receipt',{headers})).status,403);
});

test('a partial MP4 cannot extend the rental or appear as a completed video',async t=>{
  let now=Date.now(),stopped=0;
  const jobs=createVastJobs({dir:root(t),provider:{destroy:async()=>{stopped++;}},clock:()=>now});
  const j=jobs.createQuote(quote());
  jobs.save(j,{started:now,deadline:now+10000,instance:9,state:'transfer',upload:{offset:3,total:6}});
  assert.equal(jobs.decisionOffer(j).minutes,10);
  now=j.deadline;await jobs.tick();
  assert.equal(stopped,1);assert.equal(j.state,'failed');assert.equal(jobs.publicJob(j).output,null);
  assert.match(j.error,/sebelum MP4 terkirim lengkap/);
});

test('two fresh quotes, a re-upload and restart share one rental until release is confirmed',async t=>{
  let rents=0,offline=true;
  const opts={dir:root(t),origin:'https://example.org',provider:{
    search:async()=>{await new Promise(r=>setImmediate(r));return [offer];},
    rent:async()=>++rents,destroy:async()=>{if(offline)throw Error('lost acknowledgement');},charges:async()=>null
  }};
  let jobs=createVastJobs(opts);
  const src=randomUUID();
  const make=(sourceId=src,image='a')=>jobs.createQuote({...quote(),sourceId,photo:{sha256:hash(image)},video:{sha256:hash('b')}});
  const quotes=[make(),make(),make(randomUUID())];
  const results=await Promise.all(Array.from({length:30},(_,i)=>jobs.generate(quotes[i%3])));
  assert.equal(rents,1);assert.equal(new Set(results.map(j=>j.id)).size,1);
  jobs=createVastJobs(opts);
  const active=jobs.get(results[0].id);
  assert.equal((await jobs.generate(make())).id,active.id);
  jobs.cancel(active);await jobs.tick();
  assert.equal(jobs.publicJob(active).alert.kind,'release');
  assert.equal((await jobs.generate(make())).id,active.id);assert.equal(rents,1);
  offline=false;await jobs.tick();assert.ok(active.releasedAt);
  await jobs.generate(make());assert.equal(rents,2);
  await jobs.generate(make(randomUUID(),'different'));assert.equal(rents,3);
});

test('a lost rental response blocks a second quote while Vanta reconciles the first',async t=>{
  let calls=0;
  const opts={dir:root(t),origin:'https://example.org',provider:{search:async()=>[offer],
    rent:async()=>{calls++;throw Error('timeout');},listLabel:async()=>[]}};
  let jobs=createVastJobs(opts);
  const make=()=>jobs.createQuote({...quote(),sourceId:'saved-source'});
  const original=await jobs.generate(make());
  assert.equal(original.state,'reconcile');
  jobs=createVastJobs(opts);await jobs.tick();
  assert.equal((await jobs.generate(make())).id,original.id);assert.equal(calls,1);
});

test('a confirmed initial running request can complete once on the selected host only',async t=>{
  for(const reason of ['ok','explicit stop','previous stop','missing price','transfer','other machine','changed mind','cancel','callback','lost reply']){
    let now=1e12,rents=0,probes=0,starts=0,job;
    const options={dir:root(t),origin:'https://example.org',clock:()=>now,provider:{
      search:async()=>[offer],rent:async()=>{rents++;return 55;},
      listLabel:async label=>{
        probes++;
        const row={id:55,label,actual_status:'loaded',machine_id:64,intended_status:'running',
          dph_total:0.017,inet_down_cost:0,inet_up_cost:'0.0'};
        if(reason==='explicit stop'||(reason==='previous stop' && probes===1))row.intended_status='stopped';
        if(reason==='missing price')delete row.dph_total;
        if(reason==='transfer')row.inet_up_cost=.01;
        if(reason==='other machine')row.machine_id=999;
        if(probes===3){
          if(reason==='changed mind')row.intended_status='stopped';
          if(reason==='cancel')jobs.cancel(job);
          if(reason==='callback')jobs.startup(job,'fetch');
        }
        return [row];
      },
      start:async id=>{starts++;assert.equal(id,55);if(reason==='lost reply')throw Error('timeout');},
      destroy:async()=>{}
    }};
    let jobs=createVastJobs(options);
    job=await jobs.generate(jobs.createQuote(quote()));
    const deadline=job.deadline;
    await jobs.tick();assert.equal(starts,0);
    now+=21000;await jobs.tick();
    jobs=createVastJobs(options);job=jobs.get(job.id);now+=21000;await jobs.tick();
    assert.equal(starts,['ok','lost reply'].includes(reason)?1:0,reason);
    assert.equal(rents,1);assert.equal(job.deadline,deadline);
  }
});

test('an ambiguous inactive instance can start only once on owner request, without another rental or extension',async t=>{
  let now=1e12,rents=0;const starts=[];
  let row={id:55,actual_status:'loading',machine_id:64,dph_total:.017,status_msg:'Successfully loaded pytorch/image PRIVATE'};
  const opts={dir:root(t),origin:'https://example.org',clock:()=>now,provider:{
    search:async()=>[offer],rent:async()=>{rents++;return 55;},listLabel:async label=>[{label,...row}],
    start:async id=>{starts.push(id);}}};
  let jobs=createVastJobs(opts),j=await jobs.generate(jobs.createQuote(quote()));
  const deadline=j.deadline;
  await jobs.tick();assert.equal(j.startup,'loading');
  now+=390000;row.actual_status='loaded';await jobs.tick();
  assert.equal(j.startup,'inactive');assert.equal(jobs.publicJob(j).alert,null);
  now+=20001;await jobs.tick();
  assert.equal(jobs.publicJob(j).alert.kind,'inactive');assert.equal(starts.length,0);
  assert.doesNotMatch(JSON.stringify(j),/PRIVATE/);
  await assert.rejects(jobs.startExisting(j,99),{status:409});
  const same=row;
  for(const change of [{id:56},{label:'another'},{machine_id:123},{inet_down_cost:.0001},{inet_up_cost:.1},
    {dph_total:.56},{actual_status:'running'},{actual_status:'stopped'},{cur_state:'running'}]){
    row={...same,...change};await assert.rejects(jobs.startExisting(j,55),{status:409});
  }
  assert.deepEqual(starts,[]);row=same;
  const attempts=await Promise.allSettled([jobs.startExisting(j,55),jobs.startExisting(j,55)]);
  assert.equal(attempts.filter(a=>a.status==='fulfilled').length,1);assert.equal(j.startup,'starting');
  jobs=createVastJobs(opts);j=jobs.get(j.id);now+=30000;await jobs.tick();
  await assert.rejects(jobs.startExisting(j,55),{status:409});
  jobs.startup(j,'fetch');jobs.heartbeat(j);now+=300000;jobs.heartbeat(j);await jobs.tick();
  assert.equal(j.state,'setup');assert.equal(j.deadline,deadline);assert.deepEqual(starts,[55]);assert.equal(rents,1);
});

test('Start is an owner action and can only target its original inactive instance',async t=>{
  const calls=[];
  const provider={search:async()=>[offer],rent:async()=>55,start:async id=>calls.push(id),
    listLabel:async label=>[{id:55,label,actual_status:'inactive'}]};
  const studio=createVastStudio({dataDir:root(t),env:{VANTA_VAST_ORIGIN:'https://example.org'},watch:false,
    provider,media:{ready:true},results:{ready:true}});
  const app=express();app.use(express.json());app.use('/owner',studio.owner);app.use('/worker',studio.worker);
  const server=app.listen(0,'127.0.0.1');await new Promise(resolve=>server.once('listening',resolve));t.after(()=>server.close());
  // The runtime is now materialized before dispatch, even in this legacy fixture.
  const graph=nativeGraph({...h3PhotoPlan(1080,1080),inferenceProfile:'akatz-v1.5-native4-ref2v',
    fps:24,totalFrames:spec.frames,hasAudio:spec.hasAudio,seed:1});
  const j=await studio.jobs.generate(studio.jobs.createQuote({...quote(),graph}));
  await studio.jobs.tick();studio.jobs.save(j,{startupAt:Date.now()-30000});
  const post=async(instance,custom={},prefix='owner')=>fetch('http://127.0.0.1:'+server.address().port+'/'+prefix+'/jobs/'+j.id+'/start',{
    method:'POST',headers:{'Content-Type':'application/json',...custom},body:JSON.stringify({instance})});
  const h={'X-Vanta-Action':'vast'};
  assert.equal((await post(55)).status,403);
  assert.equal((await post(55,{...h,'sec-fetch-site':'cross-site'})).status,403);
  assert.equal((await post(55,h,'worker')).status,403);
  assert.equal((await post(123,h)).status,409);
  const reply=await post(55,h);
  assert.equal(reply.status,200);
  const job=await reply.json();assert.equal(job.startup.code,'starting');assert.ok(!('tokenHash' in job));
  assert.equal((await post(55,h)).status,409);assert.deepEqual(calls,[55]);
});

test('inactive startup handles a lost reply, cancellation, deadline and callbacks during recheck',async t=>{
  for (const race of ['timeout','cancel','deadline','worker']) {
    let now=1e12,starts=0,stops=0,checking=false;
    const jobs=createVastJobs({dir:root(t),origin:'https://example.org',clock:()=>now,provider:{
      search:async()=>[offer],rent:async()=>55,destroy:async()=>{stops++;},charges:async()=>null,
      start:async()=>{starts++;throw Error('network');},listLabel:async label=>{
        if(checking){
          if(race==='cancel')jobs.cancel(j);
          if(race==='deadline')now=j.deadline;
          if(race==='worker')jobs.startup(j,'fetch');
        }
        return [{id:55,label,actual_status:'unknown',status_msg:'Successfully loaded pytorch/image'}];
      }}});
    const j=await jobs.generate(jobs.createQuote(quote()));await jobs.tick();now+=30000;await jobs.tick();checking=true;
    if(race==='timeout'){
      await jobs.startExisting(j,55);assert.equal(jobs.publicJob(j).alert.kind,'startup');
      await assert.rejects(jobs.startExisting(j,55),{status:409});now+=300000;
    } else await assert.rejects(jobs.startExisting(j,55),{status:409});
    await jobs.tick();assert.equal(starts,race==='timeout'?1:0);assert.equal(stops,race==='worker'?0:1);
  }
});

test('silent boot warns after two minutes and releases after five minutes of observed running, including restart',async t=>{
  let now=1e12,stops=0,status='loading';const alerts=[];
  const opts={dir:root(t),origin:'https://example.org',clock:()=>now,onAlert:(_j,a)=>alerts.push(a.kind),
    provider:{search:async()=>[offer],rent:async()=>55,listLabel:async()=>[{id:55,actual_status:status}],
      destroy:async id=>{assert.equal(id,55);stops++;},charges:async()=>null}};
  let jobs=createVastJobs(opts),j=await jobs.generate(jobs.createQuote(quote()));const start=j.started;
  await jobs.tick();now+=119999;await jobs.tick();assert.equal(jobs.publicJob(j).alert,null);
  now++;await jobs.tick();assert.equal(alerts.length,0);assert.equal(jobs.publicJob(j).startup.code,'loading');
  now=start+360000;status='running';await jobs.tick();assert.equal(stops,0);
  assert.equal(j.runningSince,now);
  jobs=createVastJobs(opts);j=jobs.get(j.id);
  now+=119999;await jobs.tick();assert.equal(alerts.length,0);
  now++;await jobs.tick();assert.equal(alerts[0],'startup');
  now+=179999;await jobs.tick();assert.equal(stops,0);
  now++;await jobs.tick();await jobs.tick();
  assert.equal(stops,1);assert.equal(j.state,'failed');assert.match(j.error,/5 menit/);
  assert.equal(jobs.publicJob(j).alert,null);
});

test('live step timing excludes setup, ignores duplicate reports and resets between segments',async t=>{
  let now=1e12;
  const opts={dir:root(t),origin:'https://example.org',clock:()=>now,provider:{search:async()=>[offer],rent:async()=>55}};
  let jobs=createVastJobs(opts),j=await jobs.generate(jobs.createQuote({...quote(),maxMinutes:60}));
  const deadline=j.deadline;
  const sample=(segment,value)=>jobs.event(j,'render','',{segment,segments:2,...(value?{value,max:8}:{reset:true})});
  now+=1500000;jobs.event(j,'render');now+=128000;
  sample(1);now+=193000;sample(1,1);assert.equal(j.progress.stepMs,undefined);
  jobs=createVastJobs(opts);j=jobs.get(j.id);
  now+=195000;sample(1,2);const progress=jobs.publicJob(j).progress;
  assert.equal(progress.stepMs,194000);now+=10000;sample(1,2);assert.deepEqual(j.progress,progress);
  now+=184000;sample(1,3);assert.equal(j.progress.stepMs,194000);
  now+=800000;sample(2);now+=110000;sample(2,1);assert.equal(j.progress.stepMs,undefined);
  now+=110000;sample(2,2);assert.equal(j.progress.stepMs,110000);
  jobs.event(j,'rife','',{value:100,max:515});assert.equal(j.progress.stepMs,undefined);
  assert.equal(j.deadline,deadline);
});

test('stopped ComfyUI after six sampler steps keeps progress across release, warns on next quote and never rents again',async t=>{
  let now=1e12,rents=0,releases=0;
  const gpu={...offer,hour:.23,name:'RTX 5060 Ti',compact16:true,vram:15.9,ram:30.2};
  const source={...spec,frames:206,width:1080,height:1926,duration:206/24};
  const opts={dir:root(t),origin:'https://example.org',clock:()=>now,provider:{
    search:async()=>[gpu],rent:async()=>++rents,destroy:async()=>{releases++;},charges:async()=>null}};
  let jobs=createVastJobs(opts);
  const j=await jobs.generate(jobs.createQuote({...quote(),spec:source,offer:gpu,maxMinutes:60}));
  const deadline=j.deadline;
  now+=1771000;jobs.event(j,'render');
  now+=128000;jobs.event(j,'render','',{segment:1,segments:2,reset:true});
  for(let value=1;value<=6;value++){
    now+=195000;
    jobs.event(j,'render','',{segment:1,segments:2,value,max:8,private:'SECRET'});
  }
  const at=now;now+=167000;
  jobs.event(j,'failed','Proses ComfyUI berhenti (kode -9, node 1011). Penyebabnya belum diketahui.');
  assert.ok(now<deadline);assert.equal(j.state,'releasing');
  await jobs.tick();
  jobs=createVastJobs(opts);await jobs.tick();
  const row=jobs.get(j.id),result=jobs.publicJob(row);
  assert.deepEqual([rents,releases,result.state,result.deadline,result.output],[1,1,'failed',deadline,null]);
  assert.equal(result.progress,null);
  assert.deepEqual(result.lastRenderProgress,{segment:1,segments:2,value:6,max:8,stepMs:195000,at});
  for(const error of [row.error,'Proses ComfyUI berhenti.']){
    const quote=await findGpuOptions({search:async()=>[gpu],jobHistory:()=>[{...row,error}]},source,.4,60);
    assert.equal(quote.offer.estimate.interrupted,true);
    assert.equal(quote.offer.estimate.samples,0);assert.equal(quote.offer.estimate.missedMinutes,0);
  }
  for(const change of [{offer:{...gpu,gpuCount:2}},{spec:{...source,frames:105}},{error:'Render dihentikan oleh pemilik.'}]){
    assert.equal(estimateOffer(gpu,source,[{...row,...change}]).estimate.interrupted,false);
  }
});

test('heartbeat protects slow setup, clears a disconnect and never rewrites render progress or extends billing',async t=>{
  let now=1e12,stops=0;
  const jobs=createVastJobs({dir:root(t),origin:'https://example.org',clock:()=>now,
    provider:{search:async()=>[offer],rent:async()=>77,listLabel:async()=>[{id:77,actual_status:'running'}],
      destroy:async()=>{stops++;},charges:async()=>null}});
  const j=await jobs.generate(jobs.createQuote(quote())),deadline=j.deadline;
  await jobs.tick();
  for(let i=0;i<33;i++){now+=20000;jobs.heartbeat(j);await jobs.tick();}
  assert.equal(stops,0);assert.equal(j.state,'setup');assert.equal(jobs.publicJob(j).alert.kind,'progress');
  jobs.event(j,'render','',{value:3,max:8,segment:1,segments:3});
  const progress=j.progress;now+=121000;await jobs.tick();assert.equal(jobs.publicJob(j).alert.kind,'offline');
  jobs.heartbeat(j);assert.equal(jobs.publicJob(j).alert,null);
  assert.equal(j.state,'render');assert.deepEqual(j.progress,progress);assert.equal(j.deadline,deadline);
  now+=301000;await jobs.tick();assert.equal(stops,0);
  now+=180000;jobs.event(j,'render','',{value:3,max:8,segment:1,segments:3});
  assert.equal(jobs.publicJob(j).alert.kind,'progress');
  jobs.event(j,'render','',{value:4,max:8,segment:1,segments:3});
  assert.equal(jobs.publicJob(j).alert,null);
  jobs.event(j,'transfer');now+=301000;await jobs.tick();assert.equal(stops,0);
  now=deadline;await jobs.tick();jobs.heartbeat(j);assert.equal(stops,1);assert.equal(j.state,'failed');
  const k=await jobs.generate(jobs.createQuote(quote()));jobs.heartbeat(k);
  now+=120000;await jobs.tick();assert.equal(jobs.publicJob(k).alert.kind,'offline');
  now+=180000;await jobs.tick();assert.equal(stops,2);assert.equal(k.state,'failed');
});

test('a host returning to loading and a Vanta restart give the worker time to reconnect',async t=>{
  let now=1e12,status='running',stops=0;
  const opts={dir:root(t),origin:'https://example.org',clock:()=>now,
    provider:{search:async()=>[offer],rent:async()=>31,listLabel:async()=>[{id:31,actual_status:status}],
      destroy:async()=>{stops++;},charges:async()=>null}};
  let jobs=createVastJobs(opts),j=await jobs.generate(jobs.createQuote(quote()));
  await jobs.tick();now+=240000;status='loading';await jobs.tick();
  now+=120000;status='running';await jobs.tick();assert.equal(stops,0);assert.equal(j.runningSince,now);
  jobs.heartbeat(j);const deadline=j.deadline;
  now+=360000;jobs=createVastJobs(opts);j=jobs.get(j.id);await jobs.tick();
  assert.equal(stops,0);now+=20000;jobs.heartbeat(j);now+=40000;await jobs.tick();
  assert.equal(j.state,'setup');assert.equal(j.deadline,deadline);assert.equal(stops,0);
  now=deadline;jobs=createVastJobs(opts);await jobs.tick();assert.equal(stops,1);
});

test('release warning survives a restart, retries and late confirmation, preserving the MP4',async t=>{
  let now=1e12,tries=0;
  const opts={dir:root(t),origin:'https://example.org',clock:()=>now,
    provider:{search:async()=>[offer],rent:async()=>456,
      destroy:async()=>{if(++tries<=5)throw Error('offline');},charges:async()=>null}};
  let jobs=createVastJobs(opts),j=await jobs.generate(jobs.createQuote(quote()));
  now=j.deadline;
  jobs.save(j,{verified:{bytes:1234},finishedAt:new Date(now).toISOString(),state:'releasing'});
  await jobs.tick();assert.equal(jobs.publicJob(j).alert.kind,'release');
  assert.equal(j.releasedAt,undefined);
  jobs=createVastJobs(opts);j=jobs.get(j.id);
  for(let i=0;i<4;i++){now+=20000;await jobs.tick();assert.equal(jobs.publicJob(j).alert.kind,'release');}
  assert.equal(j.releaseAttempts,5);
  now+=20000;await jobs.tick();assert.equal(j.state,'done');
  assert.equal(jobs.publicJob(j).alert,null);assert.equal(jobs.publicJob(j).output.bytes,1234);
  assert.equal(j.releasedAt,j.deadline+100000);assert.equal(tries,6);
});

test('release accepts explicit provider confirmation and rejects generic proxy 404/410',async()=>{
  for(const status of [404,410]){
    const api=createVastProvider(()=>'test',async()=>new Response('proxy error',{status}));
    await assert.rejects(api.destroy(123));
  }
  const gone=createVastProvider(()=>'test',async()=>Response.json({success:false,error:'not_found'},{status:404}));
  await gone.destroy(123);
});

test('release push remains actionable after rental end and deduplicates across retries and restarts',async t=>{
  const {createRentalNotifications}=await import('../vast/notifications.js');
  const dir=root(t),sent=[],notify=()=>createRentalNotifications(dir,'https://example.org',async(_s,p)=>sent.push(JSON.parse(p)));
  let service=notify();const key=service.publicKey();
  service.subscribe({endpoint:'https://fcm.googleapis.com/fcm/send/test',keys:{auth:'A'.repeat(22),p256dh:key}});
  const j={id:randomUUID(),instance:77,deadline:Date.now()-60000};
  const a={kind:'release',title:'Pelepasan GPU belum dikonfirmasi',message:'Periksa status mesin.',at:Date.now()};
  await service.warn(j,a);service=notify();await service.warn(j,a);
  assert.equal(sent.length,1);assert.ok(sent[0].deadline>Date.now());assert.equal(sent[0].instance,77);
  const {runInNewContext}=await import('node:vm');
  const handlers={},notices=[];
  const self={addEventListener:(k,v)=>{handlers[k]=v;},registration:{showNotification:async(title,opts)=>notices.push([title,opts])}};
  runInNewContext(fs.readFileSync('public/vast-notifications-sw.js','utf8'),{self,Date});
  let pending;handlers.push({data:{json:()=>sent[0]},waitUntil:p=>{pending=p;}});await pending;
  assert.match(notices[0][0],/Pelepasan GPU/);assert.match(notices[0][1].body,/#77/);assert.ok(!notices[0][1].actions);
});

test('rank by planned cost and speed, overlap only multi-segment RIFE, use measured wall time once',async()=>{
  const source={...spec,width:1080,height:1922,frames:480,outputFrames:1200,duration:20};
  const card=(n,hour)=>offerInfo({...listing,id:100+n,machine_id:100+n,num_gpus:n,gpu_name:'RTX 5070 Ti',
    gpu_ram:16376,inet_down:299,gpu_mem_bw:734.6,dph_total:hour,dlperf:n*78},source);
  const single=card(1,.2035),dual=card(2,.3884);
  const a=estimateOffer(single,source),b=estimateOffer(dual,source);
  assert.equal(a.setupMinutes,b.setupMinutes);
  assert.equal(b.estimate.segments,4);
  assert.ok(b.renderMinutes<a.renderMinutes && b.renderMinutes>a.renderMinutes/2);
  assert.equal(b.estimate.overlap,b.estimate.rife*.75);
  assert.equal(estimateOffer(dual,spec).minutes,estimateOffer(single,spec).minutes);
  const fast={...single,id:103,machineId:103,name:'RTX 5080',memoryBandwidth:900,down:800,hour:.2772};
  const r=await findGpuOptions({search:async()=>[dual,single,fast]},source,.4,60);
  assert.equal(r.offer.id,103);assert.equal(r.choices.length,3);
  assert.ok(r.choices.some(o=>o.gpuCount===2 && o.minutes>60));
  const record={state:'done',verified:true,spec:source,offer:dual,phaseMs:{boot:60000,setup:120000,render:960000,rife:60000}};
  const c=estimateOffer(dual,source,[record,{...record,verified:false},{...record,offer:single},
    {...record,phaseMs:{...record.phaseMs,setup:240000,render:1080000}}]);
  assert.deepEqual([c.setupMinutes,c.renderMinutes],[4,18]);
  assert.equal(c.estimatedSeconds,22*60+9); // includes handoff at the fallback uplink
  assert.equal(c.minutes,23);
  assert.equal(c.estimatedCost,.1434);
  assert.equal(c.estimate.samples,2);assert.equal(c.estimate.overlap,undefined);
});

test('a missed deadline warns on similar jobs without filtering the GPU or counting it as a successful measurement',async()=>{
  const gpu={...offer,hour:.23,name:'RTX 5060 Ti',compact16:true,vram:15.9};
  const source={...spec,frames:206,width:1080,height:1926,duration:206/24};
  const row={offer:gpu,state:'failed',error:'Batas waktu sewa tercapai.',spec:source,started:1000,deadline:3601000,phaseMs:{render:1800000}};
  const result=await findGpuOptions({search:async()=>[gpu],jobHistory:()=>[row]},source,.4,60);
  assert.equal(result.offer.estimate.missedMinutes,60);assert.equal(result.offer.estimate.samples,0);
  assert.equal(result.offer.minutes,estimateOffer(gpu,source,[]).minutes);
  for(const change of [{spec:{...source,frames:105}},{offer:{...gpu,gpuCount:2}},{offer:{...gpu,name:'GPU lain'}},
    {error:'Render dihentikan oleh pemilik.'},{phaseMs:{setup:3600000}},{verified:true}]){
    assert.equal(estimateOffer(gpu,source,[{...row,...change}]).estimate.missedMinutes,0);
  }
});

test('startup records only known causes, handles status API errors and releases a missing Docker image',async t=>{
  let now=1e12,stops=0,probe=0;
  const opts={dir:root(t),origin:'https://example.org',clock:()=>now,provider:{
    search:async()=>[offer],rent:async()=>123,listLabel:async()=>{
      if(!probe++)throw Object.assign(Error('not public'),{providerStatus:403});
      return [{id:123,actual_status:'loading',status_msg:(probe===2?'dial tcp: i/o timeout':'manifest unknown')+' PRIVATE_URL'}];
    },destroy:async()=>{stops++;},charges:async()=>null}};
  const jobs=createVastJobs(opts),j=await jobs.generate(jobs.createQuote(quote()));
  await jobs.tick();assert.equal(j.startup,'blocked');
  now+=151000;await jobs.tick();assert.equal(j.startup,'network');
  assert.equal(jobs.publicJob(j).alert.kind,'machine');assert.equal(stops,0);
  now+=30000;await jobs.tick();assert.equal(stops,1);assert.equal(j.state,'failed');assert.match(j.error,/Docker/);
  const saved=createVastJobs(opts).get(j.id);
  assert.doesNotMatch(JSON.stringify(saved),/PRIVATE_URL|not public/);
  assert.deepEqual(saved.startupLog.slice(-3).map(x=>x.code),['blocked','network','image']);
});

test('authenticated worker keeps preparation measurements on restart, ignores late startup reports',async t=>{
  let now=1e12;
  const opts={dir:root(t),origin:'https://example.org',clock:()=>now,provider:{search:async()=>[offer],rent:async()=>123}};
  const jobs=createVastJobs(opts),j=await jobs.generate(jobs.createQuote(quote()));
  const deadline=j.deadline;
  jobs.startup(j,'fetch');now+=500; jobs.startup(j,'packages');
  const progress={bytes:30000,cached:1,done:2,total:9};
  jobs.heartbeat(j,{...progress,url:'SECRET'});jobs.heartbeat(j,{...progress,cached:5});
  const saved=createVastJobs(opts).get(j.id);
  assert.deepEqual(saved.preparation,progress);
  jobs.heartbeat(j,{...progress,modelMs:5000,runtimeKind:'SECRET',parallel:3,installMs:-1});
  assert.deepEqual(j.preparation,progress);
  const final={...progress,done:9,modelMs:12000,parallel:2};
  jobs.heartbeat(j,final);
  now+=800;
  jobs.heartbeat(j,{...final,runtimeKind:'prepared',installMs:12800});
  jobs.heartbeat(j,progress);
  assert.deepEqual(createVastJobs(opts).get(j.id).preparation,{...final,runtimeKind:'prepared',installMs:12800});
  assert.doesNotMatch(JSON.stringify(saved),/SECRET/);
  jobs.startup(j,'ready');jobs.event(j,'render');jobs.startup(j,'runtime');
  assert.equal(j.state,'render');assert.equal(j.deadline,deadline);
});

test('download speed is computed from authenticated byte deltas and remains separate from price and progress',async t=>{
  let now=1e12;
  const jobs=createVastJobs({dir:root(t),origin:'https://example.org',clock:()=>now,provider:{search:async()=>[offer],rent:async()=>123}});
  const j=await jobs.generate(jobs.createQuote(quote()));
  jobs.startup(j,'packages');
  const send=bytes=>jobs.heartbeat(j,{bytes,cached:0,done:0,total:7,mbps:9999});
  send(0);assert.equal(j.preparation.mbps,undefined);
  now+=20000;send(500000000);assert.equal(j.preparation.mbps,200);
  const progress=j.progressAt;
  now+=20000;send(500000000);assert.equal(j.preparation.mbps,0);assert.equal(j.progressAt,progress);
  now+=20000;send(750000000);assert.equal(j.preparation.mbps,100);
  assert.equal(j.offer.hour,offer.hour);
});

test('older instance listings can omit status_msg without breaking lease checks',async()=>{
  const columns=[];
  const provider=createVastProvider(()=>'test',async url=>{
    columns.push(JSON.parse(new URL(url).searchParams.get('select_cols')));
    return columns.length===1?Response.json({},{status:422}):Response.json({instances:[{id:2,label:'a',actual_status:'loading'}]});
  });
  assert.equal((await provider.listLabel('a'))[0].id,2);
  assert.ok(columns[0].includes('status_msg') && !columns[1].includes('status_msg'));
});

test('startup prioritizes actual status and never infers an active process from the sub-state',()=>{
  for(const state of ['loading','creating','scheduling','offline','stopped','exited','error','running']){
    assert.equal(machineState({actual_status:state,cur_state:'running'}),state);
  }
  for(const actual_status of [null,undefined,'unknown','inactive','loaded']){
    assert.equal(machineState({actual_status,cur_state:'running'}),'unavailable');
  }
  assert.equal(machineState({actual_status:'loading',cur_state:'running',status_msg:'no space left on device'}),'disk');
  assert.equal(machineState({actual_status:'loading',cur_state:'running',status_msg:'driver version is insufficient'}),'driver');
});

test('known lease probe verifies id and label, bounds latency, and never guesses from another instance',async()=>{
  let requests=[],replies=[];
  const provider=createVastProvider(()=>'fake',async (url,init)=>{
    const call=new URL(url);
    assert.equal(init.method,'GET');assert.equal(init.redirect,'manual');assert.ok(init.signal);
    requests.push(call.pathname);
    const reply=replies.shift();
    if(reply==='offline')throw Error('connection lost');
    return Response.json(reply.body || reply,{status:reply.status || 200});
  });
  const active={id:7,label:'owned',actual_status:'running'};
  const probe=(...queue)=>{requests=[];replies=queue;return provider.probeInstance(7,'owned');};
  assert.deepEqual(await probe({instances:active}),active);
  assert.deepEqual(requests,['/api/v0/instances/7']);
  for(const first of ['offline',{instances:null},{instances:{...active,id:9}},{instances:{...active,label:'elsewhere'}},
    {instances:{...active,actual_status:null,cur_state:'running'}}]){
    assert.deepEqual(await probe(first,{instances:[{...active,id:9},active]}),active);
    assert.deepEqual(requests,['/api/v0/instances/7','/api/v1/instances/']);
  }
  await assert.rejects(probe('offline',{instances:[{...active,label:'other'}]}),/belum terkonfirmasi/);
  for(const status of [401,403,429]){
    await assert.rejects(probe({status}),{providerStatus:status});assert.equal(requests.length,1);
  }
  assert.equal(await probe({status:404,body:{error:'not_found'}},{instances:[]}),null);
});

test('loading with a running sub-state cannot consume the contact window or cause a second Start',async t=>{
  let now=1e12,starts=0,stops=0,status='loading';
  const provider={search:async()=>[offer],rent:async()=>55,start:async()=>{starts++;},destroy:async()=>{stops++;},
    probeInstance:async(id,label)=>({id,label,actual_status:status,cur_state:'running',intended_status:'running'})};
  const jobs=createVastJobs({dir:root(t),origin:'https://example.org',clock:()=>now,provider});
  const j=await jobs.generate(jobs.createQuote(quote()));const deadline=j.deadline;
  await jobs.tick();now+=322000;await jobs.tick();
  assert.equal(j.startup,'loading');assert.equal(j.runningSince??null,null);
  status='running';now+=20000;await jobs.tick();assert.equal(j.runningSince,now);
  now+=299900;jobs.startup(j,'fetch');jobs.heartbeat(j);now+=20000;await jobs.tick();
  assert.equal(j.state,'setup');assert.equal(j.deadline,deadline);assert.equal(starts+stops,0);
});

test('a lost Vast status after running never extends the contact cutoff and differs from a fetched worker',async t=>{
  for(const fetched of [true,false]){
    let now=1e12,reads=0,stops=0,rents=0;
    const provider={search:async()=>[offer],rent:async()=>{rents++;return 55;},
      probeInstance:async(id,label)=>{
        if(++reads>1)throw Error('not reachable');
        return {id,label,actual_status:'running'};
      },destroy:async id=>{assert.equal(id,55);stops++;}};
    const jobs=createVastJobs({dir:root(t),origin:'https://example.org',clock:()=>now,provider});
    const j=await jobs.generate(jobs.createQuote(quote()));
    await jobs.tick();if(fetched)jobs.startup(j,'fetch');
    now+=200000;await jobs.tick();
    const alert=jobs.publicJob(j).alert;
    assert.ok(alert);assert.doesNotMatch(alert.message,/Mesin sudah aktif/);
    assert.equal(stops,0);
    now+=100000;await jobs.tick();await jobs.tick();
    assert.deepEqual([rents,stops,reads],[1,1,2]);assert.equal(j.state,'failed');
    assert.match(j.error,/5 menit/);
    assert.match(j.error,fetched?/permintaan program render diterima/i:/status mesin belum tersedia/i);
  }
});

test('unavailable from the first probe has a separate safety clock that yields to real progress',async t=>{
  for(const recovery of ['none','loading','worker']){
    let now=1e12,reads=0,stops=0,loading=false;
    const provider={search:async()=>[offer],rent:async()=>55,
      probeInstance:async(id,label)=>{
        reads++;
        if(loading)return {id,label,actual_status:'loading',cur_state:'running'};
        if(reads>1)throw Object.assign(Error(),{providerStatus:403});
        return {id,label,actual_status:null,cur_state:'running'};
      },destroy:async()=>{stops++;}};
    const jobs=createVastJobs({dir:root(t),origin:'https://example.org',clock:()=>now,provider});
    const j=await jobs.generate(jobs.createQuote(quote()));
    await jobs.tick();assert.equal(j.unresolvedSince,now);assert.equal(j.runningSince??null,null);
    now+=120000;await jobs.tick();assert.equal(jobs.publicJob(j).alert.kind,'startup');
    if(recovery==='loading'){
      loading=true;now+=20000;await jobs.tick();assert.equal(j.unresolvedSince,null);
    }else if(recovery==='worker'){
      jobs.startup(j,'fetch');assert.equal(j.unresolvedSince,null);jobs.heartbeat(j);
    }
    now=j.started+300000;await jobs.tick();await jobs.tick();
    if(recovery==='none'){
      assert.equal(reads,2);assert.equal(stops,1);assert.match(j.error,/pemeriksaan status mesin 5 menit/);
    }else{
      assert.equal(stops,0);assert.equal(j.state,loading?'boot':'setup');
    }
  }
});

test('a fresh heartbeat during a slow status read wins over a stale exit, without reviving an expired lease',async t=>{
  for(const expired of [false,true]){
    let now=1e12,j,stops=0;
    const provider={search:async()=>[offer],rent:async()=>55,destroy:async()=>{stops++;},
      probeInstance:async(id,label)=>{
        jobs.startup(j,'fetch');jobs.heartbeat(j);
        now=expired?j.deadline:now+61000;
        return {id,label,actual_status:'exited'};
      }};
    const jobs=createVastJobs({dir:root(t),origin:'https://example.org',clock:()=>now,provider});
    j=await jobs.generate(jobs.createQuote(quote()));await jobs.tick();
    assert.equal(stops,Number(expired));assert.equal(j.state,expired?'failed':'setup');
  }
});

test('the exact rental bootstrap retries interrupted downloads, reports a broken worker and respects revocation',async t=>{
  const dir=root(t),app=express();let payload,requests=0,failure,mode='retry';
  const provider=createVastProvider(()=>'test',async (_url,opts)=>{
    payload=JSON.parse(opts.body);return Response.json({new_contract:123});
  });
  app.get('/:job/worker.py',(req,res)=>{
    requests++;
    if(req.headers.authorization!=='Bearer test' || mode==='revoke')return res.sendStatus(403);
    if(requests===1)return res.sendStatus(503);
    if(requests===2){
      res.writeHead(200,{'Content-Length':500,Connection:'close'});res.write('short');return res.end();
    }
    res.type('text/plain').send(mode==='retry'?'print("worker ok")':'raise RuntimeError("failure")');
  });
  app.post('/:job/startup/:code',(req,res)=>{failure=req.params.code;res.sendStatus(204);});
  const server=await new Promise(resolve=>{const s=app.listen(0,'127.0.0.1',()=>resolve(s));});
  t.after(()=>server.close());
  const url='http://127.0.0.1:'+server.address().port;
  fs.writeFileSync(path.join(dir,'requests.py'),'');
  fs.writeFileSync(path.join(dir,'sitecustomize.py'),'import time\ntime.sleep=lambda _: None\n');
  const boot=async(job='/first')=>{
    await provider.rent(offer,'test',url+job,'test');
    const env={PATH:process.env.PATH,TMPDIR:dir,NO_PROXY:'*',PYTHONPATH:dir};
    const flags=payload.env.trim().split(/\s+/);
    for(let i=0;i<flags.length;i+=2){
      assert.equal(flags[i],'-e');
      const [key,value]=flags[i+1].split('=');env[key]=value;
    }
    assert.equal(env.VANTA_JOB_URL,url+job);assert.equal(env.VANTA_JOB_TOKEN,'test');
    assert.doesNotMatch(payload.args[2],/\s/);
    return promisify(execFile)(payload.args[0],payload.args.slice(1),{cwd:dir,timeout:8000,env});
  };
  assert.match((await boot()).stdout,/worker ok/);assert.equal(requests,3);
  mode='revoke';assert.equal((await boot()).stdout,'');assert.equal(requests,3);
  mode='broken';await assert.rejects(boot('/other'));assert.equal(failure,'runtime');
  mode='revoke';failure=null;await assert.rejects(boot('/other'));assert.equal(requests,5);assert.equal(failure,null);
});

test('Vast launch flags start the original E worker and reach authenticated heartbeat and manifest',async t=>{
  const dir=root(t), app=express(), calls=[];
  const server=app.listen(0,'127.0.0.1');
  await new Promise(resolve=>server.once('listening',resolve));
  t.after(()=>server.close());
  const local='http://127.0.0.1:'+server.address().port;
  let payload;
  const api=createVastProvider(()=>'fixture',async (url,options)=>{
    assert.equal(options.method,'PUT');assert.match(url,/\/asks\/42$/);
    assert.equal(payload,undefined);
    payload=JSON.parse(options.body);
    return Response.json({new_contract:123});
  });
  const plan=texturePlan({photoWidth:768,photoHeight:1366,sourceWidth:720,sourceHeight:1280,frames:360,hasAudio:true});
  const spec={...plan.spec,classMarket:true};
  const gpu=offerInfo({...listing,gpu_arch:'nvidia',gpu_name:'RTX 5090',gpu_ram:32560,inet_up:500,
    compute_cap:1200,cuda_max_good:13,verification:'verified',reliability:.99},spec);
  const storage={ready:true,verify:async file=>file};
  const provider={search:async()=>[gpu],rent:(o,label,url,token,spec)=>
    api.rent(o,label,url.replace('https://example.org',local),token,spec)};
  const {jobs,worker}=createVastStudio({dataDir:dir,env:{VANTA_VAST_ORIGIN:'https://example.org'},
    provider,media:storage,results:storage,watch:false,
    callbackRequest:(url,opts)=>fetch(url.replace('https://example.org',local),opts)});
  app.use(express.json());
  app.use('/api/vast-worker',(req,res,next)=>{
    const route=req.method+' '+req.path;
    res.on('finish',()=>calls.push([route,res.statusCode]));
    next();
  },worker);
  const job=jobs.createQuote({spec,graph:plan.graph,offer:gpu,choices:[gpu],maxMinutes:60,autoExtend:true,
    photo:{sha256:hash('photo'),size:5},video:{sha256:hash('video'),size:5}});
  await jobs.generate(job,1,false,gpu.id);
  assert.equal(job.state,'boot',job.error);assert.equal(payload.runtype,'args');
  assert.equal(calls.length,1);assert.equal(calls[0][1],200);assert.ok(!calls[0][0].includes(job.id));
  calls.length=0;
  const env={PATH:process.env.PATH,TMPDIR:dir,PYTHONPATH:dir,PYTHONDONTWRITEBYTECODE:'1',NO_PROXY:'*'};
  const flags=payload.env.trim().split(/\s+/);
  for(let i=0;i<flags.length;i+=2){
    assert.equal(flags[i],'-e');
    const [,key,value]=/^(VANTA_JOB_URL|VANTA_JOB_TOKEN)=(.+)$/.exec(flags[i+1]);
    assert.equal(env[key],undefined);
    env[key]=value;
  }
  assert.equal(env.VANTA_JOB_URL,local+'/api/vast-worker/'+job.id);
  assert.ok(jobs.authorize(job,env.VANTA_JOB_TOKEN));
  // Load the real downloaded module without calling main(). Exercise only its first
  // heartbeat and manifest read. The requests shim uses real loopback HTTP.
  fs.writeFileSync(path.join(dir,'sitecustomize.py'),String.raw`
import json, os, runpy, sys, urllib.request as http
from types import SimpleNamespace
def restrict(event, args):
    if event == 'socket.connect' and args[1][0] != '127.0.0.1' or event == 'subprocess.Popen':
        raise RuntimeError('test permits loopback HTTP only')
sys.addaudithook(restrict)
def send(url, headers, **kw):
    body = json.dumps(kw['json']).encode() if 'json' in kw else None
    req = http.Request(url, data=body, headers={**headers, 'Content-Type':'application/json'})
    with http.urlopen(req, timeout=3) as res:
        data = res.read()
        return SimpleNamespace(status_code=res.status, json=lambda: json.loads(data))
sys.modules['requests'] = SimpleNamespace(get=send, post=send, RequestException=OSError)
load = runpy.run_path
def probe(path, run_name):
    assert run_name == '__main__'
    worker = load(path, run_name='probe')
    worker['report_connection'](SimpleNamespace(is_set=lambda:False, wait=lambda _:True))
    manifest = worker['fetch_manifest']()
    print(json.dumps([manifest['revision'], manifest['graph']['490']['inputs']['output_frames']]))
runpy.run_path = probe
`);
  const [program,...args]=payload.args;
  const {stdout}=await promisify(execFile)(program,args,{cwd:dir,env,timeout:10000});
  assert.deepEqual(JSON.parse(stdout),[revision,900]);
  assert.deepEqual(calls,[['GET /'+job.id+'/worker.py',200],['POST /'+job.id+'/heartbeat',204],
    ['GET /'+job.id+'/manifest',200]]);
  assert.ok(job.fetchAt && job.heartbeatAt && job.lastWorker);assert.equal(job.state,'setup');
});

test('stale machine status cannot supersede a recent authenticated heartbeat or extend the lease',async t=>{
  let now=1e12,stops=0;
  const jobs=createVastJobs({dir:root(t),origin:'https://example.org',clock:()=>now,provider:{
    search:async()=>[offer],rent:async()=>86,listLabel:async()=>[{id:86,actual_status:'offline'}],
    destroy:async()=>{stops++;},charges:async()=>null}});
  const j=await jobs.generate(jobs.createQuote(quote()));
  now+=120000;jobs.heartbeat(j);await jobs.tick();assert.equal(stops,0);
  assert.equal(j.state,'setup');assert.equal(jobs.publicJob(j).alert,null);
  now=j.deadline;await jobs.tick();assert.equal(stops,1);
});

// Synthetic, verified wall-clock histories with known totals. Each host has
// the same GPU model so a global median cannot hide a slow machine.
function timedRun(offer, minutes, spec=video(480)){
  return {state:'done',verified:{fps:60},spec,offer,
    phaseMs:{boot:60000,setup:120000,render:(minutes-5)*60000,rife:90000,transfer:30000}};
}

test('compare the entire bill once, even when the hourly winner and speed winner are both different',async()=>{
  const cheap=host(1,.20),balanced=host(2,.28),fast=host(3,.40,2);
  const history=[timedRun(cheap,60),timedRun(balanced,40),timedRun(fast,30)];
  const result=await compare([cheap,fast,balanced],video(480),history);
  assert.deepEqual(result.choices.map(o=>[o.id,o.minutes,o.estimatedCost]),[[2,40,.1867],[3,30,.20],[1,60,.20]]);
  assert.equal(result.offer.id,2);
  assert.equal(result.offer.estimate.samples,1);
  const capped=await compare([fast,balanced,cheap],video(480),history,.25);
  assert.deepEqual(capped.choices.map(o=>o.id),[1]);
});

test('both one-card and two-card configurations can win on a higher hourly rate',async()=>{
  for(const count of [1,2]){
    const a=host(1,.2,3-count),b=host(2,.32,count);
    const r=await compare([a,b],video(480),[timedRun(a,90),timedRun(b,45)]);
    assert.deepEqual(r.choices.map(o=>[o.gpuCount,o.estimatedCost]),[[count,.24],[3-count,.30]]);
    assert.equal(r.offer.id,b.id);
    assert.equal(r.choices[1].minutes,90);
  }
});

test('same host and rates, but a longer video can make a second card economical',async()=>{
  const a=referenceRun.offer,b=host(2,.285,2,{machine_id:a.machineId});
  const short=await compare([a,b],video(168),[referenceRun]);
  const long=await compare([a,b],video(1440),[referenceRun]);
  assert.equal(short.offer.gpuCount,1);assert.equal(long.offer.gpuCount,2);
  for(const r of [short,long]){
    const [one,two]=[1,2].map(n=>r.choices.find(o=>o.gpuCount===n));
    assert.equal(one.setupMinutes,two.setupMinutes);
    assert.equal(one.estimate.h3,two.estimate.h3);
    assert.equal(one.deliveryMinutes,two.deliveryMinutes);
    assert.equal(two.estimate.fromSingle,true);
    assert.equal(two.estimate.samples,0);
    assert.ok(two.estimatedSeconds<one.estimatedSeconds);
    assert.ok(two.estimate.overlap<two.estimate.rife);
  }
  assert.ok(long.choices.every(o=>o.minutes>60));
  assert.equal(long.offer.estimate.outputFrames,3600);
});

test('the first five include the fastest, lowest total, lowest hourly and both counts without exceeding the cap',async()=>{
  const hosts=Array.from({length:6},(_,i)=>host(i+1,.21+i/100));
  const slow=host(7,.15),fast=host(8,.40),two=host(9,.36,2);
  const all=[...hosts,slow,fast,two,host(10,.401),host(11,.01,3)].filter(Boolean);
  all.push({...host(12,.01),egress:.001});
  const history=[...hosts.map(o=>timedRun(o,30)),timedRun(slow,130),timedRun(fast,25),timedRun(two,45)];
  const initial=await compare(all,video(480),history);
  assert.deepEqual(initial.choices.map(o=>o.id),[1,2,8,9,7]);
  assert.equal(initial.offer.id,1);
  const reversed=await compare([...all].reverse(),video(480),history);
  assert.deepEqual(reversed.choices,initial.choices);
});

test('reference replay includes MP4 handoff and H3 padding for short, medium and 60 second jobs',()=>{
  const replay=estimateOffer(referenceRun.offer,referenceRun.spec,[referenceRun]);
  assert.equal(replay.estimatedSeconds,2029);
  assert.equal(replay.estimatedCost,.1563);
  assert.equal(replay.estimate.deliverySamples,1);
  assert.equal(replay.estimate.samples,1);
  const single=projections().filter(o=>o.gpuCount===1);
  assert.deepEqual(single.map(o=>[o.segments,o.modelFrames,o.outputFrames]),
    [[2,180,420],[2,214,515],[4,496,1200],[7,800,1800],[10,1172,2700],[13,1544,3600]]);
  // This historical run used only 214 H3 frames. Under the restored
  // recipe it needs 248. Do not price it as the same exact render.
  const restored=estimateOffer(referenceRun.offer,{...video(206),h3ModelFrames:248},[referenceRun]);
  assert.equal(restored.estimate.modelFrames,248);
  assert.equal(restored.estimate.samples,0);
  assert.equal(restored.estimate.scaledSamples,1);
  assert.ok(restored.estimatedSeconds>replay.estimatedSeconds);
  for(const frames of [6,56,124,125,168,206,243,244,360,480,504,720,1080,1440]){
    const spec=video(frames);
    const graph=nativeGraph({...h3PhotoPlan(1080,1926),inferenceProfile:'akatz-v1.5-native4-ref2v',fps:24,totalFrames:frames,hasAudio:false,seed:1});
    const nodes=Object.values(graph).filter(n=>n.class_type==='MiniMaxH3ReferenceToVideo');
    spec.h3ModelFrames=(1+Math.ceil(Math.max(0,frames-124)/119))*124;
    const plan=estimateOffer(referenceRun.offer,spec,[referenceRun]);
    assert.equal(plan.estimate.segments,nodes.length);
    assert.equal(plan.estimate.modelFrames,nodes.reduce((n,node)=>n+node.inputs.length,0));
    assert.equal(plan.estimate.outputFrames,spec.outputFrames);
  }
});

test('dual observations are never credited with parallelism twice or used as a serial RIFE duration',()=>{
  const pair=host(1,.34,2),one=host(2,.23,1);
  const log=timedRun(pair,45);
  const e=estimateOffer(pair,video(460),[log]);
  assert.equal(e.estimate.sameDual,true);
  assert.equal(e.estimate.overlap,0);assert.equal(e.estimate.scaledSamples,1);
  assert.equal(e.renderMinutes,e.estimate.h3+e.estimate.rife);
  const oneSegment=estimateOffer(pair,video(120),[log]);
  assert.equal(oneSegment.estimate.overlap,0);assert.equal(oneSegment.estimate.scaledSamples,0);
  assert.equal(estimateOffer(one,video(480),[log]).renderMinutes,estimateOffer(one,video(480)).renderMinutes);
});

test('short jobs include setup and handoff, compare seconds even with identical whole-minute ETAs',async()=>{
  const slow=host(1,.30),fast=host(2,.30);
  const a=timedRun(slow,20),b=timedRun(fast,20);
  b.phaseMs.transfer=1000;
  const result=await compare([slow,fast],video(480),[a,b]);
  assert.deepEqual(result.choices.map(o=>[o.minutes,o.estimatedSeconds,o.estimatedCost]),[[20,1171,.0976],[20,1200,.10]]);
  const prep=host(3,.23,1,{inet_down:80}),long=host(4,.31,1,{inet_down:2400});
  const r=await compare([prep,long],video(124));
  assert.equal(r.offer.id,4);
  assert.equal(r.choices[0].renderMinutes,r.choices[1].renderMinutes);
});

test('unverified, failed, incompatible and malformed samples cannot make a quote look faster',()=>{
  const gpu=host(1,.3),source=video(1440);
  const record=timedRun(gpu,15);
  const invalid=[{...record,verified:null},{...record,state:'failed'},
    {...record,offer:{...gpu,memoryProfile:'legacy'}},{...record,phaseMs:{render:-1,rife:0}},
    {...record,spec:null,phaseMs:{render:1,rife:1}}];
  assert.deepEqual(estimateOffer(gpu,source,invalid),estimateOffer(gpu,source));
  assert.equal(estimateOffer({...gpu,cores:128},source).renderMinutes,estimateOffer(gpu,source).renderMinutes);
});

test('prefer an on-time machine but keep the cheaper late alternative visible',async()=>{
  const low=Array.from({length:6},(_,i)=>host(100+i,.1+i/100));
  const within=host(150,.27),fast=host(151,.4,2);
  const rows=[...low,within,fast];
  const history=[...low.map(h=>timedRun(h,80)),timedRun(within,50),timedRun(fast,40)];
  const initial=await compare(rows,video(480),history);
  assert.equal(initial.offer.minutes,50);
  assert.equal(initial.offer.id,150);
  assert.equal(initial.offer.fitsLease,true);
  assert.ok(initial.choices.some(o=>o.id===100 && o.minutes===80));
  assert.equal(initial.choices.length,5);
  const longer=await compare(rows,video(480),history,.4,90);
  assert.equal(longer.offer.id,100);
  assert.ok(longer.offer.estimatedCost<initial.offer.estimatedCost);
  const shorter=await compare(rows,video(480),history,.4,30);
  assert.equal(shorter.offer.fitsLease,false);
  assert.equal(shorter.offer.id,100);
});

test('120 combinations preserve both GPU counts, free transfer, hourly caps, speed and minimum total',async()=>{
  const candidates=Array.from({length:32},(_,i)=>host(i+10,.15+((i*13)%40)/100,(i%2)+1,
    {gpu_name:'Fixture '+i,gpu_mem_bw:460+((i*373)%1600),inet_down:180+((i*871)%2600),inet_up:40+i*5}));
  const fees=[{...host(100,.001),ingress:.01},{...host(101,.001),egress:null}];
  const provider={search:async()=>[...fees,...candidates]};
  for(const frames of [124,125,206,480,720,1440]){
    const spec=video(frames);
    for(const cap of [.20,.25,.30,.40,.60]){
      const all=candidates.filter(o=>o.hour<=cap).map(o=>estimateOffer(o,spec));
      for(const minutes of [15,60,90,180]){
        const {offer,choices}=await findGpuOptions(provider,spec,cap,minutes);
        const timely=all.filter(o=>o.estimatedSeconds<=minutes*60);
        const contenders=timely.length?timely:all;
        assert.equal(offer.fitsLease,!!timely.length);
        const bestCost=Math.min(...contenders.map(o=>o.estimatedCost));
        assert.equal(Math.min(...choices.map(o=>o.estimatedCost)),Math.min(...all.map(o=>o.estimatedCost)));
        const baseline=Math.min(...contenders.filter(o=>o.estimatedCost===bestCost).map(o=>o.estimatedSeconds));
        const score=o=>o.estimatedCost/bestCost + .25*o.estimatedSeconds/baseline;
        const best=Math.min(...contenders.map(score));
        assert.ok(Math.abs(score(offer)-best)<1e-10);
        assert.equal(offer.estimatedSeconds,Math.min(...contenders.filter(o=>Math.abs(score(o)-best)<1e-10).map(o=>o.estimatedSeconds)));
        assert.ok(offer.estimatedCost<=bestCost*(1+(1-offer.estimatedSeconds/baseline)/4)+1e-8);
        assert.ok(choices.every(o=>o.hour<=cap && !fees.some(f=>f.id===o.id)));
        assert.deepEqual(new Set(choices.map(o=>o.gpuCount)),new Set(all.map(o=>o.gpuCount)));
        assert.ok(choices.length<=5);
        assert.equal(Math.min(...choices.map(o=>o.estimatedSeconds)),Math.min(...all.map(o=>o.estimatedSeconds)));
        assert.equal(Math.min(...choices.map(o=>o.hour)),Math.min(...all.map(o=>o.hour)));
        const minWithinLease=list=>Math.min(...list.filter(o=>o.estimatedSeconds<=minutes*60).map(o=>o.estimatedCost));
        assert.equal(minWithinLease(choices),minWithinLease(all));
      }
    }
  }
});

test('trade time only once against the cheapest full bill, independently of card count',async()=>{
  const source=video(480);
  for(const count of [1,2]){
    const base=host(101,.15,3-count), fast=host(102,.3015,count), premium=host(103,.399,count);
    const result=await compare([base,fast,premium],source,[timedRun(base,80),timedRun(fast,40),timedRun(premium,32)],.4,90);
    assert.equal(result.offer.id,102);
    assert.equal(result.offer.recommendation,'speed');
    assert.equal(result.offer.estimatedCost,.201);
    assert.equal(result.choices.find(o=>o.id===101).estimatedCost,.20);
    // Break even at +5% for 20% saved. A smaller saving can justify
    // a smaller premium, and a larger one can justify more than 5%.
    for(const [hour,minutes,winner] of [[.21,60,102],[.2101,60,101],[.20,61,102],
      [.208,61,101],[.32,40,102],[.35,40,101],[.4,38,101]]){
      const a=host(101,.16), b=host(102,hour);
      const r=await compare([a,b],source,[timedRun(a,75),timedRun(b,minutes)],.4,90);
      assert.equal(r.offer.id,winner);
    }
  }
});

test('15s E3 ranks the 5090 above the 5080 at +5.12% but only inside the explicit hourly cap',async()=>{
  const {spec,rows}=comparison15s();
  for(const minutes of [20,60,90]){
    const result=await compare(rows,spec,[],.85,minutes);
    assert.deepEqual(result.choices.map(o=>[o.id,o.estimatedSeconds,o.estimatedCost]),
      [[2,1641,.3385],[1,4064,.322],[3,2862,.3433],[4,2752,.6458]]);
    assert.equal(result.offer.name,'RTX 5090');
    assert.equal(result.offer.recommendation,minutes===60?'lease':'speed');
    assert.equal(result.offer.estimate.samples,0);
    assert.deepEqual((await compare(rows.toReversed(),spec,[],.85,minutes)).choices,result.choices);
    const capped=await compare(rows,spec,[],.4,minutes);
    assert.deepEqual(capped.choices.map(o=>o.name),['RTX 5080']);
    assert.equal(capped.offer.recommendation,'cost');
  }
});

test('a compromised or short-lived faster host cannot win a speed upgrade',async()=>{
  const {spec,rows:[base,fast]}=comparison15s();
  const failed={state:'failed',offer:fast,started:10,spec,error:'CUDA out of memory'};
  const brief={...fast,availableUntil:Date.now()+21*60000};
  for(const [candidate,history] of [[fast,[failed]],[brief,[]]]){
    const result=await compare([base,candidate],spec,history,.8,20);
    assert.equal(result.offer.id,base.id);
    assert.equal(result.choices.length,2);
  }
});

test('technical alerts are scoped to the machine and cleared only by a subsequent verified success',async()=>{
  const a=host(211,.2),b=host(212,.201);
  const rows=[a,b].map(o=>({...timedRun(o,50),started:20}));
  const incident={...rows[0],state:'failed',verified:null,started:30,error:'Proses ComfyUI berhenti pada sampler'};
  const select=async history=>compare([a,b],video(480),[...rows,...history]);
  const r=await select([incident]);
  assert.equal(r.offer.id,212);assert.equal(r.offer.recommendation,'risk');
  assert.equal(r.choices.find(o=>o.id===211).estimate.hostFailures,1);
  assert.equal((await select([incident,{...rows[0],started:40}])).offer.id,211);
  for(const e of [{leaseExpired:true},{error:'Dihentikan pengguna'},{offer:{...a,gpuCount:2}}])
    assert.equal((await select([{...incident,...e}])).offer.id,211);
});

test('a quote that now needs an extension is replaced without starting a rental',async t=>{
  const {spec,rows:[cheap,best,backup]}=comparison15s();
  const slower={...best,down:100};
  let rentals=0;
  const provider={search:async(s,cap,selected)=>selected?[slower]:[slower,cheap,backup],rent:async()=>{rentals++;}};
  const jobs=createVastJobs({dir:root(t),origin:'https://example.org',provider});
  const j=jobs.createQuote({...quote(),offer:estimateOffer(best,spec),spec,maxMinutes:60,maxHour:.75});
  assert.equal(j.offer.minutes,28);
  assert.ok(estimateOffer(slower,spec).minutes>60);
  await jobs.generate(j);
  assert.equal(j.state,'quoted');
  assert.match(j.notice,/melewati batas sewa awal/);
  assert.equal(j.quoteVersion,2);
  assert.equal(j.offer.id,backup.id);
  await jobs.generate(j,1);
  assert.equal(rentals,0);
  assert.equal(j.started,undefined);
});

test('a host that cannot remain available through delivery is never rented',async t=>{
  const {spec,rows:[gpu]}=comparison15s();
  const row={...gpu,availableUntil:Date.now()+62*60000};
  let rentals=0;
  const provider={search:async()=>[row],rent:async()=>{rentals++;}};
  const jobs=createVastJobs({dir:root(t),origin:'https://example.org',provider});
  const j=jobs.createQuote({...quote(),offer:estimateOffer(row,spec),spec,maxMinutes:60,maxHour:.4});
  await jobs.generate(j);
  assert.match(j.notice,/Sisa waktu mesin/);
  assert.equal(j.state,'expired');
  assert.equal(j.started,undefined);
  assert.equal(rentals,0);
});

test('verified timing and late bills survive retention without storing media or counting a job twice',async t=>{
  const dir=root(t),file=path.join(dir,'performance-v1.json');
  let now=1800000000000,amount=null;
  const options={dir,clock:()=>now,provider:{charges:async()=>amount},origin:'https://example.org'};
  const jobs=createVastJobs(options);
  const gpu=host(500,.6),source=video(480);
  const j=jobs.createQuote({...quote(),spec:{...source,photoName:'private.jpg',videoName:'private.mp4'},
    offer:{...gpu,estimatedSeconds:1200,estimatedCost:.20},photo:{secret:'sensitive'}});
  const started=now-22*60000;
  jobs.save(j,{started,instance:123,phaseMs:timedRun(gpu,20).phaseMs,
    finishedAt:new Date(started+21*60000).toISOString(),verified:{fps:60,private:'sensitive'},state:'done',releasedAt:now});
  await jobs.refreshCharges(j,true);
  const estimate=manager=>estimateOffer(gpu,source,manager.performanceHistory());
  const pending=estimate(jobs);
  assert.equal(jobs.publicJob(j).deliveredMs,1260000);
  assert.equal(pending.estimatedSeconds,1260);
  assert.equal(pending.estimatedCost,.21);
  assert.deepEqual(pending.estimate.performance,{successes:1,failures:0,timeSamples:1,timeDeltaPct:5,billSamples:0,costDeltaPct:null});
  now+=6000;amount=.25;
  await jobs.refreshCharges(j,true);
  const reported=estimate(jobs);
  assert.deepEqual(reported.estimate.performance,{...pending.estimate.performance,billSamples:1,costDeltaPct:25});
  assert.equal(reported.estimatedCost,.21);
  assert.equal(jobs.performanceHistory().length,1);
  assert.equal(estimate(createVastJobs(options)).estimate.samples,1);
  assert.doesNotMatch(fs.readFileSync(file,'utf8'),new RegExp('private|sensitive|'+j.id+'|'+j.taskId));
  fs.writeFileSync(file,'{');
  assert.deepEqual(estimate(createVastJobs(options)),reported);
  now+=73*3600000;await jobs.tick();
  assert.equal(jobs.get(j.id),undefined);
  assert.deepEqual(estimate(createVastJobs(options)),reported);
});

test('save only confirmed failures, keep timeout warnings separate and favor a successful retry',async t=>{
  let now=1800000000000;
  const options={dir:root(t),clock:()=>now,provider:{}};
  const jobs=createVastJobs(options),gpu=host(90,.2),source=video(480);
  function finish(error,extra={}){
    const j=jobs.createQuote({...quote(),spec:source,offer:gpu});
    const started=now;
    now+=20*60000;
    jobs.save(j,{started,deadline:now,releasedAt:now,state:'failed',phaseMs:timedRun(gpu,20).phaseMs,error,...extra});
  }
  finish('Render dihentikan oleh pemilik.',{startup:'driver'});
  finish('CUDA out of memory',{definitelyRejected:true});
  finish('Batas waktu sewa tercapai.');
  finish('Proses ComfyUI berhenti di mesin. redacted');
  const history=()=>createVastJobs(options).performanceHistory();
  assert.equal(history().length,2);
  assert.doesNotMatch(JSON.stringify(history()),/redacted/);
  const est=estimateOffer(gpu,source,history()).estimate;
  assert.equal(est.missedMinutes,20);
  assert.equal(est.hostFailures,1);
  assert.equal(est.performance.failures,1);
  assert.equal(est.samples,0);
  finish(null,{state:'done',verified:{fps:60}});
  const recovered=estimateOffer(gpu,source,history()).estimate;
  assert.equal(recovered.hostFailures,0);
  assert.equal(recovered.performance.successes,1);
  assert.equal(recovered.performance.failures,1);
  finish('Driver mesin tidak mendukung CUDA yang diperlukan. Vanta meminta pelepasan GPU.',{startup:'driver'});
  assert.equal(estimateOffer(gpu,source,history()).estimate.hostFailures,1);
});

test('equal cost and time favor proven reliability, then accurate previous estimates',async()=>{
  const a=host(91,.3),b=host(92,.3),source=video(480);
  const first={...timedRun(a,20),started:10,elapsed:1200000,charges:.15,offer:{...a,estimatedCost:.10}};
  const second={...first,offer:{...b,estimatedCost:.10},charges:.10};
  assert.equal((await compare([a,b],source,[first,second])).offer.id,b.id);
  assert.equal((await compare([a,b],source,[first,second,{...first,started:20}])).offer.id,a.id);
});

test('resource samples are strictly limited and never advance a stalled job, sampler based ETA remains advisory',async t=>{
  let now=1800000000000;
  const gpu=host(7,.27,2),source=video(360);
  const jobs=createVastJobs({dir:root(t),origin:'https://example.org',clock:()=>now,provider:{
    search:async()=>[gpu],rent:async()=>86,listLabel:async()=>[],destroy:async()=>{},charges:async()=>null}});
  const j=await jobs.generate(jobs.createQuote({...quote(),offer:estimateOffer(gpu,source),spec:source,maxMinutes:60}));
  const start=j.started,deadline=j.deadline;
  now+=60000;
  const card={use:88,usedMiB:10000,totalMiB:16384,unexpected:'redact'};
  jobs.heartbeat(j,{resources:{cpuCores:3.5,ramMiB:4810,cpuLimit:8,freeDiskMiB:-5,private:'redact',gpus:[card,card]}});
  const view=()=>jobs.publicJob(j);
  assert.equal(view().resources.gpus.length,2);assert.equal(view().resources.cpuCores,3.5);
  assert.doesNotMatch(JSON.stringify(view()),/redact|freeDiskMiB/);
  jobs.heartbeat(j,{resources:{gpus:[card],cpuCores:-1,ramMiB:6222}});
  assert.deepEqual(view().resources,{ramMiB:6222,at:now});
  assert.equal(view().forecast.basis,'plan');
  now+=300000;
  const step=value=>jobs.event(j,'render','',{segment:1,segments:3,max:8,value});
  step(0);now+=180000;step(1);now+=180000;step(2);
  const f=view().forecast;
  assert.equal(f.basis,'steps');assert.ok(f.exceedsLease);
  assert.ok(Math.abs(f.total-(f.finishAt-start)/3600000*gpu.hour)<.00011);
  assert.equal(j.deadline,deadline);
  const last=j.progressAt;
  now+=122000;assert.equal(view().forecast,null);
  now+=480000;jobs.heartbeat(j,{resources:{cpuCores:2}});
  assert.equal(j.progressAt,last);assert.equal(view().forecast,null);
  assert.equal(view().alert.kind,'progress');
  jobs.event(j,'rife','',{value:50,max:900});
  now+=2000;jobs.event(j,'rife','',{value:800,max:900});
  assert.equal(view().forecast.basis,'plan');
  jobs.event(j,'transfer','');
  now+=3000;jobs.save(j,{progress:{unit:'bytes',at:now,value:100,max:200}});
  assert.equal(view().forecast.basis,'transfer');assert.equal(view().forecast.finishAt,now+3000);
  jobs.save(j,{verified:{fps:60}});assert.equal(view().forecast,null);
});

test('15s motion respects a custom deadline and recommends the quickest delivery inside it',async t=>{
  const {spec:src,graph}=relayPlan({frames:360,photoWidth:768,photoHeight:1366,sourceWidth:478,sourceHeight:854,hasAudio:true});
  const limits={maxHour:null,maxMinutes:25,maxBudget:.30};
  const gpu=(id,bw,rate)=>offerInfo({...listing,id,machine_id:id,gpu_name:'RTX 5090',gpu_ram:32000,
    gpu_mem_bw:bw,inet_down:4000,disk_bw:5000,dph_total:rate},src,25);
  const slow=gpu(1,607,.4452),expensive=gpu(2,1100,.75),exact=gpu(3,1084,.5);
  const fast=gpu(4,1600,.75),quicker=gpu(5,1800,.95);
  let inventory=[slow,expensive],leases=0;
  const provider={search:async()=>inventory,rent:async()=>++leases};
  const run=(hour=null)=>findGpuOptions(provider,src,hour,25,null,[],undefined,.30);
  const miss=await run();
  assert.equal(miss.offer,undefined);
  assert.deepEqual(miss.alternatives,[]);
  assert.equal(miss.availability.shortestSeconds,39*60+5);
  assert.equal(miss.availability.shortestTotal,estimateOffer(slow,src).estimate.safety.totalCost);
  assert.equal(miss.availability.lowestSeconds,1484);
  assert.equal(miss.availability.lowestTotal,estimateOffer(expensive,src).estimate.safety.totalCost);
  inventory.push(exact);
  const edge=await run();
  assert.equal(edge.offer,undefined);
  assert.equal(edge.availability.shortestSeconds,1500);
  assert.equal(edge.availability.lowestTotal,miss.availability.lowestTotal);
  inventory.push(fast,quicker);
  const opts=await run();
  assert.equal(opts.offer.id,quicker.id);
  assert.equal(opts.offer.recommendation,'speed');
  assert.deepEqual(opts.choices.map(o=>o.id),[5,4]);
  assert.ok(opts.choices.every(o=>o.estimatedSeconds<1500 && o.estimatedCost<=.30));
  assert.equal((await run(.40)).offer,undefined);
  assert.deepEqual((await run(.75)).choices.map(o=>o.id),[4]);
  assert.equal(rentalWindowMs(fast,25,.30),24*60000);
  const fits=(time,cost,rate=.72)=>fitsBudget({estimatedSeconds:time,estimatedCost:cost,hour:rate},25,.30);
  assert.equal(fits(1499,.30),true);
  assert.equal(fits(1500,.30),false);
  assert.equal(fits(1440,.30,.75),true);
  assert.equal(fits(1441,.3001,.75),false);
  // Re-check just before rental, even when the original offer had qualified.
  const jobs=createVastJobs({dir:root(t),provider,origin:'https://example.org'});
  const j=jobs.createQuote({...quote(),...limits,...opts,spec:src,graph});
  inventory=[gpu(5,1084,.50)];
  await jobs.generate(j);
  assert.equal(leases,0);assert.equal(j.started,undefined);
  assert.equal(j.state,'expired');
});

test('motion quotes reserve time for delivery and release without consuming the next search budget',async t=>{
  const {spec:src,graph}=relayPlan({frames:360,photoWidth:768,photoHeight:1366,sourceWidth:478,sourceHeight:854,hasAudio:true});
  const gpu=(id,bw,rate)=>offerInfo({...listing,id,machine_id:id,gpu_name:'RTX 5090',gpu_ram:32000,
    gpu_mem_bw:bw,inet_down:4000,disk_bw:5000,dph_total:rate},src,25);
  const tight=gpu(1,1100,.70),safe=gpu(2,1600,.75),faster=gpu(3,2200,1.00);
  let inventory=[tight],orders=0;
  const provider={search:async()=>inventory,rent:async()=>++orders,destroy:async()=>{}};
  const find=()=>findGpuOptions(provider,src,null,25,null,[],undefined,.30);
  const close=await find();
  assert.equal(close.offer.id,1);
  assert.ok(close.offer.estimatedSeconds<1500 && close.offer.estimate.safety.totalCost<=.30);
  assert.ok(close.offer.estimate.safety.guardedSeconds>=1500);
  assert.ok(close.offer.estimate.safety.guardedCost>.30);
  inventory=[safe,tight,faster];
  const ok=await find();
  assert.deepEqual(ok.choices.map(o=>o.id),[3,2,1]);
  assert.equal(ok.offer.recommendation,'speed');
  const guard=ok.offer.estimate.safety;
  assert.equal(guard.reserveSeconds,Math.ceil(ok.offer.estimatedSeconds*.05));
  assert.equal(guard.releaseSeconds,5);
  assert.equal(rentalWindowMs(ok.offer,25,.30),1075000);
  assert.equal(ok.offer.hour,1);
  const dir=root(t),now=1e12;
  const opts={dir,provider,origin:'https://example.org',clock:()=>now};
  const jobs=createVastJobs(opts);
  const input={...quote(),...ok,spec:src,graph,maxHour:null,maxMinutes:25,maxBudget:.30};
  const old=jobs.createQuote({...input,mediaExpires:now+4000});
  await assert.rejects(jobs.generate(old),/kedaluwarsa/);
  assert.equal(orders,0);
  const changed=jobs.createQuote(input);
  inventory=[gpu(3,1800,1)];
  await jobs.generate(changed);
  assert.equal(orders,0);assert.equal(changed.state,'quoted');
  assert.match(changed.notice,/cadangan berkurang/);
  assert.equal(changed.quoteVersion,2);
  inventory=[gpu(3,1700,1)];
  await jobs.generate(changed,2);
  assert.equal(orders,0);assert.equal(changed.state,'expired');
  inventory=[safe,tight,faster];
  const j=jobs.createQuote(input);
  await Promise.all([jobs.generate(j),jobs.generate(j)]);
  assert.equal(orders,1);
  jobs.event(j,'failed','Simulated transport failure');
  await jobs.tick();await jobs.tick();
  assert.equal(j.state,'failed');
  assert.equal(orders,1);
  jobs.save(j,{charges:.08,chargesAt:now+60000});
  const fresh=await find();
  assert.equal(fresh.offer.id,3);
  assert.ok(fresh.offer.estimatedCost>.22 && fresh.offer.estimate.safety.guardedCost<=.30);
  assert.equal(orders,1);
});

test('15s motion compares all valid hosts including previous offers and preserves both extremes',async()=>{
  const {spec:src}=relayPlan({frames:360,photoWidth:768,photoHeight:1366,sourceWidth:478,sourceHeight:854,hasAudio:true});
  const gpu=(id,bw,hour,down=4000)=>offerInfo({...listing,id,machine_id:id,gpu_name:'RTX 5090',gpu_ram:32000,
    gpu_mem_bw:bw,inet_down:down,disk_bw:5000,dph_total:hour},src,30);
  const find=(rows,seen=[],cap=null,minutes=30)=>findGpuOptions({search:async()=>rows},src,cap,minutes,null,seen,undefined,.30);
  // Reproduce the public 24m07 quote. 73s of forecast variability used to hide it at 25 min.
  const seen=gpu(501,1140,.6566);
  const other=gpu(502,1100,.70);
  const slower=gpu(503,980,.60);
  const sameTime=gpu(504,1140,.69);
  const slowStart=gpu(505,2000,.40,675);
  const fastLowRate=gpu(506,1600,.59);
  const exact=await find([seen],[],null,25);
  assert.equal(exact.offer.estimatedSeconds,1447);
  assert.equal(exact.offer.estimatedCost,.264);
  assert.equal(exact.offer.estimate.safety.totalCost,.2649);
  assert.equal(exact.offer.estimate.safety.guardedSeconds,1520);
  assert.equal(exact.offer.estimate.safety.guardedCost,.2782);
  const matched=await find([sameTime,other,slower,seen],['501:1']);
  assert.equal(matched.offer.id,501);
  assert.deepEqual(matched.offer.comparison,{checked:4,eligible:4});
  assert.deepEqual(matched.choices.map(o=>o.id),[501,504,502,503]);
  assert.equal((await find([slower,other,seen],[],.60)).offer.id,503);
  assert.equal((await find([slowStart,seen])).offer.id,501);
  // Compare more than one page of candidates, no ranking by first occurrence or hourly price.
  const many=Array.from({length:120},(_,i)=>gpu(i+1,900+(i*67)%465,.59+(.06*(i%5))));
  for(const pool of [[...many,fastLowRate],[fastLowRate,...many.reverse()]]){
    const result=await find(pool,['506:1']);
    assert.equal(result.offer.id,506);
    assert.ok(result.choices.length<=5);
    assert.ok(result.choices.every(o=>o.estimatedSeconds>=result.offer.estimatedSeconds));
  }
  const cheap=gpu(900,936,.32);
  const mixed=await find([...many,cheap,fastLowRate]);
  assert.equal(mixed.offer.id,506);
  assert.ok(mixed.choices.some(o=>o.id===900));
  assert.equal((await find([gpu(99,980,.70)])).offer,undefined);
  assert.equal((await find([gpu(98,850,.60)])).offer,undefined); // too little time to release
  assert.equal((await find([gpu(97,1050,.70)])).offer.id,97); // 25m35 plus release
  assert.equal((await find([gpu(96,820,.42)])).offer,undefined);
});

test('motion prioritizes the fastest delivery, keeps cheaper options and applies the submitted total exactly',async()=>{
  const {spec:src}=relayPlan({frames:360,photoWidth:768,photoHeight:1366,sourceWidth:478,sourceHeight:854,hasAudio:true});
  // Use real cold estimates, with rates set to include the 5-second release.
  const gpu=(id,bw,seconds,cost)=>{
    const row=offerInfo({...listing,id,machine_id:id,gpu_name:'RTX 5090',gpu_ram:32000,
      gpu_mem_bw:bw,inet_down:4000,disk_bw:5000,dph_total:cost*3600/(seconds+5)},src,30);
    const estimate=estimateOffer(row,src);
    assert.equal(estimate.estimatedSeconds,seconds);
    assert.equal(estimate.estimate.safety.totalCost,cost);
    return row;
  };
  const find=(rows,cap=.35)=>findGpuOptions({search:async()=>rows},src,null,30,null,['2:1'],undefined,cap);
  const fastest=gpu(1,1503,1200,.29);
  const value=gpu(2,1395,1260,.18);
  const lower=gpu(3,1300,1321,.14);
  const better=gpu(4,1505,1199,.13);
  for(const rows of [[fastest,value,lower],[lower,value,fastest],[value,lower,fastest]]){
    const result=await find(rows);
    assert.deepEqual(result.choices.map(o=>o.id),[1,2,3]);
    assert.equal(result.offer.recommendation,'speed');
    assert.equal(result.offer,result.choices[0]);
    assert.equal((await find([...rows,better])).offer.id,4);
  }
  assert.equal((await find([fastest,gpu(5,1395,1260,.28)])).offer.id,1);
  assert.equal((await find([fastest,gpu(5,1395,1260,.2609)])).offer.id,1);
  assert.equal((await find([fastest,gpu(6,1301,1320,.14)])).offer.id,1);
  assert.equal((await find([fastest,lower])).offer.id,1);
  assert.equal((await find([fastest,gpu(7,1503,1200,.28)])).offer.id,7);
  assert.equal((await find([fastest,gpu(7,1395,1260,.29)])).offer.id,1);
  const quick=gpu(11,1503,1200,.35);
  const many=[quick,gpu(8,1483,1210,.34),gpu(9,1465,1220,.33),gpu(10,1347,1290,.31),lower,gpu(12,1301,1320,.30)];
  assert.equal((await find(many,.30)).offer.id,12);
  assert.equal((await find(many,.2999)).offer.id,3);
  assert.equal((await find([gpu(11,1503,1200,.3501)])).offer,undefined);
  const ranked=await find(many);
  assert.equal(ranked.offer.id,11);
  assert.equal(ranked.choices.length,5);
  assert.deepEqual(ranked.choices.map(o=>o.id),[11,8,9,12,3]);
});

test('a cheaper faster offer on a short availability page can win and has a hardware deadline',async t=>{
  const {spec:src,graph}=relayPlan({frames:360,photoWidth:768,photoHeight:1366,sourceWidth:478,sourceHeight:854,hasAudio:true});
  const published={...listing,gpu_name:'RTX 5090',gpu_mem_bw:1100,dph_total:.70,inet_down:4000,disk_bw:5000};
  const fast={...published,id:124,machine_id:124,gpu_mem_bw:1600,dph_total:.52,duration:1540};
  let orders=0;
  const ordersFound=[];
  const api=createVastProvider(()=>'fixture',async(url,request)=>{
    assert.equal(request.method,'POST');
    const query=JSON.parse(request.body);
    ordersFound.push(query.order[0][0]);
    assert.equal(query.dph_total,undefined);
    return Response.json({offers:query.duration.lt?[fast]:[published]});
  });
  const result=await findGpuOptions(api,src,null,30,null,[],undefined,.30);
  assert.equal(result.offer.id,fast.id);
  assert.ok(ordersFound.includes('gpu_mem_bw') && ordersFound.includes('inet_down'));
  const jobs=createVastJobs({dir:root(t),provider:{...api,rent:async()=>++orders},origin:'https://example.org'});
  const job=jobs.createQuote({...quote(),...result,spec:src,graph,maxHour:null,maxBudget:.30,maxMinutes:30});
  await jobs.generate(job);
  assert.equal(orders,1);
  assert.ok(job.hostDeadline && !job.budgetDeadline);
  assert.equal(job.deadline,job.offer.availableUntil-5000);
  assert.ok(job.deadline>job.started+job.offer.estimatedSeconds*1000);
  assert.ok(job.deadline-job.started<=30*60000);
});

test('market snapshots recognize new hosts, price and speed changes but ignore ask rotation',async()=>{
  const {spec:src}=relayPlan({frames:360,photoWidth:768,photoHeight:1366,sourceWidth:478,sourceHeight:854,hasAudio:false});
  const a=offerInfo(listing,src),b={...a,machineId:222,id:222,hour:1,down:2500};
  const run=async rows=>(await findGpuOptions({search:async()=>rows},src,null,25,null,[],undefined,.01)).availability;
  const initial=await run([a,b]);
  assert.deepEqual(initial.market,(await run([b,{...a,id:101},a])).market);
  assert.notEqual(initial.market.hosts,(await run([a])).market.hosts);
  assert.notEqual(initial.market.prices,(await run([a,{...b,hour:1.01}])).market.prices);
  assert.notEqual(initial.market.speeds,(await run([{...a,down:900},b])).market.speeds);
  assert.ok(initial.comparisons.length<=3);
  assert.ok(initial.comparisons.every(x=>!x.id && !x.machineId && x.total>.01));
});

test('a budget-limited fast host can cover its effective lease even when unavailable for the full time limit',async()=>{
  const {spec:src}=relayPlan({frames:360,photoWidth:768,photoHeight:1366,sourceWidth:478,sourceHeight:854,hasAudio:true});
  const fast={...listing,gpu_name:'RTX 5090',gpu_mem_bw:2200,dph_total:1,inet_down:4000,disk_bw:5000};
  for(const bad of [{rented:true},{rentable:false},{verified:false},{reliability2:.95},{inet_down:0},{cpu_cores_effective:0}])
    assert.equal(offerInfo({...fast,...bad},src),null);
  const provider=createVastProvider(()=>'test',async(_,request)=>{
    const query=JSON.parse(request.body);
    const candidates=[{...fast,duration:1200},{...fast,id:33,machine_id:33,duration:980},{...fast,id:34,machine_id:34},
      {...fast,id:35,machine_id:35,duration:955}];
    return Response.json({offers:query.duration.lt===1500?candidates:[]});
  });
  const picked=await findGpuOptions(provider,src,null,25,null,[],undefined,.30);
  assert.deepEqual(picked.choices.map(o=>o.id),[42,33]);
  assert.ok(rentalWindowMs(picked.choices[1],25,.3)<=975000);
  assert.equal((await provider.search(src,Infinity,picked.offer,25,.30)).length,1);
  assert.equal((await findGpuOptions(provider,src,.75,25,null,[],undefined,.30)).offer,undefined);
});

test('motion reuses verified Relay phases without copying RGB render, cache, failures or safety margins',t=>{
  const {spec:src}=relayPlan({frames:360,photoWidth:768,photoHeight:1366,sourceWidth:478,sourceHeight:854,hasAudio:true});
  const {motionBytes,...grid}=src;
  const relay={...grid,revision:photoRelayRevision,samBytes:1745546848};
  const gpu=offerInfo({...listing,gpu_name:'RTX 4090',inet_down:919.6,inet_up:480,disk_bw:5083},src);
  const options={dir:root(t),provider:{},clock:()=>1e12};
  const jobs=createVastJobs(options);
  const j=jobs.createQuote({...quote(),spec:relay,offer:estimateOffer(gpu,relay)});
  const started=1e12, elapsed=1796000;
  jobs.save(j,{started,state:'done',verified:{fps:60},releasedAt:started+elapsed+80000,
    finishedAt:new Date(started+elapsed).toISOString(),
    preparation:{bytes:46400000000,total:8,cached:0,done:8,installMs:180000,modelMs:430000,secret:'ignored'},
    phaseMs:{boot:60000,setup:466000,render:1226000,rife:38000,transfer:4000}});
  const rows=createVastJobs(options).performanceHistory();
  const [r]=rows;
  assert.deepEqual(r.preparation,{complete:true,cold:true,bytes:46400000000,installMs:180000,modelMs:430000});
  assert.equal(r.offer.up,480);
  const cold=estimateOffer(gpu,src);
  const local=estimateOffer(gpu,src,rows);
  assert.equal(local.estimate.sharedSetupSamples,1);
  assert.equal(local.estimate.sharedSetupLocal,true);
  assert.equal(local.estimate.sharedRifeSamples,1);
  assert.equal(local.estimate.sharedDeliverySamples,1);
  assert.equal(local.estimate.samples,0);
  assert.equal(local.estimate.h3,cold.estimate.h3);
  assert.ok(local.estimate.poseMinutes>0);
  assert.equal(local.estimate.rife,38/60);
  assert.equal(local.deliveryMinutes,4/60);
  assert.equal(local.estimate.safety.samples,0);
  assert.equal(local.estimate.safety.releaseSeconds,5);
  assert.equal(local.estimate.performance.successes,0);
  // Model timers overlap installation. Only add the changed model bytes.
  const expected=528+430*(motionBytes-relay.samBytes)/46400000000;
  assert.ok(Math.abs(local.setupMinutes*60-expected)<.01);
  assert.ok(local.setupMinutes<cold.setupMinutes);
  const other={...gpu,machineId:123};
  const peer=estimateOffer(other,src,rows);
  assert.equal(peer.estimate.sharedSetupLocal,false);
  assert.ok(peer.setupMinutes>local.setupMinutes && peer.setupMinutes<cold.setupMinutes);
  assert.ok(estimateOffer({...gpu,diskBW:20},src,rows).setupMinutes>40);
  assert.ok(estimateOffer({...gpu,down:200},src,rows).setupMinutes>30);
  assert.equal(estimateOffer({...other,name:'RTX 5090'},src,rows).estimate.sharedRifeSamples,undefined);
  assert.equal(estimateOffer({...other,up:10},src,rows).estimate.sharedDeliverySamples,undefined);
  assert.equal(estimateOffer({...other,down:100},src,rows).estimate.sharedSetupSamples,undefined);
  for(const change of [{cold:false},{complete:false},{bytes:100}]){
    const hit=estimateOffer(gpu,src,[{...r,preparation:{...r.preparation,...change}}]);
    assert.equal(hit.setupMinutes,cold.setupMinutes);
    assert.equal(hit.estimate.sharedRifeSamples,1);
  }
  for(const change of [{state:'failed'},{verified:false},{elapsed:null},{spec:{...relay,revision:'unknown'}}])
    assert.deepEqual(estimateOffer(gpu,src,[{...r,...change}]),cold);
});

test('legacy E v3 telemetry backfills a serial RIFE projection only for identifiable 60 fps jobs',t=>{
  const {spec:src}=relayPlan({frames:360,photoWidth:768,photoHeight:1366,sourceWidth:478,sourceHeight:854,hasAudio:true});
  const gpu=offerInfo({...listing,gpu_name:'RTX 5090',inet_down:1600,disk_bw:500},src);
  const old={frames:360,width:1080,height:1920,duration:15,fps:60,outputFrames:900,cues:0};
  const options={dir:root(t),provider:{},clock:()=>1e12};
  const jobs=createVastJobs(options);
  for(const [i,spec] of [old,{...old,fps:24},{...old,cues:undefined}].entries()){
    const started=1e12+i*3600000,elapsed=1315000;
    const j=jobs.createQuote({...quote(),spec,offer:estimateOffer(gpu,spec)});
    jobs.save(j,{started,state:'done',verified:{fps:60},releasedAt:started+elapsed+9000,
      finishedAt:new Date(started+elapsed).toISOString(),
      phaseMs:{boot:60000,setup:350000,render:830000,rife:60000,encode:10000,transfer:5000}});
  }
  const history=createVastJobs(options).performanceHistory();
  assert.equal(history.filter(j=>j.spec.legacyRife60).length,1);
  const plan=estimateOffer(gpu,src,history);
  assert.equal(plan.estimate.sharedRifeSamples,1);
  assert.ok(Math.abs(plan.estimate.rife-70/60*plan.estimate.rifePixels/(1080*1920))<1e-9);
  assert.equal(plan.estimate.h3,estimateOffer(gpu,src).estimate.h3);
  const dual={...gpu,gpuCount:2};
  const parallel=history.map(j=>({...j,offer:dual}));
  assert.equal(estimateOffer(dual,src,parallel).estimate.sharedRifeSamples,undefined);
  assert.equal(estimateOffer(gpu,src,parallel).estimate.sharedRifeSamples,undefined);
  const huge={...src,nativeWidth:2160,nativeHeight:3840,width:2160,height:3840};
  assert.equal(estimateOffer(gpu,huge,history).estimate.sharedRifeSamples,undefined);
});

test('motion reserves use complete same-workflow history and cannot borrow old network speeds',t=>{
  const {spec:src,graph}=relayPlan({frames:360,photoWidth:768,photoHeight:1366,sourceWidth:478,sourceHeight:854,hasAudio:true});
  const gpu=offerInfo({...listing,gpu_mem_bw:1600,dph_total:.65,inet_down:4000,disk_bw:5000},src);
  const dir=root(t),options={dir,provider:{},clock:()=>1e12};
  const jobs=createVastJobs(options);
  const plan=estimateOffer(gpu,src);
  for(let i=0;i<4;i++){
    const started=1e12+i*3600000;
    const elapsed=(i===2?1020:900)*1000;
    const spec=i===3?{...src,revision:'other-revision'}:src;
    const j=jobs.createQuote({...quote(),offer:plan,spec,graph});
    jobs.save(j,{started,state:'done',verified:{bytes:1},releasedAt:started+elapsed+(i===3?90000:9000),
      finishedAt:new Date(started+elapsed).toISOString(),phaseMs:{boot:60000,setup:180000,
        render:elapsed-305000,rife:60000,transfer:5000}});
  }
  const history=createVastJobs(options).performanceHistory();
  const current=estimateOffer(gpu,src,history), guard=current.estimate.safety;
  assert.equal(current.estimatedSeconds,900);
  assert.equal(guard.samples,3);assert.equal(guard.reserveSeconds,120);assert.equal(guard.releaseSeconds,9);
  assert.equal(guard.guardedSeconds,1020);
  assert.equal(estimateOffer({...gpu,machineId:99},src,history).estimate.safety.samples,0);
  assert.equal(estimateOffer({...gpu,gpuCount:2},src,history).estimate.setupSamples,0);
  assert.ok(estimateOffer({...gpu,down:200},src,history).estimatedSeconds>current.estimatedSeconds);
  assert.ok(estimateOffer({...gpu,diskBW:20},src,history).estimatedSeconds>current.estimatedSeconds);
  assert.equal(estimateOffer(gpu,{...src,revision:'unseen'},history).estimate.samples,0);
});

test('duration budgets consider fast expensive hourly offers without lifting explicit caps',async()=>{
  const {rows}=comparison15s();
  const source={...video(168),height:1920,photoEncoderBytes};
  const requests=[];
  const provider={search:async(_,ceiling)=>{requests.push(ceiling);return rows.filter(x=>x.hour<=ceiling);}};
  const run=(rate=null,budget=.30,mins=45)=>findGpuOptions(provider,source,rate,mins,null,[],undefined,budget);
  const result=await run();
  assert.equal(requests[0],Infinity);
  assert.equal(result.offer.name,'RTX 5090');
  assert.equal(result.offer.estimatedSeconds,1016);
  assert.equal(result.offer.estimatedCost,.2096);
  assert.deepEqual(result.choices.map(x=>x.id),[2,3]);
  assert.equal((await run(.4)).offer,undefined);
  assert.equal((await run(.4,.30,60)).offer.name,'RTX 5080');
  rows[1].hour=.80;
  assert.equal((await run()).offer.id,2);
  assert.equal((await run(.75)).offer.id,3);
  const none=await run(null,.20);
  assert.equal(none.offer,undefined);assert.equal(none.availability.lowestTotal,.2258);
  assert.equal((await run(null,.30,16)).offer,undefined);
  const api=createVastProvider(()=>'fixture',async(_,init)=>{
    const body=JSON.parse(init.body);
    assert.equal(body.dph_total,undefined);
    assert.deepEqual(body.inet_down_cost,{eq:0});assert.deepEqual(body.inet_up_cost,{eq:0});
    return Response.json({offers:[{...listing,dph_total:.80},{...listing,id:33,dph_total:.10,inet_up_cost:.01}]});
  });
  const open=await findGpuOptions(api,spec,null,60,null,[],undefined,.70);
  assert.deepEqual(open.choices.map(o=>o.hour),[.80]);
});

test('a changed ETA, price or replacement cannot bypass the total or time limit',async t=>{
  const {rows}=comparison15s(),src={...video(168),height:1920,photoEncoderBytes};
  let inventory=rows,leases=0;
  const provider={search:async()=>inventory,rent:async()=>++leases};
  const jobs=createVastJobs({dir:root(t),provider,origin:'https://example.org'});
  const limits={maxHour:null,maxBudget:.30,maxMinutes:45,spec:src};
  const options=await findGpuOptions(provider,src,null,45,null,[],undefined,.30);
  for(const changed of [{...rows[1],down:550},{...rows[1],hour:.81},{...rows[1],ingress:.01}]){
    inventory=[changed,rows[2]];
    const j=jobs.createQuote({...quote(),...limits,...options});
    await jobs.generate(j);
    assert.equal(leases,0);
    assert.equal(j.quoteVersion,2);assert.equal(j.maxBudget,.30);
    assert.ok(j.choices.every(o=>o.estimatedCost<=.30&&o.minutes<=45&&o.ingress===0));
    await jobs.generate(j,1);
    assert.equal(leases,0);
  }
  inventory=[rows[0]];
  const j=jobs.createQuote({...quote(),...limits,...options});
  await jobs.generate(j);
  assert.equal(j.state,'expired');assert.equal(j.started,undefined);assert.equal(leases,0);
  assert.deepEqual(j.alternatives,[]);
});

test('budget and time deadlines survive restart, with only an explicit extension increasing the budget',async t=>{
  const {rows}=comparison15s(),src={...video(168),height:1920,photoEncoderBytes};
  let now=1e12,leases=0,destroyed=[];
  const provider={search:async()=>rows,rent:async()=>++leases,destroy:async id=>destroyed.push(id),listLabel:async()=>[]};
  const config={dir:root(t),provider,origin:'https://example.org',clock:()=>now};
  let jobs=createVastJobs(config);
  for(const [budget,extend] of [[.30,false],[.30,true],[1,false]]){
    const q=await findGpuOptions(provider,src,null,45,null,[],undefined,budget);
    let j=jobs.createQuote({...quote(),...q,spec:src,maxHour:null,maxBudget:budget,maxMinutes:45});
    const window=Math.min(45*60000,Math.floor(budget*3600000/q.offer.hour));
    assert.equal(jobs.publicJob(j).rentalWindowMs,window);
    await jobs.generate(j);jobs.event(j,'render','');
    assert.equal(j.deadline,j.started+window);assert.equal(j.budgetDeadline,budget===.30);
    assert.equal(jobs.publicJob(j).maxHour,null);
    now=j.deadline-60000;
    jobs=createVastJobs(config);j=jobs.get(j.id);
    assert.equal(j.deadline,j.started+window);
    const d=jobs.decisionOffer(j);
    if(extend){
      assert.ok(d.projectedTotal>budget);
      jobs.decide(j,'extend',d.deadline);
      jobs.decide(j,'extend',d.deadline);
      assert.equal(j.deadline,d.deadline+600000);assert.equal(j.maxBudget,d.projectedTotal);
    }
    now=j.deadline-1;assert.equal(destroyed.length,leases-1);
    now++;await jobs.tick();await jobs.tick();
    assert.equal(j.state,'failed');assert.equal(destroyed.length,leases);
    assert.match(j.error,budget===.30&&!extend?/anggaran/:/Batas waktu sewa/);
  }
  assert.deepEqual(destroyed,[1,2,3]);
});

test('a transient release failure retries only the existing GPU without waiting for the next poll',async t=>{
  const destroyed=[];
  const jobs=createVastJobs({dir:root(t),watch:true,origin:'https://example.org',
    provider:{destroy:async id=>{destroyed.push(id);if(destroyed.length===1)throw Error('timeout');},
      rent:async()=>assert.fail('must not rent on release')}});
  const j=jobs.createQuote(quote());
  jobs.save(j,{state:'releasing',instance:77,started:Date.now()-1000,deadline:Date.now()+60000,verified:{bytes:123}});
  await assert.rejects(jobs.reconcile(j),/timeout/);
  for(let i=0;i<60 && !j.releasedAt;i++)await new Promise(resolve=>setTimeout(resolve,50));
  assert.equal(j.state,'done');assert.ok(j.releasedAt);
  await jobs.reconcile(j);
  assert.deepEqual(destroyed,[77,77]);
});

test('the release timer fires at the approved deadline without a browser or monitor poll',async t=>{
  const destroyed=[],dir=root(t);
  const base={dir,provider:{destroy:async id=>destroyed.push(id)},origin:'https://example.org'};
  const saved=createVastJobs(base);
  const j=saved.createQuote({...quote(),maxBudget:.3});
  saved.save(j,{instance:42,state:'render',started:Date.now()-1000,deadline:Date.now()+40,budgetDeadline:true});
  const resumed=createVastJobs({...base,watch:true});
  for(let i=0;i<100 && !destroyed.length;i++)await new Promise(resolve=>setTimeout(resolve,10));
  assert.deepEqual(destroyed,[42]);assert.equal(resumed.get(j.id).state,'failed');
});

test('photo motion isolates appearance from the driver and preserves the legacy graph, timeline and RIFE',()=>{
  const raw=fs.readFileSync(new URL('../vast/relay/H3-Character-Swap-Relay-V2.api.json',import.meta.url));
  assert.equal(hash(raw),'d128d297ecb2696d9560a6eaffec261f29eb502b31c08288dc34d517f65bc476');
  const fixture=JSON.parse(raw);
  const {graph,spec}=relayPlan({photoWidth:1080,photoHeight:1920,sourceWidth:720,sourceHeight:1280,frames:206,hasAudio:true});
  assert.deepEqual([spec.nativeWidth,spec.nativeHeight,spec.width,spec.height],[1088,1920,1080,1920]);
  assert.equal(spec.outputFrames,515);
  assert.equal(spec.h3Padding,7);
  const delivered=relayDelivery(graph,spec);
  assert.equal(spec.motionBytes,6571835378);
  const inputs=key=>graph[key].inputs;
  const driverConsumers=Object.entries(graph).filter(([,n])=>Object.values(n.inputs)
    .some(v=>Array.isArray(v)&&v[0]==='prepare'&&v[1]===0)).map(([k])=>k);
  assert.deepEqual(driverConsumers.sort(),['driver_box','driver_pose','motion']);
  for(const key of ['sam','first_frame','mask','encode_source','edit_mask','track','mask_preview'])
    assert.equal(graph[key],undefined);
  assert.equal(Object.keys(inputs('reference_conditioning')).some(k=>k.startsWith('ref_video')),false);
  assert.deepEqual(inputs('reference_conditioning')['ref_images.ref_image_0'],['prepare',2]);
  assert.deepEqual(inputs('reference_conditioning').prompt,['motion_prompt',0]);
  assert.deepEqual(inputs('motion_prompt').camera,['motion',1]);
  assert.deepEqual(inputs('motion').photo,['portrait_pose',0]);
  assert.deepEqual(inputs('motion').poses,['driver_pose',0]);
  assert.deepEqual(inputs('window').source,['motion',0]);
  assert.deepEqual(inputs('window').anchor,['prepare',2]);
  assert.equal(inputs('window').mask,undefined);
  assert.equal(inputs('history').first_frame_guide,false);
  assert.deepEqual(inputs('history').frames,['window',3]);
  assert.deepEqual(inputs('sample').latent_image,['history',1]);
  assert.deepEqual(inputs('guider').model,['sampling_memory',0]);
  assert.deepEqual(inputs('sampling_memory').model,['pose_control',0]);
  assert.deepEqual(inputs('pose_control').control_video,['window',0]);
  assert.equal(inputs('pose_control').source_video,undefined);
  assert.deepEqual(inputs('pose_control').model,['adapter',0]);
  const contaminated=structuredClone(graph);
  contaminated.reference_conditioning.inputs['ref_videos.ref_video_0']=['prepare',0];
  assert.throws(()=>relayDelivery(contaminated,spec),/Graf H3 Relay/);
  const {'490':encode,vast_finished:output,...base}=delivered;
  assert.deepEqual(encode.inputs.segments,['vast_finished',0]);
  assert.equal(encode.inputs.audio,true);
  assert.deepEqual(output.inputs.images,['finish',0]);
  fixture.reference.inputs.image='photo.png';
  fixture.source.inputs.file='guide.mp4';
  const legacy=relayDelivery(fixture,{...spec,revision:fixedRelayRevision,photoGrid:false});
  assert.deepEqual(legacy.prepare,fixture.prepare);
  assert.equal(base.prepare.class_type,'VantaPhotoRelaySource');
  assert.deepEqual(base.prepare.inputs,{video:['source',0],photo:['reference',0],width:1080,height:1920,frames:206,audio:true,motion_analysis:true});
  assert.equal(base.append.class_type,'VantaAppendRelay');
  assert.deepEqual(base.append.inputs,fixture.append.inputs);
  const {motionBytes,...previous}=spec;
  const oldSpec={...previous,revision:photoRelayRevision,samBytes:1745546848};
  fixture.prepare=structuredClone(base.prepare);
  delete fixture.prepare.inputs.motion_analysis;
  fixture.append.class_type='VantaAppendRelay';
  fixture.reference_conditioning.inputs['ref_images.ref_image_0']=['prepare',2];
  fixture.sampling_memory.inputs.activation_memory_gib=photoRequirements(oldSpec).activationGiB;
  const prev=relayDelivery(fixture,oldSpec);
  assert.deepEqual(encode,prev[490]);
  for(const k of ['adapter','turbo','shift','plan','sampler','append','end','finish','decode'])
    assert.deepEqual(base[k],fixture[k]);
  assert.throws(()=>relayDelivery(graph,{...spec,nativeWidth:1920}),/Ukuran/);
  assert.equal(prev.subject.inputs.text,'person');
  assert.equal(prev.select.inputs.selection,'largest');
  const changed=structuredClone(graph);changed.shift.inputs.shift_video=6;
  assert.throws(()=>relayDelivery(changed,spec),/Graf H3 Relay/);
  assert.equal(offerInfo({...listing,gpu_ram:16384},spec),null);
  assert.equal(offerInfo({...listing,gpu_ram:24564},spec),null);
  assert.ok(offerInfo({...listing,gpu_ram:32600},spec));
  const estimate=estimateOffer({...offer,gpuCount:2},spec);
  assert.equal(estimate.estimate.overlap,0);
  assert.equal(estimate.estimate.coldGB,57.6);
  assert.equal(estimate.estimate.renderPixels,1088*1920);
  assert.equal(estimate.estimate.rifePixels,1152*1920);
});

test('H3 Relay adaptive timeline retains every frame once for full clips and partial tails',()=>{
  for(let frames=6;frames<=3592;frames++){
    const windows=relayWindows(frames);
    let done=0;
    for(const w of windows){
      assert.equal(w.start,done-(done?1:0));
      assert.equal(w.history,done?18:0);
      assert.equal(w.size%17,5);
      assert.ok(w.size>=22&&w.size<=124);
      assert.equal(w.kept,w.end-done);
      assert.equal(w.size,w.kept+(done?1:0)+w.padding);
      done+=w.kept;
    }
    assert.equal(done,frames);
  }
  assert.throws(()=>relayWindows(3593));
  for(const [frames,lengths] of [[124,[124]],[125,[124,22]],[168,[124,56]],[206,[124,90]],[247,[124,124]],[360,[124,124,124]],[504,[124,124,124,124,22]]]){
    assert.deepEqual(relayWindows(frames).map(w=>w.size),lengths);
    const {spec,graph}=relayPlan({frames,photoWidth:720,photoHeight:1280,sourceWidth:720,sourceHeight:1280,hasAudio:false});
    assert.equal(estimateOffer(offer,spec).estimate.segments,lengths.length);
    assert.equal(relayDelivery(graph,spec)[490].inputs.audio,false);
  }
});

test('photo target handles all alignment remainders and keeps exact resolution independent of the motion video',()=>{
  for(let width=2048;width<2080;width++)for(let height=1024;height<1056;height++){
    const p=photoLayout(width,height);
    assert.equal(p.nativeWidth%32,0);assert.equal(p.nativeHeight%32,0);
    assert.equal(p.width,width);assert.equal(p.height,height);
    assert.ok([0,1].includes(p.nativeWidth-2*p.padLeft-width));
    assert.ok([0,1].includes(p.nativeHeight-2*p.padTop-height));
    assert.equal(p.pixelFormat,(width%2||height%2)?'yuv444p':'yuv420p');
  }
  for(const [width,height,w,h] of [[720,1280,736,1280],[1080,1920,1088,1920],[1440,2560,1440,2560],
      [2048,2048,2048,2048],[2160,3840,2176,3840],[3840,2160,3840,2176],[4096,2160,4096,2176]]){
    const {spec,graph}=relayPlan({photoWidth:width,photoHeight:height,frames:360,sourceWidth:640,sourceHeight:480,hasAudio:true});
    assert.deepEqual([spec.width,spec.height,spec.nativeWidth,spec.nativeHeight],[width,height,w,h]);
    assert.equal(graph.prepare.inputs.width,width);
    assert.equal(graph.prepare.inputs.height,height);
    assert.equal(spec.outputFrames,900);
    assert.deepEqual(relayDelivery(graph,spec)[490].inputs.segments,['vast_finished',0]);
    assert.equal(graph.reference_conditioning.inputs.ref_image_size,'match');
  }
  assert.throws(()=>photoLayout(8192,8192));assert.throws(()=>photoLayout(0,1080));
});

test('adaptive GPU search enforces per-card memory, host RAM, disk, price and time at search and refresh',async()=>{
  const make=(width,height,frames=360)=>relayPlan({photoWidth:width,photoHeight:height,frames,sourceWidth:720,sourceHeight:1280,hasAudio:false}).spec;
  const a=make(720,1280),b=make(1080,1920),c=make(1440,2560),d=make(2160,3840);
  const hw=[a,b,c,d].map(needs);
  for(let i=1;i<hw.length;i++){
    assert.ok(hw[i].vramMB>hw[i-1].vramMB);
    assert.ok(hw[i].ramGiB>hw[i-1].ramGiB);
  }
  assert.ok(needs(make(2160,3840,720)).diskGB>hw[3].diskGB);
  const ok=offerInfo(listing,d);
  assert.ok(ok);
  assert.ok(fitsPhotoHardware(ok,d));
  assert.equal(offerInfo({...listing,gpu_ram:49152,num_gpus:2},d),null);
  for(const bad of [{cpu_ram:8192},{cpu_ram:null},{disk_space:hw[3].diskGB-1},{gpu_ram:hw[3].vramMB-1}])
    assert.equal(offerInfo({...listing,...bad},d),null);
  assert.ok(estimateOffer(ok,d).estimatedSeconds>estimateOffer(ok,a).estimatedSeconds);
  const rows=[{...ok,id:11,ram:1},{...ok,id:12,disk:1},{...ok,id:13,vram:24,gpuCount:2},ok];
  const provider={search:async()=>rows};
  assert.equal((await findGpuOptions(provider,d,2,1440)).choices.length,1);
  assert.equal((await findGpuOptions(provider,d,2,1440,null,[],rows)).offer.id,ok.id);
  assert.equal((await findGpuOptions(provider,d,2,1)).offer,undefined);
  assert.equal((await findGpuOptions(provider,d,null,1440,null,[],rows,.01)).offer,undefined);
  const queries=[];
  const remote=createVastProvider(()=>'fixture',async(url,opt)=>{
    queries.push(JSON.parse(opt.body));
    return Response.json({offers:[listing]});
  });
  assert.equal((await remote.search(d,2)).length,1);
  assert.ok(queries.every(q=>q.gpu_ram.gte===hw[3].vramMB && q.cpu_ram.gte===hw[3].ramGiB*1024 &&
    q.disk_space.gte===hw[3].diskGB && q.allocated_storage===hw[3].diskGB));
});

test('Relay prices a slow model read without serializing it with downloads or double-counting a measured setup',async()=>{
  const {spec}=relayPlan({frames:360,photoWidth:768,photoHeight:1366,sourceWidth:478,sourceHeight:854,hasAudio:true});
  const slow=offerInfo({...listing,disk_bw:28.8,inet_down:1071.5,dph_total:.4317},spec);
  const fast=offerInfo({...listing,id:43,machine_id:65,disk_bw:5083,inet_down:919.6,dph_total:.4678},spec);
  const netOnly=estimateOffer({...slow,diskBW:null},spec),cold=estimateOffer(slow,spec);
  assert.equal(netOnly.setupMinutes.toFixed(1),'15.0');
  assert.equal(cold.setupMinutes.toFixed(1),'33.7');
  assert.equal(cold.setupMinutes,4+cold.estimate.diskReadMinutes);
  assert.equal(cold.renderMinutes,netOnly.renderMinutes);
  assert.ok(cold.estimatedCost>netOnly.estimatedCost);
  for (const value of [null,0,-2,NaN,Infinity]){
    assert.equal(offerInfo({...listing,disk_bw:value},spec).diskBW,null);
    assert.equal(estimateOffer({...slow,diskBW:value},spec).setupMinutes,netOnly.setupMinutes);
  }
  const rows=[slow,fast];
  const result=await findGpuOptions({search:async()=>rows},spec,.75,60,null,[],undefined,.42);
  assert.equal(result.offer.id,fast.id);
  assert.equal(result.offer.setupMinutes.toFixed(1),'16.8');
  assert.equal(result.offer.estimate.diskReadMinutes,undefined);
  const past={state:'done',verified:true,spec,offer:slow,phaseMs:{boot:60000,setup:240000,render:600000,rife:60000}};
  const {motionBytes,...oldSpec}=spec;
  const stale=estimateOffer(slow,spec,[{...past,spec:{...oldSpec,samBytes:1745546848}}]);
  assert.equal(stale.estimate.samples,0);
  assert.equal(stale.setupMinutes,cold.setupMinutes);
  const measured=estimateOffer(slow,spec,[past]);
  assert.equal(measured.setupMinutes,5);
  assert.equal(measured.estimate.diskReadMinutes,undefined);
});

test('a drop in read bandwidth cannot silently exceed the Relay budget at rental',async t=>{
  const {graph,spec}=relayPlan({frames:360,photoWidth:768,photoHeight:1366,sourceWidth:478,sourceHeight:854,hasAudio:true});
  const row=offerInfo({...listing,disk_bw:5083,inet_down:919.6,dph_total:.4678},spec);
  const offer=estimateOffer(row,spec);
  assert.ok(offer.estimatedCost<.30);
  const provider={search:async()=>[{...row,diskBW:28.8}],rent:async()=>assert.fail('No charge on over-budget recheck')};
  const jobs=createVastJobs({dir:root(t),provider,origin:'https://example.org',clock:()=>1e12});
  const quote=jobs.createQuote({offer,spec,graph,photo:{},video:{},maxMinutes:60,maxHour:.75,maxBudget:.30});
  const updated=await jobs.generate(quote);
  assert.equal(updated.started,undefined);
  assert.equal(updated.state,'expired');
  assert.match(updated.notice,/anggaran/);
});

test('Relay forecast keeps the completed window pace during a segment transition and respects a padded tail',async t=>{
  for(const frames of [360,270]){
    const {spec,graph}=relayPlan({frames,photoWidth:768,photoHeight:1366,sourceWidth:478,sourceHeight:854,hasAudio:true});
    const card=offerInfo({...listing,disk_bw:5083,inet_down:919.6,dph_total:.4678},spec);
    const offer=estimateOffer(card,spec);
    let now=1e12;
    const opts={dir:root(t),origin:'https://example.org',clock:()=>now,provider:{search:async()=>[card],rent:async()=>55}};
    let jobs=createVastJobs(opts);
    let j=await jobs.generate(jobs.createQuote({spec,graph,offer,photo:{},video:{},maxMinutes:60,maxHour:.75,maxBudget:.42}));
    const deadline=j.deadline;
    const view=()=>jobs.publicJob(j).forecast;
    const step=(segment,value)=>jobs.event(j,'render','',{segment,segments:3,...(value?{value,max:8}:{reset:true})});
    now+=526000;jobs.event(j,'render');now+=884000;step(3);
    const f=view();
    assert.equal(f.basis,'windows');
    const perFrame=884000/248;
    const expected=(spec.h3ModelFrames-248)*perFrame+(offer.estimate.rife+offer.deliveryMinutes)*60000;
    assert.ok(Math.abs(f.finishAt-now-expected)<1);
    now+=52000;step(3,1);
    jobs=createVastJobs(opts);j=jobs.get(j.id);
    assert.equal(view().finishAt,f.finishAt);
    assert.equal(view().total,f.total);
    now+=40000;step(3,2);
    assert.equal(view().basis,'steps');
    assert.equal(j.deadline,deadline);
  }
});

test('a changed RAM allocation fails closed between an adaptive quote and a rental',async t=>{
  const {graph,spec}=relayPlan({frames:360,photoWidth:2160,photoHeight:3840,sourceWidth:1280,sourceHeight:720,hasAudio:true});
  const o=estimateOffer(offerInfo(listing,spec),spec);
  let attempts=0;
  const provider={search:async()=>[{...o,ram:8}],rent:async()=>{attempts++;throw Error('should never rent')}};
  const jobs=createVastJobs({dir:root(t),provider,origin:'https://example.org',clock:()=>1e12});
  const quote=jobs.createQuote({offer:o,spec,graph,photo:{},video:{},maxMinutes:1440,maxHour:1,maxBudget:20});
  const updated=await jobs.generate(quote);
  assert.equal(attempts,0);
  assert.equal(updated.started,undefined);
  assert.equal(updated.state,'expired');
  assert.match(updated.notice,/Memori atau disk/);
});

test('changing photo resolution cannot borrow a fixed-size Relay measurement',()=>{
  const {spec}=relayPlan({frames:360,photoWidth:1440,photoHeight:2560,sourceWidth:1280,sourceHeight:720,hasAudio:false});
  const card=offerInfo(listing,spec);
  const old={state:'done',verified:true,offer:card,spec:{...spec,photoGrid:false},phaseMs:{render:60000,rife:60000}};
  assert.equal(estimateOffer(card,spec,[old]).estimate.samples,0);
  assert.equal(estimateOffer(card,spec,[{...old,spec}]).estimate.samples,1);
});

test('motion compares full GPU and disk quotes and blocks ambiguous rates on any page',async()=>{
  const {spec:src}=relayPlan({frames:360,photoWidth:768,photoHeight:1366,sourceWidth:478,sourceHeight:854,hasAudio:true});
  const card={...listing,gpu_name:'RTX 5090',gpu_ram:32000,gpu_mem_bw:1503,disk_bw:5000,inet_down:4000,
    num_gpus:2,verification:'verified',reliability:.99,inet_up_cost:'0.000',internet_down_cost_per_tb:0,
    internet_up_cost_per_tb:'0.0',search:{totalHour:.69,gpuCostPerHour:.65,diskHour:.04}};
  const full=offerInfo(card,src,30);
  assert.equal(full.storageHour,.04);
  assert.equal(full.hour,.69);
  assert.equal(full.transferEstimate,0);
  assert.equal(estimateOffer(full,src).estimate.safety.totalCost,.231);
  for(const change of [{internet_down_cost_per_tb:.001},{internet_up_cost_per_tb:1},{internet_up_cost_per_tb:null},
      {inet_down_cost:undefined},{inet_up_cost:false},{search:{totalHour:true}},{search:{totalHour:.61,diskHour:.05,gpuCostPerHour:.60}},
      {search:{totalHour:.6,diskHour:-.1}},{reliability:.9},{verification:'unverified'},{is_bid:true}])
    assert.equal(offerInfo({...card,...change},src,30),null);
  const seen=[];
  const api=createVastProvider(()=>'fixture',async(_,request)=>{
    assert.equal(request.method,'POST');
    const q=JSON.parse(request.body);
    seen.push(q);
    assert.equal(q.inet_down_cost.eq,0);assert.equal(q.inet_up_cost.eq,0);
    assert.equal(q.allocated_storage,full.disk);
    assert.equal(q.verified.eq,true);
    assert.equal(q.reliability.gte,.97);
    const bad={...card,id:222,machine_id:222,search:{totalHour:.3}};
    const changed={...card,id:333,machine_id:333,search:{totalHour:.4}};
    if(q.order[0][0]==='dlperf_per_dphtotal')
      return Response.json({offers:[card,{...bad,internet_up_cost_per_tb:1},{...changed,search:{totalHour:.35}}]});
    return Response.json({offers:[bad,changed]});
  });
  const result=await findGpuOptions(api,src,null,30,null,[],undefined,.30);
  assert.equal(result.offer.id,card.id);
  assert.equal(result.offer.estimate.safety.totalCost,.231);
  assert.deepEqual(result.choices.map(o=>o.id),[card.id]);
  assert.ok(seen.some(q=>q.external?.eq===true && q.order[0][0]==='dlperf_per_dphtotal'));
  assert.equal((await api.search(src,.68,null,30,.30)).length,0);
});

test('rechecking price and both transfer directions cannot silently spend more before renting',async t=>{
  const {spec:src,graph}=relayPlan({frames:360,photoWidth:768,photoHeight:1366,sourceWidth:478,sourceHeight:854,hasAudio:true});
  const row={...listing,gpu_name:'RTX 5090',gpu_ram:32000,gpu_mem_bw:1503,disk_bw:5000,inet_down:4000,
    search:{totalHour:.70,gpuCostPerHour:.66,diskHour:.04}};
  for(const change of [{inet_up_cost:.01},{inet_down_cost:null},{internet_down_cost_per_tb:.01},
      {internet_up_cost_per_tb:1},{search:{totalHour:.71,diskHour:.05,gpuCostPerHour:.66}},{gpu_mem_bw:1483}]){
    let rents=0,checked=false;
    const provider=createVastProvider(()=>'fixture',async(_,req)=>{
      if(req.method==='PUT'){rents++;return Response.json({new_contract:123});}
      const q=JSON.parse(req.body);
      if(q.machine_id)checked=true;
      // A later unfiltered page may still have the old, free listing.
      return Response.json({offers:[q.machine_id?{...row,...change}:row]});
    });
    const found=await findGpuOptions(provider,src,null,30,null,[],undefined,.30);
    const jobs=createVastJobs({dir:root(t),provider,origin:'https://example.org'});
    const j=jobs.createQuote({...quote(),...found,spec:src,graph,maxBudget:.30,maxMinutes:30,maxHour:null});
    await jobs.generate(j);
    assert.equal(checked,true);
    assert.equal(rents,0);
    assert.equal(j.started,undefined);
    assert.equal(j.quoteVersion,2);
    assert.ok(['quoted','expired'].includes(j.state));
    if(change.gpu_mem_bw)assert.match(j.notice,/total hingga GPU dilepas/);
  }
});

test('an explicit transfer charge closes the selected motion lease, even during boot',async t=>{
  const {spec:src,graph}=relayPlan({frames:360,photoWidth:768,photoHeight:1366,sourceWidth:478,sourceHeight:854,hasAudio:true});
  const row=offerInfo({...listing,inet_down:4000,disk_bw:5000,gpu_mem_bw:1503},src);
  let now=1e12,fee,starts=0;
  const closed=[];
  const provider={search:async()=>[row],rent:async()=>55,start:async()=>starts++,
    listLabel:async label=>[{label,id:55,actual_status:'loading',inet_down_cost:0,inet_up_cost:fee}],
    destroy:async id=>closed.push(id)};
  const opts=await findGpuOptions(provider,src,null,30,null,[],undefined,.30);
  const jobs=createVastJobs({dir:root(t),provider,clock:()=>now,origin:'https://example.org'});
  const j=jobs.createQuote({...quote(),...opts,spec:src,graph,maxBudget:.30,maxMinutes:30,maxHour:null});
  await jobs.generate(j);
  await jobs.tick();
  assert.deepEqual(closed,[]);
  fee=.00001;now+=21000;
  await jobs.tick();await jobs.tick();
  assert.deepEqual(closed,[55]);assert.equal(starts,0);
  assert.match(j.error,/transfer berbayar/);
});

// The older relayPlan fixtures above reproduce the saved pre-1080 revision.
// Use the public planner for every new job here.
import {relayPlan as nativePlan,priorMotionRevision} from '../vast/relay.js';
import {valueOrder,matchReport} from '../vast/motion-choice.js';
const nativeInputs=(seconds=15,photoWidth=768,photoHeight=1366)=>({frames:seconds*24,photoWidth,photoHeight,
  sourceWidth:478,sourceHeight:854,hasAudio:true});
const currentCard=(id,changes={})=>({...listing,id,machine_id:id,gpu_name:'RTX 4090',gpu_ram:24564,
  inet_down:2800,gpu_mem_bw:1008,disk_bw:5500,dph_total:.42,...changes});

test('1080 H3 plans separate the portrait, pose canvas and output, with identical RIFE settings',()=>{
  const sizes=[[768,1366,1080,1920],[1080,1920,1080,1920],[1152,2048,1080,1920],[2048,1152,1920,1080],
    [1440,2560,1080,1920],[1024,1024,1080,1080],[1500,2000,1080,1440],[1001,2197,1080,1920]];
  for(const [pw,ph,w,h] of sizes)for(const seconds of [.25,2,5,7,10,15,21,30,60]){
    const inputs=nativeInputs(seconds,pw,ph),{graph,spec:s}=nativePlan(inputs);
    const prior=relayPlan(inputs),current=relayDelivery(graph,s);
    assert.equal(prior.spec.revision,priorMotionRevision);
    assert.equal(s.revision,poseRevision);
    assert.notEqual(s.revision,prior.spec.revision);
    assert.deepEqual([s.width,s.height,s.photoWidth,s.photoHeight,s.outputFrames],[w,h,pw,ph,seconds*60]);
    assert.deepEqual(current['490'],relayDelivery(prior.graph,prior.spec)['490']);
    for(const key of ['adapter','turbo','sampler','history','decode','append','finish'])
      assert.deepEqual(current[key],prior.graph[key]);
    assert.deepEqual(graph.dimensions.inputs.image,['motion',0]);
    assert.deepEqual(graph.reference_conditioning.inputs['ref_images.ref_image_0'],['prepare',2]);
    assert.equal(graph.reference_conditioning.inputs['ref_videos.ref_video_0'],undefined);
    assert.equal(graph.window.inputs.anchor,undefined);
    assert.equal(graph.prepare.inputs.photo_width,pw);
    assert.equal(graph.motion.inputs.width,w);
    assert.equal(graph.motion.inputs.height,h);
    assert.equal(graph.sampling_memory.inputs.activation_memory_gib,17);
    assert.equal(s.h3ModelFrames-s.h3Padding-s.h3Segments+1,s.frames);
    assert.throws(()=>relayDelivery(graph,{...s,photoWidth:pw+3}));
    assert.throws(()=>relayDelivery(graph,{...s,revision:priorMotionRevision}));
    assert.throws(()=>relayDelivery(graph,{...s,h3Segments:6+s.h3Segments}));
  }
});

test('photo dimensions no longer simulate render VRAM and two GPUs cannot pool memory',()=>{
  const plans=[[768,1366],[1152,2048],[2160,3840]].map(([w,h])=>nativePlan(nativeInputs(15,w,h)).spec);
  for(const spec of plans){
    assert.deepEqual(needs(spec),needs(plans[0]));
    assert.equal(needs(spec).provisional,true);
    const ok=offerInfo(currentCard(1),spec,30);
    assert.ok(ok && fitsPhotoHardware(ok,spec));
    assert.equal(offerInfo(currentCard(2,{num_gpus:2,gpu_ram:16384}),spec,30),null);
    assert.equal(estimateOffer(ok,spec).estimate.memory.successes,0);
    assert.equal(estimateOffer(ok,spec).estimate.renderPixels,1088*1920);
    const dual=offerInfo(currentCard(3,{num_gpus:2}),spec,30);
    assert.equal(estimateOffer(dual,spec).estimate.overlap,0);
    assert.equal(estimateOffer(dual,spec).estimatedSeconds,estimateOffer(ok,spec).estimatedSeconds);
  }
  const longer=needs(nativePlan(nativeInputs(60)).spec);
  assert.equal(longer.vramMB,needs(plans[0]).vramMB);
  assert.ok(longer.diskGB>needs(plans[0]).diskGB);
});

test('both real preference examples and dominance are stable across offer permutations',()=>{
  const sample=(minutes,totalCost)=>({estimatedSeconds:minutes*60,estimate:{safety:{totalCost,releaseSeconds:5}}});
  const {compare,secondsPerCent}=valueOrder({duration:15});
  assert.equal(secondsPerCent,120);
  for(const [offers,expected] of [
    [[[28,.25],[24,.27],[21,.29],[20,.34]],24],
    [[[24,.27],[21,.28],[18,.29],[15,.32]],18]
  ]){
    const pool=offers.map(args=>sample(...args));
    for(let i=0;i<4;i++){
      pool.push(pool.shift());
      assert.equal(pool.slice().sort(compare)[0].estimatedSeconds,expected*60);
    }
    assert.equal([...pool,sample(14,.21)].sort(compare)[0].estimatedSeconds,14*60);
  }
  assert.ok(valueOrder({duration:30}).secondsPerCent>secondsPerCent);
  const targets=[sample(29,.31),sample(30,.29),sample(31,.36),sample(24,.3),
    {...sample(12,.15),availableUntil:1001+720000}];
  const report=matchReport(targets,30,.30,1000);
  assert.deepEqual(report.counts,{host:1,time:1,budget:1,both:1,within:1,memory:0});
  assert.ok(report.comparisons.every(x=>x.seconds!==720));
});

test('inventory rescues a fast free host beyond the first hundred and never rents while quoting',async()=>{
  const spec=nativePlan(nativeInputs()).spec,asked=[];
  const cards=Array.from({length:201},(_,i)=>currentCard(i+1,{inet_down:200+i*50,
    dph_total:.5,gpu_mem_bw:i===100?2300:550}));
  // Simulate a provider which ignores all secondary sort keys.
  const provider=createVastProvider(()=>'local',async(url,req)=>{
    assert.match(url,/bundles$/);
    const q=JSON.parse(req.body);
    asked.push(q);
    const valid=cards.filter(row=>['inet_down','dph_total','duration','num_gpus'].every(key=>{
      const n=key==='duration'?3600:row[key], f=q[key]||{};
      return n>=(f.gte??0) && n<(f.lt??Infinity) && n<=(f.lte??Infinity) && (!f.eq || f.eq===n);
    }));
    return Response.json({offers:valid.slice(0,100)});
  });
  const result=await findGpuOptions(provider,spec,null,30,null,[],undefined,.35);
  assert.equal(result.offer?.id,101);
  assert.equal(result.offer.comparison.scan.received,201);
  assert.equal(result.offer.comparison.scan.extra,201);
  assert.equal(result.offer.comparison.scan.previousClass,32);
  assert.ok(asked.some(q=>q.inet_down?.gte));
  assert.ok(asked.every(q=>q.inet_down_cost.eq===0 && q.inet_up_cost.eq===0 && !q.dph_total));
  assert.ok(asked.length<=13);
});

test('partial or conflicting inventory gives precise counts and no unsafe alternatives',async()=>{
  const spec=nativePlan(nativeInputs()).spec;
  const query=async pages=>{
    let i=0;
    const p=createVastProvider(()=>'local',async(url,req)=>{
      assert.match(url,/bundles$/);
      const offers=pages[i++]??[];
      return offers===429?Response.json({},{status:429}):Response.json({offers});
    });
    return findGpuOptions(p,spec,null,30,null,[],undefined,.35);
  };
  const rows=[currentCard(1,{gpu_ram:16384}), currentCard(2,{duration:30}), currentCard(3,{inet_down_cost:.1}),
    currentCard(4,{inet_up_cost:undefined}),currentCard(5,{internet_down_cost_per_tb:2}),
    currentCard(6,{dph_total:2,inet_down:9000,gpu_mem_bw:2200}),currentCard(7,{dph_total:.2})];
  const {offer:a,availability:r}=await query([rows,429]);
  assert.equal(a,undefined);
  assert.equal(r.incomplete,true);
  assert.deepEqual([r.scan.received,r.scan.free,r.scan.low,r.checked],[7,4,1,3]);
  assert.equal(r.counts.host,1);
  assert.equal(r.counts.budget,1);
  assert.equal(r.counts.time,1);
  assert.equal(r.comparisons.length,2);
  const miss=await query([[currentCard(8)],[currentCard(8,{inet_up_cost:1})]]);
  assert.equal(miss.availability.scan.free,0);
  assert.equal(miss.offer,undefined);
});

test('native 1080 uses measured memory for this configuration only and suppresses a known OOM on the same machine',async()=>{
  const {spec}=nativePlan(nativeInputs());
  const host=offerInfo(currentCard(1),spec);
  const sample={offer:host,spec,started:1000,state:'failed',failure:'vram'};
  const ok={...sample,started:2000,verified:true,state:'done',sampledMiB:{h3:[21800]}};
  assert.ok(estimateOffer(host,spec,[sample]).estimate.memory.failed);
  assert.equal(estimateOffer(host,spec,[ok,sample]).estimate.memory.observedMiB,21800);
  const options=history=>findGpuOptions({jobHistory:()=>history,search:async()=>[host]},spec,null,90,null,[],undefined,2);
  assert.equal((await options([sample])).offer,undefined);
  assert.equal((await options([ok,sample])).offer.id,1);
  assert.equal((await options([{...sample,offer:{...host,machineId:42}}])).offer.id,1);
  assert.equal((await options([{...sample,spec:{...spec,revision:priorMotionRevision}}])).offer.id,1);
});

test('real quote path keeps cheapest and fastest next to the balanced pick on the 1080 grid',async()=>{
  const {spec}=nativePlan(nativeInputs());
  const history=[],offers=[];
  for(const [index,minutes,cost] of [[1,28,.25],[2,24,.27],[3,21,.29],[4,20,.34]]){
    const gpu=offerInfo(currentCard(index,{gpu_name:'Class '+index,dph_total:cost*3600/(minutes*60+5)}),spec);
    offers.push(gpu);
    history.push({offer:gpu,spec,verified:true,state:'done',started:10,elapsed:minutes*60000,
      phaseMs:{boot:60000,setup:120000,render:(minutes-5)*60000,rife:60000,transfer:60000}});
  }
  let leases=0;
  const provider={search:async()=>offers,jobHistory:()=>history,rent:async()=>leases++};
  const found=await findGpuOptions(provider,spec,null,30,null,[],undefined,.35);
  assert.equal(found.offer.id,2);
  assert.equal(found.offer.recommendation,'balance');
  assert.equal(found.offer.comparison.savedSeconds,240);
  assert.equal(found.offer.comparison.extraCost,.02);
  assert.ok(found.choices.some(o=>o.id===4)&&found.choices.some(o=>o.id===1));
  assert.ok(found.choices.every(o=>o.estimate.safety.totalCost<=.35));
  const bounded=await findGpuOptions(provider,spec,null,24,null,[],undefined,.27);
  assert.equal(bounded.offer,undefined);
  assert.equal(leases,0);
});

test('a truncated market is reported, time-limited hosts need an explicit remaining duration',async()=>{
  const spec=nativePlan(nativeInputs()).spec;
  const rows=Array.from({length:100},(_,i)=>currentCard(i+1,{gpu_mem_bw:2050,inet_down:9000}));
  const provider=createVastProvider(()=>'local',async(url,req)=>{
    const query=JSON.parse(req.body);
    if(query.duration.lt)return Response.json({offers:[currentCard(500,{dph_total:.01,inet_down:12000,gpu_mem_bw:2500})]});
    return Response.json({offers:rows});
  });
  const found=await findGpuOptions(provider,spec,null,30,null,[],undefined,.35);
  assert.notEqual(found.offer.id,500);
  assert.ok(found.offer.comparison.scan.capped>0 && found.offer.comparison.scan.incomplete);
  assert.equal(found.offer.comparison.eligible,100);
});

import {singleProfile,singleRevision,singleQuote,singleDelivery} from '../vast/single-e.js';
import {motionQuote,motionDelivery} from '../vast/e-motion.js';
import {fl2vaQuote,fl2vaDelivery,fl2vaModels,fl2vaWindows} from '../vast/fl2va.js';
import {texturePlan,textureDelivery,textureModels,textureQuote} from '../vast/original-e.js';
import {texturePlan as legacyTexturePlan,textureDelivery as legacyTextureDelivery} from '../vast/texture-e.js';
const directInputs={photoWidth:862,photoHeight:1536,sourceWidth:720,sourceHeight:1280,frames:206,hasAudio:true};

test('legacy direct.1 pins the full direct graph, including ports, parameters, model filenames and final RIFE',()=>{
  for(const [input,count,edges,digest] of [
    [directInputs,43,76,'452a8721cc7ff40c3b78584b8f954af1a309134e7f2c11ac14a796be638ddbdb'],
    [{photoWidth:768,photoHeight:1366,sourceWidth:478,sourceHeight:854,frames:360,hasAudio:true},
      54,107,'f80858f969a47437dde3392a33293e5ccdc16a10e0ddcc883ddff74b7438cf1b']
  ]){
    const {spec,graph}=legacyTexturePlan(input);
    const actual=legacyTextureDelivery(JSON.parse(JSON.stringify(graph)),spec);
    assert.equal(hash(JSON.stringify(actual)),digest);
    assert.equal(Object.keys(graph).length,count);
    assert.equal(Object.values(graph).flatMap(n=>Object.values(n.inputs).filter(Array.isArray)).length,edges);
    assert.equal(graph[86].class_type,'TextGenerate');
    assert.deepEqual(graph[86].inputs.image,['30',0]);
    assert.deepEqual(graph[87].inputs.string_b,['86',0]);
    assert.deepEqual(graph[1008].inputs.image,['32',0]);
    assert.deepEqual(graph[1048].inputs.audio,['1040',2]);
    assert.equal(graph[1048].inputs.image,undefined);
    assert.deepEqual(graph[1047].inputs.context_latent,['1011',0]);
    assert.equal(graph[1047].inputs.hold,'pinned');
    assert.equal(graph[1047].inputs.context_length,'5');
    assert.equal(graph[41].inputs.steps,8);
    assert.equal(graph[40].inputs.sampler_name,'er_sde');
    assert.deepEqual([graph[8].inputs.shift_video,graph[8].inputs.shift_audio],[6,3]);
    assert.deepEqual([graph[1009].inputs.noise_seed,graph[1049].inputs.noise_seed],[1874,7131]);
    assert.deepEqual([spec.width,spec.height,spec.fps],[1080,1920,60]);
    assert.equal(graph[490].inputs.batch_size,2);
    assert.equal(legacyTextureDelivery(graph,spec,true)[490].inputs.batch_size,1);
    assert.equal(estimateOffer({hour:.6,down:800,memoryBandwidth:1000,gpuCount:2},spec).estimate.poseMinutes,undefined);
    assert.ok(!Object.values(graph).some(n=>/pose|controlnet|sam3|upscale|refine|relay|mask|VHS_/i.test(n.class_type)));
  }
});

test('legacy direct.1 consumes every frame once after trimming the pinned overlap and technical tail',()=>{
  for(const frames of [6,24,123,124,125,168,206,243,244,360,362,363,504,720,1440,3592]){
    for(const hasAudio of [true,false]){
      const {spec,graph}=legacyTexturePlan({...directInputs,frames,hasAudio,photoWidth:1440,photoHeight:2560});
      const ordered=Object.entries(graph).filter(([,n])=>n.class_type==='VantaEWindow');
      assert.equal(ordered.length,spec.h3Segments);
      let total=0;
      for(const [index,[id,n]] of ordered.entries()){
        const b=Number(id),ref=graph[b+5].inputs,ctx=index?5:0,part=graph['vast_part_'+index].inputs;
        assert.deepEqual(n.inputs.source,['timeline',0]);
        assert.equal(n.inputs.count,Math.min(124,frames-total+ctx));
        assert.deepEqual(ref.prompt,['87',0]);
        assert.deepEqual(ref['ref_images.ref_image_1'],['31',0]);
        assert.deepEqual(ref['ref_videos.ref_video_1'],[String(n.inputs.count===124?b:b+3),0]);
        assert.equal(graph[b+2]?.inputs.amount??0,124-n.inputs.count);
        assert.deepEqual(ref['ref_video_audios.ref_video_audio_1'],hasAudio?[id,1]:undefined);
        assert.equal(graph[b+10].inputs.cfg,1);
        if(index){
          assert.equal(graph[b+8]?.inputs.image,undefined);
          assert.equal(graph[b+7].inputs.context_length,'5');
          assert.deepEqual(graph[b+7].inputs.context_latent,[String(Number(ordered[index-1][0])+11),0]);
          assert.deepEqual(n.inputs.start,['vast_part_'+(index-1),1]);
          assert.equal(graph[n.inputs.start[0]].inputs.next_start,total-5);
        }
        assert.equal(part.start_frame,ctx);
        assert.equal(part.frame_count,n.inputs.count-ctx);
        total+=part.frame_count;
      }
      assert.equal(total,frames);
      assert.equal(graph[490].inputs.audio,hasAudio);
      assert.equal(graph[490].inputs.output_frames,Math.floor(frames*2.5));
      assert.equal(graph[490].inputs.model_name,'flownet.pkl');
    }
  }
  for(const frames of [5,3593])assert.throws(()=>legacyTexturePlan({...directInputs,frames}));
});

test('legacy direct.1 timed guides require a near-identical return, never attach to a seam or use driver pixels',()=>{
  const size=96*96,still=Buffer.from(Array.from({length:size},(_,i)=>i%200));
  const thumbnails=Buffer.alloc(206*size);
  for(const i of [1,60,123,130,170,203])for(const k of [i-1,i,i+1])still.copy(thumbnails,k*size);
  for(const hasAudio of [true,false]){
    const {graph,spec}=legacyTexturePlan({...directInputs,hasAudio},{still,thumbnails});
    assert.deepEqual(spec.guideFrames,[60,170]);
    assert.deepEqual(graph.e_guide_0.inputs.positive,['1008',0]);
    assert.deepEqual(graph.e_guide_1.inputs.positive,[hasAudio?'1048':'1047',0]);
    assert.deepEqual(graph.e_guide_1.inputs.image,['32',0]);
    assert.equal(graph.e_guide_1.inputs.frame_idx,51);
    assert.deepEqual(graph[1050].inputs.positive,['e_guide_1',0]);
    assert.deepEqual(graph[1050].inputs.negative,['e_guide_1',0]);
    assert.deepEqual(legacyTextureDelivery(graph,spec),graph);
    for(const guideFrames of [[5],[123],[124],[200],[170,60],[60,60]])
      assert.throws(()=>legacyTextureDelivery(graph,{...spec,guideFrames}));
  }
  for(const i of [60,170])thumbnails[i*size+4720]=255;
  assert.deepEqual(legacyTexturePlan(directInputs,{still,thumbnails}).spec.guideFrames,[]);
  assert.deepEqual(legacyTexturePlan(directInputs,{still,thumbnails:Buffer.concat(Array(206).fill(still))}).spec.guideFrames,[]);
});

// Compare what the worker will receive against the 10 Dec E builder whose
// fixed fingerprints are tested above. Traverse only the original image path,
// leaving RunningHub's preview, archives and the Vast RIFE export outside it.
function originalImageNodes(graph,images){
  const kept={};
  function visit([id]){
    if(kept[id])return;
    const node=graph[id];
    assert.ok(node,'Missing image path node '+id);
    kept[id]=structuredClone(node);
    for(const edge of Object.values(node.inputs))if(Array.isArray(edge))visit(edge);
  }
  visit(images);
  return kept;
}

test('original E keeps every historical H3 port on the worker for both memory profiles',()=>{
  assert.equal(revision,'akatz-v1.5-texture-e-original.1+vast-rife60.1');
  for(const frames of [6,48,123,124,125,168,206,243,244,360,362,363,504,720,1440,3592]){
    for(const hasAudio of [true,false]){
      const input={...directInputs,frames,hasAudio};
      const {graph,spec}=texturePlan(input);
      assert.equal(spec.revision,revision);
      assert.equal(spec.originalE,true);
      assert.equal(spec.directE,true);
      assert.deepEqual(spec.guideFrames,[]);
      assert.deepEqual([spec.width,spec.height,spec.nativeWidth,spec.nativeHeight],[1080,1924,1088,1952]);
      const original=originalEGraph({...h3PhotoPlan(input.photoWidth,input.photoHeight),fps:24,totalFrames:frames,hasAudio});
      const images=original[490].inputs.images;
      const expected=originalImageNodes(original,images);
      for(const node of Object.values(expected)){
        if(node.class_type==='VHS_LoadVideo')delete node.inputs.force_size;
        if(node.class_type==='MiniMaxH3MotionContext')
          Object.assign(node.inputs,{hold:'pinned',geiru_drop:false,sound_release:12});
      }
      for(const small of [false,true]){
        const actual=textureDelivery(JSON.parse(JSON.stringify(graph)),spec,small);
        const writer=actual.vast_part_0,encoder=actual[490];
        assert.equal(writer.class_type,'VantaStoreSegment');
        assert.deepEqual(writer.inputs.images,images);
        assert.deepEqual([writer.inputs.start_frame,writer.inputs.frame_count],[0,frames]);
        assert.equal(encoder.class_type,'VantaRifeEncode');
        assert.deepEqual(encoder.inputs.segments,['vast_part_0',0]);
        assert.deepEqual([encoder.inputs.audio,encoder.inputs.frames,encoder.inputs.output_frames],[hasAudio,frames,Math.floor(frames*5/2)]);
        assert.deepEqual([encoder.inputs.model_name,encoder.inputs.batch_size,encoder.inputs.crf],['flownet.pkl',small?1:2,12]);
        const core=originalImageNodes(actual,writer.inputs.images);
        assert.deepEqual(core,expected);
        assert.equal(Object.keys(actual).length,Object.keys(core).length+2);
        if(frames===206 && hasAudio){
          assert.equal(Object.keys(core).length,50);
          assert.equal(Object.values(core).flatMap(n=>Object.values(n.inputs).filter(Array.isArray)).length,80);
          assert.deepEqual(core[1040].inputs,{image:['1000',0],batch_index:119,length:87});
          assert.equal(core[1042].inputs.amount,37);
          assert.deepEqual([core[1016].inputs.expression,core[1056].inputs.expression],['1874','7131']);
          assert.deepEqual(core[1048].inputs.audio,['1057',0]);
          assert.deepEqual(core[48].inputs,{image1:['1015',0],image2:['1055',0]});
        }
      }
      // Walk the actual output order, including the balanced joins on long clips.
      let kept=0,index=0,previous;
      function follow([id,port]){
        assert.equal(port,0);
        const node=graph[id];
        if(node.class_type==='ImageBatch'){
          follow(node.inputs.image1);follow(node.inputs.image2);return;
        }
        assert.equal(node.class_type,'ImageCrop');
        const base=Number(id)-15,context=index?5:0;
        const start=kept-context,count=Math.min(124,frames-start);
        const {batch_index,length}=graph[base+14].inputs;
        assert.deepEqual([batch_index,length],[context,count-context]);
        const source=graph[index?base:1006];
        if(source.class_type==='ImageFromBatch'){
          assert.deepEqual(source.inputs,{image:['1000',0],batch_index:start,length:count});
        }else{
          assert.equal(source.class_type,'VHS_LoadVideo');
          assert.deepEqual([source.inputs.skip_first_frames,source.inputs.frame_load_cap],[start,count]);
        }
        const ref=graph[base+5].inputs;
        assert.deepEqual(ref['ref_images.ref_image_1'],['32',0]);
        assert.deepEqual(ref['ref_videos.ref_video_1'],[String(base+3),0]);
        assert.equal(graph[base+2].inputs.amount,Math.max(1,124-count));
        assert.deepEqual(ref.prompt,['87',0]);
        assert.deepEqual(graph[base+9].inputs.noise_seed,[String(base+16),0]);
        assert.deepEqual(ref['ref_video_audios.ref_video_audio_1'],hasAudio?[String(base+4),0]:undefined);
        if(hasAudio){
          const audio=graph[base+4].inputs;
          assert.deepEqual([audio.start_time,audio.duration],[start/24,count/24]);
          if(index){
            const tail=graph[base+17].inputs;
            assert.deepEqual([tail.start_time,tail.duration],[kept/24,length/24]);
          }
        }
        if(index)assert.deepEqual(graph[base+7].inputs.context_latent,[String(previous+11),0]);
        previous=base;kept+=length;index++;
      }
      follow(graph.vast_part_0.inputs.images);
      assert.equal(kept,frames);
      assert.equal(index,spec.h3Segments);
      assert.equal(spec.h3ModelFrames,124*index);
    }
  }
  for(const frames of [5,3593])assert.throws(()=>texturePlan({...directInputs,frames}));
});

test('original E retains both full-photo grids and the 2:1 canvas in either orientation',()=>{
  for(const [photoWidth,photoHeight,semantic] of [
    [768,1366,'32'],[1620,2880,'31'],[2048,4096,'31'],[4096,2048,'31']
  ]){
    const {spec,graph}=texturePlan({...directInputs,photoWidth,photoHeight,frames:360});
    const layout=h3PhotoPlan(photoWidth,photoHeight);
    const source=originalEGraph({...layout,totalFrames:360,fps:24,hasAudio:true});
    const worker=textureDelivery(graph,spec);
    assert.deepEqual([spec.width,spec.height,spec.nativeWidth,spec.nativeHeight],
      [layout.outputWidth,layout.outputHeight,layout.canvasWidth,layout.canvasHeight]);
    for(const id of [30,31,32,33,34,1008])assert.deepEqual(worker[id],source[id]);
    for(const id of [1005,1045,1085])assert.deepEqual(worker[id].inputs['ref_images.ref_image_1'],[semantic,0]);
    assert.deepEqual(worker[1008].inputs.image,['32',0]);
    for(const id of [1048,1088])assert.equal(worker[id].inputs.image,undefined);
  }
});

test('original E does not insert an additional image guide on matching driver frames',()=>{
  const still=Buffer.from(Array.from({length:96*96},(_,i)=>i%200));
  const thumbnails=Buffer.alloc(206*still.length);
  for(const i of [59,60,61,169,170,171])still.copy(thumbnails,i*still.length);
  const timeline={still,thumbnails};
  assert.deepEqual(legacyTexturePlan(directInputs,timeline).spec.guideFrames,[60,170]);
  const {spec,graph}=texturePlan(directInputs,timeline);
  assert.deepEqual(spec.guideFrames,[]);
  assert.deepEqual(Object.keys(graph).filter(id=>graph[id].class_type==='MiniMaxH3AddGuide' && graph[id].inputs.image),['1008']);
  assert.deepEqual(graph[1008].inputs.image,['32',0]);
  assert.deepEqual(graph[1050].inputs.positive,['1048',0]);
  assert.throws(()=>textureDelivery(legacyTexturePlan(directInputs).graph,spec));
});

test('original E rejects any foreign node, changed port, caption, grid or timeline before a quote and a lease',()=>{
  const {graph,spec}=texturePlan(directInputs);
  for(const [id,n] of Object.entries(graph)){
    const changed=structuredClone(graph);
    changed[id].class_type='ForeignNode';
    assert.throws(()=>textureDelivery(changed,spec));
    for(const [key,value] of Object.entries(n.inputs)){
      if(!Array.isArray(value))continue;
      const rewired=structuredClone(graph);
      rewired[id].inputs[key][1]+=1;
      assert.throws(()=>textureDelivery(rewired,spec));
    }
  }
  for(const [id,key] of [[8,'shift_video'],[87,'string_a'],[1016,'expression'],[1040,'batch_index'],
    [1047,'hold'],[1057,'duration'],['vast_part_0','frame_count'],[490,'output_frames']]){
    const changed=structuredClone(graph),inputs=changed[id].inputs;
    assert.ok(Object.hasOwn(inputs,key));
    inputs[key]+=1;
    assert.throws(()=>textureDelivery(changed,spec));
  }
  for(const delta of [{revision:poseRevision},{revision:legacyTexturePlan(directInputs).spec.revision},
    {originalE:false},{guideFrames:[60]},{frames:205},{directE:false},{h3Segments:4},{outputFrames:520},{photoEncoderBytes:0},{nativeWidth:1024}])
    assert.throws(()=>textureDelivery(graph,{...spec,...delta}));
  const {graph:wide}=texturePlan({...directInputs,photoWidth:4096,photoHeight:1024});
  assert.deepEqual([wide[33].inputs.width,wide[33].inputs.height],[1920,480]);
  assert.equal(wide[32].inputs.top+wide[32].inputs.bottom,1088-480);
});

test('removing a retired graph preserves MP4s, history, live leases and Akatz graphs on restart',t=>{
  const dir=root(t), options={dir,provider:{}};
  const jobs=createVastJobs(options);
  const retired={revision:'openjutsu-advanced-standard.1+vast-rife60.2'};
  const old=jobs.createQuote({...quote(),spec:retired});
  const pending=jobs.createQuote({...quote(),spec:retired});
  const current=jobs.createQuote({...quote(),spec:{revision}});
  const video=path.join(dir,old.id,'output.mp4');
  const marker=path.join(dir,'.oj-availability-15800-500-500-140-800-13-0.95-v3');
  fs.writeFileSync(marker,'');
  fs.writeFileSync(video,'keep');
  jobs.save(pending,{started:Date.now(),state:'boot'});
  jobs.save(old,{started:Date.now()-70000,releasedAt:Date.now(),state:'done'});
  for(let i=0;i<2;i++){
    const next=createVastJobs(options);
    assert.equal(fs.existsSync(marker),false);
    assert.equal(fs.existsSync(path.join(dir,old.id,'graph.json')),false);
    assert.equal(next.get(old.id).state,'done');
    assert.equal(fs.readFileSync(video,'utf8'),'keep');
    assert.deepEqual(next.graph(pending),{});
    assert.deepEqual(next.graph(current),{});
  }
});

test('CPU Comfy catalog check covers all original E classes and connected output slots',()=>{
  const minimumPorts={};
  for(const hasAudio of [true,false]){
    for(const frames of [6,206,360,504]){
      const {spec,graph}=texturePlan({...directInputs,frames,hasAudio});
      const sent=textureDelivery(graph,spec);
      for(const node of Object.values(sent)){
        minimumPorts[node.class_type]??=0;
        for(const link of Object.values(node.inputs).filter(Array.isArray)){
          const key=sent[link[0]].class_type;
          minimumPorts[key]=Math.max(minimumPorts[key]||0,link[1]+1);
        }
      }
    }
  }
  assert.deepEqual(minimumPorts,JSON.parse(fs.readFileSync('vast/runtime/e-ports.json','utf8')));
});

// An independent expectation, including the complete unchanged graph. Compare
// on JSON values so saved uploads and reloaded quotes get the same checks.
function withoutPhotoText(original){
  const expected=structuredClone(original);
  assert.equal(expected[85].class_type,'CLIPLoader');
  assert.equal(expected[86].class_type,'TextGenerate');
  assert.deepEqual(expected[87].inputs.string_b,['86',0]);
  delete expected[85];delete expected[86];
  const text=expected[87].inputs;
  assert.match(text.string_a,/ Visible photo appearance: $/);
  text.string_a=text.string_a.replace(/ Visible photo appearance: $/,'');
  text.string_b='';
  return expected;
}

test('old no-caption quotes reproduce exactly while fresh default searches restore the original photo encoder',()=>{
  for(const [photoWidth,photoHeight] of [[1152,2048],[768,1366],[2048,1152],[4096,1024]]){
    for(const frames of [6,124,125,175,360,480,3592])for(const hasAudio of [false,true]){
      const plan=texturePlan({photoWidth,photoHeight,frames,sourceWidth:360,sourceHeight:640,hasAudio});
      plan.spec.inputBytes=123456;
      const original=structuredClone(plan);
      const fresh=textureQuote(plan,'e-no-caption-1'),control=textureQuote(plan,'original');
      assert.deepEqual(textureQuote(plan),control);
      assert.deepEqual(plan,original);
      assert.deepEqual(control,{graph:original.graph,spec:{...original.spec,classMarket:true,visualProfile:'e-visual-1'}});
      assert.deepEqual(fresh.spec,{...original.spec,classMarket:true,eProfile:'e-no-caption-1'});
      assert.deepEqual(photoRequirements(fresh.spec),photoRequirements(control.spec));
      assert.deepEqual(fresh.graph,withoutPhotoText(original.graph));
      assert.deepEqual(textureModels(fresh.graph),models.filter(m=>!m.path.includes('qwen3.5')));
      assert.deepEqual(textureModels(control.graph),models);
      for(const compact of [true,false]){
        const stored=JSON.parse(JSON.stringify(fresh));
        const old=textureDelivery(original.graph,original.spec,compact);
        assert.deepEqual(textureDelivery(stored.graph,stored.spec,compact),withoutPhotoText(old));
        assert.equal(old[86].class_type,'TextGenerate');
      }
    }
  }
});

test('the 20:45 E worker profile belongs only to fresh original quotes, even with reused uploads',()=>{
  const staged=texturePlan({photoWidth:1439,photoHeight:2560,sourceWidth:360,sourceHeight:640,frames:480,hasAudio:true});
  const original=textureQuote(staged);
  assert.equal(original.spec.visualProfile,'e-visual-1');
  assert.equal(original.spec.eProfile,undefined);
  assert.equal(staged.spec.visualProfile,undefined);
  assert.deepEqual(original.graph,staged.graph);
  assert.deepEqual(textureDelivery(staged.graph,staged.spec),staged.graph);
  assert.deepEqual([original.spec.width,original.spec.height,original.spec.outputFrames,original.spec.h3Segments],[1080,1922,1200,4]);
  assert.deepEqual(original.graph[1005].inputs['ref_images.ref_image_1'],['31',0]);
  assert.deepEqual(textureQuote(original),original);
  assert.throws(()=>textureDelivery(staged.graph,{...staged.spec,visualProfile:'unknown'}));
  for(const p of ['e-photo-motion-1','e-shape-motion-1','e-no-caption-1','e-short-tail-1']){
    const alt=textureQuote(original,p);
    assert.deepEqual(alt,textureQuote(staged,p));
    assert.equal(alt.spec.visualProfile,undefined);
    assert.throws(()=>textureDelivery(alt.graph,{...alt.spec,visualProfile:'e-visual-1'}));
  }
});

test('invalid profiles and mismatched quote graphs are rejected before dispatch',()=>{
  const plan=texturePlan({...directInputs,frames:175});
  const {spec,graph}=textureQuote(plan,'e-no-caption-1');
  assert.throws(()=>textureQuote(plan,'mixed'));
  assert.throws(()=>textureQuote({spec,graph}));
  assert.throws(()=>textureDelivery(plan.graph,spec));
  assert.throws(()=>textureDelivery(graph,plan.spec));
  assert.throws(()=>textureDelivery(graph,{...spec,eProfile:'other'}));
  assert.throws(()=>textureDelivery(graph,{...spec,eProfile:'e-short-tail-1'}));
  for(const [id,key,v] of [[87,'string_b','extra'],[87,'string_a',''],[1016,'expression','1'],
    [1005,'ref_videos.ref_video_1',['1000',0]],[1045,'length',56],[490,'audio',false]]){
    const altered=structuredClone(graph);
    altered[id].inputs[key]=v;
    assert.throws(()=>textureDelivery(altered,spec));
  }
  plan.graph[86].inputs.prompt='changed';
  assert.throws(()=>textureQuote(plan));
});

test('the separate continuation profile fits the last window while preserving every real frame and the original text',()=>{
  for(const frames of [6,56,123,124,125,140,174,175,176,192,193,225,226,243,244,360,362,363,413,480,504,3592]){
    for(const hasAudio of [false,true]){
      const base=texturePlan({...directInputs,frames,hasAudio});
      const {graph:g,spec:s}=textureQuote(base,'e-short-tail-1');
      const expected=structuredClone(base.graph);
      const count=1+Math.ceil(Math.max(0,frames-124)/119);
      const real=frames-119*(count-1);
      const length=count===1?124:[56,73,90,107,124].find(n=>n>=real);
      const last=Object.keys(expected).filter(k=>expected[k].class_type==='MiniMaxH3ReferenceToVideo').at(-1);
      assert.equal(s.h3Segments,count);
      assert.equal(s.h3ModelFrames,124*(count-1)+length);
      assert.equal(s.h3Padding,length-real);
      if(length<124){
        const b=Number(last)-5;
        const inp=expected[last].inputs;
        inp.length=length;
        if(length===real){
          inp['ref_videos.ref_video_1']=[String(b),0];
          for(const k of [b+1,b+2,b+3])delete expected[k];
        }else expected[b+2].inputs.amount=length-real;
        assert.equal(g[b+14].inputs.length,real-5);
        assert.equal(g[b+14].inputs.batch_index,5);
      }
      assert.deepEqual(g,expected);
      assert.deepEqual(textureDelivery(g,s),expected);
      assert.equal(g[490].inputs.output_frames,Math.floor(frames*5/2));
      assert.deepEqual(textureModels(g),models);
      if(frames===175){
        assert.equal(g[1045].inputs.length,56);
        assert.deepEqual(g[1045].inputs['ref_videos.ref_video_1'],['1040',0]);
        assert.deepEqual(g[1040].inputs,{image:['1000',0],batch_index:119,length:56});
        assert.equal(s.h3Padding,0);
        assert.equal(g[1054].inputs.length,51);
        assert.throws(()=>textureDelivery(g,{...s,h3Padding:68}));
      }
    }
  }
});

test('E Gerak keeps the original visual pass, exact photo links, timing, audio and shape-only video edges',()=>{
  for(const frames of [6,124,125,175,243,244,360,480,3592])for(const hasAudio of [false,true]){
    const staged=texturePlan({...directInputs,frames,hasAudio});
    const original=textureQuote(staged);
    const shape=textureQuote(staged,'e-shape-motion-1');
    const before=structuredClone({staged,original,shape});
    const trial=motionQuote(staged);
    const {spec,graph}=JSON.parse(JSON.stringify(trial));
    assert.deepEqual(motionQuote(original),trial);
    assert.deepEqual(spec,{...original.spec,eProfile:'e-motion-trial-1',photoEncoderBytes:0,motionBytes:samModel.bytes});
    assert.deepEqual(graph,withoutPhotoText(shape.graph));
    assert.equal(Object.values(graph).filter(n=>n.class_type==='VantaEShapeGuide').length,spec.h3Segments);
    for(const [id,node] of Object.entries(original.graph)){
      if(node.class_type==='MiniMaxH3ReferenceToVideo'||id==='490')assert.deepEqual(graph[id],node);
    }
    assert.deepEqual(textureModels(graph),[...models.filter(m=>!m.path.includes('qwen3.5')),samModel]);
    for(const small of [true,false]){
      const expected=withoutPhotoText(textureDelivery(shape.graph,shape.spec,small));
      assert.deepEqual(motionDelivery(graph,spec,small),expected);
    }
    assert.deepEqual({graph,spec},trial);
    assert.deepEqual({staged,original,shape},before);
    assert.deepEqual(textureQuote(staged),original);
    assert.throws(()=>textureDelivery(graph,spec));
    assert.throws(()=>motionDelivery(original.graph,spec));
    assert.throws(()=>motionDelivery(shape.graph,spec));
  }
});

test('E Gerak rejects swapped profiles, raw video bypass, lost photo and modified caption or seed',()=>{
  const staged=texturePlan(directInputs);
  const {spec,graph}=motionQuote(staged);
  for(const change of [{eProfile:'e-shape-motion-1'},{visualProfile:undefined},{classMarket:false},
    {originalE:false},{motionBytes:1},{photoEncoderBytes:photoEncoderBytes},{h3Segments:1},{samBytes:0}])
    assert.throws(()=>motionDelivery(graph,{...spec,...change}));
  for(const id of ['1001','1003','87']){
    assert.throws(()=>motionDelivery({...graph,[id]:staged.graph[id]},spec));
  }
  const lost=structuredClone(graph);
  delete lost[1005].inputs['ref_images.ref_image_1'];
  assert.throws(()=>motionDelivery(lost,spec));
  const altered=structuredClone(graph);
  Object.values(altered).find(n=>n.class_type==='MathExpression|pysssss').inputs.expression='0';
  assert.throws(()=>motionDelivery(altered,spec));
  assert.throws(()=>motionQuote({graph,spec}));
  assert.throws(()=>textureQuote(staged,'e-motion-trial-1'));
});

test('photo motion isolates every video edge before padding and reuses the exact overlap',()=>{
  for(const frames of [6,23,123,124,125,175,243,244,360,362,363,480,720,3592]){
    for(const hasAudio of [true,false]){
      const staged=texturePlan({...directInputs,frames,hasAudio});
      const expected=structuredClone(staged.graph);
      const {graph:g,spec}=textureQuote(staged,'e-photo-motion-1');
      const shape=textureQuote(staged,'e-shape-motion-1');
      const changed=structuredClone(g);
      let guides=0;
      for(const n of Object.values(changed))if(n.class_type==='VantaEMotionGuide'){
        n.class_type='VantaEShapeGuide';
        guides++;
      }
      assert.equal(guides,spec.h3Segments);
      assert.deepEqual(shape.graph,changed);
      assert.deepEqual(shape.spec,{...spec,eProfile:'e-shape-motion-1'});
      assert.deepEqual(textureModels(shape.graph),textureModels(g));
      assert.deepEqual(textureDelivery(shape.graph,shape.spec),changed);
      assert.throws(()=>textureDelivery(g,shape.spec));
      assert.throws(()=>textureDelivery(shape.graph,spec));
      assert.equal(spec.motionBytes,photoEncoderBytes+samModel.bytes);
      assert.deepEqual(textureModels(g),[...models,samModel]);
      assert.equal(g.e_sam.inputs.ckpt_name,samModel.path.split('/').at(-1));
      assert.deepEqual(g.e_person.inputs,{text:'person',clip:['e_sam',1]});
      assert.equal(g[87].inputs.string_b[0],'86');
      assert.ok(g[87].inputs.string_a.endsWith(expected[87].inputs.string_a));
      assert.deepEqual(g[86].inputs.image,['30',0]);
      assert.equal(g[490].inputs.output_frames,Math.floor(frames*2.5));
      const stripped=structuredClone(g);
      stripped[87]=expected[87];
      delete stripped.e_person;delete stripped.e_sam;
      let last,covered=0;
      for(const [id,node] of Object.entries(g)){
        if(node.class_type!=='MiniMaxH3ReferenceToVideo')continue;
        const b=Number(id)-5,track='e_track_'+b,mask='e_mask_'+b,guide='e_guide_'+b;
        const images=expected[b+3].inputs.image1;
        assert.deepEqual(g[track],{class_type:'SAM3_VideoTrack',inputs:{images,model:['e_sam',0],
          conditioning:['e_person',0],max_objects:1,detect_interval:2,detection_threshold:0.5}});
        assert.deepEqual(g[mask],{class_type:'SAM3_TrackToMask',inputs:{track_data:[track,0],object_indices:''}});
        assert.deepEqual(g[guide],{class_type:'VantaEMotionGuide',inputs:{images,mask:[mask,0],...(last?{previous:[last,1]}:{})}});
        const raw=g[images[0]].inputs;
        const n=raw.length??raw.frame_load_cap;
        assert.equal(raw.batch_index??raw.skip_first_frames,covered-(last?5:0));
        assert.ok(n>=6 && n<=124);
        covered+=n-(last?5:0);
        assert.deepEqual(g[b+1].inputs.image,[guide,0]);
        assert.deepEqual(g[b+3].inputs.image1,[guide,0]);
        assert.equal(g[b+1].inputs.batch_index,n-1);
        stripped[b+1].inputs.image=images;
        stripped[b+3].inputs.image1=images;
        for(const k of [guide,track,mask])delete stripped[k];
        last=guide;
      }
      assert.equal(covered,frames);
      assert.deepEqual(stripped,expected);
      assert.deepEqual(staged.graph,expected);
      assert.deepEqual(textureDelivery(g,spec),g);
      assert.throws(()=>textureDelivery(g,{...spec,motionBytes:photoEncoderBytes}));
      for(const key of ['1001','1003']){
        const altered=structuredClone(g);
        altered[key]=expected[key];
        assert.throws(()=>textureDelivery(altered,spec));
      }
    }
  }
});

test('automatic deployments keep the approved runtime and instance, even before the first worker fetch',async t=>{
  for(const mode of ['original','motion','e-photo-motion-1','e-shape-motion-1','fl2va','single','alissonerdx']){
    const plan=texturePlan({photoWidth:1080,photoHeight:1926,sourceWidth:360,sourceHeight:640,frames:384,hasAudio:true});
    const {spec,graph}=mode==='alissonerdx'?nativeQuote(plan):mode==='single'?singleQuote(plan):mode==='fl2va'?fl2vaQuote(plan):mode==='motion'?motionQuote(plan):textureQuote(plan,mode);
    const gpu=offerInfo({...listing,gpu_arch:'nvidia',gpu_name:'RTX 5090',gpu_ram:32560,inet_up:500,
      compute_cap:1200,cuda_max_good:13,verification:'verified',reliability:.99},spec);
    const dataDir=root(t),app=express(),server=app.listen(0,'127.0.0.1');
    await new Promise(r=>server.once('listening',r));t.after(()=>server.close());
    const base='http://127.0.0.1:'+server.address().port, storage={ready:true,verify:async f=>f};
    let token,rents=0,stops=0,pinAtRent;
    const provider={search:async()=>[gpu],rent:async(o,label,url,bearer)=>{
      rents++;token=bearer;
      const jobPath=path.join(dataDir,'vast-e3',url.split('/').pop());
      const saved=JSON.parse(fs.readFileSync(path.join(jobPath,'job.json')));
      pinAtRent=saved.state==='renting' && saved.runtimeHash===hash(fs.readFileSync(path.join(jobPath,'lease-runtime.json')));
      return 817;
    },destroy:async()=>{stops++;}};
    const opts={dataDir,provider,media:storage,results:storage,watch:false,env:{VANTA_VAST_ORIGIN:'https://example.org'},
      callbackRequest:(u,init)=>fetch(u.replace('https://example.org',base),init)};
    let s=createVastStudio(opts);
    app.use(express.json());app.use('/api/vast-worker',(req,res,next)=>s.worker(req,res,next));
    const j=s.jobs.createQuote({spec,graph,offer:gpu,choices:[gpu],maxMinutes:60,autoExtend:true,
      photo:{sha256:hash('photo'),size:5,convertToSrgb:mode==='single'},video:{sha256:hash('video'),size:5}});
    const folder=path.join(dataDir,'vast-e3',j.id),runtime=path.join(folder,'lease-runtime.json');
    fs.mkdirSync(runtime);
    await assert.rejects(s.jobs.generate(j,1,false,gpu.id),/GPU belum disewa/);
    assert.equal(rents,0);assert.equal(j.started,undefined);fs.rmdirSync(runtime);
    await s.jobs.generate(j,1,false,gpu.id);
    assert.equal(j.instance,817);assert.equal(pinAtRent,true);
    assert.ok(!fs.readFileSync(runtime,'utf8').includes(token));
    assert.ok(!('runtimeHash' in s.jobs.publicJob(j)));
    const request=(file,body)=>fetch(base+'/api/vast-worker/'+j.id+'/'+file,{
      headers:{authorization:'Bearer '+token,'content-type':'application/json'},
      ...(body?{method:'POST',body:JSON.stringify(body)}:{})});
    // Emulate a new compiler that cannot load the original staging graph.
    fs.writeFileSync(path.join(folder,'graph.json'),'{}');
    s=createVastStudio(opts);
    const first=await request('manifest');
    assert.equal(first.status,200);
    const manifest=await first.json();
    assert.deepEqual(manifest.graph,JSON.parse(JSON.stringify((mode==='alissonerdx'?nativeDelivery:mode==='single'?singleDelivery:mode==='fl2va'?fl2vaDelivery:mode==='motion'?motionDelivery:textureDelivery)(graph,spec))));
    assert.equal(manifest.spec.visualProfile,spec.visualProfile);
    assert.equal(manifest.video.sha256,hash('video'));
    for(const [file,required] of [['native_h3.py',false],['workflow_inputs.py',true],['workflow_guide.py',mode==='single'||mode==='fl2va'],['single_scene.py',mode==='single'],['fl2va_guide.py',mode==='fl2va'],
                                 ['h3-reference-color.py',mode==='single']]){
      const r=await request(file);
      assert.equal(r.status,required?200:404,file);
      if(required)assert.equal(await r.text(),fs.readFileSync(new URL(
        (file.startsWith('h3-')?'../scripts/':'../vast/')+file,import.meta.url),'utf8'));
    }
    for(const script of ['worker.py','compact_nodes.py','e_visual.py','motion_nodes.py']){
      const r=await request(script);
      assert.equal(r.status,200);
      assert.equal(await r.text(),fs.readFileSync(new URL('../vast/'+script,import.meta.url),'utf8'));
    }
    for(const stage of ['setup','render','rife','encode','transfer']){
      assert.equal((await request('event',{stage})).status,200);
      s=createVastStudio(opts);
      const restored=s.jobs.get(j.id);
      assert.equal(restored.state,stage);
      assert.equal(restored.instance,817);assert.equal(restored.deadline,j.deadline);
      assert.deepEqual(await (await request('manifest')).json(),manifest);
      assert.equal((await request('heartbeat',{})).status,204);
      assert.equal(await s.jobs.generate(restored),restored);
      assert.equal(rents,1);assert.equal(stops,0);
    }
    fs.appendFileSync(runtime,' ');
    assert.equal((await request('worker.py')).status,503);
    assert.equal((await request('manifest')).status,503);
    assert.equal(stops,0);assert.equal(rents,1);
    server.close();
  }
});

test('server replacement protects against stale host status, never against a stop or a confirmed end',async t=>{
  for(const reason of ['reconnect','offline','deadline','cancel','worker','delivered','transfer fee']){
    let now=1e12,rents=0,stops=0,starts=0;
    const opts={dir:root(t),origin:'https://example.org',clock:()=>now,
      provider:{search:async()=>[offer],rent:async()=>{rents++;return 71;},start:async()=>{starts++;},
        listLabel:async label=>[{id:71,label,actual_status:'offline',inet_down_cost:reason==='transfer fee'?1:0}],
        destroy:async id=>{assert.equal(id,71);stops++;}}};
    let jobs=createVastJobs(opts),j=await jobs.generate(jobs.createQuote(quote()));
    const deadline=j.deadline;
    jobs.event(j,'render','',{segment:1,segments:4,value:5,max:8});
    if(reason==='transfer fee')jobs.save(j,{spec:{...j.spec,motionBytes:1}});
    now+=95000;
    jobs=createVastJobs(opts);j=jobs.get(j.id);
    if(reason==='deadline')now=deadline;
    if(reason==='cancel')jobs.cancel(j);
    if(reason==='worker')jobs.event(j,'failed','failed');
    if(reason==='delivered')jobs.save(j,{verified:{fps:60},state:'releasing'});
    await jobs.tick();
    if(['reconnect','offline'].includes(reason)){
      assert.equal(stops,0);assert.equal(j.progress.value,5);assert.equal(j.state,'render');
      now+=42000;
      if(reason==='reconnect')jobs.heartbeat(j);
      now+=20000;await jobs.tick();
    }
    assert.equal(stops,reason==='reconnect'?0:1,reason);
    assert.equal(rents,1);assert.equal(starts,0);assert.equal(j.deadline,deadline);
  }
});

test('a removed temporary upload after restart accepts only the same output and verifies it again',async t=>{
  const dataDir=root(t),token='t'.repeat(43),bytes=Buffer.from('mp4-fixture'),sha=hash(bytes);
  let verified=0,releases=0;
  const opts={dataDir,env:{},provider:{destroy:async()=>{releases++;}},watch:false,
    results:{mirror:async()=>{},exists:async()=>true,open:async()=>({body:Readable.from([bytes])})},
    verify:async()=>{verified++;return {fps:60}}};
  const {jobs}=createVastStudio(opts),j=jobs.createQuote(quote());
  jobs.save(j,{started:Date.now(),deadline:Date.now()+120000,state:'returning',instance:1,tokenHash:hash(token),
    sha256:sha,pendingProof:{bytes:bytes.length,fps:60},upload:{durable:false,tmp:randomUUID(),sha,
      offset:bytes.length,total:bytes.length}});
  const s=createVastStudio(opts),app=express();
  app.use('/w',s.worker);
  const server=app.listen(0,'127.0.0.1');await new Promise(r=>server.once('listening',r));t.after(()=>server.close());
  const base='http://127.0.0.1:'+server.address().port+'/w/'+j.id;
  const headers={authorization:'Bearer '+token};
  const put=actual=>fetch(base+'/result',{method:'PUT',headers:{...headers,'content-range':'bytes 0-10/11',
    'x-content-sha256':actual,'x-part-sha256':sha},body:bytes});
  assert.equal((await (await fetch(base+'/receipt',{headers})).json()).offset,0);
  assert.equal((await put(hash('wrong'))).status,409);assert.equal(releases,0);
  assert.equal((await put(sha)).status,200);
  assert.equal(verified,1);assert.equal(releases,1);
  assert.equal(s.jobs.get(j.id).state,'done');
});

test('Pika FL2VA preserves every 24 fps source frame, one timed pose and the 60 fps E export',()=>{
  for(let frames=6;frames<=3592;frames++){
    const windows=fl2vaWindows(frames);
    let covered=0;
    for(const {offset,context,count,length} of windows){
      assert.equal(offset+context,covered);
      assert.equal(context,covered?5:0);
      assert.equal(length%17,5);
      assert.ok(length<=175 && count>context && count<=length && length-count<17);
      covered+=count-context;
      if(covered!==frames)assert.equal(count,length);
    }
    assert.equal(covered,frames);
  }
  assert.equal(fl2vaWindows(175).length,1);
  const names=fl2vaModels.map(m=>m.path.split('/').at(-1));
  assert.equal(names.length,6);
  for(const m of fl2vaModels){
    assert.match(m.url,/\/resolve\/[0-9a-f]{40}\//);
    assert.match(m.sha256,/^[0-9a-f]{64}$/);
    assert.ok(m.bytes>0);
  }
  for(const frames of [6,124,174,175,176,360,384,480,3592]){
    const staged=texturePlan({photoWidth:1152,photoHeight:2048,sourceWidth:360,sourceHeight:640,
      frames,hasAudio:frames%2===1});
    const saved=structuredClone(staged);
    const windows=fl2vaWindows(frames);
    for(const anchor of new Set([0,frames-1,windows[0].count-1,Math.min(frames-1,windows[0].count)])){
      const {graph:g,spec}=fl2vaQuote(staged,anchor);
      assert.equal(spec.h3Segments,windows.length);
      assert.equal(spec.h3ModelFrames,windows.reduce((s,w)=>s+w.length,0));
      assert.equal(spec.anchorFrame,anchor);
      assert.equal(spec.motionGuide,'landmarks-workflow-v1');
      assert.deepEqual(g[24].inputs.video,['11',0]);
      assert.equal(g[12].inputs.image,'photo.png');
      assert.equal(spec.originalE,undefined);
      assert.equal(spec.visualProfile,undefined);
      assert.equal(spec.photoEncoderBytes,0);
      assert.deepEqual([g[1].inputs.unet_name,g[2].inputs.lora_name,g[3].inputs.lora_name,
        g[4].inputs.clip_name,g[5].inputs.vae_name,g[13].inputs.vae_name],names);
      assert.equal(names[0],'minimax_h3_fl2va_int8_convrot.safetensors');
      assert.equal(names[1],'pika_h3_flex_fl2va_v1_bf16.safetensors');
      assert.equal(names[2],'h3_character_swap_v1.5.safetensors');
      assert.equal(g[2].inputs.strength_model,1);
      assert.equal(g[3].inputs.strength_model,1);
      assert.equal(g[9].inputs.sampler_name,'lcm');
      assert.equal(g[10].inputs.sigmas,'1.0, 0.972973, 0.923077, 0.8, 0.571429, 0.333333, 0.0');
      assert.equal(g[22].class_type,'H3RelayTextMemory');
      assert.equal(g[24].class_type,'VantaFL2VADriver');
      assert.ok(!Object.values(g).some(n=>/SAM3|SigmaShift|CFGGuider|VantaEShapeGuide|Upscale|Refine/.test(n.class_type)));
      assert.deepEqual(g[490].inputs,{...staged.graph[490].inputs,segments:['fl2va_part_'+(windows.length-1),0]});
      let poseCount=0;
      for(const [i,w] of windows.entries()){
        const b=1000+40*i,ref=g[b+5].inputs;
        assert.deepEqual(ref['ref_images.ref_image_0'],['12',0]);
        assert.deepEqual(ref['ref_videos.ref_video_0'],[String(b),0]);
        assert.deepEqual(ref['ref_video_audios.ref_video_audio_0'],[String(b),1]);
        assert.equal(g[b].inputs.start,w.offset);
        assert.equal(g[b].inputs.length,w.length);
        assert.equal(ref.ref_image_size,'match');
        assert.deepEqual(g[b].inputs.source,['24',0]);
        assert.match(ref.prompt,/person in <Picture 1>/);
        assert.equal(ref.length,w.length);
        assert.equal(g[b+6].class_type,'EmptyMiniMaxH3LatentAV');
        assert.equal(g[b+6].inputs.length,w.length);
        if(i){
          assert.deepEqual(g[b].inputs.after,['fl2va_part_'+(i-1),1]);
          assert.deepEqual(g[b+7].inputs.image,[String(b-40+14),0]);
          assert.equal(g[b-40+14].inputs.batch_index,windows[i-1].count-5);
        }
        if(g[b+8]){
          assert.equal(g[b+8].inputs.frame_idx+w.offset,anchor);
          assert.deepEqual(g[b+8].inputs.image,['26',0]);
          poseCount++;
        }
        assert.equal(g[b+23].class_type,'H3RelaySamplingMemory');
        assert.equal(g[b+10].class_type,'BasicGuider');
        assert.deepEqual(g[b+10].inputs.conditioning,g[b+23].inputs.conditioning);
        assert.deepEqual(g[b+11].inputs.latent_image,[String(b+6),0]);
        assert.equal(g[b+15].inputs.batch_index,w.context);
        assert.equal(g[b+15].inputs.length,w.count-w.context);
        assert.equal(g['fl2va_part_'+i].inputs.frame_count,w.count-w.context);
      }
      assert.equal(poseCount,1);
      assert.deepEqual(fl2vaDelivery(g,spec),g);
      assert.deepEqual(staged,saved);
    }
  }
});

test('Pika cannot borrow a different quote, drop its guide or weaken its model checks',()=>{
  const staged=texturePlan({photoWidth:1080,photoHeight:1926,sourceWidth:640,sourceHeight:480,
    frames:384,hasAudio:false});
  const {graph,spec}=fl2vaQuote(staged,280);
  for(const anchor of [null,'3',-1,384,8.1])assert.throws(()=>fl2vaQuote(staged,anchor));
  for(const change of [{motionGuide:undefined},{anchorFrame:0},{eProfile:'e-motion-trial-1'},{originalE:true},{modelBytes:0},
    {h3Segments:5},{revision:staged.spec.revision},{visualProfile:'e-visual-1'}])
    assert.throws(()=>fl2vaDelivery(graph,{...spec,...change}));
  for(const key of [1,2,3,10,22,1005,1011,1047,1088,490]){
    const bad=structuredClone(graph);
    delete bad[key];
    assert.throws(()=>fl2vaDelivery(bad,spec));
  }
  assert.throws(()=>textureDelivery(graph,spec));
  assert.throws(()=>motionDelivery(graph,spec));
  assert.throws(()=>fl2vaDelivery(staged.graph,spec));
});

test('FL2VA CPU validation uses the current deployed graph and exact six-file model set',()=>{
  const staged=texturePlan({photoWidth:1152,photoHeight:2048,sourceWidth:160,sourceHeight:90,frames:176,hasAudio:true});
  const {graph,spec}=fl2vaQuote(staged,114);
  assert.deepEqual(JSON.parse(fs.readFileSync('vast/runtime/fl2va-check.json','utf8')),{
    graph:fl2vaDelivery(graph,spec),spec,models:fl2vaModels.map(m=>m.path),memoryProfile:true
  });
});


import {renderVideo} from '../vast/fl2va-guide.js';

test('FL2VA retains the protected input of already running leases',()=>{
  const spec={revision:'akatz-v1.5-pika-fl2va.1+vast-rife60.1',motionGuide:'landmarks-v1',frames:175};
  const src={video:{key:'input',sha256:hash('input')}};
  const guide={key:'motion',source:src.video.sha256,sha256:hash('motion'),size:6,version:'landmarks-v1',frames:175};
  assert.throws(()=>renderVideo({...src,spec,motionClip:guide}));
  for(const change of [{source:'unknown'},{version:'earlier'},{frames:100},{key:'input'},{sha256:src.video.sha256}])
    assert.throws(()=>renderVideo({...src,spec,started:1,motionClip:{...guide,...change}}));
  assert.throws(()=>renderVideo({...src,spec}),/Panduan/);
  assert.deepEqual(renderVideo({...src,spec,started:1,motionClip:guide}),guide);
  assert.deepEqual(renderVideo({...src,spec:{...spec,motionGuide:undefined},started:1}),src.video);
  assert.deepEqual(renderVideo({...src,spec:{revision:'other'}}),src.video);
});

test('E Satu Segmen preserves Ref2VA, the first photo and every real frame in one eight-step sampler',()=>{
  for(const [frames,modelFrames] of [[6,22],[22,22],[124,124],[125,141],[175,175],
    [360,362],[362,362],[363,379],[480,481],[719,719],[720,736],[1440,1450],[3592,3592]]){
    for(const hasAudio of [false,true]){
      const source=texturePlan({photoWidth:1439,photoHeight:2560,sourceWidth:360,sourceHeight:640,frames,hasAudio});
      const original=textureQuote(source);
      const {graph:g,spec:s}=singleQuote(source);
      const kinds=Object.values(g).map(x=>x.class_type);
      assert.equal(s.revision,singleRevision);
      assert.deepEqual([s.h3Segments,s.peakFrames,s.h3ModelFrames,s.h3Padding],[1,modelFrames,modelFrames,modelFrames-frames]);
      assert.deepEqual([s.width,s.height,s.outputFrames],[1080,1922,Math.floor(frames*5/2)]);
      for(const id of [1,2,3,4,6,7,8,9,30,31,32,33,34,40,41,85,1008,1009,1010,1011,1012,1016,490])
        assert.deepEqual(g[id],original.graph[id],String(id));
      assert.deepEqual(g[86].inputs.image,['30',0]);
      assert.equal(g[86].inputs.video,undefined);
      assert.deepEqual(g[86],original.graph[86]);
      assert.deepEqual(g[87],original.graph[87]);
      assert.deepEqual(g[87].inputs.string_b,['86',0]);
      assert.deepEqual(g[1005].inputs.prompt,['87',0]);
      for(const kind of ['SamplerCustomAdvanced','MiniMaxH3ReferenceToVideo','MiniMaxH3AddGuide',
                          'VantaEGuide','VAEDecode','VantaStoreSegment','VantaRifeEncode'])
        assert.equal(kinds.filter(x=>x===kind).length,1,kind);
      assert.ok(!kinds.some(k=>/MotionContext|Join|FL2VA|VHS_LoadVideo/.test(k)));
      assert.equal(g[41].inputs.steps,8);
      assert.equal(g[1008].inputs.frame_idx,0);
      assert.deepEqual(g[1008].inputs.image,['32',0]);
      assert.deepEqual(g[1005].inputs['ref_images.ref_image_1'],['31',0]);
      assert.equal(g[1005].inputs.length,modelFrames);
      assert.equal(g[1000].inputs.single_segment,true);
      assert.equal(g[1000].inputs.frame_load_cap,frames);
      assert.equal(g[1000].inputs.skip_first_frames,0);
      assert.equal(g[1000].inputs.force_rate,24);
      assert.equal(g[1004]?.inputs.duration,hasAudio?frames/24:undefined);
      assert.equal(g[490].inputs.audio,hasAudio);
      assert.deepEqual(g[1005].inputs['ref_videos.ref_video_1'],[frames===modelFrames?'1000':'1003',0]);
      if(frames!==modelFrames){
        assert.deepEqual(g[1003].inputs,{image1:['1000',0],image2:['1002',0]});
        assert.deepEqual(g[1001].inputs,{batch_index:frames-1,length:1,image:['1000',0]});
        assert.equal(g[1002].inputs.amount,modelFrames-frames);
      }else assert.ok(!g[1001]&&!g[1002]&&!g[1003]);
      assert.equal(g[g[1015].inputs.image[0]].class_type,'VAEDecode');
      assert.deepEqual(g.vast_part_0.inputs,{images:['1015',0],next_start:0,start_frame:0,frame_count:frames});
      assert.deepEqual(textureModels(g),models);
      assert.deepEqual(singleDelivery(g,s),g);
      assert.deepEqual(textureQuote(source),original);
      assert.equal(original.spec.h3Segments,1+Math.ceil(Math.max(0,frames-124)/119));
    }
  }
});

test('E Satu Segmen rejects mode substitution, edited frame grids, extra samplers and missing pose guides',()=>{
  const source=texturePlan({photoWidth:1152,photoHeight:2048,sourceWidth:96,sourceHeight:128,frames:720,hasAudio:true});
  const {graph,spec}=singleQuote(source);
  assert.throws(()=>textureDelivery(graph,spec));
  assert.throws(()=>singleDelivery(source.graph,spec));
  for(const patch of [{revision},{eProfile:undefined},{h3Segments:2},{visualProfile:undefined},{h3Padding:0},
    {h3ModelFrames:124},{peakFrames:124},{anchorFrame:10},{classMarket:false},{sceneGuide:undefined}])
    assert.throws(()=>singleDelivery(graph,{...spec,...patch}));
  for(const edit of [g=>{g[1000].inputs.frame_load_cap=124;},g=>{g[1008].inputs.frame_idx=1;},
      g=>{g[1005].inputs.length=124;},g=>{g[9999]=g[1011];},g=>{delete g[1008];}]){
    const modified=structuredClone(graph);
    edit(modified);
    assert.throws(()=>singleDelivery(modified,spec));
  }
  assert.deepEqual(JSON.parse(fs.readFileSync('vast/runtime/single-check.json','utf8')),{
    graph:singleDelivery(graph,spec),spec,models:textureModels(graph).map(m=>m.path),memoryProfile:true
  });
});

test('Single E binds the old guide to the original pair only for leases already running',()=>{
  const {spec}=singleQuote(texturePlan({photoWidth:1152,photoHeight:2048,sourceWidth:360,sourceHeight:640,
    frames:175,hasAudio:true}));
  const src={photo:{key:'photo',sha256:hash('photo')},video:{key:'raw',sha256:hash('raw')}};
  const motionClip={key:'prepared',source:src.video.sha256,photo:src.photo.sha256,sha256:hash('prepared'),
    size:99,frames:175,tracked:175,outfitFrames:175,version:'photo-scene-v2',width:384,height:640,audio:true};
  assert.equal(renderVideo({...src,spec}),src.video);
  assert.throws(()=>renderVideo({...src,spec,motionClip}));
  const v2={...spec,sceneGuide:motionClip.version};
  assert.throws(()=>renderVideo({...src,spec:v2,motionClip}));
  for(const change of [{photo:src.video},{video:src.photo},{motionClip:undefined},
    {motionClip:{...motionClip,key:'raw'}},{motionClip:{...motionClip,key:'photo'}}])
    assert.throws(()=>renderVideo({...src,spec:v2,started:1,motionClip,...change}),/Panduan latar foto/);
  const v1={...spec,sceneGuide:'photo-scene-v1'};
  const pinned={...motionClip,version:v1.sceneGuide,outfitFrames:undefined};
  assert.equal(renderVideo({...src,spec:v1,motionClip:pinned,started:1}),pinned);
  assert.throws(()=>renderVideo({...src,spec:v1,motionClip:pinned}));
  assert.throws(()=>renderVideo({...src,spec,motionClip:pinned,started:1}));
  assert.throws(()=>renderVideo({...src,spec:v1,motionClip,started:1}));
  const old={...spec,sceneGuide:undefined};
  assert.throws(()=>renderVideo({...src,spec:old}));
  assert.equal(renderVideo({...src,spec:old,started:1}),src.video);
  assert.equal(renderVideo({...src,spec:v2,motionClip,started:1}),motionClip);
  assert.equal(renderVideo({...src,spec:{revision},motionClip}),src.video);
});

test('Vast startup does not run media or download probes, pre-rental protection stays on',()=>{
  const code=fs.readFileSync(new URL('../server.js',import.meta.url),'utf8');
  assert.doesNotMatch(code,/deliveryCheck|mp4Check|vastStudio\.checkWorkerRoute\(/);
  assert.match(code,/app\.use\('\/api\/vast-worker',vastStudio\.worker\)/);
  const routes=fs.readFileSync(new URL('../vast/routes.js',import.meta.url),'utf8');
  assert.match(routes,/async function preflight\(j\)[\s\S]*?if\(!await checkWorkerRoute\(\)/);
});

test('pre-release leases still serve the exact v1 files, missing v2 readers fail closed',async t=>{
  const {leaseRuntime}=await import('../vast/lease-runtime.js');
  const dir=root(t), j={id:randomUUID()}, folder=path.join(dir,j.id), file=path.join(folder,'lease-runtime.json');
  fs.mkdirSync(folder);
  const data={version:1,job:j.id,manifest:{graph:{},spec:{originalE:true,directE:true}},
    files:{'worker.py':'previous worker','compact_nodes.py':'previous nodes','e_visual.py':'old','motion_nodes.py':'old'}};
  const save=()=>{const bytes=JSON.stringify(data);fs.writeFileSync(file,bytes);j.runtimeHash=hash(bytes);};
  const runtime=leaseRuntime(dir,()=>{throw Error('must not rebuild an active lease');});
  save();
  assert.equal(runtime.get(j,'worker.py'),'previous worker');
  assert.throws(()=>runtime.get(j,'workflow_inputs.py'),/Berkas tidak tersedia/);
  data.version=2;save();
  assert.throws(()=>runtime.get(j,'worker.py'),/belum dapat membaca/);
});

test('Alissonerdx Character Swap v1.1 Native first pass keeps photo and guide separate from model load through final MP4',()=>{
  const dims=[[768,1366,720,1280],[1600,900,1920,1080],[1024,1024,540,960],[740,1998,1280,720]];
  const counts=[6,24,48,120,123,124,125,135,175,176,243,244,360,361,362,363,480,504,719,720,721,1080,1128,1440,2160,2880,3592];
  assert.deepEqual(nativeModels.filter(m=>m.path.startsWith('loras/')).map(m=>m.path),[
    'loras/minimax_h3_dmd_ref2va_8step_turbo_pruned.safetensors',
    'loras/minimax_h3_character_swap_v1.1_ref2va_fro.safetensors']);
  assert.equal(nativeModels.length,8);
  assert.ok(nativeModels.some(m=>m.path==='background_removal/BiRefNet-general.safetensors'));
  assert.doesNotMatch(JSON.stringify(nativeModels),/motion_transfer|akatz|fl2va/i);
  for(const edge of [1080,768])
  for(const [photoWidth,photoHeight,sourceWidth,sourceHeight] of dims)
  for(const frames of counts)for(const hasAudio of [true,false]){
    const src=texturePlan({photoWidth,photoHeight,sourceWidth,sourceHeight,frames,hasAudio});
    const original=structuredClone(src);
    const {spec:s,graph:g}=nativeQuote(src,edge);
    assert.deepEqual(src,original);
    const length=5+Math.ceil((frames-5)/17)*17;
    assert.deepEqual([s.h3Segments,s.h3ModelFrames,s.h3Padding,s.peakFrames],[1,length,length-frames,length]);
    assert.equal(Math.min(s.width,s.height),edge);
    assert.equal(s.native1080,edge===1080);
    assert.deepEqual([s.driverWidth,s.driverHeight],[s.nativeWidth,s.nativeHeight]);
    assert.deepEqual([g.crop.inputs.width,g.crop.inputs.height,g.crop.inputs.x,g.crop.inputs.y],
      [s.width,s.height,Math.floor((s.nativeWidth-s.width)/2),Math.floor((s.nativeHeight-s.height)/2)]);
    assert.ok(s.driverContentWidth<=s.nativeWidth && s.driverContentHeight<=s.nativeHeight);
    const types=Object.values(g).map(n=>n.class_type);
    for(const kind of ['TextGenerate','LoadBackgroundRemovalModel','RemoveBackground','ImageCompositeMasked','VHS_LoadVideo','MiniMaxH3AddGuide','MiniMaxH3ReferenceToVideo','EmptyMiniMaxH3LatentAV',
      'SamplerCustomAdvanced','VantaStoreSegment','VAEDecode','VantaRifeEncode'])assert.equal(types.filter(t=>t===kind).length,1);
    assert.ok(!types.some(t=>/VantaNativeH3Memory|ContextWindows|MotionContext|JoinMatch|TARA|Upscaler|FL2VA|VantaE|SAM3/.test(t)));
    assert.equal(g[320].inputs.frame_load_cap,frames);
    assert.equal(g[320].inputs.skip_first_frames,0);
    assert.equal(g[320].inputs.force_rate,24);
    assert.equal(g[320].inputs.select_every_nth,1);
    assert.deepEqual(g[866].inputs.input,['868',0]);
    assert.equal(g[866].inputs['resize_type.megapixels'],0.5);
    assert.deepEqual(g[868].inputs,{source:['349',0],destination:['grey',0],mask:['mask',0],resize_source:false,x:0,y:0});
    assert.deepEqual(g.grey.inputs,{width:photoWidth,height:photoHeight,color:0x808080,batch_size:1});
    assert.deepEqual(g.mask.inputs,{image:['349',0],bg_removal_model:['bgModel',0],resolution:1024});
    assert.equal(g.bgModel.inputs.bg_removal_name,'BiRefNet-general.safetensors');
    assert.equal(g[349].inputs.image,'photo.png');
    const ref=g[400].inputs,guide=g[81].inputs;
    assert.deepEqual(Object.keys(ref).filter(k=>k.includes('.ref_')),['ref_images.ref_image_0']);
    assert.deepEqual(ref['ref_images.ref_image_0'],['866',0]);
    assert.deepEqual([ref.width,ref.height,ref.length],[s.nativeWidth,s.nativeHeight,length]);
    assert.deepEqual(g[289].inputs,{width:ref.width,height:ref.height,length});
    assert.deepEqual(ref.prompt,['826',0]);
    assert.equal(ref.ref_image_size,'match');
    assert.deepEqual(g[826].inputs.image,['866',0]);
    assert.deepEqual(g[826].inputs.clip,['85',0]);
    assert.match(g[826].inputs.prompt,/body_swap: subject_definitions:.*<Picture 1>/);
    assert.doesNotMatch(JSON.stringify(g),/motion_transfer|native_memory|VHS_SelectEveryNthImage/);
    assert.equal(g[826].inputs.video,undefined);
    assert.deepEqual(guide.positive,['400',0]);
    assert.equal(guide.frame_idx,0);
    assert.deepEqual(guide.latent,['289',0]);
    assert.deepEqual(guide.image,[length===frames?'320':'924',0]);
    if(length>frames){
      assert.deepEqual(g[924].inputs,{image1:['320',0],image2:['tail',0]});
      assert.deepEqual(g.last.inputs,{image:['320',0],batch_index:frames-1,length:1});
      assert.deepEqual(g.tail.inputs,{image:['last',0],amount:length-frames});
    }else assert.equal(g.tail,undefined);
    assert.deepEqual(guide.audio,hasAudio?['863',0]:undefined);
    assert.equal(g[863]?.inputs.duration,hasAudio?frames/24:undefined);
    assert.equal(g[490].inputs.audio,hasAudio);
    for(const [id,from] of [[9,2],[58,9],[64,58],[586,64],[11,586],[181,586]])
      assert.deepEqual(g[id].inputs.model,[String(from),0]);
    for(const id of [64,586]){
      assert.equal(g[id].inputs.strength_model,1);
      assert.equal('loras/'+g[id].inputs.lora_name,nativeModels[id===64?5:6].path);
    }
    assert.deepEqual([g[9].inputs.shift_video,g[9].inputs.shift_audio,g[11].inputs.cfg,g[13].inputs.noise_seed,
      g[181].inputs.steps,g[181].inputs.scheduler,g[15].inputs.sampler_name],[12,3,1,42,8,'simple','euler']);
    assert.deepEqual(g[11].inputs.positive,['81',0]);
    assert.deepEqual(g[14].inputs.latent_image,guide.latent);
    assert.deepEqual(g[22].inputs.av_latent,['14',0]);
    assert.deepEqual(g[45].inputs.samples,['22',0]);
    assert.deepEqual(g.crop.inputs.image,['45',0]);
    assert.deepEqual(g.vast_part_0.inputs,{images:['crop',0],start_frame:0,frame_count:frames,next_start:0});
    assert.deepEqual(g[490].inputs.segments,['vast_part_0',0]);
    assert.equal(g[490].inputs.output_frames,Math.floor(5*frames/2));
    assert.deepEqual(nativeDelivery(g,s),g);
    const small=nativeDelivery(g,s,true);
    assert.equal(small[490].inputs.batch_size,1);
    small[490].inputs.batch_size=g[490].inputs.batch_size;
    assert.deepEqual(small,g);
  }
});

test('Alissonerdx resolution applies to the H3 canvas and the driver, with one full 20s timeline',()=>{
  for(const [photoWidth,photoHeight,w,h] of [[1080,1920,768,1366],[1920,1080,1366,768],
    [864,1152,768,1024],[512,512,768,768],[600,1800,768,1366],[1800,600,1366,768]]){
    const src=texturePlan({photoWidth,photoHeight,sourceWidth:1080,sourceHeight:1920,frames:480,hasAudio:true});
    const full=nativeQuote(src),low=nativeQuote(src,768),s=low.spec;
    assert.deepEqual(full,nativeQuote(src,1080));
    assert.deepEqual([s.width,s.height,s.nativeWidth,s.nativeHeight],[w,h,Math.ceil(w/32)*32,Math.ceil(h/32)*32]);
    assert.deepEqual([s.h3Segments,s.h3ModelFrames,s.outputFrames,s.fps],[1,481,1200,60]);
    assert.equal(s.nativeResolution,768);
    assert.ok(s.driverContentWidth<=w && s.driverContentHeight<=h);
    assert.ok(nativeRows(s)<nativeRows(full.spec));
    const failed=spec=>({state:'failed',failure:'vram',spec,offer:{gpuCount:1,vramClass:32}});
    assert.equal(failedNativeClass(s,[failed(full.spec)]),0);
    assert.equal(failedNativeClass(s,[failed(s)]),32);
    assert.throws(()=>nativeDelivery(full.graph,s),/Alissonerdx/);
    assert.throws(()=>nativeDelivery(low.graph,{...s,nativeResolution:1080}),/Alissonerdx/);
    assert.throws(()=>nativeDelivery(low.graph,{...s,nativeResolution:undefined}),/Alissonerdx/);
    if(photoWidth===1080){
      assert.equal(nativeRows(s),293088);
      assert.deepEqual([s.driverContentWidth,s.driverContentHeight],[768,1366]);
      assert.deepEqual(low.graph[289].inputs,{width:768,height:1376,length:481});
      assert.deepEqual(low.graph[490],full.graph[490]);
    }
  }
});

test('Alissonerdx rejects changes in stored plans before a rental can be created',()=>{
  const input={photoWidth:1080,photoHeight:1920,sourceWidth:1080,sourceHeight:1920,frames:360,hasAudio:true};
  const src=texturePlan(input),{spec,graph}=nativeQuote(src);
  for(const patch of [{sceneGuide:'photo-scene-workflow-v1'},{visualProfile:'e-visual-1'},{h3Segments:3},
    {anchorFrame:0},{motionGuide:'landmarks-workflow-v1'},{revision:singleRevision},{eProfile:singleProfile}]){
    assert.throws(()=>nativeDelivery(graph,{...spec,...patch}),/Alissonerdx/);
  }
  for(const [key,patch] of [[81,{image:['349',0]}],[400,{'ref_videos.ref_video_1':['320',0]}],
    [11,{model:['native_memory',0]}],[181,{model:['64',0]}],[826,{image:['320',0]}],[868,{mask:['349',1]}],[586,{strength_model:0}],[320,{frame_load_cap:124}],[490,{frames:124}]]){
    const edited=structuredClone(graph);
    Object.assign(edited[key].inputs,patch);
    assert.throws(()=>nativeDelivery(edited,spec),/Alissonerdx/);
  }
  assert.throws(()=>nativeQuote(singleQuote(src)));
  assert.throws(()=>nativeQuote(texturePlan({...input,frames:3593})));
});

import {previousNative,motionTransferRevision,nativeRows,failedNativeClass} from '../vast/native-memory.js';
import {createPerformanceHistory} from '../vast/performance.js';

const nativeTest=(frames=480,photoWidth=768,photoHeight=1366,edge=768)=>nativeQuote(texturePlan({
  photoWidth,photoHeight,sourceWidth:360,sourceHeight:640,frames,hasAudio:true}),edge);
const nativeGpu=(spec,gb,id=gb)=>offerInfo({...listing,id,machine_id:id+100,
  gpu_arch:'nvidia',gpu_name:'Card '+gb,gpu_ram:gb*1024,inet_up:500,
  compute_cap:900,cuda_max_good:13,verification:'verified',reliability:.99},spec);
const samplerMemory='ComfyUI: SamplerCustomAdvanced · Allocation on device This error means you ran out of memory on your GPU. TIPS: If the workflow worked before you might have accidentally set the batch_size to a large number.';

test('Alissonerdx only applies VRAM failures from the requested revision',()=>{
  const {spec}=nativeTest();
  const failure=(revision,vramClass)=>({state:'failed',failure:'vram',spec:{...spec,revision},
    offer:{gpuCount:1,vramClass}});
  const unrelated=[previousNative,motionTransferRevision,undefined,'unknown',singleRevision].map(r=>failure(r,48));
  assert.equal(failedNativeClass(spec,unrelated),0);
  const mixed=[failure(spec.revision,24),...unrelated];
  assert.equal(failedNativeClass(spec,mixed),24);
  assert.equal(failedNativeClass(spec,[...mixed,failure(spec.revision,32)]),32);
  assert.equal(failedNativeClass(nativeTest(360).spec,mixed),0);
});

test('Alissonerdx keeps both revisions on history replay in either order, even with identical host and time',t=>{
  const {spec}=nativeTest(),offer=nativeGpu(spec,32);
  const current={spec,offer,started:1000,releasedAt:2000,state:'failed',error:samplerMemory};
  const old={...current,spec:{...spec,revision:previousNative}};
  for(const ordered of [[current,old],[old,current]]){
    const dir=root(t);
    const history=createPerformanceHistory(dir,ordered);
    assert.equal(history.list().length,2);
    assert.equal(failedNativeClass(spec,history.list()),32);
    history.record({...current,charges:.08,chargesAt:3000});
    const restored=createPerformanceHistory(dir,[]).list();
    assert.equal(restored.length,2);
    assert.equal(restored.find(r=>r.spec.revision===previousNative).charges,undefined);
    assert.equal(restored.find(r=>r.spec.revision===spec.revision).charges,.08);
    assert.equal(failedNativeClass(spec,restored),32);
    assert.equal(failedNativeClass(spec,createPerformanceHistory(dir,ordered).list()),32);
  }
});

test('Alissonerdx checks native video rows, history and the actual selection before spending',async t=>{
  const dir=root(t),{spec,graph}=nativeTest();
  const old={...spec,revision:previousNative};
  const small=nativeTest(360).spec;
  assert.equal(nativeRows(spec),293088);
  const hd=nativeTest(480,768,1366,1080).spec;
  assert.equal(nativeRows(hd),579360);
  // Lower bound for the full projection, not a VRAM fit guarantee.
  assert.equal(photoRequirements(spec).vramMB,19056);
  assert.equal(photoRequirements(hd).vramMB,36669);
  assert.equal(nativeGpu(hd,32),null);
  assert.ok(nativeGpu(hd,48));
  assert.equal(nativeRows(old),nativeRows(spec));
  assert.equal(nativeRows(nativeTest(480,1366,768).spec),nativeRows(spec));
  assert.ok(photoRequirements(spec).vramMB>photoRequirements(small).vramMB);
  assert.equal(nativeGpu(spec,16),null);
  let requests=0,stock=[16,24,32,48],rents=0;
  const provider={search:async s=>{requests++;return stock.map(gb=>nativeGpu(s,gb)).filter(Boolean);},
    rent:async()=>{rents++;throw Error('unexpected rental');}};
  const opts={dir,provider,origin:'https://example.org'};
  let jobs=createVastJobs(opts);
  const classes=async s=>(await jobs.marketOptions(randomUUID(),s,60)).choices.map(o=>o.vramClass).sort((a,b)=>a-b);
  const quoteFor=(s,gb=32)=>{
    const offer=nativeGpu(s,gb);
    return jobs.createQuote({spec:s,graph,offer,choices:[offer],photo:{},video:{},maxMinutes:60});
  };
  assert.deepEqual(await classes(spec),[24,32,48]);
  assert.deepEqual(await classes(hd),[48]);
  const previous=quoteFor(old),current=quoteFor(spec),stale=quoteFor(spec);
  await assert.rejects(jobs.generate(previous,1,false,32),/Workflow sudah berubah/);
  // Backfill an existing failed job on startup, including ComfyUI's actual
  // allocation error. No stored performance sample from the old code.
  const file=path.join(dir,current.id,'job.json');
  const finished={...current,state:'failed',started:Date.now()-60000,releasedAt:Date.now()};
  const oldFile=path.join(dir,previous.id,'job.json');
  fs.writeFileSync(oldFile,JSON.stringify({...previous,state:'failed',started:finished.started-120000,
    releasedAt:finished.started-60000,error:samplerMemory}));
  jobs=createVastJobs(opts);
  assert.ok(jobs.performanceHistory().some(r=>r.spec.revision===previousNative && r.failure==='vram'));
  assert.deepEqual(await classes(spec),[24,32,48]);
  assert.deepEqual(await classes(nativeTest(480,1366,768).spec),[24,32,48]);
  assert.deepEqual(await classes(nativeTest(720).spec),[32,48]);
  stock=[32];
  const eligible=await jobs.marketOptions(randomUUID(),spec,60);
  assert.equal(eligible.offer.vramClass,32);
  assert.equal(eligible.offer.comparison.nativeFailedClass,undefined);
  stock=[16,24,32,48];
  for(const patch of [{error:'Dihentikan pemilik'},{error:samplerMemory,leaseExpired:true},
    {error:samplerMemory,definitelyRejected:true},{error:'ComfyUI: SamplerCustomAdvanced · Allocation on device'}]){
    fs.writeFileSync(file,JSON.stringify({...finished,...patch}));
    jobs=createVastJobs(opts);
    assert.deepEqual(await classes(spec),[24,32,48]);
  }
  fs.writeFileSync(file,JSON.stringify({...finished,error:samplerMemory}));
  jobs=createVastJobs(opts);
  assert.deepEqual(await classes(spec),[48]);
  assert.deepEqual(await classes(nativeTest(480,1366,768).spec),[48]);
  assert.deepEqual(await classes(nativeTest(720).spec),[48]);
  assert.deepEqual(await classes(small),[16,24,32,48]);
  const src=texturePlan({photoWidth:768,photoHeight:1366,sourceWidth:360,sourceHeight:640,frames:480,hasAudio:true});
  for(const other of [singleQuote(src),fl2vaQuote(src),textureQuote(src,'original'),
    textureQuote(src,'e-photo-motion-1'),textureQuote(src,'e-shape-motion-1'),motionQuote(src)])
    assert.deepEqual(await classes(other.spec),[16,24,32,48]);
  const renewed=await jobs.generate(jobs.get(stale.id),1,false,32);
  assert.equal(renewed.state,'quoted');
  assert.equal(renewed.offer.vramClass,48);
  assert.equal(renewed.offer.comparison.nativeFailedClass,32);
  assert.equal(renewed.started,undefined);
  fs.rmSync(path.dirname(file),{recursive:true});
  fs.rmSync(path.dirname(oldFile),{recursive:true});
  jobs=createVastJobs(opts);
  stock=[24,32];
  const none=await jobs.marketOptions(randomUUID(),spec,60);
  assert.equal(none.offer,undefined);
  assert.equal(none.availability.nativeFailedClass,32);
  const before=requests;
  await assert.rejects(classes(nativeTest(3592).spec),/melebihi semua kelas/);
  assert.equal(requests,before);
  assert.equal(rents,0);
});

test('Alissonerdx rechecks memory even when another failure arrives during provider confirmation',async t=>{
  const {spec,graph}=nativeTest(),offer=nativeGpu(spec,32);
  const data={spec,graph,offer,choices:[offer],photo:{},video:{},maxMinutes:60};
  let rents=0,pins=0;
  const jobs=createVastJobs({dir:root(t),origin:'https://example.org',pinRuntime:()=>{pins++;},
    provider:{search:async(s,cap,target)=>{
      if(target)jobs.save(other,{state:'releasing',releaseReason:'worker',error:samplerMemory,started:Date.now()-10000});
      return [offer,nativeGpu(spec,48)];
    },rent:async()=>{rents++;throw Error('unexpected rental');}}});
  const j=jobs.createQuote(data),other=jobs.createQuote({...data,offer:nativeGpu(spec,32,99)});
  const result=await jobs.generate(j,1,false,32);
  assert.equal(result.state,'quoted');
  assert.deepEqual(result.choices.map(o=>o.vramClass),[48]);
  assert.match(result.notice,/kehabisan memori/);
  assert.deepEqual([pins,rents],[0,0]);
});
