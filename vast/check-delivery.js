// One-time smoke test for the new delivery protocol. No access to owner media,
// credentials, rental APIs or real jobs. Only the isolated worker's two signed
// upload paths can be reached from outside. The owner check stays on loopback.
import express from 'express';
import fs from 'node:fs/promises';
import path from 'node:path';
import { createHash, randomBytes } from 'node:crypto';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { setTimeout as delay } from 'node:timers/promises';
import { once } from 'node:events';
import assert from 'node:assert/strict';
import { createVastStudio } from './routes.js';

const hash=data=>createHash('sha256').update(data).digest('hex');
export function deliveryCheck(dataDir,results) {
  let probe;
  function route(req,res,next) {
    if(probe && (req.path===probe.result || req.path===probe.receipt))return probe.worker(req,res,next);
    next();
  }
  async function run(origin) {
    const marker=path.join(dataDir,'vast-mp4-receipt-v1.ok');
    if(await fs.stat(marker).catch(()=>null))return;
    let server,folder,job,step='init';
    try {
      assert.ok(results.ready);
      folder=await fs.mkdtemp(path.join(dataDir,'mp4-check-'));
      let released=0;
      const opts={dataDir:folder,results,provider:{destroy:async()=>{released++;}},watch:false,env:{}};
      const studio=createVastStudio(opts);
      const token=randomBytes(32).toString('base64url');
      const headers={authorization:'Bearer '+token};
      const spec={width:1080,height:1920,frames:504,duration:21,outputFrames:1260,hasAudio:true};
      job=studio.jobs.createQuote({spec,graph:{},offer:{hour:0,transferEstimate:0},maxMinutes:5});
      studio.jobs.save(job,{started:Date.now(),deadline:Date.now()+300000,state:'transfer',instance:1,tokenHash:hash(token)});
      probe={result:'/'+job.id+'/result',receipt:'/'+job.id+'/receipt',worker:studio.worker};
      step='fixture';
      const file=path.join(folder,'sample.mp4');
      await promisify(execFile)('ffmpeg',['-v','error','-f','lavfi','-i','smptebars=size=1080x1920:rate=60',
        '-f','lavfi','-i','sine=frequency=440','-t','21','-c:v','libx264','-threads','2','-preset','ultrafast',
        '-crf','29','-pix_fmt','yuv420p','-c:a','aac','-movflags','+faststart',file],{timeout:100000});
      const data=await fs.readFile(file);
      const sha=hash(data);
      const url=origin+'/api/vast-worker/'+job.id;
      const request=(suffix,extra={})=>fetch(url+suffix,{headers,redirect:'error',signal:AbortSignal.timeout(15000),...extra});
      step='public receipt';
      for(let i=0;i<30;i++){
        const ready=await request('/receipt').then(r=>r.json()).catch(()=>null);
        if(ready?.received===false && ready.offset===0)break;
        if(i===29)throw Error('unavailable');
        await delay(2000);
      }
      const length=Math.ceil(data.length/3);
      for(let start=0;start<data.length;start+=length){
        step='public part '+(1+start/length);
        const body=data.subarray(start,start+length),end=start+body.length;
        const resp=await request('/result',{method:'PUT',body,headers:{...headers,'content-type':'video/mp4',
          'x-content-sha256':sha,'x-part-sha256':hash(body),'content-range':'bytes '+start+'-'+(end-1)+'/'+data.length}});
        assert.equal(resp.status,end===data.length?200:202);
        const state=await (await request('/receipt')).json();
        if(end===data.length)assert.deepEqual(state,{received:true,bytes:data.length,sha256:sha});
        else assert.deepEqual(state,{received:false,offset:end,sha256:sha});
      }
      step='bucket';
      for(let i=0;i<80 && job.localCopy;i++)await delay(500);
      assert.equal(released,1);assert.equal(job.localCopy,false);
      assert.equal(job.verified.frames,1260);assert.ok(job.verified.audio);
      step='history';
      const restored=createVastStudio(opts),app=express();
      app.use('/api/vast',restored.owner);
      server=app.listen(0,'127.0.0.1');await once(server,'listening');
      const base='http://127.0.0.1:'+server.address().port;
      const history=await (await fetch(base+'/api/vast/jobs')).json();
      const item=history.jobs.find(j=>j.id===job.id);
      assert.equal(item.state,'done');
      step='download';
      const download=await fetch(base+item.output.url+'?download=1');
      assert.equal(download.status,200);
      assert.equal(hash(Buffer.from(await download.arrayBuffer())),sha);
      step='range';
      const range=await fetch(base+item.output.url,{headers:{Range:'bytes=100-299'}});
      assert.equal(range.status,206);
      assert.deepEqual(Buffer.from(await range.arrayBuffer()),data.subarray(100,300));
      step='cleanup';
      await results.remove(job);
      assert.equal(await results.exists(job),false);
      const result={...job.verified,parts:3,publicUpload:true,bucket:true,history:true,sha256Match:true,range:206,removed:true};
      await fs.writeFile(marker,JSON.stringify(result),{mode:0o600});
      console.info('VANTA MP4 delivery check PASS '+JSON.stringify(result));
    }catch(error){
      if(job?.finishedAt)await results.remove(job).catch(()=>{});
      console.warn('VANTA MP4 delivery check FAIL '+step+' '+String(error.code || error.name).slice(0,40));
    }finally{
      probe=null;
      server?.close();
      if(folder)await fs.rm(folder,{recursive:true,force:true});
    }
  }
  return {route,run};
}
