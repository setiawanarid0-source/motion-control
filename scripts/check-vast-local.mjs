// Run the real HTTP, media preparation, validation and download paths over
// loopback. There is no Vast client. Color bars stand in for the H3 output.
import assert from 'node:assert/strict';
import express from 'express';
import {execFileSync} from 'node:child_process';
import {createHash} from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {Readable} from 'node:stream';
import {createVastStudio} from '../vast/routes.js';
import {offerInfo} from '../vast/provider.js';

const [photo,video]=process.argv.slice(2);
if(!photo||!video)throw Error('Usage: node scripts/check-vast-local.mjs PHOTO.jpg REFERENCE.mp4');
const dir=fs.mkdtempSync(path.join(os.tmpdir(),'vanta-local-http-'));
const hash=b=>createHash('sha256').update(b).digest('hex');
const blobs=new Map(), timeline=[];
let output,token,leases=0,releases=0;
const read=b=>({body:Readable.from([b]),contentLength:b.length,contentType:'video/mp4'});
const media={ready:true,putFile:async(key,file)=>{
  const b=fs.readFileSync(file);blobs.set(key,b);return {key,size:b.length,sha256:hash(b)};
},open:async key=>read(blobs.get(key)),verify:async r=>assert.equal(hash(blobs.get(r.key)),r.sha256)};
const results={ready:true,mirror:async(_j,{sourceFile})=>{output=fs.readFileSync(sourceFile);timeline.push('stored');},
  exists:async()=>!!output,open:async()=>read(output)};
const provider={search:async spec=>[offerInfo({id:1,machine_id:1,cpu_arch:'amd64',num_gpus:1,gpu_name:'Test GPU',
  gpu_ram:24564,cpu_ram:128*1024,disk_space:500,cpu_cores_effective:16,inet_down:4000,disk_bw:5000,
  gpu_mem_bw:1800,inet_down_cost:0,inet_up_cost:0,dph_total:.4},spec)],rent:async(_o,_label,_url,t)=>{
  leases++;token=t;return 123;
},destroy:async()=>{releases++;timeline.push('released');},listLabel:async()=>[],charges:async()=>null};
const studio=createVastStudio({dataDir:dir,env:{VANTA_VAST_ORIGIN:'https://example.org'},media,results,
  provider,watch:false,encrypt:String,decrypt:String});
const app=express();app.use(express.json());app.use('/w',studio.worker);app.use('/o',studio.owner);
const server=app.listen(0,'127.0.0.1');
await new Promise(resolve=>server.once('listening',resolve));
try{
  const base='http://127.0.0.1:'+server.address().port;
  const call=async(p,opt={})=>{
    const r=await fetch(base+p,opt);
    if(!r.ok)throw Error(p+' '+r.status+' '+(await r.text()).slice(0,250));
    return r;
  };
  const headers={'X-Vanta-Action':'vast'};
  const post=async(p,data)=>(await call('/o/'+p,{method:'POST',body:JSON.stringify(data),
    headers:{...headers,'content-type':'application/json'}})).json();
  const body=new FormData();
  for(const [key,file,type] of [['photo',photo,'image/jpeg'],['video',video,'video/mp4']]){
    body.set(key,new Blob([fs.readFileSync(file)],{type}),path.basename(file));
  }
  const start=performance.now();
  const src=await (await call('/o/sources',{method:'POST',headers,body})).json();
  const preparedMs=Math.round(performance.now()-start);
  // The offline machine can take longer than an hour for a 60 s clip.
  // Verify rejection first. Independently exercise receipt of a full-length
  // synthetic file with an in-memory provider and simulated clock limits.
  const getQuote=maxMinutes=>post('quotes',{maxMinutes,maxBudget:2,maxHour:null,sourceId:src.id,includeAlternatives:true});
  const standard=await getQuote(60);
  assert.equal(standard.maxMinutes,60);
  assert.equal(leases,0);
  const limited=standard.state==='no_match';
  if(limited){
    assert.equal(standard.availability.counts.time,1);
    assert.equal(standard.offer,undefined);
  }
  const quote=limited?await getQuote(Math.ceil(src.duration*2)+60):standard;
  assert.equal(quote.state,'quoted');
  const job='jobs/'+quote.id;
  assert.equal(blobs.size,2);assert.equal(leases,0);
  await Promise.all([1,2].map(()=>post(job+'/generate',{offerId:quote.offer.id})));
  assert.equal(leases,1);
  const auth={authorization:'Bearer '+token},url='/w/'+quote.id;
  const manifest=await (await call(url+'/manifest',{headers:auth})).json();
  for(const k of ['photo','video']){
    const bytes=Buffer.from(await (await call(url+'/'+k,{headers:auth})).arrayBuffer());
    assert.equal(hash(bytes),manifest[k].sha256);
  }
  const {width,height,outputFrames,hasAudio,duration}=quote.spec;
  const samplers=Object.values(manifest.graph).filter(n=>n.class_type==='SamplerCustomAdvanced').length;
  assert.equal(samplers,1); // one looped sampler, potentially many windows
  assert.equal(quote.offer.estimate.segments,quote.spec.h3Segments);
  assert.equal(manifest.spec.native1080,true);
  assert.equal(Math.min(width,height),1080);
  assert.deepEqual(manifest.graph.dimensions.inputs.image,['motion',0]);
  assert.equal(manifest.graph.reference_conditioning.inputs['ref_videos.ref_video_0'],undefined);
  assert.equal(manifest.graph['490'].inputs.output_frames,outputFrames);
  const file=path.join(dir,'bars.mp4');
  execFileSync('ffmpeg',['-v','error','-f','lavfi','-i','smptebars=size='+width+'x'+height+':rate=60',
    ...(hasAudio?['-f','lavfi','-i','sine=frequency=440','-c:a','aac']:[]),'-frames:v',String(outputFrames),
    '-t',String(duration),'-c:v','libx264','-preset','ultrafast','-threads','3','-pix_fmt','yuv420p',file]);
  const bytes=fs.readFileSync(file),t=performance.now();
  const download='/o/'+job+'/video?download=1';
  const send=async(start,part)=>call(url+'/result',{method:'PUT',body:part,headers:{...auth,
    'content-range':'bytes '+start+'-'+(start+part.length-1)+'/'+bytes.length,'x-part-sha256':hash(part),
    'x-content-sha256':hash(bytes),'content-type':'video/mp4'}});
  const split=Math.ceil(bytes.length/4);
  for(let start=0;start<bytes.length;start+=split){
    assert.equal((await fetch(base+download)).status,404);
    assert.equal(releases,0);
    const result=await send(start,bytes.subarray(start,start+split));
    assert.equal(result.status,start+split<bytes.length?202:200);
  }
  const response=await call(download);
  assert.match(response.headers.get('content-disposition'),/attachment/);
  const returned=Buffer.from(await response.arrayBuffer());
  assert.equal(hash(bytes),hash(returned));assert.equal(releases,1);
  assert.equal(timeline.filter(v=>v==='released').length,1);
  const state=(await (await call('/o/jobs')).json()).jobs.find(j=>j.id===quote.id);
  assert.equal(state.state,'done');assert.equal(state.output.frames,outputFrames);
  console.log(JSON.stringify({mode:'LOCAL_COLOR_BARS',limited,preparedMs,deliveryMs:Math.round(performance.now()-t),
    width,height,duration,outputFrames,hasAudio,samplers,leases,releases,timeline,sameHash:true}));
}finally{
  server.close();fs.rmSync(dir,{recursive:true,force:true});
}
