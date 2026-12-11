import assert from 'node:assert/strict';
import fs from 'node:fs';
import crypto from 'node:crypto';
import express from 'express';
import {h3PhotoPlan,h3ModelFrames} from '../minimax-h3-motion.js';
import {performancePrompt,performanceCoverage} from '../h3-akatz-turbo8-performance.js';
import {turbo8GraphForInputs,turbo8EditorForFrames,turbo8NodeClass,turbo8ExecutionPlan,TURBO8_REF2V_MODEL,TURBO8_REF2V_REVISION,TURBO8_TEXTURE_REVISION,TURBO8_FACE_REVISION,TURBO8_ASSET,TURBO8_EDITOR_FILENAME} from '../h3-akatz-turbo8.js';
import {h3NodeClass} from '../runninghub-execution-trace.js';
import {parseAkatzOptions,AKATZ_RETIRED_FLAGS,AKATZ_RETIRED_REVISIONS} from '../h3-akatz-options.js';
import {installAkatzEditorDownload} from '../h3-runninghub-export.js';

const models={characterLoraFile:'api-lora-usa/'+'0'.repeat(32)+'.safetensors',turboLoraFile:TURBO8_ASSET.publishedUpload.name};
const source=c=>({...h3PhotoPlan(c.width,c.height),fps:24,totalFrames:c.frames,hasAudio:c.audio});
const build=s=>turbo8GraphForInputs({...models,source:s,imageName:'photo.png',videoName:'video.mp4'});
const fixtures=JSON.parse(fs.readFileSync(new URL('./fixtures/akatz-expression-baselines.json',import.meta.url)));
for(const c of fixtures.cases){
  const g=build(source(c)),sha=crypto.createHash('sha256').update(JSON.stringify(g)).digest('hex');
  assert.equal(sha,c.sha256,'Retirement must preserve the accepted baseline payload');
  assert.ok(!Object.values(g).some(n=>/LivePortrait|ControlNet|SAM3|MaskToLatentSpace/.test(n.class_type)));
}
// The opt-in candidate changes the primary media before H3, keeping every sampler/seed intact.
const performance={frames:206,guidedFrames:205,missingOrAmbiguous:1};
const comparison=source({width:862,height:1536,frames:206,audio:true});
const candidate={...comparison,akatzRecipe:'turbo8-face',performanceGuide:performance};
assert.equal(parseAkatzOptions('minimaxH3Akatz',candidate).akatzRecipe,'turbo8-face');
assert.deepEqual(build(candidate),build(comparison));
const plan=turbo8ExecutionPlan(candidate);
assert.equal(plan.revision,TURBO8_FACE_REVISION);assert.deepEqual(plan.primaryFaceGuide,performance);
assert.equal(turbo8NodeClass('1011',plan),'SamplerCustomAdvanced');
assert.equal(h3NodeClass('1011',plan),'SamplerCustomAdvanced');
assert.equal(turbo8ExecutionPlan(comparison).primaryFaceGuide,undefined);
const exported=turbo8EditorForFrames({...models,frames:206,akatzRecipe:'turbo8-face'});
assert.equal(exported.extra.vanta_export.source_revision,TURBO8_FACE_REVISION);
assert.match(exported.nodes.find(n=>n.id===1000).title,/panduan wajah/);
// The cropped, native output and all appearance references use the same framing.
for(const [w,h,frames,audio] of [[862,1536,206,true],[1536,862,600,false],[2000,4000,70,true]]){
  const base=source({width:w,height:h,frames,audio});
  const active={...base,akatzRecipe:'turbo8-texture'},g=build(active),old=build(base);
  assert.equal(parseAkatzOptions('minimaxH3Akatz',active).akatzRecipe,active.akatzRecipe);
  const report=turbo8ExecutionPlan(active);
  assert.equal(report.revision,TURBO8_TEXTURE_REVISION);
  assert.equal(h3NodeClass('33',report),'ImageScale');
  const {anchor,semantic,semanticNode}=report.textureReference;
  assert.deepEqual(g['33'].inputs,{image:['30',0],upscale_method:'lanczos',width:base.outputWidth,height:base.outputHeight,crop:'disabled'});
  assert.deepEqual(g['32'].inputs,{image:['33',0],...anchor.padding});
  assert.equal(anchor.padding.left,base.padLeft);assert.equal(anchor.padding.top,base.padTop);
  assert.equal(anchor.content[0]+anchor.padding.left+anchor.padding.right,base.canvasWidth);
  assert.equal(anchor.content[1]+anchor.padding.top+anchor.padding.bottom,base.canvasHeight);
  if(w===2000){
    assert.equal(semanticNode,'31');assert.ok(semantic.content[0]>1900);
    assert.deepEqual(g['31'].inputs,{image:['34',0],...semantic.padding});
    for(let k=0;k<2;k++)assert.ok(Math.abs(semantic.content[k]/semantic.canvas[k]-anchor.content[k]/anchor.canvas[k])<.001);
  }else assert.equal(semanticNode,'32');
  for(const [id,node] of Object.entries(g)){
    if(['31','32','33','34'].includes(id))continue;
    const original=structuredClone(old[id]);
    if(node.class_type==='MiniMaxH3ReferenceToVideo')original.inputs['ref_images.ref_image_1']=[semanticNode,0];
    assert.deepEqual(node,original,'Only photo conditioning may change: '+id);
  }
  const editor=turbo8EditorForFrames({...models,frames,width:w,height:h,akatzRecipe:active.akatzRecipe});
  assert.equal(editor.extra.vanta_export.source_revision,report.revision);
  assert.deepEqual(editor.nodes.find(n=>n.id===33).widgets_values,['lanczos',base.outputWidth,base.outputHeight,'disabled']);
  for(const target of editor.nodes.filter(n=>n.type==='MiniMaxH3ReferenceToVideo')){
    const port=target.inputs.find(x=>x.name==='ref_images.ref_image_1');
    assert.equal(editor.links.find(l=>l[0]===port.link)[1],Number(semanticNode));
  }
}
// All moving windows keep the complete picture, both overlapping views and the unmodified driver.
for(const [w,h,n] of [[862,1536,206],[1700,1000,614],[1080,1080,32]]){
  const current=source({width:w,height:h,frames:n,audio:false});
  const graph=build({...current,akatzRecipe:'turbo8-detail'}), prior=build({...current,akatzRecipe:'turbo8-texture'});
  const [first,last]=[graph[35].inputs,graph[37].inputs];
  assert.deepEqual(first.image,['30',0]);assert.deepEqual(last.image,['30',0]);
  assert.equal(first.x,0);assert.equal(first.y,0);assert.equal(last.x+last.width,w);assert.equal(last.y+last.height,h);
  assert.ok(first.x+first.width>last.x&&first.y+first.height>last.y);
  for(const [id,node] of Object.entries(prior)){
    const full=structuredClone(graph[id]);
    if(node.class_type==='MiniMaxH3ReferenceToVideo'){
      assert.deepEqual(full.inputs['ref_images.ref_image_2'],['36',0]);delete full.inputs['ref_images.ref_image_2'];
      assert.deepEqual(full.inputs['ref_images.ref_image_3'],['38',0]);delete full.inputs['ref_images.ref_image_3'];
    }
    if(id==='87'){
      assert.ok(full.inputs.string_a.endsWith(node.inputs.string_a));
      full.inputs.string_a=node.inputs.string_a;
    }
    assert.deepEqual(full,node,'Preserve native motion, latent, output and seed in '+id);
  }
  const editor=turbo8EditorForFrames({...models,frames:n,width:w,height:h,akatzRecipe:'turbo8-detail'});
  for(const node of editor.nodes.filter(a=>a.type==='MiniMaxH3ReferenceToVideo')){
    for(const port of [2,3])assert.ok(node.inputs.find(p=>p.name==='ref_images.ref_image_'+port).link);
  }
}
for(const frames of [6,22,49,124,125,168,206,243,244,360,362,363,480,504,605,720,1440]){
 for(const audio of [true,false]){
  const input={...source({width:862,height:1536,frames,audio}),akatzRecipe:'turbo8-calibrated'};
  const before=build({...input,akatzRecipe:'turbo8-texture'});
  const after=build(input);
  assert.equal(before['8'].inputs.shift_video,12);
  assert.equal(after['8'].inputs.shift_video,12);
  assert.equal(after['8'].inputs.shift_audio,3);
  const plan=turbo8ExecutionPlan(input);
  assert.equal(plan.sampling.videoShift,12);assert.equal(plan.sampling.steps,8);
  const editor=turbo8EditorForFrames({...models,frames,width:862,height:1536,akatzRecipe:input.akatzRecipe});
  assert.equal(editor.nodes.find(n=>n.id===8).widgets_values_named.shift_video,12);
  assert.equal(plan.textureReference.nativePhoto,true);
  assert.deepEqual(after[31].inputs.image,['30',0],'Original pixels reach every reference encoder');
  assert.deepEqual(after[32],before[32],'The first frame keeps the calibrated output crop');
  assert.equal(after[86],undefined,'No second model generates an untimed appearance caption');
  for(const id of [490,493,496,5108])assert.deepEqual(after[id],before[id],'Existing output path '+id);
  assert.equal(plan.samplerCount,Object.values(before).filter(n=>n.class_type==='SamplerCustomAdvanced').length);
  assert.equal(plan.segments.reduce((sum,s)=>sum+s.frames,0),frames);
  let emitted=0;
  for(const s of plan.segments){
    const b=s.base,ref=after[b+5].inputs,padding=h3ModelFrames(s.inputFrames)-s.inputFrames;
    assert.equal(s.start,emitted);emitted+=s.frames;
    assert.equal(s.start-s.loadStart,s.contextFrames);
    assert.equal(ref.length,Math.max(56,h3ModelFrames(s.inputFrames)));
    assert.equal(ref.length,s.modelFrames);assert.ok(ref.length<=124);
    assert.deepEqual(ref['ref_images.ref_image_1'],['31',0]);
    assert.deepEqual(after[b+14].inputs,before[b+14].inputs,'Trim and overlap must match the source');
    if(s.contextFrames)assert.deepEqual(after[b+7],before[b+7],'Preserve the preceding latent history');
    const realBatch=String(b===1000?1006:b);
    if(padding){
      assert.equal(after[b+2].inputs.amount,padding);
      assert.deepEqual(after[b+1].inputs,{image:[realBatch,0],batch_index:s.inputFrames-1,length:1});
      assert.deepEqual(after[b+3].inputs.image1,[realBatch,0]);
    }else assert.equal(after[b+2],undefined);
    assert.deepEqual(ref['ref_videos.ref_video_1'],[padding?String(b+3):realBatch,0]);
    const node=editor.nodes.find(n=>n.id===b+5);
    assert.equal(node.widgets_values_named.length,ref.length);
    assert.equal(node.widgets_values_named.prompt,ref.prompt);
  }
  assert.equal(turbo8NodeClass('490',{...plan,revision:'akatz-native-1080-turbo8-motion-calibration-v1'}),'VHS_VideoCombine');
 }
}
// A late smile may only appear in prompts for windows containing that measured interval.
const samples=Array.from({length:103},(_,i)=>i>=90?4:(i===42?9:1));
const timed={...comparison,akatzRecipe:'turbo8-calibrated',expressionCues:samples},guided=build(timed);
assert.match(guided[1005].inputs.prompt,/eyelids narrow around 3\.50 s/);
assert.doesNotMatch(guided[1005].inputs.prompt,/smiling/);
assert.match(guided[1045].inputs.prompt,/smiling from 2\.54 to 3\.63 s/);
const tail=turbo8ExecutionPlan(timed).segments.at(-1);
assert.deepEqual(performanceCoverage(turbo8ExecutionPlan(timed).segments,samples),{sampleRate:12,samplesRead:103,segmentsWithCues:2});
const partial=performancePrompt(tail,samples.slice(0,80));
assert.match(partial,/lips resting from 0.04 to 1.71 s/);
assert.doesNotMatch(partial,/smiling/);
assert.equal(performancePrompt(tail,samples.slice(0,60)),performancePrompt(tail));
const busy=Array.from({length:62},(_,i)=>(Math.floor(i/3)%2?4:1)+(i%8===1?8:0));
const crowded=performancePrompt({loadStart:0,inputFrames:124},busy);
assert.match(crowded,/smiling/);
assert.match(crowded,/eyelids narrow/);
assert.equal(crowded.split('Timing observed')[1].split(', ').length,10);
assert.equal(performancePrompt(tail,Array(103).fill(0)),performancePrompt(tail));
for(const [w,h] of [[660,990],[1535,2730],[1536,2732],[1536,862]]){
  const input={...source({width:w,height:h,frames:168,audio:false}),akatzRecipe:'turbo8-calibrated'};
  const {textureReference:current}=turbo8ExecutionPlan(input);
  const baseline=turbo8ExecutionPlan({...input,akatzRecipe:'turbo8'});
  assert.deepEqual(current.semantic.canvas,baseline.firstFrameGuide.paddedReference);
  assert.deepEqual(current.semantic.content,[w,h]);
  assert.deepEqual(build(input)[31].inputs.image,['30',0]);
  assert.equal(build(input)[34],undefined);
}
for(const frames of [49,206,605]){
  const ref2v={...source({width:862,height:1536,frames,audio:true}),akatzRecipe:'turbo8-ref2v'};
  const before=build({...ref2v,akatzRecipe:'turbo8-texture'});
  const after=turbo8GraphForInputs({source:ref2v,imageName:'photo.png',videoName:'video.mp4',characterLoraFile:models.characterLoraFile});
  assert.deepEqual(after['6'],{class_type:'LoraLoaderModelOnly',inputs:{
    model:['1',0],lora_name:TURBO8_REF2V_MODEL.filename,strength_model:1}});
  assert.deepEqual({...before,6:after['6']},after,'F changes only the motion accelerator on every segment');
  assert.deepEqual(after['7'].inputs.clip,['2',0]);
  assert.throws(()=>turbo8GraphForInputs({source:ref2v,imageName:'photo.png',videoName:'video.mp4'}));
  const plan=turbo8ExecutionPlan(ref2v);
  assert.equal(plan.revision,TURBO8_REF2V_REVISION);
  assert.equal(plan.sampling.turboMd5,TURBO8_REF2V_MODEL.md5);
  assert.equal(plan.sampling.videoShift,12);
  const editor=turbo8EditorForFrames({characterLoraFile:models.characterLoraFile,akatzRecipe:ref2v.akatzRecipe,frames,width:862,height:1536});
  const loader=editor.nodes.find(n=>n.id===6);
  assert.equal(loader.type,after['6'].class_type);
  assert.equal(loader.widgets_values_named.lora_name,TURBO8_REF2V_MODEL.filename);
  assert.deepEqual(loader.widgets_values,[TURBO8_REF2V_MODEL.filename,1]);
  assert.equal(editor.extra.vanta_export.public_turbo_model.resourceId,TURBO8_REF2V_MODEL.resourceId);
}
const {vaeControlGraph,vaeControlEditor,vaeControlPlan}=await import('../h3-akatz-vae-control.js');
const cg=vaeControlGraph('rgb.mp4');
assert.equal(vaeControlPlan().samplerCount,0);assert.ok(!Object.values(cg).some(n=>/Sampler|LoRA|CLIP/.test(n.class_type)));
assert.deepEqual(cg[1012].inputs.pixels,['1000',0]);assert.deepEqual(cg[1013].inputs.samples,['1012',0]);
assert.deepEqual([40,41,42].map(id=>cg[id].inputs.batch_index),[0,27,45]);
assert.deepEqual([50,51,52].map(id=>cg[id].inputs.batch_index),[0,27,45]);
assert.equal(cg[62].inputs.x,1088);assert.ok(vaeControlEditor().nodes.some(n=>n.id===5108));
for(const flag of AKATZ_RETIRED_FLAGS){
  assert.throws(()=>parseAkatzOptions('minimaxH3Akatz',{[flag]:'true'}),{code:'AKATZ_VARIANT_RETIRED',statusCode:410,definitelyRejected:true});
  assert.throws(()=>build({...source({width:1080,height:1920,frames:1201,audio:true}),[flag]:true}),{code:'AKATZ_VARIANT_RETIRED'});
  assert.throws(()=>turbo8EditorForFrames({...models,frames:124,[flag]:true}),{code:'AKATZ_VARIANT_RETIRED'});
  assert.equal(parseAkatzOptions('minimaxH3Akatz',{[flag]:'false'})[flag],false,'Old baseline clients remain accepted');
  for(const value of ['yes',['true'],{},1])assert.throws(()=>parseAkatzOptions('minimaxH3Akatz',{[flag]:value}));
}
for(const revision of AKATZ_RETIRED_REVISIONS)
  assert.equal(turbo8NodeClass('1011',{revision,nodeClasses:{1011:'SamplerCustomAdvanced'}}),'SamplerCustomAdvanced',
    'Existing History and accepted provider tasks retain node classification');

const app=express();let receipts=0,graphs=0;
installAkatzEditorDownload({app,validateRequest:req=>parseAkatzOptions('minimaxH3Akatz',req.query),
  getModelFiles:()=>{receipts++;return models;},filename:TURBO8_EDITOR_FILENAME,
  buildWorkflow:()=>{graphs++;return turbo8EditorForFrames({...models,frames:124});}});
const server=app.listen(0,'127.0.0.1');await new Promise(resolve=>server.once('listening',resolve));
try{
  for(const flag of AKATZ_RETIRED_FLAGS){
    const response=await fetch(`http://127.0.0.1:${server.address().port}/api/workflows/minimaxH3Akatz/runninghub?${flag}=true`);
    assert.equal(response.status,410);assert.match((await response.json()).error,/sudah dihapus/);
  }
  assert.equal(receipts,0,'Retired exports stop before model receipts or a provider operation');assert.equal(graphs,0);
  const baseline=await fetch(`http://127.0.0.1:${server.address().port}/api/workflows/minimaxH3Akatz/runninghub`);
  assert.equal(baseline.status,200);assert.ok((await baseline.json()).nodes.length>0);
}finally{await new Promise(resolve=>server.close(resolve));}

const html=fs.readFileSync(new URL('../public/index.html',import.meta.url),'utf8');
const recipeSelect=html.match(/<select id="akatzRecipeSelect">([\s\S]*?)<\/select>/)?.[1] ?? '';
assert.match(recipeSelect, /<option value="turbo8"[^>]*>Versi dasar Turbo8 · 8 langkah<\/option>/);
assert.match(recipeSelect, /<option value="turbo8-calibrated"[^>]*>/);
const browser=fs.readFileSync(new URL('../public/app.js',import.meta.url),'utf8');
const serverCode=fs.readFileSync(new URL('../server.js',import.meta.url),'utf8');
assert.ok(!/Mask subjek|ControlNet wajah|Uji mimik|id="akatzExpression"/.test(html));
assert.ok(!/akatzSubjectMask|akatzFaceControl|akatzExpression|readAkatzMode/.test(browser));
assert.ok(serverCode.includes('parseAkatzOptions(workflowKey,req.body);'),'Stale queued requests are rejected before media preparation and submission');
for(const name of ['h3-akatz-expression.js','h3-akatz-face-control.js','h3-akatz-subject-mask.js'])
  assert.equal(fs.existsSync(new URL('../'+name,import.meta.url)),false,'Obsolete generator must be removed');
console.log('PASS: 60 baseline payloads unchanged; failed experiments removed; old tabs/queued builders/exports rejected before provider work; legacy History readable.');
