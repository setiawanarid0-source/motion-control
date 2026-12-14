import assert from 'node:assert/strict';
import {execFileSync} from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {once} from 'node:events';
import express from 'express';
import multer from 'multer';
import {texturePlan} from '../vast/texture-e.js';
import {directESource,directEPlan,DIRECT_RECIPE,DIRECT_REVISION} from '../h3-akatz-direct-e.js';
import {directECanvas,installDirectECanvas} from '../runninghub-direct-e-canvas.js';
import {parseAkatzOptions} from '../h3-akatz-options.js';
import {bodyView,photoBodyReference,visibleBodyView} from '../h3-akatz-body-reference.js';
import {h3NodeClass} from '../runninghub-execution-trace.js';
execFileSync('python3',['scripts/test-rh-e60-torso.py'],{stdio:'inherit'});
const models={characterLoraFile:'api-lora-inspection/00000000000000000000000000000000.safetensors',
  turboLoraFile:'api-lora-inspection/11111111111111111111111111111111.safetensors'};
const compiled=(frames,hasAudio,w,h,timeline)=>directESource(texturePlan({frames,photoWidth:w,photoHeight:h,
  sourceWidth:w,sourceHeight:h,hasAudio},timeline));
assert.equal(parseAkatzOptions('minimaxH3Akatz',{akatzRecipe:DIRECT_RECIPE}).akatzRecipe,DIRECT_RECIPE);
assert.throws(()=>parseAkatzOptions('current',{akatzRecipe:DIRECT_RECIPE}));
let cases=0,totalLinks=0;
function verify(source){
  const {graph:g,editor:e}=directECanvas({...models,source});
  const {spec,graph:v}=source.direct,plan=directEPlan(source);
  assert.equal(plan.revision,DIRECT_REVISION);
  assert.equal(h3NodeClass(760060,plan),'RIFEInterpolation');
  assert.equal(h3NodeClass(760059,plan),'VRAM_Debug');
  assert.equal(plan.interpolation.releaseNode,'760059');
  assert.equal(plan.outputFrames,Math.floor(spec.frames*2.5));
  const nodes=new Map(e.nodes.map(n=>[n.id,n]));
  assert.equal(nodes.size,e.nodes.length);
  assert.equal(new Set(e.links.map(l=>l[0])).size,e.links.length);
  const visited=new Set(),active=new Set();
  function visit(id){
    assert.ok(!active.has(id));if(visited.has(id))return;
    const n=nodes.get(id);assert.ok(n);active.add(id);
    for(const [index,input] of n.inputs.entries()){
      if(input.link==null)continue;
      const edge=e.links[input.link-1];
      assert.equal(edge[0],input.link);assert.equal(edge[3],id);assert.equal(edge[4],index);
      const from=nodes.get(edge[1]);
      assert.ok(from.outputs[edge[2]].links.includes(edge[0]));
      visit(edge[1]);
    }
    active.delete(id);visited.add(id);
  }
  [490,496,5108].forEach(visit);
  assert.equal(visited.size,nodes.size);
  assert.equal(Object.values(g).filter(n=>n.class_type==='RIFEInterpolation').length,1);
  for(const node of Object.values(g))assert.doesNotMatch(node.class_type,/Vanta|SDPose|ControlNet|Upscale|Refine|SAMLoader/);
  for(const id of [6,7]){
    assert.equal(g[id].class_type,'RHLoraLoader');
    for(const k of ['strength_clip','strength_model','model','clip'])assert.deepEqual(g[id].inputs[k],v[id].inputs[k]);
  }
  for(const id of [8,31,32,33,34,40,41,85,86])assert.deepEqual(g[id],v[id]);
  const body=source.bodyReference;
  assert.equal(plan.bodyReference.active,!!body?.active);
  assert.equal(e.extra.vanta_export.body_reference.active,!!body?.active);
  if(body?.active){
    assert.deepEqual(g[35],{class_type:'ImageCrop',inputs:{image:['30',0],...body.crop}});
    assert.ok(g[87].inputs.string_a.includes('<Picture 2>'));
    assert.ok(g[87].inputs.string_a.endsWith(v[87].inputs.string_a));
    assert.deepEqual(g[87].inputs.string_b,['86',0]);
    assert.equal(plan.bodyReference.segments,plan.samplerCount);
    assert.ok(!('crop' in plan.bodyReference));
    if(body.crop.width>body.width){
      assert.equal(g[36].class_type,'ImageScale');
      assert.deepEqual(g[36].inputs.image,['35',0]);
      assert.equal(g[36].inputs.width,body.width);assert.equal(g[36].inputs.height,body.height);
    }else assert.equal(g[36],undefined);
  }else{
    assert.deepEqual(g[87],v[87]);assert.ok(!g[35]&&!g[36]);
  }
  assert.equal(g[8].inputs.shift_video,6);assert.equal(g[8].inputs.shift_audio,3);
  assert.equal(g[41].inputs.steps,8);
  const segments=plan.segments;
  let count=0;
  for(const [i,seg] of segments.entries()){
    const b=seg.base,ref=g[b+5].inputs;
    assert.equal(g[b].class_type,'VHS_LoadVideo');
    assert.equal(g[b].inputs.skip_first_frames,seg.loadStart);
    assert.equal(g[b].inputs.frame_load_cap,seg.inputFrames);
    const loader=nodes.get(b);
    assert.deepEqual(loader.widgets_values,loader.widgets_values_named);
    assert.deepEqual(Object.values(loader.widgets_values).slice(0,9),[
      i?'None':g[b].inputs.video,24,'Disabled',0,0,seg.inputFrames,seg.loadStart,1,'None']);
    assert.deepEqual(loader.widgets_values.videopreview,{hidden:false,paused:false,params:{}});
    assert.equal(seg.loadStart+seg.contextFrames,count);
    assert.equal(g[b+14].inputs.batch_index,seg.contextFrames);
    assert.equal(g[b+14].inputs.length,seg.frames);
    count+=seg.frames;
    for(const k of [1,2,3,11,12,13,18])assert.deepEqual(g[b+k],v[b+k]);
    assert.deepEqual(ref['ref_images.ref_image_1'],v[b+5].inputs['ref_images.ref_image_1']);
    const port='ref_images.ref_image_2';
    if(body?.active){
      const view=g[36]?36:35;
      assert.deepEqual(ref[port],[String(view),0]);
      const link=nodes.get(b+5).inputs.find(x=>x.name===port).link;
      assert.equal(e.links[link-1][1],view);
    }else assert.ok(!ref[port]);
    assert.deepEqual(ref['ref_videos.ref_video_1'],[String(seg.inputFrames===124?b:b+3),0]);
    assert.deepEqual(ref.prompt,['87',0]);assert.equal(ref.length,124);
    assert.equal(g[b+2]?.inputs.amount??0,124-seg.inputFrames);
    assert.equal(Number(g[seg.seedNode].inputs.expression),v[b+9].inputs.noise_seed);
    if(i){
      const {hold,geiru_drop,sound_release,...context}=v[b+7].inputs;
      assert.deepEqual(g[b+7].inputs,context);
      assert.ok(!g[b+8]?.inputs.image);
    }else assert.deepEqual(g[b+8].inputs.image,['32',0]);
    if(spec.hasAudio){
      assert.deepEqual(ref['ref_video_audios.ref_video_audio_1'],[String(b+4),0]);
      const a=g[b+(i?17:4)].inputs;
      assert.equal(a.start_time,seg.start/24);assert.equal(a.duration,seg.frames/24);
      assert.equal(g[b+8].inputs.frame_idx,seg.contextFrames);
    }else assert.equal(g[b+4],undefined);
    const guide=v['e_guide_'+i];
    assert.deepEqual(g[700000+i],guide);
    if(guide)for(const port of ['positive','negative'])assert.deepEqual(g[b+10].inputs[port],[String(700000+i),0]);
  }
  assert.equal(count,spec.frames);
  const before=g[760059],images=before.inputs.image_pass;
  assert.equal(Object.values(g).filter(n=>n.class_type==='VRAM_Debug').length,1);
  assert.deepEqual(before.inputs,{image_pass:images,empty_cache:true,gc_collect:true,unload_all_models:true});
  assert.deepEqual(g[760060].inputs.images,['760059',1]);
  assert.equal(g[760060].inputs.model_name,'flownet.pkl');
  assert.equal(g[760060].inputs.use_fp16,true);
  assert.equal(g[760060].inputs.batch_size,2);
  // Verify every trimmed window reaches the release step once, in playback order.
  function windows([id,slot]){
    assert.equal(slot,0);
    if(g[id].class_type==='ImageBatch')return [...windows(g[id].inputs.image1),...windows(g[id].inputs.image2)];
    assert.equal(g[id].class_type,'ImageCrop');
    return [+id];
  }
  assert.deepEqual(windows(images),segments.map(s=>s.base+15));
  const gate=nodes.get(760059);
  assert.deepEqual(gate.widgets_values,[true,true,true]);
  assert.equal(gate.inputs.filter(i=>i.link!=null).length,1);
  assert.equal(gate.inputs[4].name,'image_pass');assert.equal(gate.outputs[1].name,'image_pass');
  assert.deepEqual(e.links[gate.inputs[4].link-1].slice(1),[+images[0],0,760059,4,'IMAGE']);
  assert.equal(gate.outputs[1].links.length,1);
  assert.deepEqual(e.links[gate.outputs[1].links[0]-1].slice(1),[760059,1,760060,0,'IMAGE']);
  for(const id of [490,493]){
    assert.deepEqual(g[id].inputs.images,['760060',0]);assert.equal(g[id].inputs.frame_rate,60);
    assert.equal(!!g[id].inputs.audio,spec.hasAudio);
  }
  assert.equal(g[5108].inputs.filename_prefix,'VANTA_AKATZ_3_FRAME_PNG');
  assert.equal(g[760060].inputs.scale,1);assert.equal(g[760060].inputs.source_fps,24);
  assert.equal(g[760060].inputs.target_fps,60);
  for(const n of e.nodes){
    if(n.type==='VHS_LoadVideo'&&n.id!==1000||n.type==='VHS_LoadAudioUpload'){
      const input=n.inputs.find(p=>p.name===(n.type==='VHS_LoadVideo'?'video':'audio'));
      assert.equal(e.links[input.link-1][1],200);
    }
  }
  cases++;totalLinks+=e.links.length;
}
for(const n of [6,24,123,124,125,168,206,243,244,359,360,361,362,363,480,504,720,1440,3592])
  for(const audio of [true,false])verify(compiled(n,audio,...[[768,1366],[2048,2048],[2600,1400],[1200,2000]][n%4]));
const still=Buffer.alloc(96*96,230);still.fill(16,0,96*40);
const thumbnails=Buffer.alloc(360*still.length);
for(const i of [60,182,300])for(const delta of [-1,0,1])still.copy(thumbnails,(i+delta)*still.length);
for(const audio of [true,false]){
  const s=compiled(360,audio,1080,1920,{still,thumbnails});
  assert.deepEqual(s.direct.spec.guideFrames,[60,182,300]);verify(s);
  s.direct.graph[1005].inputs.prompt='modified';assert.throws(()=>directEPlan(s));
}
// Exercise body views on different grids, including seams, a short tail and
// long clips. Only the second image and its instruction may change.
const detected=(w,h,box)=>({box,size:[w,h],confidence:.95});
const getView=(w,h)=>bodyView(detected(w,h,[.36*w,.18*h,.23*w,.16*h]),w,h);
for(const [w,h] of [[384,672],[768,1366],[1440,2560],[2160,3840]]){
  const view=getView(w,h);
  assert.ok(view.active);assert.ok(view.width*view.height<=512**2);
  assert.equal(view.crop.width*view.height,view.crop.height*view.width);
  assert.ok(view.crop.x>=0&&view.crop.x+view.crop.width<=w&&view.crop.y>=.34*h-1&&view.crop.y+view.crop.height<=h);
  for(const n of [6,124,125,243,244,360,504,3592])for(const audio of [true,false]){
    const s=compiled(n,audio,w,h),base=directECanvas({...models,source:s}).graph;
    s.bodyReference=view;
    verify(s);
    const updated=directECanvas({...models,source:s}).graph;
    for(const {base:b} of directEPlan(s).segments)delete updated[b+5].inputs['ref_images.ref_image_2'];
    delete updated[35];delete updated[36];updated[87].inputs.string_a=base[87].inputs.string_a;
    assert.deepEqual(updated,base);
  }
}
for(const face of [null,detected(800,1200,[320,790,180,270]),detected(1200,800,[100,100,120,150]),
  {...detected(800,1200,[100,130,165,190]),confidence:.5},detected(800,1200,[NaN,100,120,180])]){
  const s=compiled(360,true,800,1200);s.bodyReference=bodyView(face,800,1200);
  assert.equal(s.bodyReference.active,false);verify(s);
}
const invalid=compiled(360,true,768,1366);
for(const bounds of [undefined,[],[0,0,1,NaN],[0,.4,1,.2],[.3,.2,1.01,1],[-.01,0,1,1]]){
  assert.equal(visibleBodyView(bounds,768,1366).active,false);
}
for(const [w,h,box] of [[768,1366,[.054,.426,1,1]],[1024,1024,[.10,.20,.90,.98]],
    [1080,1920,[0,.34,1,1]],[1440,2560,[.24,.22,.71,.89]],[1920,1080,[.08,.22,.75,.97]]]){
  const view=visibleBodyView(box,w,h),c=view.crop;
  assert.ok(view.active&&view.scope==='visible_body');
  assert.ok(c.x<=box[0]*w&&c.y<=box[1]*h&&c.x+c.width>=box[2]*w&&c.y+c.height>=box[3]*h);
  assert.ok(c.width*view.height===c.height*view.width&&view.width*view.height<=512**2);
  for(const frames of [6,124,125,360,504,3592])for(const audio of [true,false]){
    const s=compiled(frames,audio,w,h);
    s.bodyReference=view;
    s.torsoInput={version:'visible-body.3',frames};
    verify(s);
    const {graph,editor}=directECanvas({...models,source:s});
    assert.equal(editor.extra.vanta_export.torso_input.version,'visible-body.3');
    assert.match(graph[87].inputs.string_a,/whole person/);
    for(const {base} of directEPlan(s).segments){
      const n=graph[base+5].inputs;
      const pad=graph[n['ref_images.ref_image_1'][0]];
      assert.equal(pad.class_type,'ImagePadForOutpaint');
      const full=graph[pad.inputs.image[0]];
      assert.equal(full.class_type,'ImageScale');
      assert.equal(full.inputs.crop,'disabled');
      assert.deepEqual(full.inputs.image,['30',0]);
      assert.equal(n['ref_images.ref_image_2'][0],c.width>view.width?'36':'35');
    }
  }
}
{
  const s=compiled(360,true,768,1366);
  s.torsoInput={version:'visible-body.3',frames:360};
  assert.throws(()=>directEPlan(s),/Pemetaan/);
  s.bodyReference=visibleBodyView([.054,.426,1,1],768,1366);
  delete s.torsoInput;
  assert.throws(()=>directEPlan(s),/Pemetaan/);
}
{
  const s=compiled(360,true,768,1366);
  s.bodyReference=getView(768,1366);
  const baseline=directECanvas({...models,source:s});
  const trial={version:'waist-rgb.2',frames:360,tracked:358,active:150,filled:1,correction:[.01,-.02,0]};
  s.torsoInput=trial;
  const revised=directECanvas({...models,source:s});
  assert.deepEqual(directEPlan(s).torsoInput,trial);
  assert.deepEqual(revised.editor.extra.vanta_export.torso_input,trial);
  delete revised.editor.extra.vanta_export.torso_input;
  assert.deepEqual(revised,baseline);
}
for(const patch of [{width:2048},{height:513},{crop:{x:-1,y:0,width:512,height:512}}]){
  invalid.bodyReference={...getView(768,1366),...patch};
  assert.throws(()=>directEPlan(invalid),/acuan tubuh/);
}
console.log('Direct E Canvas verified',cases,'variants,',totalLinks,'links');

const dir=fs.mkdtempSync(path.join(os.tmpdir(),'vanta-canvas-'));
const app=express(),calls=[];
const key='fixture';
installDirectECanvas({app,upload:multer({dest:dir}),getPersistentAccounts:()=>({deviceId:'local',
  accounts:[{id:'a',name:'Account',key}]}),isRunningHubWebKey:k=>k===key,
  runningHubWeb:{saveCanvas:async(k,data)=>{assert.equal(k,key);calls.push(data);return {id:'2110000000000000110'};},
    upload:async(k,file)=>{assert.equal(k,key);assert.ok(fs.existsSync(file.path));calls.push(file);return file.originalname;}},
  getModels:()=>models,imageMax:20000000,videoMax:100000000});
const server=app.listen(0,'127.0.0.1');
try{
  await once(server,'listening');
  const request=async(action,files=[],account='auto',canvasId)=>{
    const form=new FormData();form.append('action',action);form.append('accountId',account);
    if(canvasId)form.append('canvasId',canvasId);
    for(const [name,file,mime] of files)form.append(name,new Blob([fs.readFileSync(file)],{type:mime}),path.basename(file));
    return fetch('http://127.0.0.1:'+server.address().port+'/api/workflows/minimaxH3Akatz/direct-e60',
      {method:'POST',body:form,headers:{'X-Vanta-Device':'a'.repeat(32)}});
  };
  assert.equal((await request('resume')).status,400);
  assert.equal((await request('generate')).status,400);
  assert.equal((await request('save',[],'unknown')).status,400);
  assert.equal((await request('download')).status,200);assert.equal(calls.length,0);
  assert.equal((await request('save')).status,200);assert.deepEqual(calls[0].prompt,{});
  const photo=path.join(dir,'input.png'),video=path.join(dir,'test.mp4');
  const media=[['referenceImage',photo,'image/png'],['videoReference',video,'video/mp4']];
  const ff=(...args)=>execFileSync('ffmpeg',['-nostdin','-hide_banner','-loglevel','error','-y','-f','lavfi','-i',
    'testsrc2=size=320x240:rate=30:duration=1',...args]);
  ff('-frames:v','1','-threads','1',photo);
  assert.equal((await photoBodyReference(photo,{photoWidth:320,photoHeight:240})).reason,'no_single_face');
  assert.equal((await request('save',[media[0]])).status,400);
  assert.equal(calls.length,1);
  const resumeId='2110000000000000717';
  assert.equal((await request('resume',[media[0]],'auto',resumeId)).status,400);
  assert.equal((await request('resume',[],'auto',resumeId)).status,200);
  assert.equal(calls.at(-1).resumeId,resumeId);assert.deepEqual(calls.at(-1).prompt,{});
  // Stub the two ML models only. Exercise the real normalization, graph, upload and cleanup.
  const prior=process.env.VANTA_FACE_PYTHON;
  const detector=path.join(dir,'analysis');
  fs.writeFileSync(detector,`#!/usr/bin/env python3
import sys, shutil, json
assert sys.argv[1].endswith('rh-e60-torso.py')
n=int(sys.argv[5])
shutil.copyfile(sys.argv[3],sys.argv[4])
print(json.dumps(dict(frames=n,tracked=n,active=1,interpolated_landmarks=0,correction=[0,0,0],
    photo_bounds=[.1,.35,.9,.95],skin_reference=True,verified_pairs=n)))
`,{mode:0o700});
  for(const audio of [false,true]){
    ff(...(audio?['-f','lavfi','-i','sine=frequency=440:duration=0.5','-c:a','aac']:[]),'-threads','1','-c:v','libx264',video);
    process.env.VANTA_FACE_PYTHON=detector;
    const before=calls.length,download=await request('download',media);
    assert.equal(download.status,200);
    assert.equal(download.headers.get('X-Vanta-Body-Reference'),'active');
    const x=await download.json();assert.equal(x.extra.vanta_export.has_audio,audio);
    assert.equal(calls.length,before);
    const r=await request('save',media);assert.equal(r.status,200);
    const receipt=await r.json();assert.equal(receipt.frames,24);assert.equal(receipt.outputFrames,60);
    assert.equal(calls.length,before+3);
    assert.equal(calls.at(-1).prompt[30].inputs.image,'photo.png');
    assert.equal(calls.at(-1).prompt[1000].inputs.video,'motion.mp4');
    assert.equal(!!calls.at(-1).prompt[490].inputs.audio,audio);
    assert.deepEqual(x.links,calls.at(-1).editor.links);
    assert.equal(x.extra.vanta_export.torso_input.version,'visible-body.3');
    assert.deepEqual(x.extra.vanta_export,calls.at(-1).editor.extra.vanta_export);
    assert.deepEqual(calls.at(-1).prompt[1005].inputs['ref_images.ref_image_2'],['36',0]);
    process.env.VANTA_FACE_PYTHON=path.join(dir,'unavailable');
    for(const action of ['save','download']){
      const blocked=await request(action,media);
      assert.equal(blocked.status,422);
      assert.match((await blocked.json()).error,/Acuan tubuh dari foto belum dapat diverifikasi/);
      assert.equal(calls.length,before+3,'no upload or save on failed verification');
    }
  }
  fs.unlinkSync(detector);
  if(prior!==undefined)process.env.VANTA_FACE_PYTHON=prior;else delete process.env.VANTA_FACE_PYTHON;
  await new Promise(resolve=>setTimeout(resolve,40));
  assert.deepEqual(fs.readdirSync(dir).sort(),['input.png','test.mp4']);
  assert.ok(!fs.existsSync(calls.at(-2).path));
}finally{server.close();fs.rmSync(dir,{recursive:true,force:true});}
console.log('Canvas HTTP import and download, synthetic audio/silent videos, no live requests or task creation');
