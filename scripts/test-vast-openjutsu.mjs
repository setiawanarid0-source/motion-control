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
const fixture={id:42,machine_id:64,cpu_arch:'amd64',num_gpus:1,gpu_name:'Local fixture',gpu_ram:96000,cpu_ram:256000,
  disk_space:320,cpu_cores_effective:16,inet_down:2000,inet_down_cost:0,inet_up_cost:0,dph_total:.21};

test('Advanced Standard binds one photo, source canvas, adaptive grid and 60 fps export',()=>{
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
    assert.ok(photoRequirements(spec).diskGB>=100);
    assert.equal(offerInfo({...fixture,num_gpus:2},spec),null);
    assert.throws(()=>ojManifest(graph,spec,{gpuCount:2}));
    assert.deepEqual(ojDelivery(graph,spec),graph);
    graph[20].inputs.steps=8;
    assert.throws(()=>ojDelivery(graph,spec));
  }
  assert.throws(()=>ojPlan({...input,duration:121,frames:2904,outputFrames:7260}));
  assert.throws(()=>ojPlan(input,{role:'x\nanother'}));
  assert.throws(()=>ojPlan(input,{resolution:'4k'}));
});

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
  const events=[],files=new Map();
  let token,output;
  const media={ready:true,putFile:async(key,file)=>{
    const data=fs.readFileSync(file);files.set(key,data);return {key,size:data.length,sha256:hash(data)};
  },download:async(file,dest)=>fs.writeFileSync(dest,files.get(file.key)),
    verify:async(file)=>assert.equal(hash(files.get(file.key)),file.sha256)};
  const provider={search:async spec=>[offerInfo(fixture,spec),{...offerInfo(fixture,spec),id:47,machineId:72,gpuCount:2,hour:.01}],
    rent:async(o,_label,_url,bearer)=>{assert.equal(o.gpuCount,1);events.push('rent');token=bearer;return 123;},
    listLabel:async()=>[],charges:async()=>null,destroy:async()=>events.push('release')};
  const results={ready:true,mirror:async(j,{sourceFile})=>{output=fs.readFileSync(sourceFile);events.push('saved');},
    exists:async()=>!!output,open:async()=>({body:Readable.from([output]),contentLength:output.length,contentType:'video/mp4'})};
  const studio=createVastStudio({dataDir:dir,env:{VANTA_VAST_ORIGIN:'https://example.org'},media,results,
    provider,encrypt:String,decrypt:String,watch:false});
  const app=express();
  app.use(express.json());
  app.use('/api/vast-worker',studio.worker);
  app.use('/api/vast',studio.owner);
  app.get('/api/session',(_req,res)=>res.json({accounts:[]}));
  app.use('/api',(_req,res)=>res.json({accounts:[],models:[],tasks:[],restoredIds:[]}));
  app.use(express.static('public'));
  const server=app.listen(0,'127.0.0.1');
  t.after(()=>{server.closeAllConnections();server.close();});
  return {image,video,events,files,studio,get auth(){return {Authorization:'Bearer '+token};},
    async start(){
      if(!server.listening)await new Promise(resolve=>server.once('listening',resolve));
      return 'http://127.0.0.1:'+server.address().port;
    }};
}

test('HTTP staged upload, quote, mock lease, worker manifest, events and verified MP4 return',async t=>{
  const h=harness(t),root=await h.start(),api=root+'/api/vast/';
  const headers={'X-Vanta-Action':'vast'};
  const post=(url,json)=>fetch(api+url,{method:'POST',headers:{...headers,'Content-Type':'application/json'},body:JSON.stringify(json)});
  const upload=async duration=>{
    const form=new FormData();
    for(const [key,value] of Object.entries(options))form.set(key,value);
    form.set('photo',new Blob([fs.readFileSync(h.image)],{type:'image/png'}),'p.png');
    form.set('video',new Blob([fs.readFileSync(h.video(duration))],{type:'video/mp4'}),'v.mp4');
    return fetch(api+'sources?workflow=openjutsu',{method:'POST',headers,body:form});
  };
  const invalid=await upload(121);
  assert.equal(invalid.status,422);assert.match((await invalid.json()).error,/120/);
  assert.equal(h.files.size,0);
  const long=await (await upload(120)).json();
  assert.equal(long.duration,120,JSON.stringify(long));
  const terms={...options,maxBudget:20,maxMinutes:720,includeAlternatives:true};
  const full=await (await post('quotes',{...terms,sourceId:long.id})).json();
  assert.equal(full.spec?.outputFrames,7200,JSON.stringify(full.error));
  assert.equal(full.spec.h3Segments,28);assert.equal(full.estimate?.outputFrames??full.offer.estimate.outputFrames,7200);
  const short=await (await upload(.5)).json();
  const q=await (await post('quotes',{...terms,sourceId:short.id})).json();
  assert.deepEqual(q.choices.map(x=>x.id),[42]);assert.equal(q.spec.outputFrames,30);
  const switched=await (await post('quotes',{...terms,sourceId:short.id,role:'new role',resolution:'736p'})).json();
  assert.equal(switched.spec.role,'new role');assert.equal(switched.spec.height,736);
  assert.equal(h.files.size,4);
  const order='jobs/'+q.id+'/generate';
  assert.equal((await post(order,{offerId:42})).status,409);
  assert.equal((await post(order,{...options,offerId:42,role:'wrong'})).status,409);
  assert.deepEqual(h.events,[]);
  const started=await post(order,{...options,offerId:42});
  assert.equal(started.status,202,await started.text());
  assert.deepEqual(h.events,['rent']);
  const remote=root+'/api/vast-worker/'+q.id+'/';
  assert.equal((await fetch(remote+'manifest')).status,403);
  const manifest=await (await fetch(remote+'manifest',{headers:h.auth})).json();
  assert.equal(manifest.graph[20].inputs.roles,options.role);
  assert.equal(manifest.graph[20].inputs.resolution,options.resolution);
  assert.equal(manifest.graph[14].inputs.file,'guide.mp4');assert.equal(manifest.graph[2].inputs.image,'photo.png');
  assert.equal(manifest.models.length,7);
  assert.ok(manifest.openjutsu.files['engine.py'].includes('H3AdvancedSwapPlan'));
  assert.equal(manifest.graph[490],undefined);
  assert.deepEqual([manifest.spec.width,manifest.spec.height],[704,480]);
  for(const stage of ['render','rife']){
    const message=await fetch(remote+'event',{method:'POST',headers:{...h.auth,'Content-Type':'application/json'},
      body:JSON.stringify({stage,progress:{value:2,max:6,segment:1,segments:1}})});
    assert.ok(message.ok);
    const job=(await (await fetch(api+'jobs')).json()).jobs.find(j=>j.id===q.id);
    assert.equal(job.state,stage);assert.equal(job.progress.value,2);
  }
  const send=data=>fetch(remote+'result',{method:'PUT',headers:{...h.auth,'x-content-sha256':hash(data),'content-type':'video/mp4'},body:data});
  assert.equal((await send(fs.readFileSync(h.video(.5,24,'704x480')))).status,422);
  const output=fs.readFileSync(h.video(.5,60,'704x480'));
  assert.equal((await send(output)).status,200);
  const saved=await fetch(api+'jobs/'+q.id+'/video?download=1');
  assert.match(saved.headers.get('content-disposition'),/OpenJutsu/);
  assert.deepEqual(Buffer.from(await saved.arrayBuffer()),output);
  assert.deepEqual(h.events,['rent','saved','release']);
  assert.equal(h.studio.jobs.get(q.id).state,'done');
});

test('mobile browser keeps inputs, drops stale offers, and routes Generate to OpenJutsu only',
  {skip:!process.env.VANTA_TEST_CHROMIUM},async t=>{
    const {chromium}=await import('playwright-core');
    const h=harness(t),url=await h.start();
    const browser=await chromium.launch({executablePath:process.env.VANTA_TEST_CHROMIUM,headless:true,args:['--no-sandbox','--disable-dev-shm-usage']});
    t.after(()=>browser.close());
    const page=await browser.newPage({viewport:{width:412,height:900}});
    page.setDefaultTimeout(15000);
    const errors=[];
    page.on('pageerror',err=>errors.push(err.message));
    await page.route('**/*',route=>route.request().url().startsWith(url)?route.continue():route.abort());
    await page.goto(url+'/?workflow=openjutsu');
    assert.equal(await page.locator('[data-workflow="vastOpenJutsu"]').getAttribute('aria-pressed'),'true');
    assert.ok(await page.locator('#runningHubControls').isHidden());
    await page.locator('#referenceImage').setInputFiles(h.image);
    await page.locator('#videoReference').setInputFiles(h.video(7));
    await page.locator('#vastOjRole').fill('the singer');
    await page.locator('#vastOjSize').selectOption('480p');
    await page.locator('#vastMinutes').fill('180');
    await page.locator('#vastBudget').fill('5');
    await page.locator('#vastSearch').click();
    await page.locator('#vastGenerate').waitFor();
    assert.match(await page.locator('#vastHardware').textContent(),/OpenJutsu/);
    assert.equal(h.files.size,2);assert.equal(h.events.length,0);
    await page.locator('[data-workflow="vastAkatzE3"]').click();
    assert.ok(await page.locator('#vastOjSettings').isHidden());
    assert.ok(await page.locator('#vastGenerate').isHidden());
    await page.locator('[data-workflow="vastOpenJutsu"]').click();
    await page.locator('#vastSearch').click();
    await page.locator('#vastGenerate').waitFor();
    await page.locator('#vastOjRole').fill('front dancer');
    assert.ok(await page.locator('#vastGenerate').isHidden());
    await page.locator('#vastSearch').click();
    await page.locator('#vastGenerate').waitFor();
    const response=page.waitForResponse(res=>res.url().endsWith('/generate'));
    await page.locator('#vastGenerate').click();
    const job=await (await response).json();
    assert.equal(job.spec.role,'front dancer');assert.equal(job.spec.revision,ojRevision);
    assert.deepEqual(h.events,['rent']);assert.equal(h.files.size,2);
    assert.deepEqual(errors,[]);
  });
