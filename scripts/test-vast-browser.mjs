import assert from 'node:assert/strict';
import fs from 'node:fs';
import express from 'express';
import multer from 'multer';
import { chromium } from 'playwright-core';
import {revision} from '../vast/workflow.js';
import {nativeQuote,nativeRevision} from '../vast/alissonerdx.js';
import {failedNativeClass,previousNative,motionTransferRevision} from '../vast/native-memory.js';
import {texturePlan} from '../vast/original-e.js';
import {findGpuOptions,offerInfo,PRICING_POLICY} from '../vast/provider.js';
import {photoRequirements,motionLayout} from '../vast/photo-grid.js';

const app=express(), jobs=[], quotes=[], rentals=[];
const upload=multer().fields([{name:'photo',maxCount:1},{name:'video',maxCount:1}]);
let releaseOffer, receivedOffer, configured=false, canSaveKey=true, saves=0;
const testKey='local-fixture-vast-key';
const firstRequest=new Promise(resolve=>{receivedOffer=resolve;});
const pause=new Promise(resolve=>{releaseOffer=resolve;});
const pool={accounts:[{id:'fixture',name:'Account 01',canGenerate:true,status:{billingVersion:'NEW',balancePoint:30}}]};
app.get(['/api/session','/api/accounts/status'],(_req,res)=>res.json(pool));
app.get('/api/vast/status',(_req,res)=>res.json({configured,storage:true,origin:true,canSaveKey}));
let balanceReads=0,credit=3.15;
app.get('/api/vast/credit',(_req,res)=>{
  balanceReads++;
  res.json({checkedAt:Date.UTC(2026,11,12,18,30),credit,creditField:'credit',
    instanceCost:0.35,creditIssue:credit===null?'denied':null});
});
app.post('/api/vast/credential',express.json(),(req,res)=>{
  assert.equal(req.get('x-vanta-action'),'vast');
  assert.equal(req.body.key,testKey);saves++;configured=true;
  res.json({configured});
});
const historyFeeds=new Set();
let toolHistory=null;
app.get('/api/vast/history/events',(_req,res)=>{
  res.set('Content-Type','text/event-stream');
  res.write('retry: 400\ndata: snapshot\n\n');historyFeeds.add(res);
  res.once('close',()=>historyFeeds.delete(res));
});
function announceHistory(){for(const feed of historyFeeds)feed.write('data: changed\n\n');}
app.get('/api/vast/jobs',(_req,res)=>res.json({jobs:[...jobs,...quotes.filter(q=>!jobs.some(j=>j.id===q.id))]}));
app.post('/api/vast/jobs/:id/charges',(req,res)=>{
  assert.equal(req.get('x-vanta-action'),'vast');
  assert.equal(req.params.id,'offer-2');
  assert.ok(jobs[0].releasedAt);
  res.json(Object.assign(jobs[0],{charges:.15,chargesAt:Date.now(),chargeStatus:'reported'}));
});
const uploads=[];
// Drive the actual offer checks and VRAM grouping with local Vast.ai rows.
// No provider account or reachable rental endpoint is involved.
const fixture={id:42,machine_id:64,cpu_arch:'amd64',gpu_arch:'nvidia',num_gpus:1,gpu_name:'RTX 3090',
  gpu_ram:24564,cpu_ram:54*1024,disk_space:140,disk_bw:125,cpu_cores_effective:4,
  inet_down:500,inet_up:500,inet_down_cost:0,inet_up_cost:0,dph_total:.21,reliability:.95,
  verification:'verified',verified:true,rentable:true,rented:false,compute_cap:860,cuda_max_good:13};
const listings=[
  {...fixture,id:41,machine_id:63,gpu_name:'RTX 4090',compute_cap:890,dph_total:.22,inet_down:8000,inet_up:1000,disk_bw:1800},
  {...fixture,id:45,machine_id:89,gpu_name:'Oversized',gpu_ram:128*1024,dph_total:.01},
  {...fixture,id:44,machine_id:88,gpu_name:'A100',compute_cap:800,gpu_ram:80*1024,dph_total:.82,inet_down:1000,inet_up:1000},
  {...fixture,id:43,machine_id:65,gpu_name:'RTX 5090',cpu_cores_effective:undefined,cpu_ram:undefined,disk_bw:undefined,compute_cap:1200,gpu_ram:32560,dph_total:.63,inet_down:689,inet_up:875,disk_space:320},
  {...fixture,id:48,machine_id:93,gpu_name:'RTX PRO 6000',gpu_ram:96*1024,dph_total:.01},
  {...fixture,id:49,machine_id:94,inet_up:499.9,inet_down:4000,dph_total:.01},
  {...fixture,id:50,machine_id:95,inet_down:499.9,inet_up:4000,dph_total:.01},
  {...fixture,id:46,machine_id:91,inet_down_cost:.01,dph_total:.02},
  {...fixture,id:57,machine_id:97,reliability:.94999,dph_total:.01},
  {...fixture,id:51,machine_id:96,disk_space:139.99,dph_total:.01},
  {...fixture,id:47,machine_id:92,num_gpus:2,dph_total:.01},
  fixture
];
const small={...fixture,id:61,machine_id:106,gpu_name:'RTX 4080',compute_cap:890,gpu_ram:15800,
  cpu_cores_effective:undefined,dph_total:.17};
listings.push(small,{...small,id:62,machine_id:107,gpu_ram:16384,dph_total:.12,inet_up_cost:.001});
let audit,miss,marketReads=0,generateMode='check',generationRequests=0;
let nativeFailureRevision;
function checkTerms(body){
  assert.equal(body.workflow,'akatz');
  assert.equal(body.classMarket,true);
  assert.equal(body.autoExtend,true);
  assert.equal(body.nativeRevision,body.photoMotion==='alissonerdx'?nativeRevision:undefined);
  if(body.photoMotion==='alissonerdx')assert.ok([768,1080].includes(body.nativeResolution));
  else assert.equal(body.nativeResolution,undefined);
  for(const key of ['maxBudget','maxHour','role','resolution','recent'])assert.ok(!Object.hasOwn(body,key),key);
}
let releaseCheck;
const holdGenerate=new Promise(resolve=>{releaseCheck=resolve;});
app.post('/api/vast/sources',upload,(req,res)=>{
  const receipt={id:'source-'+(uploads.length+1),expires:Date.now()+72*3600000,duration:21,...motionLayout(2160,3840),photoName:req.files.photo[0].originalname,videoName:req.files.video[0].originalname};
  uploads.push(receipt);res.status(201).json(receipt);
});
app.get('/api/vast/sources/:id',(req,res)=>res.json(uploads.find(x=>x.id===req.params.id)));
app.post('/api/vast/quotes',express.json(),async(req,res)=>{
  assert.equal(req.is('application/json'),'application/json');
  checkTerms(req.body);
  const src=uploads.find(u=>u.id===req.body.sourceId);assert.ok(src);
  assert.equal(req.body.includeAlternatives,true);
  if(miss==='offline')return res.status(502).json({error:'Vast.ai sedang tidak bisa dihubungi.'});
  if(miss==='busy')return res.status(429).json({error:'busy'});
  assert.ok([false,true,'shape','motion','fl2va','single','alissonerdx'].includes(req.body.photoMotion));
  const spec={revision,classMarket:true,directE:true,photoGrid:true,...motionLayout(src.photoWidth,src.photoHeight),
    ...(req.body.photoMotion==='fl2va'?{revision:'akatz-v1.5-pika-fl2va.1+vast-rife60.1',
        eProfile:'e-fl2va-1',motionGuide:'landmarks-workflow-v1',anchorFrame:req.body.anchorFrame}:
      req.body.photoMotion==='motion'?{eProfile:'e-motion-trial-1',visualProfile:'e-visual-1',originalE:true}:
      req.body.photoMotion?{eProfile:req.body.photoMotion==='shape'?'e-shape-motion-1':'e-photo-motion-1'}:{}),
    sourceWidth:1080,sourceHeight:1920,driverWidth:1080,driverHeight:1920,frames:src.duration*24,peakFrames:124,
    h3Segments:Math.ceil(src.duration*24/120),motionBytes:6571835378,duration:src.duration,fps:60,photoName:src.photoName,videoName:src.videoName};
  if(req.body.photoMotion==='single')Object.assign(spec,{revision:'akatz-v1.5-texture-e-single.1+vast-rife60.1',
    eProfile:'e-single-1',sceneGuide:'photo-scene-workflow-v1',visualProfile:'e-visual-1',originalE:true,h3Segments:1,
    h3ModelFrames:5+17*Math.ceil((spec.frames-5)/17),h3Padding:(17-(spec.frames-5)%17)%17});
  if(req.body.photoMotion==='alissonerdx'){
    assert.equal(req.body.anchorFrame,undefined);
    Object.assign(spec,nativeQuote(texturePlan({...spec,hasAudio:true}),req.body.nativeResolution).spec);
  }
  spec.requirements=photoRequirements(spec);
  const blocked=req.body.photoMotion==='alissonerdx'?failedNativeClass(spec,[{
    state:'failed',failure:'vram',spec:{...spec,revision:nativeFailureRevision??spec.revision},
    offer:{gpuCount:1,vramClass:32}
  }]):0;
  const provider={search:async(spec,cap)=>{
    marketReads++;
    assert.equal(cap,Infinity);
    const rows=miss?[]:listings.map(row=>offerInfo(row,spec)).filter(Boolean)
      .filter(o=>!blocked || o.vramClass>blocked);
    rows.audit=audit || {received:listings.length,compatible:rows.length};
    return rows;
  }};
  const maxMinutes=req.body.maxMinutes;
  const result=await findGpuOptions(provider,spec,null,maxMinutes);
  if(!result.offer)return res.json({...result,state:'no_match',maxMinutes,photoTarget:spec});
  if(blocked)result.offer.comparison.nativeFailedClass=blocked;
  if(toolHistory && result.offer)Object.assign(result.choices.find(o=>o.vramClass===24).comparison,toolHistory);
  const job={id:'offer-'+(quotes.length+1),pricing:PRICING_POLICY,sourceId:src.id,mediaExpires:src.expires,
    maxHour:null,maxMinutes,autoExtend:true,state:'quoted',expires:Date.now()+300000,quoteVersion:1,spec,...result};
  quotes.push(job);
  if(quotes.length===1){receivedOffer();await pause;}
  res.json(job);
});
app.post('/api/vast/jobs/:id/generate',express.json(),async(req,res)=>{
  generationRequests++;
  checkTerms(req.body);
  if(generateMode==='check')await holdGenerate;
  if(generateMode==='error')return res.status(502).json({error:'Pemeriksaan Vast.ai gagal.'});
  const q=quotes.find(q=>q.id===req.params.id);
  assert.equal(req.body.refreshOnly,false);
  if(generateMode==='existing'){
    assert.notEqual(q.id,jobs[0].id);
    return res.status(202).json({...jobs[0],existingRental:true});
  }
  if(req.body.quoteVersion===1){
    assert.equal(req.body.offerId,43);
    q.quoteVersion=2;q.notice='GPU sudah diambil. Periksa penawaran baru.';
    q.offer={...q.choices.find(o=>o.id===43),id:77,machineId:788,name:'GPU pengganti'};
    q.choices=[q.offer];
    return res.json(q);
  }
  if(generateMode==='refused'){
    assert.equal(req.body.quoteVersion,2);assert.equal(req.body.offerId,77);
    q.quoteVersion=3;
    q.notice='Vast.ai menolak permintaan sewa ini (400 invalid_args). Tinjau penawaran baru sebelum menekan Generate.';
    q.offer={...q.offer,id:78,machineId:789};
    q.choices=[q.offer];
    return res.json({...q,started:null,billedMs:0,estimatedRental:0});
  }
  assert.equal(req.body.quoteVersion,3);assert.equal(req.body.offerId,78);
  rentals.push(req.params.id);
  const j={...quotes.find(q=>q.id===req.params.id),started:Date.now(),state:'boot',instance:123,billedMs:0,estimatedRental:0,rentalWindowMs:3600000};
  jobs.push(j);
  // The lease is recorded, but the proxy returns only part of its JSON response.
  if(generateMode==='lost')return res.status(202).type('json').end('{"id":');
  res.json(j);
});
const decisions=[],starts=[];
app.post('/api/vast/jobs/:id/start',express.json(),(req,res)=>{
  const j=jobs.find(j=>j.id===req.params.id);
  starts.push(req.body.instance);
  j.alert=null;j.startup={code:'starting',at:Date.now(),label:'Menunggu Vast.ai menyalakan mesin'};
  res.json(j);
});
app.post('/api/vast/jobs/:id/decision',express.json(),(req,res)=>{
  const job=jobs.find(j=>j.id===req.params.id);
  assert.equal(req.body.deadline,job.decision.deadline);
  decisions.push(req.body.action);job.decision=null;job.extensions=1;job.deadline+=600000;
  res.json(job);
});
app.use('/api',(_req,res)=>res.json({accounts:[],models:[],tasks:[],restoredIds:[]}));
app.use(express.static('public'));
const server=app.listen(0,'127.0.0.1');
await new Promise(resolve=>server.once('listening',resolve));
const base='http://127.0.0.1:'+server.address().port;
const executablePath=[process.env.VANTA_TEST_CHROMIUM,'/usr/bin/google-chrome',chromium.executablePath()].find(p=>fs.existsSync(p));
const browser=await chromium.launch({executablePath,headless:true,args:['--no-sandbox','--disable-dev-shm-usage']});
try{
  // A save-only route in a separate mobile page cannot send a generation.
  const canvas=await browser.newPage({viewport:{width:390,height:860}});
  canvas.setDefaultTimeout(8000);
  const imports=[],otherPosts=[],canvasErrors=[];
  canvas.on('pageerror',e=>canvasErrors.push(e.message));
  await canvas.route('https://**',route=>route.abort());
  await canvas.route('**/api/**',route=>{
    const r=route.request(),url=new URL(r.url());
    if(r.method()!=='POST')return route.continue();
    if(url.pathname==='/api/workflows/minimaxH3Akatz/direct-e60'){
      const data=r.postDataBuffer().toString();
      imports.push(data);
      return route.fulfill({headers:{'X-Vanta-Body-Reference':data.includes('filename=')?'active':'template'},json:{name:'VANTA E60',id:'2110000000000000700',account:'Fixture'}});
    }
    if(url.pathname.startsWith('/api/generate')||url.pathname.startsWith('/api/vast/'))otherPosts.push(url.pathname);
    return route.continue();
  });
  await canvas.goto(base+'/?workflow=runninghub-e60');
  assert.equal(await canvas.locator('[data-workflow="runninghubE60"]').getAttribute('aria-pressed'),'true');
  const save=canvas.locator('#directESave');
  assert.ok(await save.isVisible());
  assert.equal(await canvas.locator('#vastControls').isVisible(),false);
  await save.click();await canvas.locator('#directEStatus').filter({hasText:'2110000000000000700'}).waitFor();
  assert.equal(imports.length,1);assert.ok(!imports[0].includes('filename='));
  await canvas.getByText('Sudah menerima ID template?').click();
  await canvas.getByLabel('ID template RunningHub').fill('2110000000000000700');
  await canvas.getByText('Verifikasi dan selesaikan template').click();
  await canvas.locator('#directEStatus').filter({hasText:'2110000000000000700'}).waitFor();
  assert.equal(imports.length,2);assert.match(imports[1],/resume/);assert.match(imports[1],/2110000000000000700/);
  await canvas.locator('#referenceImage').setInputFiles({name:'photo.png',mimeType:'image/png',buffer:Buffer.from('fixture')});
  assert.ok(await save.isDisabled());
  await canvas.locator('#videoReference').setInputFiles({name:'video.mp4',mimeType:'video/mp4',buffer:Buffer.from('fixture')});
  assert.match(await save.textContent(),/dengan referensi/);
  await save.click();await canvas.locator('#directEStatus').filter({hasText:'2110000000000000700'}).waitFor();
  assert.equal(imports.length,3);
  assert.match(await canvas.locator('#directEStatus').textContent(),/Acuan tubuh dari foto aktif di semua segmen/);
  assert.ok(!await canvas.locator('#directEResumePanel').isVisible());
  for(const key of ['referenceImage','videoReference','action','accountId'])assert.ok(imports[2].includes('name="'+key+'"'));
  assert.deepEqual(otherPosts,[]);assert.deepEqual(canvasErrors,[]);
  assert.ok(await canvas.locator('#directENotice').evaluate(n=>n.scrollWidth<=n.clientWidth+1));
  // Check the Generate form against a local interception only.
  assert.match(await canvas.locator('[data-workflow="runninghubE60"]').textContent(),/Acuan Foto/);
  const submissions=[];
  await canvas.route('**/api/generate',route=>{
    submissions.push(route.request().postDataBuffer().toString());
    return route.fulfill({status:400,json:{error:'Local test stopped before upload'}});
  });
  for(const mode of ['standard','plus']){
    await canvas.locator('[data-mode="'+mode+'"]').click();
    const sent=canvas.waitForResponse(r=>new URL(r.url()).pathname==='/api/generate');
    await canvas.locator('#generateBtn').click();
    await sent;
    const data=submissions.at(-1);
    for(const [field,value] of Object.entries({mode,workflow:'minimaxH3Akatz',akatzRecipe:'turbo8-direct-e60'}))
      assert.ok(data.includes('name="'+field+'"\r\n\r\n'+value+'\r\n'),field);
    for(const field of ['referenceImage','videoReference'])assert.ok(data.includes('name="'+field+'"; filename='));
  }
  assert.equal(submissions.length,2);
  assert.deepEqual(otherPosts,[]);assert.deepEqual(canvasErrors,[]);
  await canvas.locator('[data-workflow="minimaxH3Akatz"]').click();
  assert.ok(!await save.isVisible());
  await canvas.close();
  const page=await browser.newPage({viewport:{width:1280,height:900}});
  page.setDefaultTimeout(8000);
  const errors=[],legacySubmissions=[];
  page.on('pageerror',e=>errors.push(e.message));
  page.on('request',r=>{if(r.method()==='POST' && new URL(r.url()).pathname.startsWith('/api/generate'))legacySubmissions.push(r.url());});
  await page.route('https://**',r=>r.abort());
  await page.goto(base);
  const cards=page.locator('#workflowList > .workflow-card'),vast=cards.first(),rife=cards.nth(1);
  assert.deepEqual((await cards.evaluateAll(nodes=>nodes.map(n=>n.dataset.workflow))).slice(0,3),['vastAkatzE3','rife60','motionflyHD']);
  assert.equal(await cards.filter({hasText:'Vast.ai'}).count(),1);
  assert.match(await vast.textContent(),/Akatz V1.5 · Motion Control/);
  assert.match(await vast.textContent(),/Tanpa upscale atau refine/);
  assert.match(await vast.textContent(),/Turbo8 Tekstur E · 1080p native · RIFE 60 FPS/);
  assert.equal(await cards.nth(2).getAttribute('aria-pressed'),'true');
  const initial=page.url();
  const photo=page.locator('#referenceImage'),video=page.locator('#videoReference');
  const minutes=page.locator('#vastMinutes'),search=page.locator('#vastSearch'),generate=page.locator('#vastGenerate');
  const offers=page.locator('#vastList input[name="vastOffer"]');
  const choose=vram=>page.locator('#vastList input[data-vram="'+vram+'"]').check();
  // Single black VP8 frames. Chrome reads the real container duration even on
  // runners without FFmpeg. Rebuild with one frame at 1/7 or 1/21 fps.
  const webm={
    7:'GkXfo59ChoEBQveBAULygQRC84EIQoKEd2VibUKHgQJChYECGFOAZwEAAAAAAAGrEU2bdLpNu4tTq4QVSalmU6yBoU27i1OrhBZUrmtTrIHGTbuMU6uEElTDZ1OsggEUTbuMU6uEHFO7a1OsggGV7AEAAAAAAABZAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAVSalmoCrXsYMPQkBNgIRMYXZmV0GETGF2ZkSJiEC7WAAAAAAAFlSua8muAQAAAAAAAEDXgQFzxYgAAAAAAAAAAZyBACK1nIN1bmSIgQCGhVZfVlA4g4EBI+ODhQGhO4YA4JCwgRC6gRCagQJVsIRVuYEBElTDZ9Bzc81jwItjxYgAAAAAAAAAAWfImEWjh0VOQ09ERVJEh4tMYXZjIGxpYnZweGfIoUWjiERVUkFUSU9ORIeTMDA6MDA6MDcuMDAwMDAwMDAwAB9DtnWn54EAo6KBAACAEAIAnQEqEAAQAAvHCIWFiJmEiD+CAAwNYAD+5rUAHFO7a5G7j7OBALeK94EB8YIBafCBAw==',
    21:'GkXfo59ChoEBQveBAULygQRC84EIQoKEd2VibUKHgQJChYECGFOAZwEAAAAAAAGsEU2bdLpNu4tTq4QVSalmU6yBoU27i1OrhBZUrmtTrIHGTbuMU6uEElTDZ1OsggEUTbuMU6uEHFO7a1OsggGW7AEAAAAAAABZAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAVSalmoCrXsYMPQkBNgIRMYXZmV0GETGF2ZkSJiEDUggAAAAAAFlSua8muAQAAAAAAAEDXgQFzxYgAAAAAAAAAAZyBACK1nIN1bmSIgQCGhVZfVlA4g4EBI+ODhQTjspIA4JCwgRC6gRCagQJVsIRVuYEBElTDZ9Bzc81jwItjxYgAAAAAAAAAAWfImEWjh0VOQ09ERVJEh4tMYXZjIGxpYnZweGfIoUWjiERVUkFUSU9ORIeTMDA6MDA6MjEuMDAwMDAwMDAwAB9DtnWo54EAo6OBAACAEAIAnQEqEAAQAABHCIWFiJmEiAICAAwNYAD+/6tQgBxTu2uRu4+zgQC3iveBAfGCAWnwgQM='
  };
  const clip=seconds=>({name:'driver.webm',mimeType:'video/webm',buffer:Buffer.from(webm[seconds],'base64')});
  await video.setInputFiles(clip(7));
  // A resolution-only SVG would bypass the still-image MIME filter. Use a tiny
  // browser-local bitmap instead. No owner data or network request.
  const photoFixture=await page.evaluate(()=>{const c=document.createElement('canvas');c.width=2160;c.height=3840;return c.toDataURL().split(',')[1]});
  await photo.setInputFiles({name:'photo1.png',mimeType:'image/png',buffer:Buffer.from(photoFixture,'base64')});
  await page.waitForFunction(()=>document.querySelector('#vastPhotoTarget').textContent.includes('2160 × 3840'));
  await vast.click();
  assert.match(await page.locator('#vastPhotoTarget').textContent(),/Foto 2160 × 3840 .*Target MP4 1080 × 1920 .*RIFE 60 FPS/);
  assert.equal(await page.locator('#vastBudget,#vastHour,#vastAuto').count(),0);
  assert.doesNotMatch(await page.locator('#vastControls').innerText(),/isi batas biaya|batas biaya total|tarif maksimum|USD per video/i);
  assert.ok(await minutes.isHidden());
  assert.match(await page.locator('#vastLease summary').innerText(),/60/);
  assert.match(await page.locator('#vastLeaseHint').textContent(),/otomatis.*10 menit/i);
  const requirements=await page.locator('#vastRequirements').textContent();
  assert.match(requirements,/16 GB atau mulai 24 GB hingga di bawah 96 GB/);
  assert.doesNotMatch(requirements,/\bRAM\b|64 GiB|kecepatan baca|MB\/detik|\bCPU\b/i);
  assert.match(requirements,/CUDA ≥ 13 · Compute Capability ≥ 8\.0/);
  assert.match(requirements,/keandalan (?:≥|minimal) 95%/i);
  assert.match(requirements,/140 GB/);
  const network=page.locator('#vastSettings #vastNetwork');
  assert.ok(await network.isVisible());
  assert.equal(await network.innerText(),'Unduh dan unggah masing-masing minimal 500 Mbps. Transfer gratis dua arah.');
  assert.equal(await search.innerText(),'Cari GPU');
  await video.setInputFiles(clip(21));
  await page.locator('#vastDuration').filter({hasText:/Video 21 detik/}).waitFor();
  assert.equal(uploads.length,0);
  assert.equal(page.url(),initial);
  assert.equal(await page.locator('#view-create input[type="file"]').count(),2);
  assert.ok(await page.locator('#imageDrop').isVisible() && await page.locator('#videoDrop').isVisible());
  assert.ok(await page.locator('#accountSelect').isHidden() && await page.locator('#generateBtn').isHidden());
  assert.ok(await page.locator('#vastGenerate').isDisabled());
  assert.equal(await page.locator('#view-create #vastKey').count(),0);
  await page.locator('#vastOpenPool').click();
  await page.locator('#view-vast-accounts.active #vastKey').waitFor();
  assert.equal(await page.locator('[data-nav-group="accounts"]').getAttribute('aria-expanded'),'true');
  assert.equal(await page.locator('#vastKey').getAttribute('type'),'password');
  assert.equal(balanceReads,0);assert.ok(await page.locator('#vastCreditPanel').isHidden());
  await page.locator('#vastKey').fill(testKey);
  await page.locator('#vastSaveKey').click();
  await page.getByRole('button',{name:'Ganti kunci'}).waitFor();
  const balance=page.locator('#vastCreditValue');
  await balance.getByText(/3,15/).waitFor();
  assert.equal(balanceReads,1);
  assert.match(await page.locator('#vastUsageValue').innerText(),/0,35/);
  assert.match(await page.locator('#vastUsageLabel').innerText(),/12 Des \(UTC\)/);
  assert.match(await page.locator('#vastCreditTime').innerText(),/13 Des.*WIB/);
  const updateCredit=page.getByRole('button',{name:'Perbarui saldo Vast.ai'});
  credit=null;await updateCredit.click();
  await page.locator('#vastCreditNote').getByText(/izin API key/).waitFor();
  assert.equal(await balance.innerText(),'—');
  credit=0;await updateCredit.click();await balance.getByText(/0,00/).waitFor();
  assert.equal(balanceReads,3);
  assert.equal(await page.locator('#view-vast-accounts a[href="https://cloud.vast.ai/billing/"]').count(),1);
  assert.equal(await page.locator('#vastKey').inputValue(),'');
  assert.equal(saves,1);assert.equal(quotes.length,0);assert.equal(rentals.length,0);
  await page.locator('#vastOpenWorkflow').click();
  assert.equal(await vast.getAttribute('aria-pressed'),'true');
  await page.locator('#vastLease summary').click();
  await minutes.fill('0');await search.click();
  await page.locator('#vastFeedback').filter({hasText:/menit bulat/}).waitFor();
  assert.equal(uploads.length,0);assert.equal(quotes.length,0);
  await minutes.fill('60');assert.ok(await minutes.evaluate(input=>input.checkValidity()));
  await search.click();
  await firstRequest;
  assert.equal(quotes[0].maxHour,null);assert.equal(quotes[0].maxMinutes,60);
  // Drag/drop updates the common source state even if input.files still holds the earlier photo.
  await page.locator('#imageDrop').evaluate(drop=>{
    const data=new DataTransfer();data.items.add(new File(['replacement'],'photo2.png',{type:'image/png'}));
    drop.dispatchEvent(new DragEvent('drop',{dataTransfer:data,bubbles:true,cancelable:true}));
  });
  releaseOffer();
  await page.locator('#vastSearch:enabled').waitFor();
  assert.ok(await page.locator('#vastGenerate').isDisabled());
  assert.ok(await page.locator('#vastSelected').isHidden());
  miss='offline';await search.click();
  await page.getByText('Vast.ai sedang tidak bisa dihubungi.',{exact:true}).waitFor();
  assert.notEqual(await page.locator('#vastFeedback').getAttribute('data-error'),null);
  miss='busy';await search.click();
  await page.locator('#vastFeedback').filter({hasText:'membatasi permintaan'}).waitFor();
  assert.ok(await generate.isHidden());
  miss='empty';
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
    [{received:2,compatible:0,rejected:{disk:2}},/2 penawaran/,/2 .*ruang disk 140 GB/]
  ]){
    audit=scan;
    await search.click();
    await page.locator('#vastFeedback').filter({hasText:summary}).waitFor();
    if(detail)assert.match(await page.locator('#vastOptions').innerText(),detail);
    assert.ok(await generate.isHidden());
    assert.equal(await offers.count(),0);
  }
  assert.equal(uploads.length,2);
  assert.match(await page.locator('#vastSavedSource').innerText(),/photo2.png/);
  miss=false;
  audit={received:listings.length,compatible:5,incomplete:true,failed:1};
  async function scanMarket(duration=60,expected){
    const previous=marketReads;
    const response=page.waitForResponse(res=>res.url().endsWith('/quotes'));
    await search.click();
    const result=await response;
    assert.equal(result.status(),200);
    assert.equal((await result.json()).maxMinutes,duration);
    await offers.first().waitFor();
    await page.locator('#vastSearch:enabled').waitFor();
    assert.equal(marketReads,previous+1,'Every click must fetch current offers');
    assert.deepEqual(await offers.evaluateAll(nodes=>nodes.map(n=>[n.dataset.vram,n.value])),
      expected??[['16','61'],['24','42'],['32','43'],['80','44']]);
    assert.equal(await page.locator('#vastList input:checked').count(),0);
    assert.ok(await generate.isHidden());
    assert.equal(await search.innerText(),'Perbarui penawaran');
    assert.doesNotMatch(await page.locator('#vastList').textContent(),/tercepat|paling hemat|paling seimbang|estimasi waktu/i);
  }
  await scanMarket();
  assert.equal(generationRequests,0);
  assert.deepEqual(quotes.map(q=>[q.spec.photoName,q.spec.videoName]),[['photo1.png','driver.webm'],['photo2.png','driver.webm']]);
  await choose(16);
  assert.match(await page.locator('#vastSelection').innerText(),/Pilihan Anda · 16 GB VRAM/);
  assert.match(await page.locator('#vastGpuName').innerText(),/RTX 4080/);
  assert.match(await page.locator('#vastList label').filter({hasText:'16 GB VRAM'}).innerText(),/RAM 54 GiB/);
  assert.match(await page.locator('#vastList label').filter({hasText:'16 GB VRAM'}).innerText(),/1080p.*gagal.*VRAM 16 GB/);
  await choose(24);
  assert.match(await page.locator('#vastLeaseNote').innerText(),/0,035 per 10 menit/);
  assert.match(await page.locator('#vastCoverage').innerText(),/Hasil sebagian.*5 dari 14 penawaran yang dikirim Vast\.ai/);
  assert.doesNotMatch(await page.locator('#vastCoverage').innerText(),/cadangan|\bRAM\b/);
  assert.match(await page.locator('#vastGpuName').textContent(),/RTX 3090/);
  assert.match(await page.locator('#vastHardware').textContent(),/Compute Capability 8\.6 · CUDA 13/);
  assert.match(await page.locator('#vastHardware').textContent(),/Akatz V1\.5/);
  assert.match(await page.locator('#vastHardware').textContent(),/54 GiB RAM · 4 vCPU/);
  assert.match(await page.locator('#vastHardware').textContent(),/140 GB · baca 125 MB\/detik/);
  assert.match(await page.locator('#vastHardware').textContent(),/Keandalan95% · terverifikasi/);
  assert.match(await page.locator('#vastSpecs').innerText(),/Unduh\s+500 Mbps\s+Unggah\s+500 Mbps/);
  assert.match(await page.locator('#vastList').innerText(),/Unduh 689 · unggah 875 Mbps/);
  assert.equal(uploads.length,2);assert.equal(rentals.length,0);
  // Switching to a video-only workflow and back retains both sources and the selected offer.
  await rife.click();assert.ok(await page.locator('#imageDrop').isHidden());
  assert.ok(await page.locator('#accountSelect').isVisible() && await page.locator('#vastControls').isHidden());
  await vast.click();
  assert.equal(page.url(),initial);assert.match(await page.locator('#imagePreview').innerText(),/photo2.png/);
  for(const width of [360,800,1280]){
    await page.setViewportSize({width,height:900});
    const bounds=await page.locator('#vastControls').boundingBox();
    assert.ok(bounds.x>=0 && bounds.x+bounds.width<=width+1,'Inline controls fit at '+width+' px');
    for(const id of ['#vastList','#vastSelected','#vastSpecs']){
      assert.ok(await page.locator(id).evaluate(n=>n.scrollWidth<=n.clientWidth+1),id+' overflows at '+width);
    }
  }
  await choose(80);
  assert.match(await page.locator('#vastGpuName').textContent(),/A100/);
  assert.match(await page.locator('#vastHardware').textContent(),/Compute Capability 8\.0 · CUDA 13/);
  await choose(32);
  assert.doesNotMatch(await page.locator('#vastList label').filter({hasText:'32 GB VRAM'}).innerText(),/\bRAM\b|NaN|undefined|null/);
  assert.match(await page.locator('#vastHardware').textContent(),/Disk140 GB/);
  assert.doesNotMatch(await page.locator('#vastHardware').textContent(),/NaN|undefined|null|\bRAM\b|vCPU|MB\/detik/);
  assert.match(await page.locator('#vastLeaseNote').innerText(),/perpanjangan otomatis.*10 menit/i);
  assert.match(await page.locator('#vastLeaseNote').innerText(),/0,105 per 10 menit/);
  assert.equal(rentals.length,0);
  await page.setViewportSize({width:800,height:440});
  await page.locator('#vastGenerate').click();
  await page.locator('#vastGenerate[aria-busy="true"]:disabled').waitFor();
  assert.match(await page.locator('#vastGenerate').innerText(),/Memeriksa GPU/);
  assert.match(await page.locator('#vastGenerateStatus').innerText(),/RTX 5090/);
  releaseCheck();
  await page.locator('#vastList input[value="77"]').waitFor();
  assert.ok(await generate.isHidden());
  assert.equal(await page.locator('#vastList input:checked').count(),0);
  const feedback=page.locator('#vastGenerateResult');
  assert.match(await feedback.innerText(),/belum disewa.*GPU sudah diambil/);
  assert.equal(rentals.length,0);assert.equal(quotes.length,2);
  await choose(32);
  assert.match(await page.locator('#vastGpuName').innerText(),/GPU pengganti/);
  assert.ok(await generate.isEnabled());
  // A definite refusal must show the refreshed quote, not a failed video,
  // a preselected replacement or an automatic retry.
  generateMode='refused';
  await generate.click();
  await page.locator('#vastList input[value="78"]').waitFor();
  assert.match(await feedback.innerText(),/GPU belum disewa.*400 invalid_args.*Tinjau/);
  assert.equal(await page.locator('#vastList input:checked').count(),0);
  assert.equal(await page.locator('#vastList input[value="77"]').count(),0);
  assert.ok(await generate.isHidden());
  assert.ok(await page.locator('#vastHistoryLink').isHidden());
  assert.equal(generationRequests,2);assert.equal(rentals.length,0);assert.equal(uploads.length,2);
  await choose(32);
  await page.locator('#vastGenerate:enabled').waitFor();
  generateMode='error';
  await page.locator('#vastGenerate').click();
  await page.getByText(/Pemeriksaan Vast.ai gagal/).waitFor();
  assert.equal(rentals.length,0);
  await page.locator('#vastGenerate:enabled').waitFor();
  generateMode='lost';
  await page.locator('#vastGenerate').click();
  await page.locator('#vastTask:not([hidden])').waitFor();
  await page.locator('#vastHistoryLink:visible').waitFor();
  assert.match(await feedback.innerText(),/Sewa dikonfirmasi.*#123/);
  const rentalSnapshot={...jobs[0]};
  Object.assign(jobs[0],{state:'failed',releasedAt:Date.now(),error:'Proses ComfyUI berhenti.'});
  await page.evaluate(()=>window.vantaVast.refresh());
  assert.match(await feedback.innerText(),/GPU #123 sudah dilepas.*Belum ada MP4/);
  jobs[0]=rentalSnapshot;
  await page.evaluate(()=>window.vantaVast.refresh());
  assert.equal(generationRequests,4);
  await page.setViewportSize({width:1280,height:900});
  assert.deepEqual(rentals,['offer-2']);
  await page.locator('#vastJob summary').click();
  assert.match(await page.locator('#vastJob dl').innerText(),/Instance\s+#123/);
  generateMode='existing';
  audit=null;
  await scanMarket();
  await choose(24);
  await page.locator('#vastGenerate:enabled').click();
  await page.locator('#vastGenerateStatus').getByText(/Tidak ada sewa baru/).waitFor();
  assert.ok(await page.locator('#vastHistoryLink').isVisible());
  assert.equal(uploads.length,2);assert.deepEqual(rentals,['offer-2']);
  jobs[0].startup={code:'loading',at:Date.now(),label:'Mengunduh atau menyiapkan Docker'};
  await page.evaluate(()=>window.vantaVast.refresh());
  await page.locator('#vastJob').getByText(/menyiapkan Docker/).waitFor({timeout:4000});
  jobs[0].startup={code:'inactive',at:Date.now(),label:'Mesin belum aktif'};
  jobs[0].alert={kind:'inactive',at:Date.now(),title:'Mesin belum aktif',message:'Nyalakan mesin yang sama atau hentikan sewa.'};
  jobs[0].deadline=Date.now()+1800000;
  await page.setViewportSize({width:360,height:800});
  await page.evaluate(()=>window.vantaVast.refresh());
  const inactive=page.locator('#vastDecisions [data-warning="inactive"]');
  assert.match(await inactive.innerText(),/jam.*batas/);
  assert.ok(await inactive.evaluate(el=>el.scrollWidth<=el.clientWidth));
  await inactive.getByRole('button',{name:'Nyalakan mesin ini'}).click();
  await page.locator('#vastJob').getByText(/Menunggu Vast.ai menyalakan/).waitFor({timeout:4000});
  assert.deepEqual(starts,[123]);assert.deepEqual(rentals,['offer-2']);assert.equal(uploads.length,2);
  assert.equal(await inactive.count(),0);
  await page.setViewportSize({width:1280,height:900});
  jobs[0].state='setup';
  jobs[0].startup={code:'packages',at:Date.now(),label:'Memasang dependensi',preparation:{done:2,total:8,cached:1,bytes:1e9,mbps:281}};
  await page.evaluate(()=>window.vantaVast.refresh());
  await page.locator('#vastJob').getByText(/2\/8 berkas · 1 GB/).waitFor({timeout:4000});
  assert.match(await page.locator('#vastJob').textContent(),/281 Mbps/);
  jobs[0].startup.preparation={done:8,total:8,cached:1,bytes:4e9,parallel:2,installMs:95000,modelMs:120000,runtimeKind:'prepared'};
  await page.evaluate(()=>window.vantaVast.refresh());
  await page.locator('#vastJob').getByText(/paket terverifikasi/).waitFor({state:'attached',timeout:5000});
  assert.match(await page.locator('#vastJob').textContent(),/2 model besar/);
  assert.match(await page.locator('#vastJob').textContent(),/Waktunya tidak dijumlahkan/);
  jobs[0].state='boot';jobs[0].startup=null;
  jobs[0].alert={kind:'startup',at:Date.now(),title:'Program render belum terhubung',message:'Periksa status mesin.'};
  await page.setViewportSize({width:360,height:800});
  await page.evaluate(()=>window.vantaVast.refresh());
  const warning=page.locator('#vastDecisions [data-warning="startup"]');
  await warning.getByText('Program render belum terhubung').waitFor();
  assert.match(await warning.innerText(),/GPU #123/);
  assert.ok(await warning.getByText('Hentikan sewa').isVisible());
  assert.ok(await warning.evaluate(el=>el.scrollWidth<=el.clientWidth));
  await warning.getByText('Tutup').click();
  await page.evaluate(()=>window.vantaVast.refresh());
  assert.equal(await warning.count(),0);
  jobs[0].alert=null;
  await page.setViewportSize({width:1280,height:900});
  // Notifications arrive with ordinary job updates; no extension request is sent.
  const leaseCard=kind=>page.locator('#vastDecisions [data-lease-notice="'+kind+'"]');
  async function lease(kind,leadMinutes,value){
    const deadline=Date.now()+leadMinutes*60000;
    Object.assign(jobs[0],{state:'render',deadline,progress:{segment:3,segments:4,value,max:8,at:Date.now()},
      leaseNotice:{kind,deadline,leadMinutes,minutes:10,extraRental:.105}});
    await page.evaluate(()=>window.vantaVast.refresh());
    return leaseCard(kind);
  }
  const reminder=await lease('reminder',10,2);
  assert.match(await reminder.innerText(),/Sisa waktu 10 menit/);
  assert.match(await reminder.innerText(),/segmen 3\/4.*langkah 2\/8/);
  assert.match(await reminder.innerText(),/0,105 per 10 menit/);
  assert.equal(await page.getByRole('button',{name:/Lanjutkan \+/}).count(),0);
  await reminder.getByRole('button',{name:'Tutup'}).click();
  await page.evaluate(()=>window.vantaVast.refresh());
  assert.equal(await reminder.count(),0);
  await lease('reminder',5,3);
  assert.match(await reminder.innerText(),/Sisa waktu 5 menit/);
  const renewed=await lease('renewed',10,4);
  assert.match(await renewed.innerText(),/Sewa diperpanjang 10 menit/);
  assert.match(await renewed.innerText(),/langkah 4\/8/);
  assert.deepEqual(decisions,[]);
  const marketTerms={autoExtend:true,spec:jobs[0].spec,offer:jobs[0].offer,maxHour:null,maxBudget:null};
  // A pre-migration Akatz lease retains its manual extension decision.
  Object.assign(jobs[0],{autoExtend:false,leaseNotice:null,spec:{...jobs[0].spec,classMarket:false},
    offer:{...jobs[0].offer,classMarket:false,estimatedCost:.32,minutes:32},maxHour:.85,maxBudget:.60});
  const deadline=Date.now()+240000;
  Object.assign(jobs[0],{state:'render',deadline,
    resources:{at:Date.now(),cpuCores:3.5,cpuLimit:8,ramMiB:14500,freeDiskMiB:15360,gpus:[{use:95,usedMiB:12288,totalMiB:16384}]},
    forecast:{basis:'steps',finishAt:deadline+180000,total:.35,exceedsLease:true},progress:{segment:3,segments:4,value:5,max:8,at:Date.now(),stepMs:194000},
    decision:{deadline,minutes:10,extraRental:.1,projectedTotal:.455}});
  await page.evaluate(()=>window.vantaVast.refresh());
  const notice=page.locator('#vastDecisions');
  assert.match(await page.locator('#vastJob').innerText(),/194 detik per langkah.*melewati batas sewa/);
  const liveText=await page.evaluate(()=>window.vantaVast.historyItems()[0].details.flat().join(' '));
  assert.match(liveText,/GPU 1 95% · VRAM 12 \/ 16 GiB/);
  assert.match(liveText,/Perkiraan lewat batas 3 menit/);
  assert.match(liveText,/CPU terpakai 3,5 \/ 8 vCPU/);
  assert.match(liveText,/laju langkah H3/);
  assert.match(await notice.innerText(),/segmen 3\/4.*langkah 5\/8/);
  assert.match(await notice.innerText(),/0,455/);
  await notice.getByRole('button',{name:'Lanjutkan +10 menit',exact:true}).click();
  await page.locator('#vastDecisions[hidden]').waitFor({state:'attached'});
  assert.deepEqual(decisions,['extend']);assert.equal(rentals.length,1);
  await page.locator('[data-nav-group="history"]').click();
  await page.locator('[data-view="history"]').click();
  await page.locator('[data-history-filter="process"]').click();
  const tile=page.locator('#motionGalleryGrid [data-gallery-open="offer-2"]');
  await tile.getByText('Segmen 3/4 · Langkah 5/8').waitFor();
  await tile.click();
  await page.locator('#noraViewerStatus').getByText('Segmen 3/4 · Langkah 5/8').waitFor();
  assert.match(await page.locator('#noraViewerMeta').innerText(),/194 detik per langkah.*Sisa sewa setelah itu/);
  const historyMeta=page.locator('#noraViewerMeta');
  const leaseInfo=historyMeta.locator('[data-vh="lease"]');
  assert.equal(await historyMeta.locator('details[open]').count(),0);
  const summary=historyMeta.locator('.vh-summary');
  const checkBill=page.locator('#noraViewerActions').getByRole('button',{name:'Cek tagihan',exact:true});
  assert.match(await summary.innerText(),/Estimasi biaya saat ini/);
  assert.ok(await page.locator('#noraViewerActions').getByText('Perbarui status',{exact:true}).isVisible());
  assert.equal(await checkBill.count(),0);
  await leaseInfo.locator('summary').click();
  assert.ok(await leaseInfo.evaluate(el=>el.open));
  assert.equal(historyFeeds.size,1);
  // No refresh or navigation between worker progress, stage change and the finished MP4.
  jobs[0].forecast={basis:'windows',finishAt:deadline+100000,total:.34,exceedsLease:false};
  jobs[0].progress={segment:4,segments:4,at:Date.now()};announceHistory();
  await page.locator('#noraViewerMeta').getByText(/durasi segmen H3 yang selesai/).waitFor({timeout:3500});
  assert.ok(await leaseInfo.evaluate(el=>el.open && el.querySelector('summary')===document.activeElement));
  // Returning to the current lease must not display an earlier forecast.
  Object.assign(jobs[0],marketTerms);
  jobs[0].progress={segment:4,segments:4,value:2,max:8,at:Date.now()};announceHistory();
  await page.locator('#noraViewerStatus').getByText('Segmen 4/4 · Langkah 2/8').waitFor({timeout:3500});
  assert.doesNotMatch(await page.locator('#noraViewerMeta').innerText(),/194 detik per langkah/);
  assert.match(await page.locator('#noraViewerMeta').innerText(),/Perpanjangan otomatis\s+1 kali × 10 menit/i);
  assert.doesNotMatch(await page.locator('#noraViewerMeta').innerText(),/Estimasi awal|Perkiraan MP4 diterima|Anggaran disetujui|NaN/i);
  assert.match(await tile.textContent(),/Segmen 4\/4 · Langkah 2\/8/);
  for(const feed of historyFeeds)feed.end();
  Object.assign(jobs[0],{state:'rife',progress:null});
  await page.locator('#noraViewerStatus').getByText('Interpolasi RIFE').waitFor({timeout:3500});
  assert.equal(await page.locator('#noraViewerStatus progress').count(),0);
  Object.assign(jobs[0],{state:'releasing',releaseAttempts:1,alert:{kind:'release',at:Date.now(),
    title:'Pelepasan GPU belum dikonfirmasi',message:'Biaya mungkin masih berjalan.'}});
  await page.evaluate(()=>window.vantaVast.refresh());
  const issue=page.locator('#vastDecisions [data-warning="release"]');
  await issue.getByRole('link',{name:/Periksa Vast.ai/}).waitFor();
  assert.match(await issue.innerText(),/Biaya mungkin masih berjalan/);
  assert.ok(await issue.getByText('Hentikan sewa').isHidden());
  assert.match(await tile.innerText(),/Pelepasan GPU belum dikonfirmasi/);
  assert.match(await summary.innerText(),/Estimasi biaya saat ini/);
  assert.equal(await checkBill.count(),0);
  jobs[0].alert=null;
  const result='/api/vast/jobs/offer-2/video';
  Object.assign(jobs[0],{state:'done',releasedAt:Date.now(),chargeStatus:'pending',deliveredMs:301000,phaseMs:{transfer:2680},
    output:{url:result,width:1080,height:1920,fps:60,frames:1260,bytes:42e6,audio:true}});
  announceHistory();
  await page.locator('#noraViewerMedia video').waitFor({timeout:3500});
  assert.match(await page.locator('#vastGenerateStatus').textContent(),/GPU #123 sudah dilepas.*MP4 tersedia/);
  assert.equal(await tile.count(),0);
  assert.equal(await issue.count(),0);
  assert.match(await page.locator('#noraViewerContext').innerText(),/VAST.AI/);
  assert.match(await leaseInfo.innerText(),/Tagihan Vast\.ai/i);
  assert.match(await summary.innerText(),/Estimasi biaya sewa.*Menunggu tagihan dari Vast\.ai/s);
  assert.doesNotMatch(await summary.innerText(),/saat ini|Biaya sementara/i);
  assert.ok(await leaseInfo.evaluate(el=>el.open));
  assert.match(await page.locator('#noraViewerStatus').innerText(),/GPU dilepas/);
  assert.match(await historyMeta.locator('.vh-video').innerText(),/21 detik.*1080 × 1920.*60 FPS/s);
  await historyMeta.locator('[data-vh="phases"] summary').click();
  assert.match(await page.locator('#noraViewerMeta').innerText(),/3 detik/);
  assert.match(await page.locator('#noraViewerMeta').innerText(),/5 menit 1 detik/);
  const beforeRefresh=rentals.length;
  const player=await page.locator('#noraViewerMedia video').elementHandle();
  await checkBill.click();
  await page.locator('#noraViewerMeta').getByText(/0,150 ·/).waitFor({timeout:3500});
  assert.match(await summary.innerText(),/Biaya sewa.*0,150/s);
  assert.match(await leaseInfo.innerText(),/0,150 · Diperbarui/);
  assert.doesNotMatch(await historyMeta.innerText(),/Biaya sementara|Laporan awal|masih bisa menyesuaikan|Estimasi biaya|Menunggu tagihan/i);
  Object.assign(jobs[0],{charges:.321,chargesAt:Date.now()+300000});announceHistory();
  await page.locator('#noraViewerMeta').getByText(/0,321 ·/).waitFor({timeout:3500});
  assert.match(await summary.innerText(),/Biaya sewa.*0,321/s);
  assert.equal(await summary.locator('.vh-note').count(),0);
  // A failed refresh keeps the previous charge. A new zero is a valid charge even without a date.
  const latestBill={charges:jobs[0].charges,chargesAt:jobs[0].chargesAt,chargeStatus:jobs[0].chargeStatus};
  jobs[0].chargeStatus='unavailable';
  await page.evaluate(()=>window.vantaVast.refresh());
  assert.match(await summary.innerText(),/0,321.*tagihan terakhir/s);
  Object.assign(jobs[0],{charges:0,chargesAt:null,chargeStatus:'reported'});
  await page.evaluate(()=>window.vantaVast.refresh());
  assert.match(await summary.innerText(),/Biaya sewa.*0,000/s);
  assert.doesNotMatch(await leaseInfo.innerText(),/Invalid Date|Diperbarui|NaN/);
  Object.assign(jobs[0],latestBill);
  await page.evaluate(()=>window.vantaVast.refresh());
  assert.equal(await historyMeta.locator('details[open]').count(),2);
  assert.equal(rentals.length,beforeRefresh);
  assert.ok(await player.evaluate(el=>el.isConnected));
  assert.equal(await page.locator('#noraViewerMedia video').getAttribute('src'),base+result);
  assert.match(await page.locator('#noraViewerActions a[download]').getAttribute('href'),/\?download=1$/);
  await historyMeta.locator('details[open]').evaluateAll(sections=>sections.forEach(el=>el.open=false));
  const previousViewport=page.viewportSize();
  for(const [width,height] of [[1280,840],[680,1060],[390,844],[320,640]]){
    await page.setViewportSize({width,height});
    const layout=page.locator('.vast-view .nora-viewer-layout');
    await layout.evaluate(el=>{el.scrollTop=0;el.querySelector('.nora-viewer-details').scrollTop=0;});
    assert.ok(await layout.evaluate(el=>el.scrollWidth<=el.clientWidth));
    assert.ok(await historyMeta.evaluate(el=>el.scrollWidth<=el.clientWidth+1));
    assert.ok(await historyMeta.locator('.vh-summary').isVisible());
    if(process.env.CI)await page.screenshot({path:'/tmp/vanta-rh-export-motion-history-'+width+'.png',animations:'disabled'});
  }
  await page.setViewportSize(previousViewport);
  jobs.push({...jobs[0],id:'crash-test',spec:{...jobs[0].spec,eProfile:'e-motion-trial-1',visualProfile:'e-visual-1'},state:'failed',output:null,error:'Proses ComfyUI berhenti (kode -9, node 1011).',
    lastRenderProgress:{segment:1,segments:2,value:6,max:8,stepMs:195000,at:Date.now()}});
  assert.deepEqual(legacySubmissions,[]);assert.deepEqual(errors,[]);
  await page.goto(base+'/?view=history');
  assert.ok(await page.locator('#view-history.active').isVisible());
  await page.locator('#motionGalleryGrid [data-gallery-open="offer-2"]').waitFor();
  await page.locator('#motionGalleryGrid [data-gallery-open="crash-test"]').click({timeout:5000});
  assert.match(await page.locator('#noraViewerMeta').innerText(),/Segmen 1\/2 · langkah 6\/8 · 195 detik per langkah/);
  assert.equal(await page.locator('#noraViewerTitle').innerText(),'Akatz V1.5 · E Gerak (uji coba)');
  assert.equal(await page.locator('#noraViewerMedia video').count(),0);
  assert.equal(await historyMeta.locator('details[open]').count(),0);
  assert.match(await page.locator('#noraViewerError').innerText(),/Proses ComfyUI berhenti/);
  await page.setViewportSize({width:360,height:780});
  const details=historyMeta.locator('[data-vh="usage"] summary');
  await details.focus();await page.keyboard.press('Enter');
  assert.match(await historyMeta.innerText(),/CPU terpakai/);
  assert.ok(await page.locator('.vast-view .nora-viewer-layout').evaluate(el=>el.scrollWidth<=el.clientWidth));
  await page.keyboard.press('Escape');
  assert.ok(await page.locator('#noraGalleryViewer').isHidden());
  await page.setViewportSize({width:1280,height:900});
  jobs.pop();
  await page.goto(base+'/?workflow=vastAkatzE3');
  assert.equal(await vast.getAttribute('aria-pressed'),'true');assert.ok(await page.locator('#vastControls').isVisible());
  await page.locator('#vastJob summary').filter({hasText:/Biaya sewa.*0,321/}).waitFor();
  assert.match(await page.locator('#vastSavedSource').innerText(),/photo2.png/);
  const priorGenerateRequests=generationRequests;
  await scanMarket();
  await choose(32);
  const searches=marketReads;
  await page.reload();
  await offers.first().waitFor();
  assert.equal(await page.locator('#vastList input:checked').count(),0,'Reloading a quote never chooses a machine');
  assert.ok(await generate.isHidden());
  assert.equal(marketReads,searches);
  await choose(32);
  for(const [hour,machine,message] of [[.21,64,/masih sama/],[.20,64,/Tarif berubah/],[.20,109,/Pilihan mesin berubah/]]){
    fixture.dph_total=hour;
    fixture.machine_id=machine;
    await scanMarket();
    assert.match(await page.locator('#vastFeedback').innerText(),message);
    assert.match(await page.locator('#vastList label').filter({hasText:'24 GB VRAM'}).innerText(),new RegExp('Mesin #'+machine));
    await choose(24);
  }
  assert.equal(marketReads,searches+3);
  assert.equal(uploads.length,2);
  assert.equal(generationRequests,priorGenerateRequests);

  toolHistory={avoidedMachine:142};
  await scanMarket();
  assert.match(await page.locator('#vastList').innerText(),/Mesin #142.*dua kegagalan/);
  toolHistory={toolRiskAt:Date.now()-1000};
  await scanMarket();
  const warningRow=page.locator('#vastList label').filter({hasText:'24 GB VRAM'});
  assert.match(await warningRow.innerText(),/gagal dua kali dalam 24 jam/);
  assert.equal(await page.locator('#vastList input:checked').count(),0);
  await choose(24);
  assert.match(await page.locator('#vastLeaseNote').innerText(),/Biaya sewa tetap berjalan/);
  assert.equal(generationRequests,priorGenerateRequests);
  toolHistory=null;
  const guide=page.locator('#vastGuide');
  assert.equal(await guide.inputValue(),'original');
  await guide.selectOption('photo');
  assert.ok(await page.locator('#vastGuideHint').isVisible());
  assert.ok(await generate.isHidden());
  await scanMarket();
  assert.equal(quotes.at(-1).spec.eProfile,'e-photo-motion-1');
  await choose(24);
  await page.reload();
  await offers.first().waitFor();
  assert.equal(await guide.inputValue(),'photo');
  assert.equal(await page.locator('#vastList input:checked').count(),0);
  await guide.selectOption('shape');
  assert.ok(await generate.isHidden());
  assert.match(await page.locator('#vastGuideHint').innerText(),/bentuk tubuh/);
  await scanMarket();
  assert.equal(quotes.at(-1).spec.eProfile,'e-shape-motion-1');
  await choose(24);
  await page.reload();
  await offers.first().waitFor();
  assert.equal(await guide.inputValue(),'shape');
  assert.equal(await page.locator('#vastList input:checked').count(),0);
  await guide.selectOption('motion');
  assert.ok(await generate.isHidden());
  assert.match(await page.locator('#vastGuideHint').innerText(),/foto yang sama di setiap segmen/);
  await scanMarket();
  assert.equal(quotes.at(-1).spec.eProfile,'e-motion-trial-1');
  await choose(24);
  assert.match(await page.locator('#vastHardware').textContent(),/E Gerak .*uji coba/);
  await page.reload();
  await offers.first().waitFor();
  assert.equal(await guide.inputValue(),'motion');
  assert.equal(await page.locator('#vastList input:checked').count(),0);
  await guide.selectOption('single');
  assert.ok(await generate.isHidden());
  assert.ok(await page.locator('#vastPoseTime').isHidden());
  assert.match(await page.locator('#vastGuideHint').innerText(),/latar foto.*patokan pose awal/);
  await scanMarket();
  assert.equal(quotes.at(-1).spec.eProfile,'e-single-1');
  assert.match(await page.locator('#vastGuideHint').innerText(),/Generate.*workflow.*waktu sewa/);
  await choose(24);
  assert.match(await page.locator('#vastHardware').textContent(),/E Satu Segmen.*1 segmen · 8 langkah.*Foto referensi di seluruh durasi/s);
  assert.doesNotMatch(await page.locator('#vastHardware').textContent(),/Detail disaring pada \d+ dari \d+ frame/);
  assert.match(await page.locator('#vastLeaseNote').textContent(),/VRAM kurang/);
  await page.reload();
  await offers.first().waitFor();
  assert.equal(await guide.inputValue(),'single');
  assert.equal(await page.locator('#vastList input:checked').count(),0);
  await choose(24);
  assert.equal(uploads.length,2);
  assert.equal(generationRequests,priorGenerateRequests);
  const time=page.locator('#vastPoseTime');
  const resolution=page.locator('#vastResolution');
  assert.ok(await resolution.isHidden());
  assert.ok(await time.isHidden());
  await guide.selectOption('alissonerdx');
  assert.ok(await resolution.isVisible());
  assert.equal(await resolution.inputValue(),'1080');
  assert.deepEqual(await resolution.locator('option').allTextContents(),['1080p','768p']);
  assert.ok(await generate.isHidden());
  assert.ok(await time.isHidden());
  assert.match(await page.locator('#vastGuideHint').innerText(),/Pose awal.*video/);
  await scanMarket(60,[['80','44']]);
  assert.match(await page.locator('#vastFeedback').textContent(),/32 GB ke bawah diblokir/);
  assert.equal(quotes.at(-1).spec.eProfile,'alissonerdx-native-v1');
  await choose(80);
  assert.match(await page.locator('#vastHardware').textContent(),/Alissonerdx.*Character Swap v1.1 Native.*1 segmen · 8 langkah.*Frame pertama video/s);
  assert.match(await page.locator('#vastLeaseNote').textContent(),/Alissonerdx.*32 GB ke bawah diblokir.*memori/);
  nativeFailureRevision=motionTransferRevision;
  await scanMarket(60,[['80','44']]);
  assert.doesNotMatch(await page.locator('#vastFeedback').textContent(),/diblokir/);
  await choose(80);
  assert.doesNotMatch(await page.locator('#vastLeaseNote').textContent(),/diblokir/);
  const scansBeforeChange=marketReads;
  await resolution.selectOption('768');
  assert.equal(await offers.count(),0);
  assert.ok(await generate.isHidden());
  assert.match(await page.locator('#vastPhotoTarget').innerText(),/768 × 1366 .*RIFE 60 FPS/);
  assert.match(await vast.textContent(),/Alissonerdx · 768p native/);
  assert.equal(marketReads,scansBeforeChange);
  await scanMarket(60,[['24','42'],['32','43'],['80','44']]);
  assert.equal(quotes.at(-1).spec.nativeResolution,768);
  assert.equal(await page.locator('#vastList label').filter({hasText:'16 GB VRAM'}).count(),0);
  await choose(24);
  assert.match(await page.locator('#vastHardware').textContent(),/768p.*768 × 1376.*1 segmen/s);
  await resolution.selectOption('1080');
  assert.ok(await generate.isHidden());
  assert.equal(await offers.count(),0);
  assert.match(await page.locator('#vastPhotoTarget').innerText(),/1080 × 1920/);
  await resolution.selectOption('768');
  await scanMarket(60,[['24','42'],['32','43'],['80','44']]);
  await page.reload();
  await offers.first().waitFor();
  assert.equal(await guide.inputValue(),'alissonerdx');
  assert.equal(await resolution.inputValue(),'768');
  assert.match(await page.locator('#vastPhotoTarget').innerText(),/768 × 1366/);
  assert.equal(await page.locator('#vastList input:checked').count(),0);
  await choose(32);
  assert.equal(uploads.length,2);
  assert.equal(generationRequests,priorGenerateRequests);
  // Inspect the browser payload at the localhost boundary. No provider request.
  const nativeOffer=quotes.at(-1);
  const submitPath='**/api/vast/jobs/'+nativeOffer.id+'/generate';
  let payload;
  await page.route(submitPath,route=>{
    payload=route.request().postDataJSON();
    return route.fulfill({status:409,json:{error:'Akhir simulasi lokal.'}});
  },{times:1});
  await generate.click();
  await page.getByText(/Akhir simulasi lokal/).first().waitFor();
  assert.equal(payload.photoMotion,'alissonerdx');
  assert.equal(payload.nativeResolution,768);
  assert.equal(payload.nativeRevision,nativeRevision);
  assert.equal(payload.anchorFrame,undefined);
  assert.equal(payload.quoteVersion,nativeOffer.quoteVersion);
  assert.equal(generationRequests,priorGenerateRequests);
  await guide.selectOption('fl2va');
  assert.ok(await resolution.isHidden());
  assert.match(await page.locator('#vastPhotoTarget').innerText(),/1080 × 1920/);
  assert.match(await vast.textContent(),/Turbo8 Tekstur E · 1080p native/);
  assert.ok(await generate.isHidden());
  assert.ok(await time.isVisible());
  assert.equal(await time.inputValue(),'0');
  await time.fill('3.25');
  await scanMarket();
  assert.match(await page.locator('#vastGuideHint').innerText(),/Generate.*workflow.*waktu sewa/);
  assert.equal(quotes.at(-1).spec.anchorFrame,78);
  await choose(24);
  assert.match(await page.locator('#vastHardware').textContent(),/E FL2VA .*Akatz V1.5/);
  assert.match(await page.locator('#vastHardware').textContent(),/Frame 79 pada 24 FPS/);
  assert.match(await page.locator('#vastHardware').textContent(),/panduan gerak tanpa gambar asli video/);
  await page.reload();
  await offers.first().waitFor();
  assert.equal(await guide.inputValue(),'fl2va');
  assert.equal(await time.inputValue(),'3.25');
  await choose(24);
  await time.fill('0');
  assert.ok(await generate.isHidden());
  await guide.selectOption('photo');
  assert.ok(await time.isHidden());
  assert.ok(await generate.isHidden());
  assert.match(await page.locator('#vastGuideHint').innerText(),/siluet/);
  await guide.selectOption('original');
  assert.ok(await page.locator('#vastGuideHint').isHidden());
  assert.ok(await generate.isHidden());
  await scanMarket();
  await choose(24);
  assert.equal(uploads.length,2);
  assert.equal(generationRequests,priorGenerateRequests);
  // Changing a lease must cancel the previous selection and bind a fresh quote.
  await page.locator('#vastLease summary').click();
  await minutes.fill('90');
  assert.ok(await generate.isHidden());
  await scanMarket(90);
  await choose(24);
  assert.match(await page.locator('#vastSpecs').innerText(),/90 menit/);

  // Disallow old terms or paid transfers, including restored quotes.
  const stale=quotes.at(-1);
  stale.offer.ingress=.02;
  stale.offer.transferEstimate=1.33;
  await page.reload();
  await page.locator('#vastFeedback').filter({hasText:/Cari GPU lagi/}).waitFor();
  assert.ok(await generate.isHidden());
  assert.match(await page.locator('#vastSavedSource').innerText(),/photo2.png/);
  await page.route('**/api/vast/quotes',async route=>{
    const response=await route.fetch(),json=await response.json();
    delete json.autoExtend;
    await route.fulfill({response,json});
  },{times:1});
  await search.click();
  await page.locator('#vastFeedback').filter({hasText:'Cari GPU lagi'}).waitFor();
  assert.ok(await generate.isHidden());
  assert.equal(await offers.count(),0);
  await page.route('**/api/vast/quotes',async route=>{
    const response=await route.fetch(),json=await response.json();
    json.choices=json.choices.filter(o=>o.vramClass!==16);
    const valid=json.choices[0];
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
      {...valid,id:51,vramClass:48,vram:96000/1024},
      {...valid,id:52,name:'RTX PRO 6000',vramClass:90,vram:90});
    for(const [i,field] of [{gpuCount:2},{verified:false},{computeCap:750},{cuda:12.9},
      {cpuArch:'arm64'},{gpuArch:'amd'},{releaseSeconds:0},{classMarket:false},
      {machineId:0},{name:'  '},{id:0}].entries()){
      json.choices.push({...valid,id:70+i,vramClass:48,vram:48,...field});
    }
    await route.fulfill({response,json});
  },{times:1});
  await page.locator('#vastSearch').click();
  await offers.first().waitFor();
  assert.deepEqual(await offers.evaluateAll(nodes=>nodes.map(n=>n.value)),['42','43','44']);
  assert.ok(await generate.isHidden());
  await choose(24);
  assert.ok(await generate.isVisible());
  // Expired offers must never authorize a new lease.
  quotes.at(-1).expires=Date.now()-1;
  await page.reload();
  await page.locator('#vastExpires').filter({hasText:'kedaluwarsa'}).waitFor();
  assert.ok(await generate.isHidden());
  assert.equal(generationRequests,priorGenerateRequests);
  assert.equal(uploads.length,2);assert.deepEqual(rentals,['offer-2']);

  // When a two-minute Full HD job needs more scratch space, show the actual
  // disk allocation in the selected rate and reject stale 140 GB quotes.
  uploads.at(-1).duration=120;
  await page.route('**/api/vast/quotes',async route=>{
    const response=await route.fetch(),json=await response.json();
    assert.equal(json.spec.requirements.diskGB,171);
    json.choices.unshift({...json.offer,id:95,vramClass:24,vram:24,disk:140});
    await route.fulfill({response,json});
  },{times:1});
  await search.click();
  await offers.first().waitFor();
  assert.deepEqual(await offers.evaluateAll(nodes=>nodes.map(n=>n.value)),['43']);
  assert.match(await page.locator('#vastCoverage').innerText(),/disk 171 GB/);
  await choose(32);
  assert.match(await page.locator('#vastHardware').textContent(),/Disk171 GB/);
  assert.equal(generationRequests,priorGenerateRequests);
  await page.goto(base+'/?view=vast-accounts');
  await page.getByRole('button',{name:'Ganti kunci'}).waitFor();
  await balance.getByText(/0,00/).waitFor();
  assert.equal(balanceReads,4);
  await page.setViewportSize({width:360,height:780});
  assert.ok(await updateCredit.isVisible());
  assert.ok(await page.locator('#view-vast-accounts').evaluate(el=>el.scrollWidth<=el.clientWidth+1));
  assert.equal(await page.locator('#vastKey').inputValue(),'');
  canSaveKey=false;await page.reload();
  await page.getByText('Kunci ini dikelola di Railway.').waitFor();
  assert.ok(await page.locator('#vastKeyForm').isHidden());
  assert.equal(saves,1);assert.deepEqual(errors,[]);
  // In a separate tab, an earlier definite rejection must never be confused
  // with a new attempt. Only the two source receipts and guide can be restored.
  const retry=await browser.newPage({viewport:{width:360,height:780}});
  retry.setDefaultTimeout(8000);
  retry.on('pageerror',e=>errors.push(e.message));
  await retry.route('https://**',r=>r.abort());
  const original=quotes.find(q=>q.spec.eProfile==='e-fl2va-1');
  const rejected={...original,priorRentalRefusal:true,state:'failed',started:Date.now()-1200000,
    releasedAt:Date.now()-1199000,billedMs:0,estimatedRental:0,choices:null,
    spec:{...original.spec,anchorFrame:7},error:'Vast.ai menolak pengaturan sewa (400 invalid_args).'};
  await retry.route('**/api/vast/jobs',r=>r.fulfill({json:{jobs:[rejected]}}));
  const previousReads=marketReads, previousRequests=generationRequests;
  const results=retry.locator('#vastJob');
  const reuse=retry.getByRole('button',{name:'Pakai kembali foto dan video'});
  await retry.goto(base+'/?workflow=vastAkatzE3');
  await reuse.waitFor();
  assert.match(await retry.locator('#vastTaskTitle').innerText(),/PERCOBAAN SEBELUMNYA/);
  assert.match(await results.innerText(),/GPU tidak disewa/);
  assert.doesNotMatch(await results.innerText(),/invalid_args|Gagal/);
  await results.locator('summary').click();
  assert.match(await results.innerText(),/400 invalid_args/);
  assert.doesNotMatch(await results.innerText(),/Menunggu konfirmasi/);
  await retry.route('**/api/vast/sources/*',r=>r.fulfill({status:410,json:{error:'Masa simpan referensi berakhir.'}}),{times:1});
  await reuse.click();
  await retry.locator('#vastFeedback').filter({hasText:'Masa simpan'}).waitFor();
  assert.ok(await retry.locator('#vastSearch').isDisabled());
  // A late receipt must not overwrite a newly selected file.
  await retry.reload();
  let finishReceipt;
  const delayed=new Promise(resolve=>{finishReceipt=resolve;});
  await retry.route('**/api/vast/sources/*',async r=>{await delayed;await r.continue();},{times:1});
  const readStarted=retry.waitForRequest('**/api/vast/sources/*');
  await reuse.click();
  await readStarted;
  await retry.locator('#referenceImage').setInputFiles({name:'different.png',mimeType:'image/png',buffer:Buffer.from(photoFixture,'base64')});
  finishReceipt();
  await retry.locator('#vastGuide:enabled').waitFor();
  assert.match(await retry.locator('#imagePreview').innerText(),/different.png/);
  assert.equal(await retry.locator('#vastSavedSource').textContent(),'');
  assert.equal(await retry.locator('#vastGuide').inputValue(),'original');
  assert.ok(await reuse.isHidden() && await retry.locator('#vastSearch').isDisabled());
  await retry.reload();
  await reuse.waitFor();
  assert.ok(await retry.locator('#vastControls').evaluate(n=>n.scrollWidth<=n.clientWidth+1));
  await reuse.click();
  await retry.locator('#vastSearch:enabled').waitFor();
  assert.ok(await reuse.isHidden());
  assert.equal(await retry.locator('#vastGuide').inputValue(),'fl2va');
  assert.equal(Math.floor(Number(await retry.locator('#vastPoseTime').inputValue())*24),7);
  assert.match(await retry.locator('#vastSavedSource').innerText(),/photo2.png/);
  assert.ok(await retry.locator('#vastGenerate').isHidden());
  assert.equal(marketReads,previousReads);
  await retry.locator('#vastSearch').click();
  await retry.locator('#vastList input').first().waitFor();
  assert.equal(quotes.at(-1).sourceId,original.sourceId);
  assert.equal(quotes.at(-1).spec.anchorFrame,7);
  assert.equal(await retry.locator('#vastList input:checked').count(),0);
  assert.ok(await retry.locator('#vastGenerate').isHidden());
  assert.equal(generationRequests,previousRequests);assert.equal(uploads.length,2);
  assert.deepEqual(rentals,['offer-2']);assert.deepEqual(errors,[]);
  await retry.close();
  // A finished native job must stay distinct from older jobs on a fresh phone view.
  const history=await browser.newPage({viewport:{width:360,height:780}});
  history.setDefaultTimeout(8000);
  history.on('pageerror',e=>errors.push(e.message));
  await history.route('https://**',r=>r.abort());
  const finished={...jobs[0],id:'native-complete',spec:nativeOffer.spec};
  const oldNative=[previousNative,motionTransferRevision].map((revision,i)=>({...finished,
    id:'transfer-'+i,spec:{...finished.spec,revision}}));
  await history.route('**/api/vast/jobs',r=>r.fulfill({json:{jobs:[finished,...oldNative,jobs[0]]}}));
  await history.goto(base+'/?view=history');
  const card=history.locator('#motionGalleryGrid [data-gallery-open="native-complete"]');
  await card.waitFor();
  assert.match(await card.innerText(),/Alissonerdx.*Character Swap v1.1 Native/);
  for(const job of oldNative){
    const oldCard=history.locator('#motionGalleryGrid [data-gallery-open="'+job.id+'"]');
    assert.match(await oldCard.innerText(),/Motion Transfer v1.0.*Native Guide Latents/);
  }
  await card.click();
  assert.match(await history.locator('#noraViewerTitle').innerText(),/Alissonerdx.*Character Swap v1.1 Native/);
  assert.ok(await history.locator('.vast-view .nora-viewer-layout').evaluate(el=>el.scrollWidth<=el.clientWidth+1));
  assert.equal(generationRequests,previousRequests);
  assert.deepEqual(errors,[]);
  await history.close();
  console.log('PASS: Akatz Motion Control above RIFE, shared source media, stale quote invalidation, separate rent action, return to Motion History and deep link.');
}finally{releaseOffer();await browser.close();server.close();}
