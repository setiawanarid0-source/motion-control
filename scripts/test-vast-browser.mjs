import assert from 'node:assert/strict';
import fs from 'node:fs';
import express from 'express';
import multer from 'multer';
import { chromium } from 'playwright-core';
import {comparison15s,host,referenceRun,video as trialVideo} from './simulate-vast-cost.mjs';
import {revision} from '../vast/workflow.js';
import {findGpuOptions} from '../vast/provider.js';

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
let miss=false,generateMode='check',generationRequests=0;
let releaseCheck;
const holdGenerate=new Promise(resolve=>{releaseCheck=resolve;});
app.post('/api/vast/sources',upload,(req,res)=>{
  const receipt={id:'source-'+(uploads.length+1),expires:Date.now()+72*3600000,duration:21,photoName:req.files.photo[0].originalname,videoName:req.files.video[0].originalname};
  uploads.push(receipt);res.status(201).json(receipt);
});
app.get('/api/vast/sources/:id',(req,res)=>res.json(uploads.find(x=>x.id===req.params.id)));
app.post('/api/vast/quotes',express.json(),async(req,res)=>{
  assert.equal(req.is('application/json'),'application/json');
  assert.ok(req.body.maxHour===null || (Number(req.body.maxHour)>=.35 && Number(req.body.maxHour)<=.85));
  assert.ok(req.body.maxBudget>0);
  const src=uploads.find(u=>u.id===req.body.sourceId);assert.ok(src);
  assert.equal(req.body.includeAlternatives,true);
  if(miss==='offline')return res.status(502).json({error:'Vast.ai sedang tidak bisa dihubungi.'});
  if(miss==='budget')return res.json({state:'no_match',maxHour:null,maxBudget:req.body.maxBudget,maxMinutes:req.body.maxMinutes,
    availability:{checked:3,lowestTotal:.2096,lowestSeconds:1016,shortestSeconds:5600,shortestTotal:.19},alternatives:[]});
  if(miss)return res.json({state:'no_match',maxHour:Number(req.body.maxHour),maxMinutes:Number(req.body.maxMinutes),
    availability:{transfer:{checked:7,paid:6,missing:1}},
    alternatives:miss===true?[{name:'GPU alternatif',ingress:0,egress:0,hour:.5,minutes:45,estimatedCost:.375,maxHour:.5,maxMinutes:60}]:[]});
  const job={id:'offer-'+(quotes.length+1),pricing:'hourly-free-transfer',sourceId:src.id,mediaExpires:src.expires,
    maxHour:req.body.maxHour===null?null:Number(req.body.maxHour),maxBudget:req.body.maxBudget,state:'quoted',expires:Date.now()+300000,maxMinutes:Number(req.body.maxMinutes),
    spec:{revision,width:1080,height:1920,duration:21,photoName:src.photoName,videoName:src.videoName},
    offer:{id:42,name:'GPU uji',cpuArch:'amd64',down:1100,setupMinutes:10,renderMinutes:34,transferEstimate:0,vram:96,ram:192,cores:16,disk:100,ingress:0,egress:0,hour:.313,minutes:44,estimatedCost:.2296}};
  if(job.maxHour===.39){
    // Real quote comparison logic, in-memory offers. No marketplace or worker.
    job.spec={...job.spec,...trialVideo(1440)};
    const rows=[referenceRun.offer,host(2,.285,2,{machine_id:1}),host(3,.20,1,
      {gpu_name:'RTX 5070 Ti',gpu_mem_bw:734.6,inet_down:180})];
    const result=await findGpuOptions({search:async()=>rows,jobHistory:()=>[referenceRun]},job.spec,job.maxHour,job.maxMinutes,null,[],undefined,job.maxBudget);
    if(!result.offer)return res.json({...result,state:'no_match',maxHour:job.maxHour,maxMinutes:job.maxMinutes,maxBudget:job.maxBudget});
    Object.assign(job,result);
  }
  if(job.maxHour===.85){
    const {spec,rows}=comparison15s();
    // A fifth offer saves only 33 more seconds at a much higher total.
    rows.push({...rows[1],id:5,machineId:5,hour:.85,memoryBandwidth:1500});
    job.spec={...job.spec,...spec};
    Object.assign(job,await findGpuOptions({search:async()=>rows},job.spec,job.maxHour,job.maxMinutes,null,[],undefined,job.maxBudget));
  }else if(job.maxHour>=.50){
    job.offer={...job.offer,gpuCount:1,machineId:21,diskBW:28.8,estimate:{interrupted:true,missedMinutes:60,samples:0,down:1000,coldGB:52.8,readGB:46.4,diskReadMinutes:26.85}};
    job.choices=[job.offer,{...job.offer,id:43,name:'GPU ganda',machineId:22,gpuCount:2,vram:24,hour:.50,minutes:40,estimatedCost:.3334}];
    assert.equal(req.body.recent,undefined,'Recheck all offers on each new search');
  }
  quotes.push(job);
  if(quotes.length===1){receivedOffer();await pause;}
  res.json(job);
});
app.post('/api/vast/jobs/:id/generate',express.json(),async(req,res)=>{
  generationRequests++;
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
    delete q.choices;
    q.quoteVersion=2;q.notice='GPU sudah diambil. Periksa penawaran baru.';
    q.offer={...q.offer,id:77,name:'GPU pengganti',minutes:68,renderMinutes:58,estimatedCost:.3548,ram:null};return res.json(q);
  }
  assert.equal(req.body.quoteVersion,2);assert.equal(req.body.offerId,77);
  rentals.push(req.params.id);
  const j={...quotes.find(q=>q.id===req.params.id),started:Date.now(),state:'boot',instance:123,billedMs:0,estimatedRental:0,rentalWindowMs:5400000};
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
  const cards=page.locator('#workflowList > .workflow-card'),vast=cards.nth(1),rife=cards.nth(2);
  assert.deepEqual((await cards.evaluateAll(nodes=>nodes.map(n=>n.dataset.workflow))).slice(0,4),['vastOpenJutsu','vastAkatzE3','rife60','motionflyHD']);
  assert.match(await vast.textContent(),/Akatz V1.5 · Motion Control/);
  assert.match(await vast.textContent(),/Tanpa upscale atau refine/);
  assert.match(await vast.textContent(),/Turbo8 Tekstur E · 1080p native · RIFE 60 FPS/);
  assert.equal(await cards.nth(3).getAttribute('aria-pressed'),'true');
  const initial=page.url();
  const photo=page.locator('#referenceImage'),video=page.locator('#videoReference');
  const budget=page.locator('#vastBudget'),minutes=page.locator('#vastMinutes'),hour=page.locator('#vastHour');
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
  await page.waitForFunction(()=>document.querySelector('#vastBudget').value==='0.30');
  assert.match(await page.locator('#vastPhotoTarget').textContent(),/Foto 2160 × 3840 .*Target MP4 1080 × 1920 .*RIFE 60 FPS/);
  assert.equal(await minutes.inputValue(),'25');assert.equal(await hour.inputValue(),'');
  await budget.fill('0,22');await minutes.fill('38');
  await photo.setInputFiles({name:'photo1.png',mimeType:'image/png',buffer:Buffer.from('photo')});
  assert.equal(await budget.inputValue(),'0,22');assert.equal(await minutes.inputValue(),'38');
  await page.locator('#vastAuto').click();
  assert.equal(await budget.inputValue(),'0.30');assert.equal(await minutes.inputValue(),'25');
  // A 15 s visual track can have a longer container duration (AAC padding).
  // The number on screen and the automatic limits must use the same precision.
  const previewDuration=seconds=>video.evaluate((input,t)=>window.vantaVast.videoReady(input.files[0],t),seconds);
  for(const [duration,cost,limit] of [[.2,'0.25',20],[5,'0.25',20],[10,'0.30',25],[15,'0.35',30],
    [20,'0.40',35],[25,'0.45',40],[30,'0.50',45],[60,'0.80',75]]){
    await previewDuration(duration);
    assert.equal(await budget.inputValue(),cost);
    assert.equal(await minutes.inputValue(),String(limit));
    assert.equal(await hour.inputValue(),'');
  }
  await previewDuration(15.04644);
  assert.match(await page.locator('#vastTarget').innerText(),/di bawah 25 menit.*0,30.*sebelum 30 menit.*0,35 per video/);
  assert.match(await page.locator('#vastDuration').innerText(),/Video 15 detik/);
  assert.equal(await budget.inputValue(),'0.35');assert.equal(await minutes.inputValue(),'30');
  await previewDuration(15.12);
  assert.equal(await budget.inputValue(),'0.40');assert.equal(await minutes.inputValue(),'35');
  await previewDuration(7.501);
  assert.equal(await budget.inputValue(),'0.30');assert.equal(await minutes.inputValue(),'25');
  await video.setInputFiles(clip(21));
  await page.waitForFunction(()=>document.querySelector('#vastMinutes').value==='40');
  assert.equal(await budget.inputValue(),'0.45');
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
  assert.equal(await minutes.inputValue(),'40');
  await budget.fill('0,001');await page.locator('#vastSearch').click();
  await page.locator('#vastFeedback').getByText(/dua angka desimal/).waitFor();
  await budget.fill('0,60');
  await minutes.fill('0');await page.locator('#vastSearch').click();
  await page.locator('#vastFeedback').getByText(/menit bulat/).waitFor();
  assert.equal(uploads.length,0);assert.equal(quotes.length,0);
  await minutes.fill('90');assert.ok(await minutes.evaluate(input=>input.checkValidity()));
  // A browser preview can disagree with Vanta's measured duration. A corrected
  // duration must not reset either of the manually entered caps.
  await previewDuration(21.1);
  assert.match(await page.locator('#vastDuration').innerText(),/21,1 detik/);
  await page.locator('#vastSearch').click();
  await firstRequest;
  assert.match(await page.locator('#vastDuration').innerText(),/Video 21 detik/);
  assert.equal(quotes[0].maxHour,null);assert.equal(quotes[0].maxMinutes,90);assert.equal(quotes[0].maxBudget,.6);
  // Drag/drop updates the common source state even if input.files still holds the earlier photo.
  await page.locator('#imageDrop').evaluate(drop=>{
    const data=new DataTransfer();data.items.add(new File(['replacement'],'photo2.png',{type:'image/png'}));
    drop.dispatchEvent(new DragEvent('drop',{dataTransfer:data,bubbles:true,cancelable:true}));
  });
  releaseOffer();
  await page.locator('#vastSearch:enabled').waitFor();
  assert.ok(await page.locator('#vastGenerate').isDisabled());
  assert.ok(await page.locator('#vastSelected').isHidden());
  assert.equal(await minutes.inputValue(),'90','Replacing only a photo keeps the video settings');
  await budget.fill('0.20');miss='budget';await page.locator('#vastSearch').click();
  await page.locator('#vastOptions').getByText(/0,2096/).waitFor();
  assert.match(await page.locator('#vastOptions').innerText(),/3 penawaran/);
  assert.match(await page.locator('#vastOptions').innerText(),/0,0096/);
  assert.match(await page.locator('#vastOptions').innerText(),/0,2096 untuk 16 menit 56 detik/);
  assert.match(await page.locator('#vastOptions').innerText(),/93 menit 20 detik dengan biaya .*0,190/);
  assert.ok(await page.locator('#vastGenerate').isHidden());
  assert.equal(await hour.inputValue(),'');
  await budget.fill('0,60');await hour.fill('0.40');
  miss='offline';await page.locator('#vastSearch').click();
  await page.getByText('Vast.ai sedang tidak bisa dihubungi.',{exact:true}).waitFor();
  assert.notEqual(await page.locator('#vastFeedback').getAttribute('data-error'),null);
  miss='empty';await page.locator('#vastSearch').click();
  await page.getByText(/6 mengenakan biaya transfer dan 1 belum mencantumkan/).waitFor();
  miss=true;await page.locator('#vastSearch').click();
  await page.getByText('Tarif terendah yang ditemukan dengan transfer gratis').waitFor();
  assert.equal(await page.locator('#vastFeedback').getAttribute('data-error'),null);
  assert.equal(await page.locator('#vastHour').inputValue(),'0.40');
  assert.ok(await page.locator('#vastGenerate').isHidden());assert.equal(uploads.length,2);
  assert.match(await page.locator('#vastSavedSource').innerText(),/photo2.png/);
  miss=false;await page.getByRole('button',{name:/Cari dengan batas.*0,50/}).click();
  await page.locator('#vastGenerate:enabled').waitFor();
  assert.deepEqual(quotes.map(q=>[q.spec.photoName,q.spec.videoName]),[['photo1.png','driver.webm'],['photo2.png','driver.webm']]);
  assert.match(await page.locator('#vastSpecs').innerText(),/Estimasi biaya sewa/);
  assert.match(await page.locator('#vastSpecs').innerText(),/Gratis/);
  assert.match(await page.locator('#vastSpecs').innerText(),/0,2296/);
  assert.match(await page.locator('#vastComparison').innerText(),/0,1038 lebih hemat dan 4 menit lebih lambat/);
  assert.match(await page.locator('#vastLeaseNote').innerText(),/kehabisan waktu setelah 60 menit/);
  assert.match(await page.locator('#vastLeaseNote').innerText(),/ComfyUI pernah berhenti sebelum menghasilkan MP4/);
  await page.getByText('Rincian GPU dan biaya').click();
  const details=await page.locator('#vastHardware').innerText();
  for(const label of ['AMD64','Perkiraan persiapan','Perkiraan render + RIFE','Transfer masuk / keluar','baca 28,8 MB/detik','26,9 menit'])
    assert.ok(details.includes(label),label);
  assert.equal(uploads.length,2);assert.equal(quotes[1].maxHour,.5);
  assert.equal(rentals.length,0);
  // Switching to a video-only workflow and back retains both sources and the selected offer.
  await rife.click();assert.ok(await page.locator('#imageDrop').isHidden());
  assert.ok(await page.locator('#accountSelect').isVisible() && await page.locator('#vastControls').isHidden());
  await vast.click();
  assert.equal(page.url(),initial);assert.match(await page.locator('#imagePreview').innerText(),/photo2.png/);
  for(const width of [360,800,1280]){
    await page.setViewportSize({width,height:900});
    const bounds=await page.locator('#vastControls').boundingBox();
    assert.ok(bounds.x>=0 && bounds.x+bounds.width<=width+1,'Inline controls fit at '+width+' px');
  }
  assert.ok(await page.locator('#vastList').isHidden());
  assert.equal(await page.locator('#vastSelection').innerText(),'Rekomendasi Vanta');
  await page.locator('#vastAlternatives summary').click();
  await page.locator('#vastList input[value="43"]').check();
  assert.match(await page.locator('#vastGpuName').innerText(),/2× GPU ganda/);
  assert.match(await page.locator('#vastSpecs').innerText(),/0,50/);
  assert.match(await page.locator('#vastComparison').innerText(),/0,1038 lebih mahal dan 4 menit lebih cepat/);
  assert.equal(rentals.length,0);
  await page.setViewportSize({width:800,height:440});
  await page.locator('#vastGenerate').click();
  await page.locator('#vastGenerate[aria-busy="true"]:disabled').waitFor();
  assert.match(await page.locator('#vastGenerate').innerText(),/Memeriksa GPU/);
  assert.match(await page.locator('#vastGenerateStatus').innerText(),/GPU ganda/);
  releaseCheck();
  await page.getByRole('heading',{name:/GPU pengganti/}).waitFor();
  const feedback=page.locator('#vastGenerateResult');
  assert.match(await feedback.innerText(),/belum disewa.*GPU sudah diambil/);
  assert.ok(await feedback.evaluate(e=>e.getBoundingClientRect().bottom<=innerHeight+1));
  assert.equal(rentals.length,0);assert.equal(quotes.length,2);
  assert.match(await page.locator('#vastSpecs').innerText(),/68 menit/);
  assert.ok(await page.locator('#vastComparison').isHidden());
  assert.match(await page.locator('#vastSpecs').innerText(),/Batas efektif\s+90 menit/);
  assert.match(await page.locator('#vastSpecs').innerText(),/Anggaran per video\s+US\$0,60/);
  assert.match(await page.locator('#vastHardware').innerText(),/RAM tidak tercantum/);
  assert.equal(await page.locator('#vastGenerate').getAttribute('data-action'),'rent');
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
  assert.equal(generationRequests,3);
  await page.setViewportSize({width:1280,height:900});
  assert.deepEqual(rentals,['offer-2']);
  await page.locator('#vastJob summary').click();
  assert.match(await page.locator('#vastJob dl').innerText(),/Instance\s+#123/);
  generateMode='existing';
  await page.locator('#vastSearch').click();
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
  assert.equal(historyFeeds.size,1);
  // No refresh or navigation between worker progress, stage change and the finished MP4.
  jobs[0].forecast={basis:'windows',finishAt:deadline+100000,total:.34,exceedsLease:false};
  jobs[0].progress={segment:4,segments:4,at:Date.now()};announceHistory();
  await page.locator('#noraViewerMeta').getByText(/durasi segmen H3 yang selesai/).waitFor({timeout:3500});
  jobs[0].forecast={basis:'steps',finishAt:deadline+100000,total:.34,exceedsLease:false};
  jobs[0].progress={segment:4,segments:4,value:2,max:8,at:Date.now()};announceHistory();
  await page.locator('#noraViewerStatus').getByText('Segmen 4/4 · Langkah 2/8').waitFor({timeout:3500});
  assert.doesNotMatch(await page.locator('#noraViewerMeta').innerText(),/194 detik per langkah/);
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
  assert.match(await page.locator('#noraViewerMeta').innerText(),/Tagihan tercatat Vast\.ai/i);
  assert.match(await page.locator('#noraViewerMeta').innerText(),/Menunggu laporan Vast\.ai/);
  assert.match(await page.locator('#noraViewerMeta').innerText(),/3 detik/);
  assert.match(await page.locator('#noraViewerMeta').innerText(),/5 menit 1 detik/);
  const beforeRefresh=rentals.length;
  const player=await page.locator('#noraViewerMedia video').elementHandle();
  await page.getByRole('button',{name:'Perbarui status dan biaya'}).click();
  await page.locator('#noraViewerMeta').getByText(/0,150 ·/).waitFor({timeout:3500});
  assert.match(await page.locator('#noraViewerMeta').innerText(),/Laporan awal/);
  assert.doesNotMatch(await page.locator('#noraViewerMeta').innerText(),/Estimasi sejauh ini pada tarif penuh/);
  Object.assign(jobs[0],{charges:.321,chargesAt:Date.now()+300000});announceHistory();
  await page.locator('#noraViewerMeta').getByText(/0,321 ·/).waitFor({timeout:3500});
  assert.equal(rentals.length,beforeRefresh);
  assert.ok(await player.evaluate(el=>el.isConnected));
  assert.equal(await page.locator('#noraViewerMedia video').getAttribute('src'),base+result);
  assert.match(await page.locator('#noraViewerActions a[download]').getAttribute('href'),/\?download=1$/);
  jobs.push({...jobs[0],id:'crash-test',state:'failed',output:null,error:'Proses ComfyUI berhenti (kode -9, node 1011).',
    lastRenderProgress:{segment:1,segments:2,value:6,max:8,stepMs:195000,at:Date.now()}});
  assert.deepEqual(legacySubmissions,[]);assert.deepEqual(errors,[]);
  await page.goto(base+'/?view=history');
  assert.ok(await page.locator('#view-history.active').isVisible());
  await page.locator('#motionGalleryGrid [data-gallery-open="offer-2"]').waitFor();
  await page.locator('#motionGalleryGrid [data-gallery-open="crash-test"]').click({timeout:5000});
  assert.match(await page.locator('#noraViewerMeta').innerText(),/Segmen 1\/2 · langkah 6\/8 · 195 detik per langkah/);
  assert.equal(await page.locator('#noraViewerMedia video').count(),0);
  jobs.pop();
  await page.goto(base+'/?workflow=vastAkatzE3');
  assert.equal(await vast.getAttribute('aria-pressed'),'true');assert.ok(await page.locator('#vastControls').isVisible());
  await page.locator('#vastJob summary').filter({hasText:/Tagihan tercatat Vast.ai.*0,321/}).waitFor();
  assert.match(await page.locator('#vastSavedSource').innerText(),/photo2.png/);
  assert.equal(Number(await page.locator('#vastHour').inputValue()),.5);
  await minutes.fill('90');
  await page.locator('#vastHour').fill('0,55');
  await page.locator('#vastSearch').click();
  await page.locator('#vastGenerate:enabled').waitFor();
  assert.equal(uploads.length,2);assert.equal(quotes.at(-1).sourceId,uploads[1].id);
  assert.equal(quotes.at(-1).maxHour,.55);assert.equal(quotes.at(-1).maxMinutes,90);
  assert.match(await page.locator('#vastSpecs').innerText(),/Batas efektif\s+90 menit/);
  assert.ok(await page.locator('#vastList').isHidden());
  assert.equal(await page.locator('#vastSelection').innerText(),'Rekomendasi Vanta');
  await page.locator('#vastAlternatives summary').click();
  await page.locator('#vastList input[value="43"]').check();
  await page.reload();
  await page.locator('#vastGenerate:enabled').waitFor();
  assert.equal(Number(await page.locator('#vastHour').inputValue()),.55);
  assert.equal(await minutes.inputValue(),'90');
  assert.equal(await page.locator('#vastList input:checked').inputValue(),'43');
  assert.match(await page.locator('#vastGpuName').innerText(),/2× GPU ganda/);
  assert.equal(await page.locator('#vastSelection').innerText(),'Pilihan Anda');
  await page.getByRole('button',{name:'Perbarui penawaran'}).click();
  await page.locator('#vastGenerate:enabled').waitFor();
  assert.equal(await page.locator('#vastList input:checked').inputValue(),'42');
  assert.equal(await page.locator('#vastSelection').innerText(),'Rekomendasi Vanta');
  assert.ok(await page.locator('#vastList').isHidden());
  assert.equal(uploads.length,2);assert.equal(rentals.length,1);
  assert.equal(quotes.at(-1).maxHour,.55);
  assert.equal(quotes.at(-1).maxMinutes,90);
  await minutes.fill('120');assert.ok(await page.locator('#vastGenerate').isHidden());
  await page.locator('#vastHour').fill('0.35');
  await page.locator('#vastSearch').click();
  await page.locator('#vastGenerate:enabled').waitFor();
  assert.equal(quotes.at(-1).maxHour,.35);assert.equal(quotes.at(-1).maxMinutes,120);
  await page.locator('#vastHour').fill('');
  await page.locator('#vastSearch').click();
  await page.locator('#vastGenerate:enabled').waitFor();
  assert.equal(quotes.at(-1).maxHour,null);
  assert.equal(quotes.at(-1).maxBudget,.60);
  assert.ok(await page.locator('#vastAlternatives').isHidden());
  const previous=quotes.at(-1);
  previous.pricing='hourly';
  previous.offer.ingress=.025;
  previous.offer.transferEstimate=1.33;
  await page.reload();
  await page.getByText(/Cari GPU lagi untuk mendapatkan tarif dengan transfer gratis/).waitFor();
  assert.ok(await page.locator('#vastGenerate').isHidden());
  assert.match(await page.locator('#vastSavedSource').innerText(),/photo2.png/);
  await page.locator('#vastSearch').click();
  await page.locator('#vastGenerate:enabled').waitFor();
  assert.equal(uploads.length,2);assert.equal(rentals.length,1);
  const beforeComparison=generationRequests;
  await budget.fill('1.20');
  await minutes.fill('60');
  await page.locator('#vastHour').fill('0.39');
  await page.locator('#vastSearch').click();
  await page.locator('#vastOptions').getByText(/169 menit 34 detik/).waitFor();
  assert.ok(await page.locator('#vastGenerate').isHidden());
  await minutes.fill('180');
  await page.locator('#vastSearch').click();
  await page.locator('#vastGenerate:enabled').waitFor();
  assert.equal(uploads.length,2);
  assert.equal(await page.locator('#vastList input:checked').inputValue(),'2');
  assert.ok(await page.locator('#vastList').isHidden());
  assert.equal(await page.locator('#vastSelection').innerText(),'Rekomendasi Vanta');
  await page.locator('#vastAlternatives summary').click();
  assert.match(await page.locator('#vastList label').first().innerText(),/Paling hemat · Tercepat/);
  assert.equal(await page.locator('#vastPriority').count(),0);
  assert.match(await page.locator('#vastComparison').innerText(),/lebih hemat dan .*lebih cepat/);
  assert.match(await page.locator('#vastHardware').textContent(),/Proyeksi dari 1 render 1× GPU/);
  assert.match(await page.locator('#vastSpecs').innerText(),/180 menit/);
  const hardware=page.locator('#vastHardware');
  assert.match(await hardware.textContent(),/13 segmen H3.*1.544 frame diproses.*3.600 frame akhir/);
  assert.match(await hardware.textContent(),/10.174 detik/);
  for(const width of [360,800,1280]){
    await page.setViewportSize({width,height:900});
    for(const id of ['#vastList','#vastSelected','#vastComparison']){
      assert.ok(await page.locator(id).evaluate(n=>n.scrollWidth<=n.clientWidth+1),id+' overflows at '+width);
    }
  }
  await minutes.fill('185');
  await page.locator('#vastSearch').click();
  await page.locator('#vastGenerate:enabled').waitFor();
  assert.equal(uploads.length,2);
  await page.locator('#vastAlternatives summary').click();
  await page.locator('#vastList input[value="1"]').check();
  assert.match(await page.locator('#vastComparison').innerText(),/lebih mahal dan .*lebih lambat/);
  assert.match(await page.locator('#vastSpecs').innerText(),/0,8253/);
  assert.equal(await page.locator('#vastGenerate').getAttribute('data-action'),'rent');
  assert.equal(await minutes.inputValue(),'185');
  await minutes.fill('60');
  await page.locator('#vastHour').fill('0.85');
  await budget.fill('0,45');
  await page.locator('#vastSearch').click();
  await page.locator('#vastGenerate:enabled').waitFor();
  const searches=quotes.length;
  const selectedId=()=>page.locator('#vastList input:checked').inputValue();
  const selection=page.locator('#vastSelection');
  const alternatives=page.locator('#vastAlternatives summary');
  assert.equal(await page.locator('#vastControls').getByRole('button',{name:/^(Hemat|Seimbang|Cepat)$/}).count(),0);
  assert.equal(await page.locator('#vastPriority,#vastPriorityNote').count(),0);
  assert.equal(await selection.innerText(),'Rekomendasi Vanta');
  assert.equal(await selectedId(),'2');
  assert.match(await page.locator('#vastSpecs').innerText(),/27 menit 21 detik/);
  assert.match(await page.locator('#vastComparison').innerText(),/RTX 5090.*0,0412 lebih hemat dan 33 detik lebih lambat/);
  assert.match(await page.locator('#vastLeaseNote').innerText(),/anggaran tercapai sebelum 60 menit/);
  assert.equal(await page.locator('#vastList input[value="1"]').count(),0,'Late offers cannot be rented');
  for(const width of [360,800,1280]){
    await page.setViewportSize({width,height:900});
    assert.ok(await page.locator('#vastList').isHidden());
    assert.ok(await page.locator('#vastReturn').isHidden());
    assert.equal(await selectedId(),'2');
    assert.match(await page.locator('#vastSpecs').innerText(),/0,3385/);
    for(const id of ['#vastSelected','#vastSpecs','#vastComparison','#vastAlternatives']){
      assert.ok(await page.locator(id).evaluate(n=>n.scrollWidth<=n.clientWidth+1),id+' overflows at '+width);
    }
    await alternatives.click();
    await page.locator('#vastList input[value="3"]').check();
    assert.equal(await selection.innerText(),'Pilihan Anda');
    assert.match(await page.locator('#vastSpecs').innerText(),/0,3433/);
    assert.match(await page.locator('#vastSpecs').innerText(),/60 menit/);
    assert.equal(await minutes.inputValue(),'60');
    assert.equal(await page.locator('#vastHour').inputValue(),'0.85');
    await page.getByRole('button',{name:'Kembali ke rekomendasi'}).click();
    assert.equal(await selection.innerText(),'Rekomendasi Vanta');
    assert.equal(await selectedId(),'2');
  }
  await page.reload();
  await page.locator('#vastGenerate:enabled').waitFor();
  assert.equal(await selectedId(),'2');
  assert.ok(await page.locator('#vastList').isHidden());
  assert.equal(await selection.innerText(),'Rekomendasi Vanta');
  assert.equal(quotes.length,searches);
  assert.equal(uploads.length,2);
  assert.equal(generationRequests,beforeComparison);
  assert.equal(rentals.length,1);
  // A saved automatic receipt and an unused offer predate the stricter limits.
  // The saved references stay available, but the old quote cannot override them.
  Object.assign(quotes.at(-1),{maxBudget:.45,maxMinutes:60,maxHour:null});
  await page.evaluate(()=>{
    const key='vanta.vast.savedSource';
    const receipt=JSON.parse(sessionStorage.getItem(key));
    sessionStorage.removeItem('vanta.vast.maxHour');
    sessionStorage.setItem(key,JSON.stringify({...receipt,duration:15,durationFromFrames:true,
      budget:'0.45',minutes:'60',edited:[]}));
  });
  await page.reload();
  await page.getByText(/Periksa batas sewa lalu cari GPU lagi/).waitFor();
  assert.equal(await budget.inputValue(),'0.35');assert.equal(await minutes.inputValue(),'30');
  assert.equal(await hour.inputValue(),'');
  assert.ok(await page.locator('#vastGenerate').isHidden());
  assert.equal(generationRequests,beforeComparison);
  assert.equal(uploads.length,2);assert.equal(quotes.length,searches);
  // Verify what the form actually submits. A cheap but slow offer should
  // only appear as an explanation and never enable the rental button.
  let submitted;
  await page.route('**/api/vast/quotes',route=>{
    submitted=route.request().postDataJSON();
    return route.fulfill({json:{...submitted,state:'no_match',alternatives:[],
      availability:{checked:1,shortestSeconds:2345,shortestTotal:.29}}});
  },{times:1});
  await page.locator('#vastSearch').click();
  await page.locator('#vastOptions').getByText(/39 menit 5 detik dengan biaya .*0,290/).waitFor();
  assert.deepEqual([submitted.maxHour,submitted.maxBudget,submitted.maxMinutes],[null,.35,30]);
  assert.ok(await page.locator('#vastGenerate').isHidden());
  assert.equal(generationRequests,beforeComparison);
  // Simulate time passing on quote searches only. Each scan must use the
  // same references and full limits, including when a price changes.
  await page.clock.install();
  const scans=[];
  let mode='unchanged',round=0;
  const market={hosts:'same',prices:'same',speeds:'same'};
  const watchQuotes=async route=>{
    const terms=route.request().postDataJSON();
    scans.push(terms);round++;
    const change=mode==='price' && round>1;
    if(change && round===3){
      const guard={samples:0,reserveSeconds:60,releaseSeconds:5,guardedSeconds:1260,guardedCost:.2636};
      const offer={...quotes.at(-1).offer,id:10001,estimatedSeconds:1200,minutes:20,hour:.75,estimatedCost:.25,
        estimate:{...quotes.at(-1).offer.estimate,safety:guard}};
      return route.fulfill({json:{...quotes.at(-1),...terms,offer,choices:[offer],state:'quoted',expires:Date.now()+300000}});
    }
    return route.fulfill({json:{...terms,state:'no_match',alternatives:[],availability:{checked:1,
      market:{...market,prices:change?'new':'same'},near:{total:.298,seconds:1430,guardedSeconds:1502,guardedCost:.314},
      comparisons:[{labels:['Paling hemat','Tercepat'],name:'GPU A',gpuCount:1,total:.298,seconds:1430}]}}});
  };
  await page.route('**/api/vast/quotes',watchQuotes);
  const watchStatus=page.locator('#vastRounds');
  const scanAgain=async()=>{
    await page.locator('#vastSearch').click();
    await watchStatus.getByText(/Pencarian 2\/3/).waitFor();
  };
  await scanAgain();
  await page.locator('#vastOptions summary').click();
  assert.match(await page.locator('#vastOptions').innerText(),/GPU A.*0,298/);
  assert.ok(await page.locator('#vastGenerate').isHidden());
  await page.clock.fastForward(30500);
  await watchStatus.getByText(/masih sama/).waitFor();
  await page.clock.fastForward(31000);
  assert.equal(scans.length,2);
  await scanAgain();
  await page.locator('#vastStopSearch').click();
  await page.clock.fastForward(31000);
  assert.equal(scans.length,3);
  await scanAgain();
  await minutes.fill('24');
  await page.clock.fastForward(31000);
  assert.equal(scans.length,4);
  await page.locator('#vastAuto').click();
  mode='price';round=0;
  await scanAgain();
  await page.clock.fastForward(31000);
  await watchStatus.getByText(/Tarif berubah.*Pencarian 3\/3/).waitFor();
  await page.clock.fastForward(31000);
  await page.locator('#vastGenerate:enabled').waitFor();
  assert.match(await page.locator('#vastSpecs').innerText(),/Dengan cadangan.*21 menit.*0,2636/s);
  assert.match(await page.locator('#vastLeaseNote').innerText(),/melepas GPU/);
  assert.equal(scans.length,7);
  for(const item of scans)assert.deepEqual(item,submitted);
  assert.equal(generationRequests,beforeComparison);
  assert.equal(uploads.length,2);
  // The forecast margin is advisory. Keep a valid offer selectable even
  // when the slower scenario would miss the deadline. Never click rent.
  await page.unroute('**/api/vast/quotes',watchQuotes);
  let speedExample=false;
  await page.route('**/api/vast/quotes',route=>{
    const terms=route.request().postDataJSON();
    const base=quotes.at(-1);
    const candidate=(id,name,seconds,hour,total,guarded)=>{
      const reserveSeconds=Math.ceil(seconds*.05);
      const safety={samples:0,reserveSeconds,releaseSeconds:5,guardedSeconds:seconds+reserveSeconds,totalCost:total,guardedCost:guarded};
      return {...base.offer,id,name,estimatedSeconds:seconds,minutes:Math.ceil(seconds/60),hour,
        estimatedCost:Math.ceil(seconds*hour/3600*1e4)/1e4,recommendation:id===501?'speed':undefined,
        estimate:{...base.offer.estimate,safety}};
    };
    const a=candidate(501,'RTX 5090',1447,.6566,.2649,.2782);
    a.comparison={checked:19,eligible:2};
    const b=candidate(502,'RTX 4090',1770,.49,.2416,.2538);
    if(speedExample){
      const cheaper=candidate(503,'GPU B',1260,.29*3600/1265,.29,.3045);
      const fastest=candidate(504,'GPU A',1200,.33*3600/1205,.33,.3465);
      const cheapest=candidate(505,'GPU C',1500,.16*3600/1505,.16,.168);
      Object.assign(fastest,{recommendation:'speed',storageHour:.04,disk:100,comparison:{checked:21,eligible:3}});
      Object.assign(fastest,{setupMinutes:8.5,renderMinutes:11.4,deliveryMinutes:.1});
      Object.assign(fastest.estimate,{samples:0,scaledSamples:0,h3Samples:0,setupSamples:0,deliverySamples:0,
        sharedSetupSamples:2,sharedRifeSamples:1,sharedDeliverySamples:1,modelGB:51.3,h3:10.8,poseMinutes:.5,rife:.6,segments:3});
      return route.fulfill({json:{...base,...terms,spec:{...base.spec,motionBytes:6571835378},
        offer:fastest,choices:[fastest,cheaper,cheapest],state:'quoted',expires:Date.now()+300000}});
    }
    return route.fulfill({json:{...base,...terms,spec:{...base.spec,motionBytes:6571835378},
      offer:a,choices:[a,b],state:'quoted',expires:Date.now()+300000}});
  },{times:2});
  await page.locator('#vastSearch').click();
  await page.locator('#vastSelection').getByText('Tercepat dalam anggaran').waitFor();
  assert.match(await page.locator('#vastSpecs').innerText(),/24 menit 7 detik.*0,2649/s);
  assert.match(await page.locator('#vastSpecs').innerText(),/19 penawaran diperiksa · 2 pilihan sesuai batas/);
  await page.locator('#vastAlternatives summary').click();
  await page.locator('#vastList input[value="502"]').check();
  assert.match(await page.locator('#vastLeaseNote').innerText(),/Cadangan waktu terbatas/);
  assert.equal(await page.locator('#vastGenerate').getAttribute('data-action'),'rent');
  speedExample=true;
  await page.locator('#vastSearch').click();
  await page.locator('#vastSelection').getByText('Tercepat dalam anggaran').waitFor();
  assert.match(await page.locator('#vastSpecs').innerText(),/0,030 di atas target .*0,30/);
  assert.match(await page.locator('#vastComparison').innerText(),/GPU B.*21 menit.*0,290.*1 menit .*0,040/);
  assert.match(await page.locator('#vastSpecs').innerText(),/Transfer masuk dan keluar\s+Gratis · US\$0/);
  assert.match(await page.locator('#vastHardware').textContent(),/Disk termasuk dalam tarif.*0,04.*100 GB/);
  const basis=await page.locator('#vastHardware').textContent();
  assert.match(basis,/RIFE dan MP4 memakai 1 hasil/);
  assert.match(basis,/8 menit 30 detik/);
  assert.match(basis,/2 persiapan dengan jaringan sebanding/);
  assert.match(basis,/30 detik analisis pose/);
  assert.match(basis,/1 pengiriman sebanding/);
  await page.locator('#vastAlternatives summary').click();
  assert.match(await page.locator('#vastList').innerText(),/GPU A.*Pilihan Vanta.*Tercepat.*GPU B.*Tercepat hingga .*0,30.*GPU C.*Paling hemat/s);
  await page.locator('#vastList input[value="503"]').check();
  assert.match(await page.locator('#vastComparison').innerText(),/0,040 lebih hemat dan 1 menit lebih lambat/);
  await page.locator('#vastReturn').click();
  assert.match(await page.locator('#vastGpuName').innerText(),/GPU A/);
  assert.ok(await page.locator('#vastGenerate').isEnabled());
  assert.equal(generationRequests,beforeComparison);
  assert.equal(uploads.length,2);

  await hour.fill('0.85');
  // Upgrade old receipts with an inaccurate preview duration and retain a
  // manual budget. Restore the confirmed length before showing automatic time.
  await page.evaluate(()=>{
    sessionStorage.removeItem('vanta.vast.selectedQuote');
    const key='vanta.vast.savedSource';
    const {id,expires,photoName,videoName}=JSON.parse(sessionStorage.getItem(key));
    sessionStorage.setItem(key,JSON.stringify({id,expires,photoName,videoName,
      duration:22.85,budget:'0.18',minutes:'80',edited:['Budget']}));
  });
  await page.reload();
  await page.waitForFunction(()=>document.querySelector('#vastMinutes').value==='40');
  assert.equal(await budget.inputValue(),'0.18');
  assert.match(await page.locator('#vastDuration').innerText(),/Video 21 detik/);
  assert.equal(uploads.length,2);assert.equal(quotes.length,searches);
  assert.equal(generationRequests,beforeComparison);
  // A staged input from the hourly-only version has no saved duration or budget.
  await page.evaluate(()=>{
    sessionStorage.removeItem('vanta.vast.selectedQuote');
    const key='vanta.vast.savedSource';
    const {id,expires,photoName,videoName}=JSON.parse(sessionStorage.getItem(key));
    sessionStorage.setItem(key,JSON.stringify({id,expires,photoName,videoName}));
  });
  await page.reload();
  await page.waitForFunction(()=>document.querySelector('#vastBudget').value==='0.45');
  assert.equal(await minutes.inputValue(),'40');
  assert.equal(await hour.inputValue(),'0.85');
  assert.equal(uploads.length,2);assert.equal(quotes.length,searches);
  assert.equal(generationRequests,beforeComparison);
  await page.route('**/api/vast/quotes',route=>route.fulfill({json:{
    state:'no_match',maxHour:.85,maxBudget:.45,maxMinutes:40,photoTarget:{native1080:true,
      photoWidth:768,photoHeight:1366,width:1080,height:1920,requirements:{vramGiB:24,provisional:true,ramGiB:43,diskGB:104}},
    availability:{scan:{incomplete:true,failed:1,received:119,free:110,low:24,compatible:75},
      counts:{time:52,budget:10,both:11,host:1,memory:1},market:{hosts:'a'},
      comparisons:[{name:'GPU Z',gpuCount:1,seconds:2341,total:.473,labels:['Termurah dalam batas waktu']}]}
  }}),{times:1});
  await page.locator('#vastSearch').click();
  await page.getByText(/Hasil sebagian.*119 penawaran unik/).waitFor();
  assert.match(await page.locator('#vastOptions').innerText(),/GPU Z.*0,473/s);
  assert.match(await page.locator('#vastPhotoTarget').innerText(),/Foto 768 × 1366 .*1080 × 1920/);
  assert.equal(await budget.inputValue(),'0.45');
  await page.getByRole('button',{name:/Isi batas .*0,48/}).click();
  assert.equal(await budget.inputValue(),'0.48');
  assert.equal(await minutes.inputValue(),'40');
  assert.equal(await hour.inputValue(),'0.85');
  assert.ok(await page.locator('#vastGenerate').isHidden());
  assert.equal(generationRequests,beforeComparison);
  assert.equal(uploads.length,2);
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
  console.log('PASS: Akatz Motion Control above RIFE, shared source media, stale quote invalidation, separate rent action, return to Motion History and deep link.');
}finally{releaseOffer();await browser.close();server.close();}
