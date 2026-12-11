import assert from 'node:assert/strict';
import fs from 'node:fs';
import express from 'express';
import { chromium } from 'playwright-core';

const app=express();
const jobs=[];
const quote={id:'fixture',state:'quoted',expires:Date.now()+300000,maxMinutes:90,spec:{width:1080,height:1920,duration:21},
  offer:{id:42,name:'GPU uji',vram:96,ram:192,cores:16,disk:100,ingress:0,egress:.02,hour:1.2,minutes:29,estimatedCost:.71}};
let rents=0;
app.get('/api/vast/status',(_req,res)=>res.json({configured:true,storage:true,origin:true,canSaveKey:true}));
app.get('/api/vast/jobs',(_req,res)=>res.json({jobs}));
app.post('/api/vast/quotes',(_req,res)=>res.json(quote));
app.post('/api/vast/jobs/fixture/generate',(_req,res)=>{
  rents++;const j={...quote,started:Date.now(),state:'boot',instance:123,billedMs:0,estimatedRental:0};jobs.push(j);res.json(j);
});
app.use(express.static('public'));
const server=app.listen(0,'127.0.0.1');
await new Promise(r=>server.once('listening',r));
const executablePath=['/usr/bin/google-chrome',chromium.executablePath()].find(p=>fs.existsSync(p));
const browser=await chromium.launch({executablePath,headless:true,args:['--no-sandbox','--disable-dev-shm-usage']});
try{
  const page=await browser.newPage({viewport:{width:393,height:851}});
  const errors=[];page.on('pageerror',e=>errors.push(e.message));
  await page.goto('http://127.0.0.1:'+server.address().port+'/vast-akatz.html');
  await page.locator('#search:enabled').waitFor();assert.ok(await page.locator('#generate').isDisabled());
  await page.locator('#photo').setInputFiles({name:'p.png',mimeType:'image/png',buffer:Buffer.from('fixture')});
  await page.locator('#video').setInputFiles({name:'v.mp4',mimeType:'video/mp4',buffer:Buffer.from('fixture')});
  await page.locator('#search').click();await page.locator('#generate:enabled').waitFor();assert.equal(rents,0);
  assert.match(await page.locator('#selected').innerText(),/Tarif GPU \+ disk/);
  await page.locator('#generate').click();await page.locator('#jobs .job').waitFor();assert.equal(rents,1);
  await page.locator('#jobs summary').click();assert.match(await page.locator('#jobs dl').innerText(),/Instance\s+#123/);
  for(const width of [360,800,1280]){
    await page.setViewportSize({width,height:850});
    assert.ok(await page.evaluate(()=>document.documentElement.scrollWidth<=innerWidth),'Viewport '+width);
  }
  assert.deepEqual(errors,[]);
  console.log('Vast quote, separate rent action and cost history verified at 360, 800 and 1280 px.');
}finally{await browser.close();server.close();}
