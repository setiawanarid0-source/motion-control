import test from 'node:test';
import assert from 'node:assert/strict';
import {createHash} from 'node:crypto';
import {execFileSync} from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {Readable} from 'node:stream';
import express from 'express';
import {ojPlan,ojDelivery,ojRevision,ojManifest} from '../vast/openjutsu.js';
import {createVastStudio} from '../vast/routes.js';
import {offerInfo} from '../vast/provider.js';
import {photoRequirements} from '../vast/photo-grid.js';

const input={photoWidth:768,photoHeight:1366,sourceWidth:478,sourceHeight:854,hasAudio:true};
const hash=data=>createHash('sha256').update(data).digest('hex');
const options={workflow:'openjutsu',role:'the singer',resolution:'480p'};
const fixture={id:42,machine_id:64,cpu_arch:'amd64',gpu_arch:'nvidia',num_gpus:1,gpu_name:'RTX 3090',
  gpu_ram:24564,cpu_ram:128*1024,disk_space:140,disk_bw:125,cpu_cores_effective:12,
  inet_down:500,inet_up:500,inet_down_cost:0,inet_up_cost:0,dph_total:.21,reliability:.95,
  verification:'verified',verified:true,rentable:true,rented:false,compute_cap:860,cuda_max_good:13};
const listings=[
  {...fixture,id:41,machine_id:63,gpu_name:'RTX 4090',compute_cap:890,dph_total:.22,inet_down:8000,inet_up:1000,disk_bw:1800},
  {...fixture,id:45,machine_id:89,gpu_name:'Oversized',gpu_ram:128*1024,dph_total:.01},
  {...fixture,id:44,machine_id:88,gpu_name:'A100',compute_cap:800,gpu_ram:80*1024,dph_total:.82,inet_down:1000,inet_up:1000},
  {...fixture,id:43,machine_id:65,gpu_name:'RTX 5090',compute_cap:1200,gpu_ram:32560,dph_total:.63,inet_down:689,inet_up:875,disk_space:320},
  {...fixture,id:48,machine_id:93,gpu_name:'RTX PRO 6000',gpu_ram:96*1024,dph_total:.01},
  {...fixture,id:49,machine_id:94,inet_up:499.9,inet_down:4000,dph_total:.01},
  {...fixture,id:50,machine_id:95,inet_down:499.9,inet_up:4000,dph_total:.01},
  {...fixture,id:46,machine_id:91,inet_down_cost:.01,dph_total:.02},
  {...fixture,id:57,machine_id:97,reliability:.94999,dph_total:.01},
  {...fixture,id:51,machine_id:96,disk_space:139.99,dph_total:.01},
  {...fixture,id:47,machine_id:92,num_gpus:2,dph_total:.01},
  fixture
];
const orderOptions={...options,autoExtend:true};
const terms={...orderOptions,includeAlternatives:true};

for(const feature of ['deps','setup','weights','threads']){
  test('OpenJutsu offline worker · '+feature,()=>{
    execFileSync('python3',['-B','scripts/test-oj-'+feature+'.py'],{stdio:'pipe'});
  });
}

test('Advanced Standard binds one photo, source canvas, adaptive grid and 60 fps export',()=>{
  assert.equal(ojRevision,'openjutsu-advanced-standard.1+vast-rife60.2');
  for(const [duration,n] of [[.25,1],[7,2],[15,4],[21,5],[30,7],[60,14],[120,28]]){
    const {spec,graph}=ojPlan({...input,duration,frames:duration*24,outputFrames:duration*60});
    assert.deepEqual([spec.width,spec.height,spec.h3Segments,spec.outputFrames],[1088,1920,n,duration*60]);
    assert.equal(spec.revision,ojRevision);
    assert.equal(graph[20].class_type,'OJPlan120');
    assert.deepEqual(graph[65].inputs['ref_images.ref_image_0'],['2',0]);
    assert.equal(graph[61].class_type,'H3GreyMannequins');
    assert.deepEqual(graph[83].inputs.video_path,['82',0]);
    assert.deepEqual(graph[84].inputs.job,['83',0]);
    assert.equal(graph[84].class_type,'OJRife60Export');
    assert.equal(Object.keys(graph).length,56);
    const requirements=photoRequirements(spec);
    assert.equal(requirements.ramGiB,64);
    assert.deepEqual([requirements.diskGB,requirements.reliability],[140,.95]);
    assert.equal(Object.hasOwn(requirements,'diskBW'),false);
    assert.equal(offerInfo({...fixture,num_gpus:2},spec),null);
    assert.equal(offerInfo({...fixture,gpu_ram:128*1024},spec),null);
    assert.throws(()=>ojManifest(graph,spec,{gpuCount:2}));
    assert.deepEqual(ojDelivery(graph,spec),graph);
    graph[20].inputs.steps=8;
    assert.throws(()=>ojDelivery(graph,spec));
  }
  assert.throws(()=>ojPlan({...input,duration:121,frames:2904,outputFrames:7260}));
  assert.throws(()=>ojPlan(input,{role:'x\nanother'}));
  assert.throws(()=>ojPlan(input,{resolution:'4k'}));
});

test('a rented pre-fix worker may fetch the updated exporter, stale quotes still require a fresh search',()=>{
  const {graph,spec}=ojPlan({...input,duration:15,frames:360,outputFrames:900});
  for(const digest of ['bf3102d7abeed486d430401c43c6bd3359ad077d0df0215dc7a7d8d1ff18b732',
    '20329eb00701a321aacf76b9e4d57a5c305d56476ddd6cff738b0b514bb1faa5']){
    spec.ojDigest=digest;
    assert.throws(()=>ojDelivery(graph,spec),e=>e.status===409);
    const manifest=ojManifest(graph,spec,{gpuCount:1});
    assert.match(manifest.openjutsu.files['media.py'],/"-vsync", "passthrough"/);
    assert.match(manifest.openjutsu.files['media.py'],/VANTA_FFMPEG_THREADS/);
  }
  assert.throws(()=>ojManifest(graph,{...spec,ojDigest:'f'.repeat(64)},{gpuCount:1}));
  graph[20].inputs.steps=8;
  assert.throws(()=>ojManifest(graph,spec,{gpuCount:1}));
});

function rentalClock(t){
  const realNow=Date.now;
  let now;
  t.mock.method(Date,'now',()=>now??realNow());
  return time=>{now=time;};
}

function harness(t){
  const dir=fs.mkdtempSync(path.join(os.tmpdir(),'vanta-oj-test-'));
  t.after(()=>fs.rmSync(dir,{recursive:true,force:true}));
  const image=path.join(dir,'test.png');
  const ff=(...args)=>execFileSync('ffmpeg',['-nostdin','-v','error','-y','-filter_threads','1',...args]);
  ff('-f','lavfi','-i','color=blue:size=512x512','-frames:v','1','-threads','1',image);
  function video(duration,rate=30,size='96x64'){
    const dest=path.join(dir,'test-'+duration+'-'+rate+'.mp4');
    ff('-f','lavfi','-i','testsrc2=s='+size+':r='+rate,'-f','lavfi','-i','sine=frequency=440:sample_rate=48000',
       '-t',String(duration),'-c:v','libx264','-pix_fmt','yuv420p','-preset','ultrafast','-threads','1',dest);
    return dest;
  }
  const events=[],files=new Map(),inventory=listings.map(row=>({...row})),rented=[],downloads=[];
  let token,output;
  const media={ready:true,putFile:async(key,file)=>{
    const data=fs.readFileSync(file);files.set(key,data);return {key,size:data.length,sha256:hash(data)};
  },download:async(file,dest)=>{downloads.push(file.key);fs.writeFileSync(dest,files.get(file.key));},
    open:async key=>({body:Readable.from([files.get(key)]),contentLength:files.get(key).length}),
    verify:async(file)=>assert.equal(hash(files.get(file.key)),file.sha256)};
  const provider={search:async(spec,cap,target)=>{
      const rows=inventory.filter(row=>row.dph_total<=cap && (!target||row.machine_id===target.machineId))
        .map(row=>offerInfo(row,spec)).filter(Boolean);
      if(inventory.audit)rows.audit=inventory.audit;
      return rows;
    },
    rent:async(o,_label,_url,bearer)=>{assert.equal(o.gpuCount,1);events.push('rent');rented.push(o);token=bearer;return 123;},
    listLabel:async()=>[],charges:async()=>null,destroy:async()=>events.push('release')};
  const results={ready:true,mirror:async(j,{sourceFile})=>{output=fs.readFileSync(sourceFile);events.push('saved');},
    exists:async()=>!!output,open:async()=>({body:Readable.from([output]),contentLength:output.length,contentType:'video/mp4'})};
  const restart=()=>createVastStudio({dataDir:dir,env:{VANTA_VAST_ORIGIN:'https://example.org'},media,results,
    provider,encrypt:String,decrypt:String,watch:false});
  const studio=restart();
  const app=express();
  app.use(express.json());
  app.use('/api/vast-worker',studio.worker);
  app.use('/api/vast',studio.owner);
  app.get('/api/session',(_req,res)=>res.json({accounts:[]}));
  app.use('/api',(_req,res)=>res.json({accounts:[],models:[],tasks:[],restoredIds:[]}));
  app.use(express.static('public'));
  const server=app.listen(0,'127.0.0.1');
  t.after(()=>{server.closeAllConnections();server.close();});
  return {image,video,events,files,studio,restart,inventory,rented,downloads,get auth(){return {Authorization:'Bearer '+token};},
    async start(){
      if(!server.listening)await new Promise(resolve=>server.once('listening',resolve));
      return 'http://127.0.0.1:'+server.address().port;
    }};
}

async function ownerApi(t){
  const h=harness(t),root=await h.start(),api=root+'/api/vast/';
  const headers={'X-Vanta-Action':'vast'};
  const post=(url,json)=>fetch(api+url,{method:'POST',headers:{...headers,'Content-Type':'application/json'},body:JSON.stringify(json)});
  const upload=async data=>{
    const form=new FormData();
    for(const [key,value] of Object.entries(options))form.set(key,value);
    form.set('photo',new Blob([fs.readFileSync(h.image)],{type:'image/png'}),'p.png');
    form.set('video',new Blob([data],{type:'video/mp4'}),'v.mp4');
    const res=await fetch(api+'sources?workflow=openjutsu',{method:'POST',headers,body:form});
    const receipt=await res.json();
    assert.equal(res.status,201,JSON.stringify(receipt));
    return receipt;
  };
  const quote=async(sourceId,changes={})=>{
    const res=await post('quotes',{...terms,sourceId,...changes});
    const job=await res.json();
    assert.equal(res.status,201,JSON.stringify(job));
    assert.equal(job.autoExtend,true);
    return job;
  };
  const worker=(id,url,body)=>fetch(root+'/api/vast-worker/'+id+'/'+url,{method:'POST',
    headers:{...h.auth,'Content-Type':'application/json'},body:JSON.stringify(body)});
  const history=async()=>{
    const res=await fetch(api+'openjutsu/history');
    assert.equal(res.status,200);
    return res.json();
  };
  return {h,root,api,post,upload,quote,worker,history};
}

function unprobed(x){
  assert.equal(x.openJutsu,true);
  assert.equal(x.unprobed,true);
  for(const key of ['duration','frames','width','height','h3Segments','outputFrames'])
    assert.equal(x[key]??null,null,key);
}
function hourlyOnly(job){
  assert.equal(job.autoExtend,true);
  assert.equal(job.forecast??null,null);
  assert.equal(job.maxHour,null);
  assert.equal(Object.hasOwn(job,'maxBudget'),false);
  for(const offer of [job.offer,...(job.choices||[])]){
    assert.equal(typeof offer.hour,'number');
    for(const key of ['estimatedSeconds','estimatedCost','estimate','setupMinutes','renderMinutes','recommendation'])
      assert.equal(offer[key]??null,null,key);
  }
}

test('OpenJutsu needs no price or time input and never silently drops an old price limit',async t=>{
  const {h,upload,api,post,history}=await ownerApi(t);
  const source=await upload(fs.readFileSync(h.video(.5)));
  const restored=await (await fetch(api+'sources/'+source.id)).json();
  unprobed(restored);
  const minimal={workflow:'openjutsu',sourceId:source.id,autoExtend:true};
  const response=await post('quotes',minimal);
  const quote=await response.json();
  assert.equal(response.status,201,JSON.stringify(quote));
  hourlyOnly(quote);
  assert.equal(quote.maxMinutes,60);
  assert.equal(quote.spec.resolution,'1080p');
  assert.deepEqual(quote.choices.map(x=>x.hour),[.21,.63,.82]);
  for(const legacy of [{maxBudget:.35},{maxHour:.20},{maxBudget:1,maxHour:.7,maxMinutes:30}]){
    const response=await post('quotes',{...minimal,...legacy});
    assert.equal(response.status,409,await response.text());
    const order=await post('jobs/'+quote.id+'/generate',{workflow:'openjutsu',autoExtend:true,offerId:42,...legacy});
    assert.equal(order.status,409,await order.text());
  }
  for(const maxMinutes of [0,-1,1.5,'invalid']){
    const response=await post('quotes',{...minimal,maxMinutes});
    assert.equal(response.status,400,await response.text());
  }
  // A tab with an old capped quote must explicitly re-search. Even a refresh
  // must not turn it into a new quote with silently discarded limits.
  const saved=h.studio.jobs.get(quote.id);
  for(const legacy of [{maxBudget:.25,maxHour:null},{maxBudget:undefined,maxHour:.3}]){
    h.studio.jobs.save(saved,legacy);
    for(const refreshOnly of [true,false]){
      const response=await post('jobs/'+quote.id+'/generate',{workflow:'openjutsu',autoExtend:true,offerId:42,refreshOnly});
      assert.equal(response.status,409,await response.text());
    }
  }
  // Keep only unsuitable, oversized or multi-GPU hosts.
  h.inventory.splice(0,h.inventory.length,...h.inventory.filter(row=>row.id>=45));
  const rejected=await post('quotes',{...terms,sourceId:source.id});
  assert.equal(rejected.status,200);
  const job=await rejected.json();
  assert.equal(job.state,'no_match');
  assert.equal(job.offer,undefined);
  assert.deepEqual(job.alternatives,[]);
  const noMatch=await post('quotes',minimal);
  assert.equal(noMatch.status,409);
  assert.doesNotMatch((await noMatch.json()).error,/anggaran|batas tarif/i);
  assert.deepEqual(h.events,[]);
  assert.equal((await history()).total,0);
});

test('OpenJutsu rejects stale clients and quotes that never authorized automatic extensions',async t=>{
  const {h,upload,quote,post}=await ownerApi(t);
  const {id:sourceId}=await upload(fs.readFileSync(h.video(.5)));
  const q=await quote(sourceId);
  const order='jobs/'+q.id+'/generate';
  const request={...orderOptions,offerId:42,quoteVersion:q.quoteVersion};
  for(const autoExtend of [undefined,false,null,1,'true']){
    const rejected=await post('quotes',{...terms,sourceId,autoExtend});
    assert.equal(rejected.status,409,await rejected.text());
    for(const refreshOnly of [true,false]){
      const res=await post(order,{...request,autoExtend,refreshOnly});
      assert.equal(res.status,409,await res.text());
    }
  }
  const refreshed=await post(order,{...request,refreshOnly:true});
  assert.equal(refreshed.status,200);
  const fresh=await refreshed.json();
  assert.equal(fresh.autoExtend,true);
  assert.equal(fresh.quoteVersion,q.quoteVersion+1);
  const old=h.studio.jobs.get(q.id);
  h.studio.jobs.save(old,{autoExtend:undefined});
  for(const refreshOnly of [true,false]){
    const res=await post(order,{...request,quoteVersion:fresh.quoteVersion,refreshOnly});
    assert.equal(res.status,409,await res.text());
  }
  assert.deepEqual(h.events,[]);
  assert.equal(old.started,undefined);

  // A duplicate Generate from the new UI must leave a pre-upgrade rental
  // on its original manual terms, with its existing decision still usable.
  const deadline=Date.now()+4*60000;
  h.studio.jobs.save(old,{state:'render',started:deadline-60*60000,deadline,instance:123});
  const retried=await post(order,{...request,quoteVersion:fresh.quoteVersion});
  assert.equal(retried.status,202);
  const current=await retried.json();
  assert.ok(!current.autoExtend && !current.leaseNotice);
  assert.equal(current.decision.deadline,deadline);
  const manual=await post('jobs/'+q.id+'/decision',{action:'extend',deadline});
  assert.equal(manual.status,200);
  assert.equal((await manual.json()).deadline,deadline+10*60000);
  assert.deepEqual(h.events,[]);
});

test('HTTP explicitly selecting 16 GB keeps the 1080p OpenJutsu and RIFE graph on a mocked worker',async t=>{
  const {h,root,upload,quote,post}=await ownerApi(t);
  const small={...fixture,id:61,machine_id:101,gpu_name:'RTX 5080',compute_cap:1200,
    gpu_ram:16376,dph_total:.18,cpu_ram:64*1024,cpu_cores_effective:undefined};
  h.inventory.push(small,{...small,id:62,machine_id:102,dph_total:.14,cpu_ram:65535},
    {...small,id:63,machine_id:103,dph_total:.13,cpu_ram:undefined});
  const source=await upload(fs.readFileSync(h.video(.5)));
  const q=await quote(source.id,{resolution:'1080p'});
  assert.deepEqual(q.choices.map(o=>[o.vramClass,o.id]),[[16,61],[24,42],[32,43],[80,44]]);
  assert.equal(q.choices[0].comparison.eligible,1);
  assert.equal(q.choices[0].ram,64);
  const order='jobs/'+q.id+'/generate';
  const request={...orderOptions,quoteVersion:q.quoteVersion,resolution:'1080p'};
  assert.equal((await post(order,request)).status,409);
  assert.deepEqual(h.events,[]);
  const response=await post(order,{...request,offerId:61});
  const result=await response.json();
  assert.equal(response.status,202,JSON.stringify(result));
  assert.deepEqual(h.rented.map(o=>[o.id,o.vramClass,o.disk,o.ram]),[[61,16,140,64]]);
  const manifest=await (await fetch(root+'/api/vast-worker/'+q.id+'/manifest',{headers:h.auth})).json();
  assert.equal(manifest.spec.resolution,'1080p');
  assert.equal(manifest.graph[20].inputs.resolution,'1080p');
  assert.equal(manifest.graph[61].class_type,'H3GreyMannequins');
  assert.equal(manifest.graph[84].class_type,'OJRife60Export');
  assert.equal(manifest.models.length,7);
});

test('OpenJutsu refreshes stale RAM quotes and requires 64 GiB again at rental time',async t=>{
  const {h,upload,quote,post}=await ownerApi(t);
  const source=await upload(fs.readFileSync(h.video(.5)));
  const row=h.inventory.find(r=>r.id===42);
  for(const stale of [true,false]){
    for(const ram of [undefined,62.9,65535/1024]){
      row.cpu_ram=65536;
      const q=await quote(source.id);
      if(stale){
        const saved=h.studio.jobs.get(q.id);
        const choices=saved.choices.map(o=>o.id===42?{...o,ram}:o);
        h.studio.jobs.save(saved,{choices,offer:choices[0]});
      }else row.cpu_ram=ram==null?undefined:ram*1024;
      const response=await post('jobs/'+q.id+'/generate',{...orderOptions,offerId:42,quoteVersion:q.quoteVersion});
      const fresh=await response.json();
      assert.equal(response.status,200,JSON.stringify(fresh));
      assert.equal(fresh.state,'quoted');
      assert.equal(fresh.quoteVersion,q.quoteVersion+1);
      assert.ok(fresh.choices.every(o=>o.ram>=64));
      assert.equal(fresh.choices[0].id,stale?42:41);
      assert.deepEqual(h.events,[]);
    }
  }
});

test('HTTP raw staging, explicit VRAM choice, worker timeline, verified MP4 and persistent measurements',async t=>{
  const setTime=rentalClock(t);
  const {h,root,api,post,upload,quote,worker,history}=await ownerApi(t);
  const selectedHost=h.inventory.find(row=>row.id===43);
  Object.assign(selectedHost,{cpu_ram:64*1024,cpu_cores_effective:4});
  const original=fs.readFileSync(h.video(.5));
  let q;
  // Both input files are stored unmodified. Neither the initial quote nor a changed
  // role/resolution may run the Railway ffmpeg/ffprobe media pipeline.
  const oldPath=process.env.PATH;
  try{
    process.env.PATH=path.dirname(h.image);
    const source=await upload(original);
    unprobed(source);
    assert.equal(h.files.size,2);
    for(const data of [original,fs.readFileSync(h.image)])
      assert.ok([...h.files.values()].some(file=>file.equals(data)));
    q=await quote(source.id);
    unprobed(q.spec);
    assert.equal(q.spec.revision,ojRevision);
    hourlyOnly(q);
    assert.deepEqual(q.choices.map(x=>[x.vramClass,x.id]),[[24,42],[32,43],[80,44]]);
    assert.deepEqual(q.choices.map(x=>[x.name,x.computeCap,x.down,x.up]),
      [['RTX 3090',860,500,500],['RTX 5090',1200,689,875],['A100',800,1000,1000]]);
    assert.deepEqual(q.choices.map(x=>[x.disk,x.diskBW,x.reliability]),[[140,125,.95],[140,125,.95],[140,125,.95]]);
    assert.deepEqual([q.choices[1].ram,q.choices[1].cores],[64,4]);
    assert.equal(q.choices[0].comparison.eligible,2);
    const switched=await quote(source.id,{role:'new role',resolution:'1080p'});
    unprobed(switched.spec);
    assert.equal(switched.spec.role,'new role');
    assert.equal(switched.spec.resolution,'1080p');
    assert.equal(switched.spec.requirements.diskGB,140);
    assert.equal(Object.hasOwn(switched.spec.requirements,'diskBW'),false);
    assert.equal(switched.spec.requirements.ramGiB,64);
    assert.equal(switched.spec.requirements.reliability,.95);
    assert.equal(h.files.size,2);
    assert.deepEqual(h.downloads,[]);
  }finally{process.env.PATH=oldPath}
  const order='jobs/'+q.id+'/generate';
  for(const invalid of [{offerId:42,autoExtend:true},{...orderOptions,offerId:42,role:'wrong'},
    {...orderOptions,offerId:42,resolution:'736p'},orderOptions,{...orderOptions,offerId:41},{...orderOptions,offerId:45},
    {...orderOptions,offerId:48},{...orderOptions,offerId:49},{...orderOptions,offerId:50},
    {...orderOptions,offerId:46},{...orderOptions,offerId:51},{...orderOptions,offerId:57}]){
    const response=await post(order,invalid);
    assert.equal(response.status,409,await response.text());
  }
  assert.deepEqual(h.events,[]);
  // Select the second class. The first displayed class must not be used implicitly.
  // The CPU count may disappear between search and recheck. RAM remains mandatory.
  delete selectedHost.cpu_cores_effective;
  const started=await post(order,{...orderOptions,offerId:43});
  const lease=await started.json();
  assert.equal(started.status,202,JSON.stringify(lease));
  assert.equal(lease.offer.vramClass,32);
  assert.equal(lease.offer.hour,.63);
  assert.equal(lease.deadline-lease.started,60*60000);
  hourlyOnly(lease);
  // The 320 GB host must get only the 140 GB allocation quoted to the owner.
  assert.deepEqual(h.rented.map(x=>[x.id,x.disk,x.diskBW,x.reliability]),[[43,140,125,.95]]);
  assert.deepEqual(h.events,['rent']);
  const remote=root+'/api/vast-worker/'+q.id+'/';
  assert.equal((await fetch(remote+'manifest')).status,403);
  const manifest=await (await fetch(remote+'manifest',{headers:h.auth})).json();
  unprobed(manifest.spec);
  assert.equal(manifest.downMbps,689);
  for(const code of ['ojinputs','ojtools','ojparallel','ojinstall']){
    assert.equal((await worker(q.id,'startup/'+code,{})).status,204);
    assert.equal(h.studio.jobs.get(q.id).startup,code);
  }
  const setup={total:8,done:8,cached:0,bytes:100000,parallel:3,
    ojMetrics:{toolsMs:7200,earlyProbeMs:600,modelDelayMs:1500,firstByteMs:222}};
  assert.equal((await worker(q.id,'heartbeat',setup)).status,204);
  assert.equal(h.studio.jobs.get(q.id).preparation.parallel,3);
  for(const [role,bytes] of [['photo',fs.readFileSync(h.image)],['video',original]]){
    assert.equal(manifest[role].sha256,hash(bytes));
    const stream=await fetch(remote+role,{headers:h.auth});
    assert.equal(stream.status,200);
    assert.deepEqual(Buffer.from(await stream.arrayBuffer()),bytes);
  }
  assert.equal(manifest.graph[20].inputs.roles,options.role);
  assert.equal(manifest.graph[20].inputs.resolution,options.resolution);
  assert.equal(manifest.graph[14].inputs.file,'guide.mp4');assert.equal(manifest.graph[2].inputs.image,'photo.png');
  assert.equal(manifest.models.length,7);
  assert.ok(manifest.openjutsu.files['engine.py'].includes('H3AdvancedSwapPlan'));
  assert.equal(manifest.graph[490],undefined);
  const send=data=>fetch(remote+'result',{method:'PUT',headers:{...h.auth,'x-content-sha256':hash(data),'content-type':'video/mp4'},body:data});
  const output=fs.readFileSync(h.video(.5,60,'704x480'));
  assert.equal((await send(output)).status,409);
  assert.equal(h.studio.jobs.get(q.id).upload??null,null);
  for(const stage of ['render','rife']){
    const message=await worker(q.id,'event',{stage,progress:{value:2,max:6,segment:1,segments:1}});
    assert.ok(message.ok);
    const job=(await (await fetch(api+'jobs')).json()).jobs.find(j=>j.id===q.id);
    assert.equal(job.state,stage);assert.equal(job.progress.value,2);
    hourlyOnly(job);
  }
  const source={photoWidth:512,photoHeight:512,sourceWidth:96,sourceHeight:64,sourceFps:30,
    sourceFrames:15,hasAudio:true,duration:.5,frames:12,outputFrames:30};
  const {width,height,h3Segments,h3ModelFrames,h3Padding,peakFrames}=ojPlan(source,options).spec;
  const ojInput={...source,width,height,h3Segments,h3ModelFrames,h3Padding,peakFrames};
  for(const invalid of [{duration:121},{width:width+32},{frames:2881},{outputFrames:240}]){
    const response=await worker(q.id,'heartbeat',{ojInput:{...ojInput,...invalid}});
    assert.equal(response.status,422,await response.text());
  }
  assert.equal((await send(output)).status,409);
  const ojMetrics={samMs:340,h3Ms:1200,h3SegmentsMs:[1200],peakVramMiB:20480,
    modelBytes:100000,modelMs:1000,private:'not-saved'};
  const heartbeat=await worker(q.id,'heartbeat',{ojInput,ojMetrics});
  assert.equal(heartbeat.status,204,await heartbeat.text());
  // A retry may repeat the same measurements but cannot change the binding.
  assert.equal((await worker(q.id,'heartbeat',{ojInput})).status,204);
  assert.equal((await worker(q.id,'heartbeat',{ojInput:{...ojInput,sourceFps:60}})).status,422);
  const updated=h.studio.jobs.get(q.id);
  assert.deepEqual([updated.spec.width,updated.spec.height,updated.spec.outputFrames],[704,480,30]);
  assert.equal(updated.spec.resolution,options.resolution);
  // Complete an extension with the browser closed. Worker heartbeats arriving
  // at the same boundary must not add two windows or rent a second instance.
  setTime(lease.deadline-10000);
  assert.ok((await worker(q.id,'event',{stage:'rife',progress:{value:5,max:6}})).ok);
  assert.equal((await post('jobs/'+q.id+'/decision',{action:'extend',deadline:lease.deadline})).status,409);
  setTime(lease.deadline);
  for(let i=0;i<2;i++)assert.equal((await worker(q.id,'heartbeat',{})).status,204);
  assert.equal(updated.deadline,lease.deadline+10*60000);
  assert.equal(updated.extensions,1);
  assert.deepEqual(h.events,['rent']);
  setTime(lease.deadline+60000);
  assert.equal((await send(fs.readFileSync(h.video(.5,24,'704x480')))).status,422);
  const receipt=await send(output);
  assert.equal(receipt.status,200,await receipt.text());
  const saved=await fetch(api+'jobs/'+q.id+'/video?download=1');
  assert.match(saved.headers.get('content-disposition'),/OpenJutsu/);
  assert.deepEqual(Buffer.from(await saved.arrayBuffer()),output);
  assert.deepEqual(h.events,['rent','saved','release']);
  assert.equal(h.studio.jobs.get(q.id).state,'done');
  assert.equal(updated.releasedAt,lease.deadline+60000);
  assert.equal(h.studio.jobs.publicJob(updated).leaseNotice,null);
  const result=await history();
  assert.equal(result.total,1);
  const [record]=result.records;
  assert.equal(record.state,'done');
  assert.equal(record.verified,true);
  assert.ok(record.releasedAt>=record.started);
  assert.equal(record.offer.vramClass,32);
  assert.deepEqual([record.offer.disk,record.offer.diskBW,record.offer.reliability],[140,125,.95]);
  assert.equal(record.offer.hour,.63);
  assert.equal(record.maxBudget,undefined);
  assert.equal(record.spec.revision,ojRevision);
  assert.equal(record.spec.outputFrames,30);
  assert.deepEqual([record.spec.sourceWidth,record.spec.sourceHeight,record.spec.sourceFps],[96,64,30]);
  assert.deepEqual(record.metrics.h3SegmentsMs,[1200]);
  assert.equal(record.metrics.samMs,340);
  assert.equal(record.preparation.parallel,3);
  for(const [name,time] of Object.entries(setup.ojMetrics))assert.equal(record.metrics[name],time);
  assert.equal(record.metrics.peakVramMiB,20480);
  assert.equal(record.metrics.downloadMbps,.8);
  assert.doesNotMatch(JSON.stringify(record),/not-saved|the singer|p\.png|v\.mp4/);
  assert.equal(h.restart().jobs.ojHistory().records[0].state,'done');
});

test('a higher hourly rate requires another explicit choice, including above the old $0.40 ceiling',async t=>{
  const {h,upload,quote,post}=await ownerApi(t);
  const source=await upload(fs.readFileSync(h.video(.5)));
  const q=await quote(source.id);
  const order='jobs/'+q.id+'/generate';
  h.inventory.find(row=>row.id===44).dph_total=.88;
  const response=await post(order,{...orderOptions,offerId:44,quoteVersion:q.quoteVersion});
  const fresh=await response.json();
  assert.equal(response.status,200,JSON.stringify(fresh));
  hourlyOnly(fresh);
  assert.equal(fresh.quoteVersion,q.quoteVersion+1);
  assert.equal(fresh.choices.find(o=>o.id===44).hour,.88);
  assert.equal((await post(order,{...orderOptions,offerId:44,quoteVersion:q.quoteVersion})).status,409);
  assert.deepEqual(h.events,[]);
});

test('stale class refresh, mandatory single-class selection, optional lease duration and failed worker telemetry',async t=>{
  const {h,upload,quote,post,worker,history}=await ownerApi(t);
  const source=await upload(fs.readFileSync(h.video(.5)));
  const q=await quote(source.id,{maxMinutes:90});
  const order='jobs/'+q.id+'/generate';
  // Simulate a disappearance between search and confirmation.
  h.inventory.splice(0,h.inventory.length,{...fixture});
  const replaced=await post(order,{...orderOptions,offerId:43,quoteVersion:q.quoteVersion});
  const fresh=await replaced.json();
  assert.equal(replaced.status,200,JSON.stringify(fresh));
  assert.equal(fresh.state,'quoted');
  assert.equal(fresh.quoteVersion,q.quoteVersion+1);
  assert.deepEqual(fresh.choices.map(x=>x.id),[42]);
  for(const stale of [{quoteVersion:fresh.quoteVersion},{quoteVersion:q.quoteVersion,offerId:42},
    {offerId:42},{quoteVersion:fresh.quoteVersion,offerId:43}]){
    const response=await post(order,{...orderOptions,...stale});
    assert.equal(response.status,409,await response.text());
  }
  assert.deepEqual(h.events,[]);
  const start=await post(order,{...orderOptions,offerId:42,quoteVersion:fresh.quoteVersion});
  const lease=await start.json();
  assert.equal(start.status,202,JSON.stringify(lease));
  hourlyOnly(lease);
  assert.equal(lease.deadline-lease.started,90*60000);
  assert.ok((await worker(q.id,'event',{stage:'setup'})).ok);
  const failure=await worker(q.id,'event',{stage:'failed',detail:'Input rejected',
    ojMetrics:{inputMs:819,probeMs:17,failureCode:'input'}});
  assert.ok(failure.ok);
  assert.deepEqual(h.events,['rent','release']);
  const {total,records:[record]}=await history();
  assert.equal(total,1);assert.equal(record.state,'failed');assert.ok(record.releasedAt);
  assert.equal(record.metrics.inputMs,819);
  assert.equal(record.failure.stage,'setup');
  assert.equal(h.restart().jobs.ojHistory().records[0].state,'failed');
});

test('mobile OpenJutsu keeps inputs, drops stale offers, discloses auto-renewal and shows lease notices',
  {skip:!process.env.VANTA_TEST_CHROMIUM},async t=>{
    const {chromium}=await import('playwright-core');
    const setTime=rentalClock(t);
    const h=harness(t),url=await h.start();
    const browser=await chromium.launch({executablePath:process.env.VANTA_TEST_CHROMIUM,headless:true,args:['--no-sandbox','--disable-dev-shm-usage']});
    t.after(()=>browser.close());
    const page=await browser.newPage({viewport:{width:412,height:900}});
    await page.clock.install();
    page.setDefaultTimeout(15000);
    const errors=[];
    page.on('pageerror',err=>errors.push(err.message));
    await page.route('**/*',route=>route.request().url().startsWith(url)?route.continue():route.abort());
    await page.goto(url+'/?workflow=openjutsu');
    assert.equal(await page.locator('[data-workflow="vastOpenJutsu"]').getAttribute('aria-pressed'),'true');
    assert.ok(await page.locator('#runningHubControls').isHidden());
    await page.locator('#referenceImage').setInputFiles(h.image);
    await page.locator('#videoReference').setInputFiles(h.video(7));
    const noPriceInputs=async()=>{
      for(const id of ['vastBudget','vastMinutes','vastHour']){
        assert.ok(await page.locator('#'+id).isHidden(),id);
        assert.ok(await page.locator('#'+id).isDisabled(),id);
      }
      assert.ok(await page.locator('#vastAkatzGuide').isHidden());
      assert.doesNotMatch(await page.locator('#vastControls').innerText(),/isi batas biaya|batas biaya total|tarif maksimum|USD per video/i);
    };
    const noCaps=data=>{
      for(const key of ['maxBudget','maxHour'])assert.equal(Object.hasOwn(data,key),false,key);
      assert.equal(data.autoExtend,true);
    };
    await noPriceInputs();
    assert.equal(await page.locator('#vastOjSize').inputValue(),'1080p');
    assert.ok(await page.locator('#vastOjMinutes').isHidden());
    assert.match(await page.locator('#vastOjLease summary').innerText(),/60/);
    assert.match(await page.locator('#vastOjLeaseHint').textContent(),/otomatis.*10 menit/i);
    const requirements=await page.locator('#vastOjRequirements').textContent();
    assert.match(requirements,/VRAM 16 GB atau 24 GB hingga di bawah 96 GB/);
    assert.match(requirements,/Semua kelas GPU memerlukan RAM sistem minimal 64 GiB/);
    assert.match(requirements,/CUDA ≥ 13 · Compute Capability ≥ 8\.0/);
    assert.match(requirements,/keandalan (?:≥|minimal) 95%/i);
    assert.match(requirements,/Alokasi disk 140 GB\./);
    assert.doesNotMatch(requirements,/kecepatan baca|MB\/detik/i);
    assert.doesNotMatch(requirements,/\bCPU\b|2\.000 Mbps|cadangan|[25]00 Mbps/i);
    assert.equal(await page.locator('#vastOjRequirements').evaluate(d=>d.open),false);
    const network=page.locator('#vastOjSettings #vastOjNetwork');
    assert.ok(await network.isVisible());
    assert.equal(await network.innerText(),'Unduh dan unggah masing-masing minimal 500 Mbps. Transfer gratis dua arah.');
    assert.equal(await page.locator('#vastSearch').innerText(),'Cari GPU');
    const generate=page.locator('#vastGenerate');
    const offers=page.locator('#vastOjList input[name="vastOjOffer"]');
    async function searchAndChoose(vram,minutes=60,extra=[]){
      const response=page.waitForResponse(res=>res.url().endsWith('/quotes'));
      await page.locator('#vastSearch').click();
      const result=await response;
      noCaps(result.request().postDataJSON());
      assert.equal(result.status(),201,await result.text());
      assert.equal((await result.json()).maxMinutes,minutes);
      await offers.first().waitFor();
      assert.deepEqual(await offers.evaluateAll(nodes=>nodes.map(n=>[n.dataset.vram,n.value])),
        [...extra,['24','42'],['32','43'],['80','44']]);
      assert.equal(await page.locator('#vastOjList input:checked').count(),0);
      assert.ok(await generate.isHidden());
      assert.doesNotMatch(await page.locator('#vastOjList').textContent(),/tercepat|paling hemat|paling seimbang|estimasi waktu/i);
      await page.locator('#vastOjList input[data-vram="'+vram+'"]').check();
      await generate.waitFor();
      await noPriceInputs();
      assert.match(await page.locator('#vastSpecs').innerText(),new RegExp(minutes+' menit'));
      const note=page.locator('#vastLeaseNote');
      assert.ok(await note.isVisible());
      assert.match(await note.innerText(),/perpanjangan otomatis.*10 menit/i);
    }
    const small={...fixture,id:61,machine_id:106,gpu_name:'RTX 4080',compute_cap:890,gpu_ram:15800,
      cpu_ram:65536,cpu_cores_effective:undefined,dph_total:.17};
    h.inventory.push(small,{...small,id:62,machine_id:107,gpu_ram:16384,dph_total:.12,inet_up_cost:.001});
    await searchAndChoose(16,60,[['16','61']]);
    assert.match(await page.locator('#vastSelection').innerText(),/Pilihan Anda · 16 GB VRAM/);
    assert.match(await page.locator('#vastGpuName').innerText(),/RTX 4080/);
    assert.match(await page.locator('#vastOjList label').filter({hasText:'16 GB VRAM'}).innerText(),/RAM 64 GiB/);
    assert.match(await page.locator('#vastOjList label').filter({hasText:'16 GB VRAM'}).innerText(),/1080p belum teruji.*VRAM habis/);
    assert.equal(h.events.length,0);
    h.inventory.splice(-2);
    h.inventory.audit={received:listings.length,compatible:4,incomplete:true,failed:1,rejected:{ram:2}};
    Object.assign(h.inventory.find(row=>row.id===42),{cpu_ram:64*1024,cpu_cores_effective:4});
    await searchAndChoose(24);
    assert.match(await page.locator('#vastLeaseNote').innerText(),/0,035 per 10 menit/);
    assert.match(await page.locator('#vastOjCoverage').innerText(),/Hasil sebagian.*4 dari 12 penawaran yang dikirim Vast\.ai/);
    assert.match(await page.locator('#vastOjCoverage').innerText(),/2 penawaran .*RAM di bawah 64 GiB/);
    assert.doesNotMatch(await page.locator('#vastOjCoverage').innerText(),/cadangan/);
    assert.match(await page.locator('#vastGpuName').textContent(),/RTX 3090/);
    assert.match(await page.locator('#vastHardware').textContent(),/Compute Capability 8\.6 · CUDA 13/);
    assert.match(await page.locator('#vastHardware').textContent(),/OpenJutsu/);
    assert.match(await page.locator('#vastHardware').textContent(),/64 GiB RAM · 4 vCPU/);
    assert.match(await page.locator('#vastHardware').textContent(),/140 GB · baca 125 MB\/detik/);
    assert.match(await page.locator('#vastHardware').textContent(),/Keandalan95% · terverifikasi/);
    assert.equal(h.files.size,2);assert.equal(h.events.length,0);
    // An old quote must not authorize a new automatic lease, even at the same rate.
    await page.route('**/api/vast/quotes',async route=>{
      const response=await route.fetch(),json=await response.json();
      delete json.autoExtend;
      await route.fulfill({response,json});
    },{times:1});
    await page.locator('#vastSearch').click();
    await page.locator('#vastFeedback').filter({hasText:'Cari GPU lagi'}).waitFor();
    assert.ok(await generate.isHidden());
    assert.equal(await offers.count(),0);
    assert.equal(h.events.length,0);
    await page.route('**/api/vast/quotes',route=>route.fulfill({status:429,json:{error:'busy'}}),{times:1});
    await page.locator('#vastSearch').click();
    await page.locator('#vastFeedback').filter({hasText:'membatasi permintaan'}).waitFor();
    assert.ok(await generate.isHidden());
    h.inventory.length=0;
    for(const [scan,summary,detail] of [
      [{received:0,compatible:0},/belum mengirim penawaran/],
      [{received:0,compatible:0,otherRates:{checked:64,paid:60,missing:4}},
        /64 penawaran.*gratis untuk transfer dua arah/,/60 mengenakan biaya transfer dan 4 belum mencantumkan/],
      [{received:1,compatible:0,closest:{vramClass:80,down:450,up:2000,required:500},
        otherRates:{checked:64,paid:64,missing:0}},/unduh.*80 GB.*450 Mbps.*500 Mbps/,/64 penawaran.*64 mengenakan biaya/],
      [{received:1,compatible:0,closest:{vramClass:32,down:2000,up:499.99,required:500,direction:'up'}},
        /unggah.*32 GB.*499,99 Mbps.*500 Mbps/],
      [{received:0,compatible:0,failed:2,incomplete:true},/Hasil sebagian/,/2 permintaan.*gagal/],
      [{received:0,compatible:0,failed:1,throttled:true},/Hasil sebagian/,/membatasi pencarian/],
      [{received:19,compatible:0,rejected:{network:14,transfer:5}},/19 penawaran/,/14 .*jaringan.*5 .*transfer/],
      [{received:2,compatible:0,rejected:{ram:2}},/2 penawaran/,/2 tidak mencantumkan RAM atau memiliki RAM di bawah 64 GiB/]
    ]){
      h.inventory.audit=scan;
      await page.locator('#vastSearch').click();
      await page.locator('#vastFeedback').filter({hasText:summary}).waitFor();
      if(detail)assert.match(await page.locator('#vastOptions').innerText(),detail);
      assert.ok(await page.locator('#vastRounds').isHidden());
      assert.ok(await page.locator('#vastStopSearch').isHidden());
      assert.ok(await generate.isHidden());
    }
    assert.equal(h.events.length,0);
    delete h.inventory.audit;
    h.inventory.push(...listings.map(row=>({...row})));
    const missingDetails=h.inventory.find(row=>row.id===43);
    delete missingDetails.cpu_cores_effective;
    delete missingDetails.disk_bw;
    // Quotes from before the RAM minimum must not enable Generate.
    await page.route('**/api/vast/quotes',async route=>{
      const response=await route.fetch(),json=await response.json();
      json.choices.forEach((o,i)=>{o.ram=[62.9,undefined,65535/1024][i];});
      json.offer=json.choices[0];
      await route.fulfill({response,json});
    },{times:1});
    await page.locator('#vastSearch').click();
    await page.locator('#vastFeedback').filter({hasText:'RAM sistem minimal 64 GiB'}).waitFor();
    assert.equal(await offers.count(),0);
    assert.ok(await generate.isHidden());
    // Restored quotes must still meet all current thresholds, including reliability.
    await page.route('**/api/vast/quotes',async route=>{
      const response=await route.fetch(),json=await response.json();
      const valid=json.choices[0];
      valid.downloadFallback=true;
      json.offer={...valid,id:48,vramClass:96,vram:96};
      json.choices.unshift(json.offer,{...valid,id:49,vramClass:48,vram:48,up:499.9},
        {...valid,id:50,vramClass:40,vram:40,down:499.9},
        {...valid,id:53,vramClass:64,vram:64,down:499,up:499},
        {...valid,id:54,vramClass:40,vram:40,disk:150,diskBW:1000},
        {...valid,id:55,vramClass:48,vram:48,disk:139.99},
        {...valid,id:56,vramClass:64,vram:64,disk:undefined},
        {...valid,id:57,vramClass:48,vram:48,reliability:.94999},
        {...valid,id:58,vramClass:48,vram:48,reliability:1.001},
        {...valid,id:59,vramClass:40,vram:40,reliability:'0.95'},
        {...valid,id:60,vramClass:40,vram:40,reliability:undefined},
        {...valid,id:61,vramClass:16,vram:15799/1024},
        {...valid,id:62,vramClass:16,vram:16385/1024},
        {...valid,id:63,vramClass:20,vram:20},
        {...valid,id:64,vramClass:16,vram:16,up:499.9},
        {...valid,id:65,vramClass:16,vram:16,egress:.001},
        {...valid,id:66,vramClass:16,vram:16,ram:62.9},
        {...valid,id:67,vramClass:48,vram:48,ram:65535/1024},
        {...valid,id:68,vramClass:64,vram:64,ram:undefined},
        {...valid,id:69,vramClass:40,vram:40,ram:'64'},
        {...valid,id:51,vramClass:48,vram:96000/1024},
        {...valid,id:52,name:'RTX PRO 6000',vramClass:90,vram:90});
      await route.fulfill({response,json});
    },{times:1});
    await page.locator('#vastSearch').click();
    await offers.first().waitFor();
    const coverage=page.locator('#vastOjCoverage');
    assert.match(await coverage.innerText(),/gratis dua arah/);
    assert.doesNotMatch(await coverage.innerText(),/cadangan|2\.000 Mbps/i);
    assert.deepEqual(await offers.evaluateAll(nodes=>nodes.map(n=>n.value)),['42','43','44']);
    assert.match(await page.locator('#vastOjList').innerText(),/Unduh 500 · unggah 500 Mbps/);
    assert.match(await page.locator('#vastOjList').innerText(),/Unduh 689 · unggah 875 Mbps/);
    assert.ok(await generate.isHidden());
    await offers.first().check();
    assert.ok(await generate.isVisible());
    assert.match(await page.locator('#vastSelection').innerText(),/Pilihan Anda · 24 GB VRAM/);
    assert.match(await page.locator('#vastSpecs').innerText(),/Unduh\s+500 Mbps\s+Unggah\s+500 Mbps/);
    assert.equal(h.events.length,0);
    await page.locator('[data-workflow="vastAkatzE3"]').click();
    assert.ok(await page.locator('#vastOjSettings').isHidden());
    assert.ok(await page.locator('#vastGenerate').isHidden());
    assert.ok(await page.locator('#vastOjLease').isHidden());
    await page.locator('#vastBudget').fill('0.10');
    await page.locator('#vastHour').fill('0.25');
    await page.locator('[data-workflow="vastOpenJutsu"]').click();
    await searchAndChoose(80);
    assert.doesNotMatch(await page.locator('#vastSelection').innerText(),/cadangan/);
    assert.match(await page.locator('#vastGpuName').textContent(),/A100/);
    assert.match(await page.locator('#vastHardware').textContent(),/Compute Capability 8\.0 · CUDA 13/);
    await page.locator('#vastOjLease summary').click();
    await page.locator('#vastOjMinutes').fill('90');
    assert.ok(await generate.isHidden());
    await searchAndChoose(32,90);
    assert.match(await page.locator('#vastHardware').textContent(),/128 GiB RAM/);
    assert.match(await page.locator('#vastHardware').textContent(),/Disk140 GB/);
    assert.doesNotMatch(await page.locator('#vastHardware').textContent(),/NaN|undefined|vCPU|MB\/detik/);
    await page.locator('#vastOjRole').fill('front dancer');
    assert.ok(await page.locator('#vastGenerate').isHidden());
    await searchAndChoose(32,90);
    assert.match(await page.locator('#vastLeaseNote').innerText(),/0,105 per 10 menit/);
    const response=page.waitForResponse(res=>res.url().endsWith('/generate'));
    await page.locator('#vastGenerate').click();
    const result=await response;
    noCaps(result.request().postDataJSON());
    const job=await result.json();
    assert.equal(job.autoExtend,true);
    assert.equal(job.leaseNotice,null);
    assert.equal(job.deadline-job.started,90*60000);
    assert.equal(job.offer.hour,.63);
    assert.equal(job.spec.role,'front dancer');assert.equal(job.spec.revision,ojRevision);
    assert.deepEqual(h.rented.map(x=>x.id),[43]);
    assert.deepEqual(h.events,['rent']);assert.equal(h.files.size,2);
    await page.locator('#vastGenerateStatus').filter({hasText:'Sewa dikonfirmasi'}).waitFor();

    // Drive the existing history poll. The browser never needs to post an
    // extension or fetch a separate notice endpoint, even after dismissal.
    const jobs=h.studio.jobs,active=jobs.get(job.id);
    jobs.startup(active,'ojinputs');
    jobs.heartbeat(active,{done:0,cached:0,total:8,bytes:0});
    await page.evaluate(()=>window.vantaVast.refresh());
    await page.locator('#vastJob').filter({hasText:'Mengambil referensi dan menyiapkan program'}).waitFor();
    assert.doesNotMatch(await page.locator('#vastJob').textContent(),/0 GB diunduh|0\/8 berkas/);
    jobs.startup(active,'ojparallel');
    jobs.heartbeat(active,{done:0,cached:0,total:8,bytes:4000000});
    await page.evaluate(()=>window.vantaVast.refresh());
    await page.locator('#vastJob').filter({hasText:'4 MB diunduh'}).waitFor();
    setTime(job.deadline-11*60000);
    await page.clock.pauseAt(new Date(Date.now()));
    await page.evaluate(()=>window.vantaVast.refresh());
    const requests=[];
    page.on('request',req=>{
      if(req.url().startsWith(url+'/api/vast/'))requests.push(req.method()+' '+req.url().slice(url.length));
    });
    const card=kind=>page.locator('#vastDecisions [data-lease-notice="'+kind+'"]');
    async function poll(now,value,renew=false){
      setTime(now);
      jobs.save(active,{state:'render',progressAt:now,lastWorker:now,progress:{segment:3,segments:4,value,max:8,at:now}});
      if(renew)assert.equal(jobs.renewDue(active),true);
      await page.clock.setSystemTime(new Date(now-5000));
      await page.clock.runFor(5000);
      await page.locator('#vastJob').filter({hasText:'langkah '+value+'/8'}).waitFor();
      assert.deepEqual(requests.splice(0),['GET /api/vast/jobs']);
    }
    await poll(job.deadline-10*60000,2);
    const reminder=card('reminder');
    await reminder.waitFor();
    assert.match(await reminder.innerText(),/Sisa waktu 10 menit/);
    assert.match(await reminder.innerText(),/segmen 3\/4.*langkah 2\/8/);
    assert.match(await reminder.innerText(),/0,105 per 10 menit/);
    assert.equal(await page.getByRole('button',{name:/Lanjutkan \+/}).count(),0);
    await reminder.getByRole('button',{name:'Tutup'}).click();
    await poll(job.deadline-9*60000,3);
    assert.equal(await reminder.count(),0);
    await poll(job.deadline-5*60000,4);
    await reminder.waitFor();
    assert.match(await reminder.innerText(),/Sisa waktu 5 menit/);
    assert.match(await reminder.innerText(),/langkah 4\/8/);
    await poll(job.deadline,5,true);
    const renewed=card('renewed');
    await renewed.waitFor();
    assert.match(await renewed.innerText(),/Sewa diperpanjang 10 menit/);
    assert.match(await renewed.innerText(),/langkah 5\/8/);
    assert.equal(active.deadline,job.deadline+10*60000);
    assert.deepEqual(h.events,['rent']);
    jobs.save(active,{offer:{...active.offer,availableUntil:active.deadline}});
    await poll(active.deadline-5*60000,6);
    const blocked=card('blocked');
    await blocked.waitFor();
    assert.match(await blocked.innerText(),/Mesin tidak tersedia/);
    assert.match(await blocked.innerText(),/langkah 6\/8/);
    page.once('dialog',dialog=>dialog.accept());
    const stopped=page.waitForResponse(res=>res.url().endsWith('/cancel'));
    await blocked.getByRole('button',{name:'Hentikan sewa'}).click();
    assert.equal((await stopped).status(),200);
    await page.locator('#vastDecisions [data-lease-notice]').waitFor({state:'hidden'});
    assert.deepEqual(h.events,['rent','release']);
    assert.deepEqual(errors,[]);
  });

test('tablet OpenJutsu refresh searches again and survives an older history response',
  {skip:!process.env.VANTA_TEST_CHROMIUM,timeout:60000},async t=>{
    const {chromium}=await import('playwright-core');
    const h=harness(t),url=await h.start();
    const browser=await chromium.launch({executablePath:process.env.VANTA_TEST_CHROMIUM,headless:true,args:['--no-sandbox','--disable-dev-shm-usage']});
    t.after(()=>browser.close());
    const page=await browser.newPage({viewport:{width:1280,height:800},hasTouch:true});
    await page.clock.install();
    page.setDefaultTimeout(8000);
    const errors=[],calls=[];
    page.on('pageerror',error=>errors.push(error.message));
    page.on('request',req=>{
      if(req.method()==='POST' && req.url().startsWith(url+'/api/vast/'))
        calls.push(new URL(req.url()).pathname.split('/').pop());
    });
    await page.route('**/*',route=>route.request().url().startsWith(url)?route.continue():route.abort());
    await page.goto(url+'/?workflow=openjutsu');
    await page.locator('#referenceImage').setInputFiles(h.image);
    await page.locator('#videoReference').setInputFiles(h.video(7));
    const search=page.locator('#vastSearch'),offers=page.locator('#vastOjList input');
    const feedback=page.locator('#vastFeedback'),generate=page.locator('#vastGenerate');
    const current=()=>page.evaluate(()=>sessionStorage.getItem('vanta.vast.selectedQuote'));
    h.inventory.push({...fixture,id:99,machine_id:199,cpu_ram:62.9*1024,dph_total:.01});
    await search.tap();
    await offers.first().waitFor();
    await offers.first().check();
    assert.ok(await generate.isVisible());
    const firstId=await current();
    assert.ok(firstId);
    assert.match(await feedback.innerText(),/Pencarian selesai pukul .* WIB/);
    assert.match(await page.locator('#vastOjList').innerText(),/RTX 3090 · Mesin #64/);
    assert.match(await page.locator('#vastOjList').innerText(),/RAM 128 GiB/);
    assert.doesNotMatch(await page.locator('#vastOjList').innerText(),/Mesin #199/);
    assert.equal(await search.innerText(),'Perbarui penawaran');

    // A status poll starts during the search and returns its earlier snapshot last.
    const post=Promise.withResolvers(),snapshot=Promise.withResolvers(),history=Promise.withResolvers();
    await page.route('**/api/vast/quotes',async r=>{await post.promise;await r.continue();},{times:1});
    await page.route('**/api/vast/jobs',async r=>{
      const response=await r.fetch();
      snapshot.resolve();
      await history.promise;
      await r.fulfill({response});
    },{times:1});
    await search.tap();
    assert.ok(await search.isDisabled());
    assert.equal(await search.getAttribute('aria-busy'),'true');
    assert.equal(await search.innerText(),'Mencari ulang GPU…');
    assert.ok(await generate.isHidden());
    const poll=page.evaluate(()=>window.vantaVast.refresh());
    await snapshot.promise;
    post.resolve();
    await offers.first().waitFor();
    const freshId=await current();
    assert.ok(freshId && freshId!==firstId);
    history.resolve();
    await poll;
    assert.equal(await current(),freshId,'a stale job list must not discard the new quote');
    assert.equal(await search.getAttribute('aria-busy'),'false');
    assert.match(await feedback.innerText(),/Diperbarui pukul .* WIB.*masih sama/);
    assert.equal(await offers.count(),3);
    assert.equal(await page.locator('#vastOjList input:checked').count(),0);
    assert.ok(await generate.isHidden());
    assert.deepEqual(calls.filter(x=>x!=='device'),['sources','quotes','quotes']);

    async function refreshOffers(expected){
      const id=await current();
      const response=page.waitForResponse(r=>r.url()===url+'/api/vast/quotes');
      await search.tap();
      const result=await response;
      assert.equal(result.status(),201);
      const next=await result.json();
      await feedback.filter({hasText:expected}).waitFor();
      assert.notEqual(next.id,id);
      assert.equal(await current(),next.id);
      assert.ok(next.choices.every(o=>o.ingress===0 && o.egress===0));
      assert.ok(next.choices.every(o=>o.ram>=64));
      assert.ok(await generate.isHidden());
    }
    const row=h.inventory.find(r=>r.id===42);
    Object.assign(row,{id:72,machine_id:79});
    await refreshOffers(/Pilihan mesin berubah/);
    assert.match(await page.locator('#vastOjList').innerText(),/RTX 3090 · Mesin #79/);
    row.dph_total=.20;
    await refreshOffers(/Tarif berubah/);
    await page.reload();
    await offers.first().waitFor();
    await page.clock.fastForward('11:00');
    assert.ok(await offers.first().isDisabled());
    assert.equal(await search.innerText(),'Perbarui penawaran');
    // Any positive transfer charge disqualifies the previous winner on refresh.
    row.inet_up_cost=.001;
    await refreshOffers(/Pilihan mesin berubah/);
    assert.match(await page.locator('#vastOjList').innerText(),/RTX 4090 · Mesin #63/);
    for(const r of h.inventory)r.inet_down_cost=.001;
    await search.tap();
    await feedback.filter({hasText:'Belum ada penawaran'}).waitFor();
    assert.equal(await current(),null);
    assert.equal(await offers.count(),0);
    assert.equal(await search.innerText(),'Cari GPU lagi');
    assert.deepEqual(calls.filter(x=>x!=='device'),['sources',...Array(6).fill('quotes')]);
    assert.equal(h.files.size,2);
    assert.equal(h.rented.length,0);
    assert.deepEqual(errors,[]);
  });
