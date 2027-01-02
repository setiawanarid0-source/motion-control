// Optional local browser test. Install Playwright and its Chromium, or point
// CHROMIUM_EXECUTABLE_PATH at a local browser. Every request is intercepted.
import {test} from 'node:test';
import assert from 'node:assert/strict';
import {createRequire} from 'node:module';
import {existsSync} from 'node:fs';
import {texturePlan} from '../vast/original-e.js';
import {optimizedQuote} from '../vast/mdmz-469.js';
import {mdmzQuote} from '../vast/mdmz.js';

const require=createRequire(import.meta.url);
let chromium;
try { ({chromium}=require('playwright')); } catch(e){
  if(e.code!=='MODULE_NOT_FOUND')throw e;
  if(process.env.CHROMIUM_EXECUTABLE_PATH)({chromium}=require('playwright-core'));
}

for(const opt of [false,true])test('MDMZ '+(opt?'Optimasi 469':'v1')+' · both outputs, Qwen, quote and history isolation',
  {skip:!chromium && 'Playwright not installed'},async t=>{
  const mode=opt?'mdmz469':'mdmz',card=opt?'vastMdmz469':'vastMdmz';
  const browser=await chromium.launch({executablePath:process.env.CHROMIUM_EXECUTABLE_PATH});
  t.after(()=>browser.close());
  const page=await browser.newPage({serviceWorkers:'block'});
  page.setDefaultTimeout(5000);
  const origin='https://vanta.invalid',errors=[],requests=[],generates=[];
  const now=Date.now();
  const source={id:'sample',photoName:'a.webp',videoName:'b.mp4',expires:now+3600000,
    photoWidth:720,photoHeight:1280,width:1080,height:1920,duration:15,native1080:true};
  const plan=texturePlan({...source,sourceWidth:478,sourceHeight:854,frames:360,hasAudio:true});
  const offer={classMarket:true,verified:true,cpuArch:'amd64',gpuArch:'nvidia',computeCap:890,
    gpuCount:1,name:'Test',cuda:13,disk:140,id:7,machineId:44,hour:0.5,vramClass:48,vram:48,
    reliability:0.99,down:1000,up:1000,ingress:0,egress:0,transferEstimate:0,releaseSeconds:5};
  let job;
  page.on('pageerror',e=>errors.push(e.message));
  await page.route('**/*',async route=>{
    const req=route.request(),url=new URL(req.url()),path=url.pathname;
    if(url.origin!==origin)return route.abort();
    if(path==='/')return route.fulfill({path:new URL('../public/index.html',import.meta.url).pathname});
    if(/^\/[\w.-]+\.(css|js)$/.test(path)){
      const file=new URL('../public'+path,import.meta.url);
      if(existsSync(file))return route.fulfill({path:file.pathname});
      return route.abort();
    }
    if(path==='/api/vast/status')return route.fulfill({json:{configured:true,storage:true,origin:true}});
    if(path==='/api/vast/jobs')return route.fulfill({json:{jobs:job?[job]:[]}});
    if(path==='/api/vast/quotes'){
      const body=req.postDataJSON();
      requests.push(body);
      if(!['mdmz','mdmz469'].includes(body.photoMotion))return route.fulfill({json:{state:'no_match'}});
      const {spec}=(body.photoMotion==='mdmz469'?optimizedQuote:mdmzQuote)(plan,body.mdmzResolution);
      job={id:'quote',sourceId:source.id,created:now,state:'quoted',quoteVersion:requests.length,spec,
        maxMinutes:60,autoExtend:true,expires:now+300000,pricing:'hourly-free-transfer',choices:[offer],offer};
      return route.fulfill({json:job});
    }
    if(path==='/api/vast/jobs/quote/generate'){
      generates.push(req.postDataJSON());
      job={...job,started:now,state:'failed',error:'Mock error',releasedAt:now+5000,instance:17,billedMs:5000,
        diagnostics:{node:'503',kind:'SAM3_Detect',at:now,edges:[],finished:[],nodeCount:33,edgeCount:40,observed:0}};
      return route.fulfill({json:job});
    }
    return route.fulfill({json:{}});
  });
  await page.goto(origin);
  await page.evaluate(record=>sessionStorage.setItem('vanta.vast.savedSource',JSON.stringify(record)),source);
  await page.goto(origin+'/?workflow='+card);
  const ui=id=>page.locator('#vast'+id),search=ui('Search'),generate=ui('Generate');
  const mdmz=page.locator('[data-workflow="'+card+'"]'),akatz=page.locator('[data-workflow="vastAkatzE3"]');
  const radio=ui('List').locator('input[type=radio]');
  const other=page.locator('[data-workflow="'+(opt?'vastMdmz':'vastMdmz469')+'"]');
  await ui('MdmzSettings').waitFor({state:'visible'});
  assert.equal(await ui('GuideLabel').isVisible(),false);
  assert.equal(await ui('MdmzResolution').inputValue(),'1080');
  for(const width of [320,360,390,768,1280]){
    await page.setViewportSize({width,height:800});
    const rect=await ui('MdmzResolution').boundingBox();
    assert(rect.x>=0 && rect.x+rect.width<=width,'Resolution selector fits width '+width);
  }
  await search.click();
  await radio.check();
  assert.equal(requests.at(-1).photoMotion,mode);
  assert.equal(requests.at(-1).mdmzResolution,1080);
  assert.equal(requests.at(-1).mdmzPromptMode,'qwen-photo-v1');
  assert.ok(!('mdmzPrompt' in requests.at(-1)));
  assert.equal(await ui('MdmzPrompt').count(),0);
  assert.match(await ui('MdmzHint').textContent(),/Qwen 3.5 9B/);
  assert.match(await ui('PhotoTarget').textContent(),/1080 × 1920 · RIFE 60 FPS/);
  assert.equal(await generate.isEnabled(),true);
  await ui('MdmzResolution').selectOption('720');
  assert.equal(await generate.isVisible(),false);
  assert.match(await ui('PhotoTarget').textContent(),/720 × 1280 · RIFE 60 FPS/);
  await search.click();
  await radio.check();
  assert.equal(requests.length,2);
  assert.equal(requests.at(-1).mdmzPromptMode,'qwen-photo-v1');
  assert.match(await ui('Hardware').textContent(),/Otomatis dari foto · Qwen 3.5 9B/);
  await page.reload();
  await radio.waitFor({state:'visible'});
  assert.equal(await ui('MdmzPrompt').count(),0);
  assert.equal(await ui('MdmzResolution').inputValue(),'720');
  assert.equal(await generate.isVisible(),false);
  await radio.check();
  await other.click();
  assert.equal(await generate.isVisible(),false);
  await akatz.click();
  assert.equal(await ui('MdmzSettings').isVisible(),false);
  assert.equal(await ui('Guide').inputValue(),'original');
  assert.equal(await generate.isVisible(),false);
  const sent=page.waitForResponse(r=>r.url().endsWith('/quotes'));
  await search.click();
  await sent;
  assert.equal(requests.at(-1).photoMotion,false);
  assert(!('mdmzResolution' in requests.at(-1)) && !('mdmzPrompt' in requests.at(-1)) && !('mdmzPromptMode' in requests.at(-1)));
  await mdmz.click();
  await search.click();
  await radio.check();
  assert.equal(generates.length,0);
  await generate.click();
  await ui('Task').waitFor({state:'visible'});
  assert.equal(generates.length,1);
  assert.equal(generates[0].mdmzResolution,720);
  assert.ok(!('mdmzPrompt' in generates[0]));
  assert.equal(generates[0].mdmzPromptMode,'qwen-photo-v1');
  assert.equal(generates[0].photoMotion,mode);
  const history=await page.evaluate(()=>{
    const j=window.vantaVast.historyItems()[0];
    return [j.historyTitle,j.copyDiagnosis()];
  });
  assert.match(history[0],/MDMZ.*720p · RIFE 60 FPS/);
  assert.match(history[1],/MDMZ[\s\S]*SAM3_Detect/);
  assert.equal(history[0].includes('Optimasi 469'),opt);
  assert.equal(history[1].includes('Optimasi 469'),opt);
  await other.click();
  assert.equal(await ui('Task').isVisible(),false);
  await mdmz.click();
  assert.equal(await ui('Task').isVisible(),true);
  assert.deepEqual(errors,[]);
});
