import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import {execFileSync} from 'node:child_process';
import {validateRifeVideoProbe,rifeGraphForSourceFps,rifeBatchSize,verifyRifeInput,RIFE_TARGET_FPS} from '../rife-video.js';
import {createGenerationQueue} from '../generation-queue.js';
import {prepareAdaptiveRifeVideo} from '../rife-cadence.mjs';

const graph=JSON.parse(fs.readFileSync(new URL('../workflows/rife60-api.json',import.meta.url),'utf8'));
assert.deepEqual(Object.keys(graph),['1','2','3']);
assert.equal(graph['1'].class_type,'VHS_LoadVideo');
assert.equal(graph['1'].inputs.force_rate,0,'must read real source FPS, not force a 30 FPS source');
assert.equal(graph['1'].inputs.force_size,'Disabled');
assert.equal(graph['1'].inputs.frame_load_cap,0);
assert.equal(graph['2'].class_type,'RIFEInterpolation');
assert.equal(graph['2'].inputs.target_fps,60);
assert.equal(graph['2'].inputs.scale,1);
assert.deepEqual(graph['2'].inputs.images,['1',0]);
assert.equal(graph['3'].class_type,'VHS_VideoCombine');
assert.deepEqual(graph['3'].inputs.images,['2',0]);
assert.deepEqual(graph['3'].inputs.audio,['1',2]);
assert.equal(graph['3'].inputs.frame_rate,60);
assert.equal(graph['3'].inputs.save_output,true);
assert.ok(Object.values(graph).every(x=>!/Upscale|Resize|MotionFly|KSampler/i.test(x.class_type)));
for(const node of Object.values(graph))
  for(const value of Object.values(node.inputs||{}))
    if(Array.isArray(value)&&typeof value[0]==='string'&&Number.isInteger(value[1]))
      assert.ok(graph[value[0]],'Broken graph link '+value[0]);
assert.equal(RIFE_TARGET_FPS,60);
assert.equal(rifeBatchSize({width:1920,height:1080},'standard'),2);
assert.equal(rifeBatchSize({width:1920,height:1080},'plus'),8);
assert.equal(rifeBatchSize({width:2560,height:1440},'plus'),4);
assert.equal(rifeBatchSize({width:3840,height:2160},'plus'),2);
assert.equal(rifeBatchSize({width:7680,height:4320},'plus'),1);
assert.equal(rifeBatchSize({},'plus'),2,'Missing dimensions preserve the conservative batch');
const accelerated=rifeGraphForSourceFps(graph,24,{mode:'plus',width:1664,height:1240});
const established=rifeGraphForSourceFps(graph,24);
assert.equal(accelerated['2'].inputs.batch_size,8);
assert.deepEqual({...accelerated,'2':{...accelerated['2'],inputs:{...accelerated['2'].inputs,batch_size:2}}},established,
  'Plus acceleration changes only parallel batching: same frame cadence, model, resolution, scale and audio');

const rates=['1/1','12/1','24000/1001','24/1','25/1','30000/1001',
  '30/1','40/1','48/1','50/1','60000/1001','59/1','59999/1000','60/1'];
for(const value of rates){
  const x=validateRifeVideoProbe({streams:[{width:1080,height:1920,avg_frame_rate:value,r_frame_rate:value}]});
  assert.equal(x.width,1080);assert.equal(x.height,1920);assert.equal(x.targetFps,60);
  assert.ok(x.sourceFps>0&&x.sourceFps<=60,value);
  const custom=rifeGraphForSourceFps(graph,x.sourceFps);
  assert.equal(custom['1'].inputs.force_rate,0);
  assert.equal(custom['2'].inputs.source_fps,x.sourceFps);
  assert.equal(custom['2'].inputs.target_fps,60);
  assert.equal(custom['3'].inputs.frame_rate,60);
}
assert.equal(graph['2'].inputs.source_fps,30,'Shared template unchanged for concurrent tasks');
assert.equal(rifeGraphForSourceFps(graph,24)['2'].inputs.source_fps,24);
assert.equal(rifeGraphForSourceFps(graph,50)['2'].inputs.source_fps,50);
assert.equal(rifeGraphForSourceFps(graph,60)['2'].inputs.source_fps,60,
  '60fps input must be sent to RIFE as 60fps without rate conversion');
assert.equal(rifeGraphForSourceFps(graph,60)['2'].inputs.target_fps,60);
assert.throws(()=>validateRifeVideoProbe({streams:[]}),/dimensi/);
for(const v of ['120/1'])
  assert.throws(()=>validateRifeVideoProbe({streams:[{width:720,height:1280,avg_frame_rate:v,r_frame_rate:v}]}),
    /hingga 60/,'Above-60 source should be rejected, never converted to 30');
for(const v of ['0/0','N/A']){
  assert.throws(()=>validateRifeVideoProbe({streams:[{width:720,height:1280,avg_frame_rate:v,r_frame_rate:v}]}),
    /tidak dapat dibaca/,'Unreadable FPS must be rejected rather than fabricated');
}
const falseHeader=validateRifeVideoProbe({streams:[{
  width:1920,height:1080,avg_frame_rate:'60/1',r_frame_rate:'60/1',
  nb_read_packets:'300',duration:'10'
}]});
assert.equal(falseHeader.sourceFps,30,'Confirmed 300 frames over 10sec overrides false 60 FPS header');
assert.equal(falseHeader.detectionMethod,'counted_frames');
const variable=validateRifeVideoProbe({streams:[{width:720,height:1280,avg_frame_rate:'30/1',r_frame_rate:'120/1'}]});
assert.equal(variable.sourceFps,30,'Do not force VFR to 30; the actual average happens to be 30');
assert.equal(variable.variableFrameRate,true);
const recovered=validateRifeVideoProbe({streams:[{width:720,height:1280,avg_frame_rate:'0/0',r_frame_rate:'25/1'}]});
assert.equal(recovered.sourceFps,25);

const dir=fs.mkdtempSync(path.join(os.tmpdir(),'vanta-rife-no-conversion-'));
try{
  const source=path.join(dir,'source.mp4');fs.writeFileSync(source,Buffer.alloc(4096));
  const q=createGenerationQueue({dir});
  const id=crypto.randomUUID();
  await q.stage({jobId:id,deviceId:'device123',body:{workflow:'rife60',mode:'standard'},
    video:{path:source,originalname:'video.mp4',mimetype:'video/mp4',size:4096}});
  assert.equal(q.read(id).image,null);
  assert.ok(fs.existsSync(q.read(id).video.path));
  const repeat=await q.stage({jobId:id,deviceId:'device123',body:{workflow:'rife60'},
    video:{path:source,originalname:'video.mp4',mimetype:'video/mp4',size:4096}});
  assert.equal(repeat.jobId,id);
  q.update(id,{stage:'error',failureStage:'submitting',failureCode:'RUNNINGHUB_PAID_BALANCE_REQUIRED',
    error:'RunningHub menolak task. Task belum dibuat.',
    submissionAccount:{id:'0c579c72-dcd5-4e0b-a3cc-11f8871dadbe',name:'Account 02',mode:'plus',key:'NEVER_PUBLIC'}});
  const recovered=createGenerationQueue({dir}).owned(id,'device123');
  assert.equal(recovered.stage,'error');
  assert.equal(recovered.failureCode,'RUNNINGHUB_PAID_BALANCE_REQUIRED',
    'Definite billing reason survives durable storage and the public jobs response');
  assert.deepEqual(recovered.submissionAccount,{id:'0c579c72-dcd5-4e0b-a3cc-11f8871dadbe',name:'Account 02',mode:'plus'});
  assert.doesNotMatch(JSON.stringify(recovered),/NEVER_PUBLIC/,'Only allowlisted account identity survives the public view');
  await assert.rejects(q.stage({jobId:crypto.randomUUID(),deviceId:'device123',
    body:{workflow:'r15'},video:{path:source,originalname:'video.mp4',mimetype:'video/mp4',size:4096}}),/Media/);

  for(const fps of [24,25,30,40,50,60,120]){
    const input=path.join(dir,'video-'+fps+'.mp4');
    execFileSync('ffmpeg',['-hide_banner','-loglevel','error','-nostdin','-y',
      '-f','lavfi','-i','color=c=black:s=64x64:r='+fps,'-t',fps===40?'2':'1',
      '-c:v','libx264','-pix_fmt','yuv420p',input],{timeout:30000,maxBuffer:65536});
    const originalBytes=fs.readFileSync(input);
    if(fps<=60){
      const result=await verifyRifeInput({path:input});
      assert.equal(result.sourceFps,fps);
      assert.equal(result.width,64);assert.equal(result.height,64);
      assert.equal(result.targetFps,60);
      if(fps===40){
        const ready=await prepareAdaptiveRifeVideo({path:input,size:originalBytes.length},result);
        assert.equal(ready.sourceFps,40);assert.equal(ready.adaptive,false);
        assert.equal(ready.file.path,input,'The two-second 40fps input is used directly without conversion');
        await ready.release();
      }
    }else{
      await assert.rejects(verifyRifeInput({path:input}),/hingga 60/);
    }
    assert.deepEqual(fs.readFileSync(input),originalBytes,'Source must never be modified');
  }
}finally{fs.rmSync(dir,{recursive:true,force:true});}

const server=fs.readFileSync(new URL('../server.js',import.meta.url),'utf8');
const app=fs.readFileSync(new URL('../public/app.js',import.meta.url),'utf8');
const html=fs.readFileSync(new URL('../public/index.html',import.meta.url),'utf8');
assert.ok(server.includes('runningHubWeb.submit(apiKey,payload,{onBeforeSubmit:beforeSubmit})'));
assert.ok(server.includes("nodeId: '2', fieldName: 'source_fps', fieldValue: sourceFps"));
assert.ok(server.includes("nodeId: '2', fieldName: 'target_fps', fieldValue: RIFE_TARGET_FPS"));
assert.ok(server.includes('const metadata=await verifyRifeInput(videoFile);'));
assert.ok(server.includes('rifeSource=await prepareAdaptiveRifeVideo(videoFile,metadata,{maxUploadBytes:VIDEO_MAX});'));
assert.ok(server.includes('videoFile:rifeSource?.file||videoFile,'));
assert.ok(server.includes('rifeSource.release().catch'),'Prepared RIFE anchors must always be cleaned');
assert.ok(!server.includes('prepareRifeSource'),'RIFE must not create local FPS converted video');
const sourceCode=fs.readFileSync(new URL('../rife-video.js',import.meta.url),'utf8');
assert.ok(!sourceCode.includes('execFileAsync(\'ffmpeg\''),'RIFE preflight must not transcode source');
assert.ok(!sourceCode.includes('FALLBACK_RATE'),'RIFE preflight must not invent a 30 FPS fallback');
assert.ok(app.includes("state.workflow==='rife60'||state.image"));
assert.ok(html.includes('data-workflow="rife60"'));


// Real videos masquerading as 60fps: actual 30fps/24fps motion repeated to 60.
// Analyze and create non-upscaled motion anchors BEFORE any RunningHub charge.
const cadenceDir=fs.mkdtempSync(path.join(os.tmpdir(),'vanta-rife-adaptive-'));
try{
  for(const nativeRate of [24,30]){
    const source=path.join(cadenceDir,'fake-'+nativeRate+'.mp4');
    execFileSync('ffmpeg',['-hide_banner','-loglevel','error','-nostdin','-y',
      '-f','lavfi','-i','testsrc2=size=320x180:rate='+nativeRate,'-t','2',
      '-vf','fps=60','-c:v','libx264','-pix_fmt','yuv420p',source],{timeout:30000});
    const original=fs.readFileSync(source);
    const info=await verifyRifeInput({path:source});
    assert.equal(info.sourceFps,60,'Metadata must still report 60fps');
    const prepared=await prepareAdaptiveRifeVideo({path:source,size:original.length,mimetype:'video/mp4'},info);
    try{
      assert.equal(prepared.adaptive,true);
      assert.equal(prepared.sourceFps,nativeRate,'Motion rate must be measured, never fixed');
      assert.equal(prepared.cadence.effectiveFps,nativeRate);
      const graphForTask=rifeGraphForSourceFps(graph,prepared.sourceFps);
      assert.equal(graphForTask['2'].inputs.target_fps,60);
      const json=JSON.parse(String(execFileSync('ffprobe',['-v','error',
        '-select_streams','v:0','-show_entries','stream=width,height,avg_frame_rate,duration',
        '-of','json',prepared.file.path])));
      assert.equal(json.streams[0].width,320);
      assert.equal(json.streams[0].height,180);
      assert.ok(Math.abs(Number(json.streams[0].duration)-2)<.08,'Original speed and duration preserved');
      assert.ok(Math.abs(Number(json.streams[0].avg_frame_rate.split('/')[0])/Number(json.streams[0].avg_frame_rate.split('/')[1])-nativeRate)<1);
    }finally{await prepared.release();}
    assert.deepEqual(fs.readFileSync(source),original,'Never overwrite uploaded file');
  }
  // 60fps camera video with a real MP4 180° / 90° display rotation.
  // A mismatched OpenCV/FFmpeg decoder must not leave RIFE anchors upside down.
  for(const degrees of [180,90]){
    const base=path.join(cadenceDir,'orientation-base-'+degrees+'.mp4');
    const rotated=path.join(cadenceDir,'orientation-tag-'+degrees+'.mp4');
    execFileSync('ffmpeg',['-hide_banner','-loglevel','error','-nostdin','-y',
      '-f','lavfi','-i','testsrc2=size=320x180:rate=30',
      '-vf','drawbox=x=8:y=7:w=60:h=42:color=white:t=fill,fps=60',
      '-t','2','-c:v','libx264','-pix_fmt','yuv420p',base],{timeout:30000});
    // FFmpeg 6+ supports -display_rotation; Railway bookworm FFmpeg 5.1
    // uses stream rotate metadata instead. Both must produce real matrix metadata.
    const ffmpegNew=String(execFileSync('ffmpeg',['-hide_banner','-h','full'],
      {timeout:30000,maxBuffer:4*1024*1024})).includes('-display_rotation');
    if(ffmpegNew){
      execFileSync('ffmpeg',['-hide_banner','-loglevel','error','-nostdin','-y',
        '-display_rotation',String(degrees),'-i',base,'-c','copy',rotated],
        {timeout:30000});
    }else{
      execFileSync('ffmpeg',['-hide_banner','-loglevel','error','-nostdin','-y',
        '-i',base,'-c','copy','-metadata:s:v:0','rotate='+degrees,rotated],
        {timeout:30000});
    }
    let matrix=JSON.parse(String(execFileSync('ffprobe',['-v','error',
      '-select_streams','v:0','-show_entries','stream_side_data=rotation',
      '-of','json',rotated])));
    let hasMatrix=matrix.streams?.[0]?.side_data_list?.some(x=>
      Math.abs(Number(x.rotation))===degrees);
    if(!hasMatrix){
      // Some old muxers do not support writing display matrices. Still run a
      // physical-rotation regression so test startup never fails on absent
      // fixture capabilities; modern CI exercises true matrices above.
      console.log('FFmpeg cannot create display rotation metadata; testing physical '+degrees+'° orientation');
      execFileSync('ffmpeg',['-hide_banner','-loglevel','error','-nostdin','-y',
        '-i',base,'-vf',degrees===180?'hflip,vflip':'transpose=clock',
        '-c:v','libx264','-crf','18','-pix_fmt','yuv420p',rotated],
        {timeout:30000});
    }
    const originalBytes=fs.readFileSync(rotated);
    const info=await verifyRifeInput({path:rotated});
    assert.equal(info.sourceFps,60);
    const prepared=await prepareAdaptiveRifeVideo(
      {path:rotated,size:originalBytes.length,mimetype:'video/mp4'},info);
    try{
      assert.equal(prepared.adaptive,true);
      assert.equal(prepared.sourceFps,30);
      execFileSync('/usr/bin/python3',[new URL('./check-rife-orientation.py',import.meta.url).pathname,
        rotated,prepared.file.path],{timeout:30000});
      const encoded=JSON.parse(String(execFileSync('ffprobe',['-v','error',
        '-select_streams','v:0','-show_entries','stream_side_data=rotation',
        '-of','json',prepared.file.path])));
      assert.ok(!(encoded.streams?.[0]?.side_data_list||[]).some(x=>
        Math.abs(Number(x.rotation||0))>1),
        'Anchor contains unwanted rotation metadata');
    }finally{await prepared.release();}
    assert.deepEqual(fs.readFileSync(rotated),originalBytes,
      'Original camera source must remain unchanged');
  }


  // Regression: 60fps pseudo-motion with irregular repeated-frame gaps
  // (first half effective 30fps, second half effective 10fps).
  // Previously rejected with "Pola frame tertahan terlalu tidak teratur".
  const variableParts=[];
  for(const rate of [30,10]){
    const part=path.join(cadenceDir,'irregular-part-'+rate+'.mp4');
    execFileSync('ffmpeg',['-hide_banner','-loglevel','error','-nostdin','-y',
      '-f','lavfi','-i','testsrc2=size=320x180:rate='+rate,'-t','1',
      '-vf','fps=60','-c:v','libx264','-pix_fmt','yuv420p',part],
      {timeout:30000});
    variableParts.push(part);
  }
  const concat=path.join(cadenceDir,'irregular-concat.txt');
  fs.writeFileSync(concat,variableParts.map(p=>"file '"+p.replaceAll("'","'\\''")+"'").join('\n'));
  const variableSource=path.join(cadenceDir,'irregular-60.mp4');
  execFileSync('ffmpeg',['-hide_banner','-loglevel','error','-nostdin','-y',
    '-f','concat','-safe','0','-i',concat,'-c','copy',variableSource],
    {timeout:30000});
  const variableOriginal=fs.readFileSync(variableSource);
  const variableProbe=await verifyRifeInput({path:variableSource});
  assert.ok(Math.abs(variableProbe.sourceFps-60)<.01);
  const adaptive=await prepareAdaptiveRifeVideo(
    {path:variableSource,size:variableOriginal.length,mimetype:'video/mp4'},variableProbe);
  try{
    assert.equal(adaptive.adaptive,true,
      'Variable frame-hold pattern must be repaired rather than rejected');
    assert.equal(adaptive.cadence.cadence,'variable');
    assert.ok(adaptive.sourceFps>=16&&adaptive.sourceFps<=25,
      'Effective FPS must be measured, not forced to 30');
    const result=JSON.parse(String(execFileSync('ffprobe',['-v','error',
      '-select_streams','v:0','-show_entries','stream=width,height,duration',
      '-of','json',adaptive.file.path])));
    assert.equal(result.streams[0].width,320);
    assert.equal(result.streams[0].height,180);
    assert.ok(Math.abs(Number(result.streams[0].duration)-2)<.12,
      'Variable cadence duration must remain original');
  }finally{await adaptive.release();}
  assert.deepEqual(fs.readFileSync(variableSource),variableOriginal);

  // Regression: 0.27-second video at 60fps, motion effectively 30fps.
  // An arbitrary 30-frame minimum or 12-anchor minimum used to reject this.
  const shortSource=path.join(cadenceDir,'short-60.mp4');
  execFileSync('ffmpeg',['-hide_banner','-loglevel','error','-nostdin','-y',
    '-f','lavfi','-i','testsrc2=size=320x180:rate=30','-t','0.267',
    '-vf','fps=60','-c:v','libx264','-pix_fmt','yuv420p',shortSource],
    {timeout:30000});
  const shortOriginal=fs.readFileSync(shortSource);
  const shortProbe=await verifyRifeInput({path:shortSource});
  const shortPrepared=await prepareAdaptiveRifeVideo(
    {path:shortSource,size:shortOriginal.length,mimetype:'video/mp4'},shortProbe);
  try{
    assert.equal(shortPrepared.adaptive,true,'Short video with real motion must be repairable');
    assert.ok(shortPrepared.cadence.anchorFrames<12,'Fixture must cover <12 anchors');
    assert.ok(Math.abs(shortPrepared.sourceFps-30)<3);
    const encoded=JSON.parse(String(execFileSync('ffprobe',['-v','error',
      '-select_streams','v:0','-show_entries','stream=width,height,duration',
      '-of','json',shortPrepared.file.path])));
    assert.equal(encoded.streams[0].width,320);
    assert.equal(encoded.streams[0].height,180);
    assert.ok(Math.abs(Number(encoded.streams[0].duration)-
      shortPrepared.cadence.sourceFrames/60)<.12);
  }finally{await shortPrepared.release();}
  assert.deepEqual(fs.readFileSync(shortSource),shortOriginal);

  const healthy=path.join(cadenceDir,'native-60.mp4');
  execFileSync('ffmpeg',['-hide_banner','-loglevel','error','-nostdin','-y',
    '-f','lavfi','-i','testsrc2=size=320x180:rate=60','-t','2',
    '-c:v','libx264','-pix_fmt','yuv420p',healthy],{timeout:30000});
  const healthyOriginal=fs.readFileSync(healthy);
  await assert.rejects(prepareAdaptiveRifeVideo(
    {path:healthy,size:healthyOriginal.length},
    await verifyRifeInput({path:healthy})
  ),/Tidak ditemukan pola duplikasi/,'Healthy source should not trigger billable no-op RIFE');
  assert.deepEqual(fs.readFileSync(healthy),healthyOriginal);
  const native25=path.join(cadenceDir,'native-25.mp4');
  execFileSync('ffmpeg',['-hide_banner','-loglevel','error','-nostdin','-y',
    '-f','lavfi','-i','testsrc2=size=320x180:rate=25','-t','1',
    '-c:v','libx264','-pix_fmt','yuv420p',native25],{timeout:30000});
  const nativeInfo=await prepareAdaptiveRifeVideo({path:native25},await verifyRifeInput({path:native25}));
  assert.equal(nativeInfo.adaptive,false);
  assert.equal(nativeInfo.sourceFps,25);
  assert.equal(nativeInfo.file.path,native25,'Do not preprocess genuine sub-60fps inputs');
}finally{fs.rmSync(cadenceDir,{recursive:true,force:true});}

console.log('PASS: RIFE accepts two-second 40fps input unchanged, persists billing rejection codes, preserves native FPS and orientation, and repairs measured duplicate cadence; no provider calls.');

