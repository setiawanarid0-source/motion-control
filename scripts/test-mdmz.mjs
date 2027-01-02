import {test} from 'node:test';
import assert from 'node:assert/strict';
import {createHash} from 'node:crypto';
import {models} from '../vast/workflow.js';
import {texturePlan} from '../vast/original-e.js';
import {mdmzQuote,mdmzDelivery,mdmzModels,mdmzProfile,mdmzRevision} from '../vast/mdmz.js';

const source=(more={})=>texturePlan({photoWidth:720,photoHeight:1280,sourceWidth:478,
  sourceHeight:854,frames:175,hasAudio:true,...more});
const hash=s=>createHash('sha256').update(s).digest('hex');

test('MDMZ uses the five source assets and the original E photo captioner, single photo, inverted person on grey and Normal sampling',()=>{
  const staged=source(), before=structuredClone(staged);
  const {graph:g,spec}=mdmzQuote(staged,1080);
  assert.deepEqual(staged,before);
  assert.equal(spec.revision,mdmzRevision);
  assert.equal(spec.eProfile,mdmzProfile);
  assert.equal(spec.h3Segments,1);
  assert(!spec.originalE && !spec.visualProfile && !spec.sceneGuide && !spec.motionGuide);
  assert.deepEqual(mdmzModels.map(m=>m.path),[
    'diffusion_models/minimax_h3_ref2va_pruned_int8_convrot.safetensors',
    'text_encoders/qwen3vl_32b_minimax_h3_nvfp4_awq.safetensors',
    'vae/minimax_h3_video_vae_fp16.safetensors',
    'vae/minimax_h3_audio_vae_fp32.safetensors',
    'checkpoints/sam3.1_multiplex_fp16.safetensors',
    'text_encoders/qwen3.5_9b_w4a8_gptq.safetensors'
  ]);
  assert.equal(Object.keys(g).length,37);
  assert.deepEqual(mdmzModels[5],models.at(-1));
  assert.equal(spec.photoEncoderBytes,7343591088);
  assert.equal(spec.motionBytes,mdmzModels[4].bytes+mdmzModels[5].bytes);
  assert.equal(new Set(mdmzModels.map(m=>m.path)).size,6);
  const kinds=Object.values(g).map(n=>n.class_type);
  assert(!kinds.some(k=>/Lo[rR]a|Gemini|Relay|VantaE|MotionContext|AddGuide|SaveVideo/.test(k)));
  assert.equal(kinds.filter(k=>k==='SamplerCustomAdvanced').length,1);
  assert.deepEqual(g[970].inputs,{video:'guide.mp4',force_rate:['1020',0],frame_load_cap:175,skip_first_frames:0,select_every_nth:1});
  assert.equal(g[1020].inputs.value,24);
  assert.deepEqual(g[502].inputs,{clip:['504',1],text:'person'});
  assert.deepEqual(g[503],{class_type:'SAM3_Detect',inputs:{model:['504',0],image:['970',0],conditioning:['502',0],
    threshold:0.5,refine_iterations:2,individual_masks:false}});
  assert.deepEqual(g[457],{class_type:'ImageInvert',inputs:{image:['970',0]}});
  assert.deepEqual(g[992].inputs,{width:['991',0],height:['991',1],batch_size:['991',2],color:8421504});
  assert.deepEqual(g[993].inputs,{destination:['992',0],source:['457',0],mask:['503',0],x:0,y:0,resize_source:false});
  assert.deepEqual(g[456].inputs,{image:['993',0],upscale_method:'nearest-exact',megapixels:0.2,resolution_steps:1});
  assert.deepEqual(g[464].inputs,{clip:['465',0],vae:['470',0],audio_vae:['474',0],prompt:['995',0],
    width:1088,height:1920,length:175,ref_image_size:'match','ref_images.ref_image_0':['496',0],
    'ref_videos.ref_video_0':['456',0],'ref_audios.ref_audio_0':['970',2]});
  assert.deepEqual(g[466].inputs,{model:['463',0],conditioning:['464',0]});
  assert.equal(g[467].inputs.noise_seed,150020260820);
  assert.equal(g[468].inputs.sampler_name,'res_multistep');
  assert.deepEqual(g[473].inputs,{model:['463',0],scheduler:'simple',steps:20,denoise:1});
  assert.deepEqual(g[469].inputs,{noise:['467',0],guider:['466',0],sampler:['468',0],sigmas:['473',0],latent_image:['464',1]});
  assert.deepEqual(g[1021],{class_type:'UnloadAllModels',inputs:{value:['469',0]}});
  assert.deepEqual(g[472].inputs,{samples:['1021',0],vae:['470',0]});
});

test('Qwen reads only the original photo once and the MDMZ layout and background rules remain intact',()=>{
  const staged=source(),{graph:g}=mdmzQuote(staged,720);
  // SHA256s of the source 910 text and ordered [node ID, ...widgets_values.slice(1)] arrays.
  const e=source({frames:480});
  assert.equal(e.spec.h3Segments,4);
  assert.equal(Object.values(g).filter(n=>n.class_type==='TextGenerate').length,1);
  assert.deepEqual(g[85],e.graph[85]);
  assert.deepEqual(g[86],{...e.graph[86],inputs:{...e.graph[86].inputs,image:['496',0]}});
  assert.deepEqual(g[88].inputs.string,['86',0]);
  assert.deepEqual(g[87].inputs.string_b,['88',0]);
  assert.equal(g[87].class_type,e.graph[87].class_type);
  assert.deepEqual(g[910].inputs.string_a,['87',0]);
  assert.equal(g[910].class_type,'StringConcatenate');
  assert.equal(hash(g[87].inputs.string_a+g[910].inputs.string_b),'424f4a4fffe1fa3dfa510a2a82dade745b8194b6611c9bf433ceb78a30aadcb2');
  let previous=910;
  const rules=[1010,1011,1012,963,964,995].map(id=>{
    const {string,regex_pattern,replace,case_insensitive,multiline,dotall,count}=g[id].inputs;
    assert.equal(g[id].class_type,'RegexReplace');
    assert.deepEqual(string,[String(previous),0]);
    previous=id;
    return [id,regex_pattern,replace,case_insensitive,multiline,dotall,count];
  });
  assert.equal(hash(JSON.stringify(rules)),'22d1403315eb65207deb585163469891a56bea09d94f7daf896d003c7753005a');
  assert.throws(()=>mdmzQuote(staged,720,'subject_definitions:\nA\nretention_analysis:\nB'));
  assert.equal(g[464].inputs.prompt[0],'995');
});

test('MDMZ output follows the photo, not the source video, at both native sizes',()=>{
  for(const [w,h,a,b] of [[720,1280,1280,1920],[1000,1000,720,1080],[720,960,960,1440],
                           [1143,2048,1290,1936],[700,1500,1542,2314]]){
    for(const landscape of [true,false]){
      const staged=source({photoWidth:landscape?h:w,photoHeight:landscape?w:h});
      for(const [resolution,long] of [[720,a],[1080,b]]){
        const {spec,graph:g}=mdmzQuote(staged,resolution);
        const [width,height]=landscape?[long,resolution]:[resolution,long];
        assert.deepEqual([spec.width,spec.height],[width,height]);
        assert.equal(spec.native1080,resolution===1080);
        assert.equal(spec.mdmzResolution,resolution);
        const ref=g[464].inputs;
        assert.equal(ref.width,Math.ceil(width/32)*32);
        assert.equal(ref.height,Math.ceil(height/32)*32);
        assert.deepEqual(g[1104].inputs,{image:['472',0],width,height,x:(ref.width-width)/2,y:(ref.height-height)/2});
        assert.deepEqual(g.vast_part_0.inputs.images,['1104',0]);
        assert.equal(g[490].class_type,'VantaRifeEncode');
        assert.equal(g[490].inputs.model_name,'flownet.pkl');
        assert.equal(spec.fps,60);
        assert.deepEqual(mdmzDelivery(g,spec),g);
      }
    }
  }
});

test('MDMZ retains all 6–362 frames, pads only the final guide and feeds real frames to RIFE',()=>{
  for(let frames=6;frames<=362;frames++){
    const hasAudio=frames%2===0,staged=source({frames,hasAudio});
    for(const resolution of [720,1080]){
      const {graph:g,spec}=mdmzQuote(staged,resolution);
      const length=g[464].inputs.length;
      assert.equal(length%17,5);
      assert(length>=frames&&length<frames+17);
      assert.equal(g[970].inputs.frame_load_cap,frames);
      assert.equal(spec.h3Padding,length-frames);
      assert.equal(spec.h3ModelFrames,length);
      assert.equal(spec.duration,frames/24);
      assert.equal(spec.outputFrames,Math.floor(frames*5/2));
      assert.equal(g[910].inputs.string_b.includes('<Audio 1>'),hasAudio);
      assert.deepEqual(g[464].inputs['ref_audios.ref_audio_0'],hasAudio?['970',2]:undefined);
      assert.deepEqual(g[464].inputs['ref_videos.ref_video_0'],[length===frames?'456':'1103',0]);
      if(length!==frames){
        assert.deepEqual(g[1101].inputs,{image:['456',0],batch_index:frames-1,length:1});
        assert.deepEqual(g[1102].inputs,{image:['1101',0],amount:length-frames});
        assert.deepEqual(g[1103].inputs,{image1:['456',0],image2:['1102',0]});
      }else assert(!g[1101]&&!g[1102]&&!g[1103]);
      assert.deepEqual(g.vast_part_0.inputs,{images:['1104',0],next_start:0,start_frame:0,frame_count:frames});
      assert.deepEqual(g[490].inputs,{segments:['vast_part_0',0],frames,output_frames:spec.outputFrames,
        audio:hasAudio,crf:12,model_name:'flownet.pkl',batch_size:2});
      const copy=JSON.parse(JSON.stringify({g,spec}));
      const small=mdmzDelivery(copy.g,copy.spec,true);
      assert.deepEqual(copy.g,g);
      assert.equal(small[490].inputs.batch_size,1);
      small[490].inputs.batch_size=2;
      assert.deepEqual(small,g);
    }
  }
});

test('MDMZ rejects invalid input, stale graphs and cross-workflow settings before rental',()=>{
  const staged=source();
  for(const resolution of [null,undefined,768,720.1,'1080',true,[1080]])
    assert.throws(()=>mdmzQuote(staged,resolution),{status:400});
  for(const prompt of ['',null,{},['490',0],'x'.repeat(16001),'freeform','retention_analysis:\nsubject_definitions:'])
    assert.throws(()=>mdmzQuote(staged,1080,prompt),{status:400});
  assert.throws(()=>mdmzQuote(source({frames:363}),720),{status:400});
  const {graph,spec}=mdmzQuote(staged,1080);
  for(const bad of [{revision:staged.spec.revision},{eProfile:'e-single-1'},{originalE:true},{sceneGuide:'x'},
    {mdmzResolution:720},{nativeResolution:768},{outputFrames:175},{width:720},{frames:360},{fps:24},
    {mdmzPromptMode:'manual'},{motionBytes:1745546848},{photoEncoderBytes:0},
    {mdmzPrompt:'subject_definitions:\nA\nretention_analysis:\nB'}]){
    assert.throws(()=>mdmzDelivery(graph,{...spec,...bad}));
  }
  for(const [key,node] of Object.entries(graph)){
    const copy=structuredClone(graph);
    delete copy[key].inputs[Object.keys(node.inputs)[0]];
    assert.throws(()=>mdmzDelivery(copy,spec));
  }
  assert.throws(()=>mdmzDelivery(staged.graph,spec));
  assert.throws(()=>mdmzQuote({spec,graph},720));
});

test('MDMZ verifies every wire and rejects a changed slot before a lease',()=>{
  let checked=0;
  for(const frames of [22,360])for(const hasAudio of [true,false])for(const resolution of [720,1080]){
    const {graph,spec}=mdmzQuote(source({frames,hasAudio}),resolution);
    const seen=new Set(),visiting=new Set();
    function visit(id){
      assert(!visiting.has(id),'Cycle at '+id);
      if(seen.has(id))return;
      visiting.add(id);
      assert(Object.hasOwn(graph,id),'Missing '+id);
      for(const [port,link] of Object.entries(graph[id].inputs)){
        if(!Array.isArray(link))continue;
        const [from,slot]=link;
        assert.equal(link.length,2);
        assert(Number.isInteger(slot) && slot>=0);
        visit(from);
        const broken=structuredClone(graph);
        broken[id].inputs[port]=[from,slot+100];
        assert.throws(()=>mdmzDelivery(broken,spec),{status:400},from+' -> '+id+'.'+port);
        checked++;
      }
      visiting.delete(id);
      seen.add(id);
    }
    visit('490');
    assert.equal(seen.size,Object.keys(graph).length);
    assert.equal(seen.size,frames===22?37:40);
    assert.equal(Object.values(graph).filter(n=>n.class_type==='TextGenerate').length,1);
  }
  assert.equal(checked,380);
});

test('MDMZ Optimasi 469 has one exclusive sampler, preserving v1 on both delivery paths',async()=>{
  const {optimizedQuote,optimizedDelivery,optimizedProfile,optimizedRevision}=await import('../vast/mdmz-469.js');
  for(const frames of [6,22,123,124,125,175,176,243,244,359,360,361,362])
    for(const [photoWidth,photoHeight] of [[720,1280],[1280,720],[884,884],[1143,2048]])
      for(const hasAudio of [false,true]){
        const staged=source({frames,photoWidth,photoHeight,hasAudio});
        for(const res of [720,1080]){
          const base=mdmzQuote(staged,res),copy=structuredClone(base);
          const opt=optimizedQuote(staged,res);
          assert.deepEqual(opt.spec,{...base.spec,revision:optimizedRevision,eProfile:optimizedProfile});
          const expected=graph=>({...graph,469:{...graph[469],class_type:'VantaMdmz469'}});
          assert.deepEqual(opt.graph,expected(base.graph));
          for(const compact of [false,true])assert.deepEqual(
            optimizedDelivery(opt.graph,opt.spec,compact),expected(mdmzDelivery(base.graph,base.spec,compact)));
          assert.deepEqual(base,copy);
        }
      }
  for(const frames of [5,363])assert.throws(()=>optimizedQuote(source({frames}),1080));
  const base=mdmzQuote(source(),1080),opt=optimizedQuote(source(),1080);
  assert.throws(()=>mdmzDelivery(opt.graph,opt.spec));
  assert.throws(()=>optimizedDelivery(base.graph,opt.spec));
  assert.throws(()=>optimizedDelivery(opt.graph,base.spec));
  for(const [key,node] of Object.entries(opt.graph))for(const [name,value] of Object.entries(node.inputs)){
    const copy=structuredClone(opt.graph);
    copy[key].inputs[name]=Array.isArray(value)?[value[0],value[1]+1]:null;
    assert.throws(()=>optimizedDelivery(copy,opt.spec),key+'.'+name);
  }
});
