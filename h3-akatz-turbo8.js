// The owner's version-12 editor graph is the source of truth. Specialize its
// duration controls on the server; never execute absent GPU branches. The edited
// first frame is also an initial image guide, not a repeated continuation pose.
import fs from 'node:fs';
import {createHash} from 'node:crypto';
import {h3PhotoPlan,h3ModelFrames} from './minimax-h3-motion.js';
import {performancePrompt} from './h3-akatz-turbo8-performance.js';
import {extendTurbo8Graph,serializeTurbo8Editor} from './h3-akatz-turbo8-adaptive.js';
import {assertAkatzBaseline,AKATZ_RETIRED_REVISIONS} from './h3-akatz-options.js';
const withAkatzVariant=(graph,source)=>{assertAkatzBaseline(source);return graph;};

export const TURBO8_REF2V_EDITOR_FILENAME='VANTA_AKATZ_TURBO8_REF2V_F_RUNNINGHUB.json';
export const TURBO8_REF2V_REVISION='akatz-native-1080-turbo8-reference-motion-v1';
// The public resource is selectable by its native ComfyUI filename on RunningHub.
export const TURBO8_REF2V_MODEL=Object.freeze({
  resourceId:'2095709152613097474',
  filename:'minimax_h3_ref2v_turbo_8step_v1.0_768p_comfyui_bf16_r.safetensors',
  md5:'60706c318607eb9958da1cde2063903b'
});
export const TURBO8_CALIBRATED_EDITOR_FILENAME='VANTA_AKATZ_TURBO8_TEKSTUR_E_RUNNINGHUB.json';
const previousCalibrations=['akatz-native-1080-turbo8-motion-calibration-v1','akatz-native-1080-turbo8-motion-calibration-v2'];
export const TURBO8_CALIBRATED_REVISION='akatz-native-1080-turbo8-baseline-motion-v3';
export const TURBO8_DETAIL_EDITOR_FILENAME='VANTA_AKATZ_TURBO8_TEKSTUR_GERAK_RUNNINGHUB.json';
export const TURBO8_DETAIL_REVISION='akatz-native-1080-turbo8-moving-detail-v1';
const usesAlignedPhoto=source=>['turbo8-texture','turbo8-detail','turbo8-calibrated','turbo8-ref2v'].includes(source.akatzRecipe);
const usesDetailViews=recipe=>recipe==='turbo8-detail';
const textureRevision=recipe=>({
  'turbo8-ref2v':TURBO8_REF2V_REVISION,
  'turbo8-calibrated':TURBO8_CALIBRATED_REVISION,
  'turbo8-detail':TURBO8_DETAIL_REVISION,
  'turbo8-texture':TURBO8_TEXTURE_REVISION
}[recipe]);
export const TURBO8_TEXTURE_EDITOR_FILENAME='VANTA_AKATZ_TURBO8_TEKSTUR_RUNNINGHUB.json';
export const TURBO8_TEXTURE_REVISION='akatz-native-1080-turbo8-aligned-photo-v1';
export const TURBO8_FACE_EDITOR_FILENAME='VANTA_AKATZ_TURBO8_FACE_GUIDE_RUNNINGHUB.json';
export const TURBO8_FACE_REVISION='akatz-native-1080-turbo8-primary-face-v1';
export const TURBO8_LEGACY_REVISION='akatz-native-1080-turbo8-template-r2';
export const TURBO8_ADAPTIVE_REVISION='akatz-native-1080-turbo8-adaptive-v1';
export const TURBO8_REVISION='akatz-native-1080-turbo8-firstframe-v2';
export const TURBO8_TEMPLATE_SHA256='b3824c07c0f33c2a0df2318fd213a3debbedce480d76ab1ae4f62f9d582062c2';
export const TURBO8_EDITOR_FILENAME='VANTA_AKATZ_TURBO8_TIGA_FRAME_ZIP_R2_RUNNINGHUB.json';
export const TURBO8_ASSET=Object.freeze({
  name:'minimax_h3_fl2v_turbo_8step_v1_0_768p',
  url:'https://huggingface.co/lightx2v/Minimax-h3-Turbo/resolve/a29e57d195f80ead07c89f89e55ecf2911e893c5/minimax_h3_fl2v_turbo_8step_v1.0_768p_comfyui_bf16.safetensors',
  sha256:'08cfe946033af7d27719b964b6e0a0e50c32138daabbd6ce4137e23df6bf9980',
  size:1956193000,
  // Published content-addressed upload recorded by the source workflow's
  // RunningHub deduplication receipt; tied to the same pinned SHA-256.
  publishedUpload:Object.freeze({name:'api-lora-usa/6f3e07a52a1ab2ce9a525c31f3157a84.safetensors',
    sha256:'08cfe946033af7d27719b964b6e0a0e50c32138daabbd6ce4137e23df6bf9980'})
});
const bytes=fs.readFileSync(new URL('./workflows/h3-akatz-turbo8-template.json',import.meta.url));
if(createHash('sha256').update(bytes).digest('hex')!==TURBO8_TEMPLATE_SHA256)
  throw Error('Berkas sumber Akatz Turbo8 tidak sesuai versi yang diperiksa.');
const template=JSON.parse(bytes);
const link=value=>Array.isArray(value)&&value.length===2&&typeof value[0]==='string'&&Number.isSafeInteger(value[1]);
const clone=structuredClone;
const lora=name=>typeof name==='string'&&/^api-lora-[a-z0-9-]+\/[a-f0-9]{32}\.safetensors$/.test(name);
const file=name=>typeof name==='string'&&name.length>0&&name.length<=500&&!/[\u0000-\u001f\\]/.test(name)&&
  !name.startsWith('/')&&!name.includes('://')&&!name.split('/').includes('..');
const guidePadding=(right,bottom)=>({left:Math.floor(right/2),top:Math.floor(bottom/2),
  right:Math.ceil(right/2),bottom:Math.ceil(bottom/2),feathering:0});
// Place the photo inside the very rectangle that the native output later crops.
function photoFrame(contentWidth,contentHeight,canvasWidth,canvasHeight){
  return {content:[contentWidth,contentHeight],canvas:[canvasWidth,canvasHeight],
    padding:guidePadding(canvasWidth-contentWidth,canvasHeight-contentHeight)};
}
function textureReference(source){
  const {outputWidth:w,outputHeight:h,canvasWidth:cw,canvasHeight:ch}=source;
  const anchor=photoFrame(w,h,cw,ch);
  if(source.akatzRecipe==='turbo8-calibrated'){
    // Use the successful Turbo8 recipe's native photo grid in every window.
    // Center its padding to match the separately aligned first-frame guide.
    const {referenceWidth:width,referenceHeight:height}=source;
    const semantic=photoFrame(width,height,width+source.referencePadRight,height+source.referencePadBottom);
    return {anchor,semantic,semanticNode:'31',nativePhoto:true};
  }
  // Keep a larger photo at close to source resolution for semantic conditioning.
  // H3 accepts a 2048px short edge. Both grids represent the same normalized crop.
  const scale=Math.max(1,Math.min(2048/Math.min(cw,ch),source.referenceWidth/w,source.referenceHeight/h));
  const rw=32*Math.round(cw*scale/32),rh=32*Math.round(ch*scale/32);
  const semantic=rw===cw&&rh===ch?anchor:photoFrame(Math.round(w*rw/cw),Math.round(h*rh/ch),rw,rh);
  return {anchor,semantic,semanticNode:semantic===anchor?'32':'31'};
}
function photoScale(size){
  return {class_type:'ImageScale',inputs:{image:['30',0],upscale_method:'lanczos',width:size[0],height:size[1],crop:'disabled'}};
}
// Overlapping views cover the complete source photograph. Enlarging them only in
// the reference encoder gives fine features more VAE cells and visual tokens.
function detailViews(source){
  const w=source.referenceWidth,h=source.referenceHeight,landscape=w>=h;
  const long=Math.max(w,h),span=Math.ceil(long*.60);
  const width=landscape?span:w,height=landscape?h:span;
  const zoom=Math.min(2,1344/Math.max(width,height));
  const size=[width,height].map(v=>Math.max(32,32*Math.round(v*zoom/32)));
  return [0,long-span].map((offset,i)=>({cropId:String(35+2*i),scaleId:String(36+2*i),
    width,height,x:landscape?offset:0,y:landscape?0:offset,size}));
}
function bindDetailViews(graph,source){
  const views=detailViews(source);
  for(const v of views){
    graph[v.cropId]={class_type:'ImageCrop',inputs:{image:['30',0],width:v.width,height:v.height,x:v.x,y:v.y}};
    graph[v.scaleId]={class_type:'ImageScale',inputs:{image:[v.cropId,0],upscale_method:'lanczos',width:v.size[0],height:v.size[1],crop:'disabled'}};
  }
  for(const n of Object.values(graph))if(n.class_type==='MiniMaxH3ReferenceToVideo'){
    n.inputs['ref_images.ref_image_2']=[views[0].scaleId,0];
    n.inputs['ref_images.ref_image_3']=[views[1].scaleId,0];
  }
  graph['87'].inputs.string_a='Use <Picture 1> for subject, room, and framing. <Picture 2> and <Picture 3> are overlapping detail views of that same photograph. Throughout the moving shot, retain the actual skin pattern, individual hair highlights, cloth texture and background surfaces from these views. Their cropped framing does not describe a separate shot. '+
    graph['87'].inputs.string_a;
}
const photoScaleEditorSchema={
  inputs:[{name:'image',type:'IMAGE'},...['upscale_method','width','height','crop'].map((name,i)=>({
    name,type:['COMBO','INT','INT','COMBO'][i],widget:{name}}))],
  outputs:[{name:'IMAGE',type:'IMAGE'}],widgetOrder:['upscale_method','width','height','crop'],
  defaults:{upscale_method:'nearest-exact',width:512,height:512,crop:'disabled'}
};
function firstFrameGuidePlan(source){
  if(usesAlignedPhoto(source)){
    const {anchor}=textureReference(source);
    return {node:'1008',imageNode:'32',frameIndex:0,scope:'first_segment_only',source:'uploaded_edited_first_frame',
      padding:anchor.padding,paddedReference:anchor.canvas,encoderCanvas:anchor.canvas,
      internalConditioningResize:false,continuationImageReset:false};
  }
  const padded=[source.referenceWidth+source.referencePadRight,source.referenceHeight+source.referencePadBottom];
  return {node:'1008',imageNode:'32',frameIndex:0,scope:'first_segment_only',source:'uploaded_edited_first_frame',
    padding:guidePadding(source.referencePadRight,source.referencePadBottom),paddedReference:padded,
    encoderCanvas:[source.canvasWidth,source.canvasHeight],
    internalConditioningResize:padded[0]!==source.canvasWidth||padded[1]!==source.canvasHeight,
    continuationImageReset:false};
}

export function turbo8TemporalPlan(source){
  const n=source?.totalFrames;
  if(!Number.isSafeInteger(n)||n<6||source.fps!==24||typeof source.hasAudio!=='boolean')
    throw Error('Metadata durasi Akatz Turbo8 tidak valid (minimal 0,25 detik pada 24 FPS).');
  for(const key of ['canvasWidth','canvasHeight','outputWidth','outputHeight'])
    if(!Number.isSafeInteger(source[key])||source[key]<64||source[key]>8192)
      throw Error('Canvas Akatz Turbo8 belum tervalidasi.');
  if(Math.min(source.outputWidth,source.outputHeight)!==1080||source.canvasWidth%32||source.canvasHeight%32||
    source.outputWidth>source.canvasWidth||source.outputHeight>source.canvasHeight)
    throw Error('Ukuran native Akatz Turbo8 tidak valid.');
  for(const key of ['padLeft','padTop','referencePadRight','referencePadBottom'])
    if(!Number.isSafeInteger(source[key])||source[key]<0||source[key]>31)
      throw Error('Padding Akatz Turbo8 belum tervalidasi.');
  const window=124;
  const values={300:window,301:2*window-5,350:n/24};
  const segments=[];
  const count=n<=window?1:1+Math.ceil((n-window)/(window-5));
  const used=new Set([...template.nodes.map(n=>n.id),760060,900001,900002,900003]);let nextBase=10000;
  for(let i=0;i<Math.max(3,count);i++){
    const base=320+i*10,start=i?i*(window-5):0;
    const inputFrames=Math.max(1,Math.min(window,n-start));
    const frames=i?Math.max(1,inputFrames-5):inputFrames;
    if(i<3)Object.assign(values,{[base]:start,[base+1]:inputFrames,[base+2]:frames,
      [base+3]:inputFrames-1,[base+4]:Math.max(1,window-inputFrames),
      [base+5]:inputFrames/24,[base+6]:start/24,[base+7]:(start+5)/24,[base+8]:frames/24});
    if(i===0||n>i*window-(i-1)*5){
      let nodeBase=1000+i*40;
      if(i>=3){
        while(Array.from({length:40},(_,j)=>nextBase+j).some(id=>used.has(id)))nextBase+=40;
        nodeBase=nextBase;for(let j=0;j<40;j++)used.add(nodeBase+j);nextBase+=40;
      }
      const noise=template.nodes.find(x=>x.id===1009+Math.min(i,2)*40);
      const seed=(noise.widgets_values_named.noise_seed+Math.max(0,i-2))%2**32;
      const modelFrames=source.akatzRecipe==='turbo8-calibrated'?Math.max(56,h3ModelFrames(inputFrames)):window;
      segments.push({start:i?start+5:0,loadStart:start,frames,inputFrames,modelFrames,
        contextFrames:i?5:0,base:nodeBase,seed,seedNode:String(nodeBase+16),noiseNode:String(nodeBase+9)});
    }
  }
  if(segments.reduce((sum,s)=>sum+s.frames,0)!==n)throw Error('Durasi keluaran Akatz Turbo8 tidak cocok dengan sumber.');
  return {window,values,segments};
}

function editorApi(){
  const links=new Map(template.links.map(x=>[x[0],x]));
  const graph={};
  for(const node of template.nodes){
    if(node.type==='Note')continue;
    const inputs=clone(node.widgets_values_named||{});
    for(const name of ['videopreview','upload','choose audio to upload','control_after_generate'])delete inputs[name];
    for(const input of node.inputs||[]){
      if(input.link==null)continue;
      const edge=links.get(input.link);
      if(!edge)throw Error('Sambungan template Akatz tidak lengkap.');
      inputs[input.name]=[String(edge[1]),edge[2]];
    }
    graph[node.id]={class_type:node.type,inputs};
  }
  return graph;
}

// Reuse the exact photo-only caption and character instructions from the
// checksum-verified baseline. Each caller receives independent node objects.
export function turbo8PhotoIdentityNodes(){
  const graph=editorApi();
  return {85:graph[85],86:graph[86],87:graph[87]};
}

export function turbo8GraphForInputs(options){
  const {source}=options;
  const temporal=turbo8TemporalPlan(source);
  const graph=buildTurbo8Graph(options,temporal);
  if(source.akatzRecipe==='turbo8-calibrated'){
    // Apply after cloning the continuation graph so every window uses its own
    // real frames, relative timings and native temporal grid.
    for(const segment of temporal.segments){
      const b=segment.base,ref=graph[b+5].inputs;
      ref.length=segment.modelFrames;
      ref.prompt=performancePrompt(segment,source.expressionCues);
      const padding=h3ModelFrames(segment.inputFrames)-segment.inputFrames;
      if(padding)graph[b+2].inputs.amount=padding;
      else{
        ref['ref_videos.ref_video_1']=graph[b+3].inputs.image1;
        for(const id of [b+1,b+2,b+3])delete graph[id];
      }
    }
    // The photo remains encoded by the native multimodal node. A static
    // generated caption cannot timestamp an expression in the moving guide.
    for(const id of ['85','86','87'])delete graph[id];
  }
  return graph;
}

function buildTurbo8Graph({imageName,videoName,source,characterLoraFile,turboLoraFile,localModels=false},temporal){
  assertAkatzBaseline(source);
  const usesPublicTurbo=source.akatzRecipe==='turbo8-ref2v';
  const validLora=localModels?name=>typeof name==='string'&&/^[a-zA-Z0-9._-]+\.safetensors$/.test(name):lora;
  if(!file(imageName)||!file(videoName)||!validLora(characterLoraFile)||(!usesPublicTurbo&&!validLora(turboLoraFile)))
    throw Error('Referensi atau receipt model Akatz Turbo8 belum valid.');
  if(source.totalFrames>362){
    const prototypeSource={...source,totalFrames:362,akatzExpression:false,akatzFaceControl:false,akatzSubjectMask:false};
    const prototype=buildTurbo8Graph({imageName,videoName,source:prototypeSource,characterLoraFile,turboLoraFile,localModels},turbo8TemporalPlan(prototypeSource));
    return withAkatzVariant(extendTurbo8Graph(prototype,source,temporal),source,temporal.segments);
  }
  const graph=editorApi();
  graph['30'].inputs.image=imageName;
  graph['31'].inputs.right=source.referencePadRight;graph['31'].inputs.bottom=source.referencePadBottom;
  if(graph['32'])throw Error('ID panduan frame awal Akatz sudah digunakan.');
  // Keep the semantic reference pad unchanged. Center only this guide copy so
  // the existing centered output crop does not offset a matching first frame.
  graph['32']={class_type:'ImagePadForOutpaint',inputs:{image:['30',0],
    ...guidePadding(source.referencePadRight,source.referencePadBottom)}};
  Object.assign(graph['1008'].inputs,{image:['32',0],vae:['3',0],frame_idx:0});
  const texture=usesAlignedPhoto(source)?textureReference(source):null;
  if(texture){
    graph['33']=photoScale(texture.anchor.content);
    graph['32'].inputs={image:['33',0],...texture.anchor.padding};
    if(texture.semanticNode==='31'){
      if(!texture.nativePhoto)graph['34']=photoScale(texture.semantic.content);
      graph['31'].inputs={image:[texture.nativePhoto?'30':'34',0],...texture.semantic.padding};
    }
  }
  // API-uploaded weights require RH's loader. strength_clip=0 preserves the
  // template's model-only Turbo LoRA; the CLIP conditioning stays unchanged.
  if(usesPublicTurbo)graph['6'].inputs.lora_name=TURBO8_REF2V_MODEL.filename;
  else graph['6']={class_type:'RHLoraLoader',inputs:{model:['1',0],clip:['2',0],lora_name:'',
    file_name:turboLoraFile,strength_model:1,strength_clip:0}};
  graph['7'].inputs.file_name=characterLoraFile;
  if(localModels){
    for(const id of ['6','7']){
      const node=graph[id];
      node.class_type='LoraLoader';
      node.inputs.lora_name=node.inputs.file_name;
      delete node.inputs.file_name;
    }
  }
  graph['1000'].inputs.video=videoName;
  for(const node of Object.values(graph)){
    if(node.class_type==='MiniMaxH3ReferenceToVideo'){
      node.inputs.width=source.canvasWidth;node.inputs.height=source.canvasHeight;
      if(texture)node.inputs['ref_images.ref_image_1']=[texture.semanticNode,0];
      if(!source.hasAudio)for(const key of Object.keys(node.inputs))
        if(/^(ref_video_audios|ref_audios)\./.test(key))delete node.inputs[key];
    }
    if(node.class_type==='ImageCrop')Object.assign(node.inputs,{width:source.outputWidth,height:source.outputHeight,
      x:source.padLeft,y:source.padTop});
    if(node.class_type==='VHS_VideoCombine'&&!source.hasAudio)delete node.inputs.audio;
    if(node.class_type==='MiniMaxH3AddGuide'&&!source.hasAudio){
      delete node.inputs.audio;delete node.inputs.audio_vae;
    }
  }
  if(usesDetailViews(source.akatzRecipe))bindDetailViews(graph,source);
  const resolve=(value,seen=new Set())=>{
    if(!link(value))return value;
    const [id,port]=value,node=graph[id];
    if(!node)throw Error('Sumber sambungan Akatz Turbo8 tidak ditemukan.');
    if(seen.has(id))throw Error('Kontrol durasi Akatz Turbo8 membentuk siklus.');
    const next=new Set(seen).add(id);
    if(Object.hasOwn(temporal.values,id))return port===0?Math.trunc(temporal.values[id]):temporal.values[id];
    if(id==='310')return source.totalFrames>temporal.window;
    if(id==='311')return source.totalFrames>2*temporal.window-5;
    if(node.class_type==='WidgetToString'){
      if(node.inputs.widget_name!=='video'||node.inputs.id!==1000)throw Error('Pengikat nama video tidak dikenal.');
      return videoName;
    }
    if(node.class_type==='LazySwitchKJ'){
      const choose=resolve(node.inputs.switch,next);
      if(typeof choose!=='boolean')throw Error('Cabang durasi Akatz belum dapat dipilih.');
      return resolve(node.inputs[choose?'on_true':'on_false'],next);
    }
    if(!source.hasAudio&&node.class_type==='MiniMaxH3AddGuide'&&!node.inputs.image)
      return resolve(node.inputs.positive,next);
    return value;
  };
  for(const node of Object.values(graph))for(const [key,value] of Object.entries(node.inputs))node.inputs[key]=resolve(value);
  for(const segment of temporal.segments){
    graph[segment.seedNode]={class_type:'MathExpression|pysssss',inputs:{expression:String(segment.seed)}};
    graph[segment.noiseNode].inputs.noise_seed=[segment.seedNode,0];
  }
  const keep=new Set();
  function visit(id){
    if(keep.has(id))return;
    const node=graph[id];if(!node)throw Error('Graf Akatz Turbo8 tidak lengkap.');
    keep.add(id);for(const value of Object.values(node.inputs))if(link(value))visit(value[0]);
  }
  // Both ZIPs are outputs: one original MP4 and one batch of three PNGs.
  for(const id of ['490','493','496','5108'])visit(id);
  const result=Object.fromEntries(Object.entries(graph).filter(([id])=>keep.has(id)));
  for(const node of Object.values(result)){
    if(['WidgetToString','LazySwitchKJ','easy compare'].includes(node.class_type))
      throw Error('Kontrol editor belum diselesaikan untuk API.');
    if(!source.hasAudio&&node.class_type==='VHS_LoadAudioUpload')throw Error('Sambungan audio kosong masih aktif.');
  }
  return withAkatzVariant(result,source,temporal.segments);
}

export function turbo8SeedNodeInfo(source){
  return turbo8TemporalPlan(source).segments.map(s=>({nodeId:s.seedNode,fieldName:'expression',fieldValue:String(s.seed)}));
}
export function turbo8ExecutionPlan(source){
  const p=turbo8TemporalPlan(source);
  const graph=turbo8GraphForInputs({imageName:'inspection.png',videoName:'inspection.mp4',source,
    characterLoraFile:'api-lora-inspection/00000000000000000000000000000000.safetensors',
    turboLoraFile:'api-lora-inspection/11111111111111111111111111111111.safetensors'});
  return {revision:textureRevision(source.akatzRecipe)??(source.performanceGuide?TURBO8_FACE_REVISION:TURBO8_REVISION),
    ...(usesDetailViews(source.akatzRecipe)?{detailPhotoViews:detailViews(source)}:{}),
    ...(usesAlignedPhoto(source)?{textureReference:textureReference(source)}:{}),
    ...(source.performanceGuide?{primaryFaceGuide:source.performanceGuide}:{}),
    inferenceProfile:source.inferenceProfile,frames:source.totalFrames,fps:24,
    templateSha256:TURBO8_TEMPLATE_SHA256,sampling:{steps:8,sampler:'er_sde',scheduler:'normal',videoShift:graph['8'].inputs.shift_video,audioShift:graph['8'].inputs.shift_audio,
      character:'Akatz V1.5',...(source.akatzRecipe==='turbo8-ref2v'?
        {turbo:'Ref2V Turbo 8-step v1.0 768p',turboMd5:TURBO8_REF2V_MODEL.md5,publicModelId:TURBO8_REF2V_MODEL.resourceId}:
        {turbo:'FL2V Turbo 8-step v1.0 768p',turboSha256:TURBO8_ASSET.sha256})},
    canvas:[source.canvasWidth,source.canvasHeight],output:[source.outputWidth,source.outputHeight],
    nativeWindowFrames:p.window,samplerCount:p.segments.length,segments:p.segments,seed:p.segments[0].seed,
    durationStrategy:'automatic_bounded_windows',applicationMaxSeconds:null,
    seedTransport:'template_fixed_int_expression_with_api_override',
    continuation:'sampler_av_latent_tail',continuationFrames:5,continuationVaeRoundTrips:0,
    firstFrameGuide:firstFrameGuidePlan(source),
    outputEncoding:{format:'video/h264-mp4',crf:12},frameDiagnostics:{zipNode:'5108',positions:['first','middle','last']},
    nodeClasses:Object.fromEntries(Object.entries(graph).map(([id,n])=>[id,n.class_type])),
    workBudget:{totalSteps:p.segments.length*8,targetSeconds:source.totalFrames<=362?1500:null,
      ...(source.akatzRecipe==='turbo8-calibrated'?{modelFrames:p.segments.reduce((sum,s)=>sum+s.modelFrames,0),
        referencePaddingFrames:p.segments.reduce((sum,s)=>sum+h3ModelFrames(s.inputFrames)-s.inputFrames,0)}:{}),
      providerHardLimitSeconds:2400,measuredRuntimeSeconds:null},
    postDecodeResize:false,postRefinement:false,gpuExecutionQualified:false,visualAcceptance:'pending_owner_test'};
}
export function turbo8NodeClass(id,plan){
  return [TURBO8_CALIBRATED_REVISION,...previousCalibrations,TURBO8_DETAIL_REVISION,TURBO8_TEXTURE_REVISION,TURBO8_FACE_REVISION,TURBO8_REVISION,TURBO8_ADAPTIVE_REVISION,TURBO8_LEGACY_REVISION,...AKATZ_RETIRED_REVISIONS].includes(plan?.revision)?plan.nodeClasses?.[String(id)]||null:null;
}

export function turbo8EditorForFrames({characterLoraFile,turboLoraFile,frames,width=1080,height=1920,akatzRecipe,akatzExpression=false,akatzFaceControl=false,akatzSubjectMask=false}){
  const source={...h3PhotoPlan(width,height),fps:24,totalFrames:frames,hasAudio:true,akatzRecipe,...(akatzExpression===true?{akatzExpression:true}:{}),
    ...(akatzFaceControl===true?{akatzFaceControl:true}:{}),...(akatzSubjectMask===true?{akatzSubjectMask:true}:{})};
  const models={characterLoraFile,turboLoraFile};
  const api=turbo8GraphForInputs({...models,source,imageName:'UPLOAD_PHOTO.png',videoName:'UPLOAD_VIDEO.mp4'});
  const blueprint=turbo8EditorWorkflow({...models,akatzRecipe}),filename=blueprint.nodes.find(n=>n.type==='WidgetToString');
  api['200']={class_type:'WidgetToString',inputs:{...clone(filename.widgets_values_named),any_input:['1000',0]}};
  for(const [id,node] of Object.entries(api)){
    if(node.class_type==='VHS_LoadAudioUpload')node.inputs.audio=['200',0];
    if(node.class_type==='VHS_LoadVideo'&&id!=='1000')node.inputs.video=['200',0];
  }
  const schemas=usesAlignedPhoto(source)?{ImageScale:photoScaleEditorSchema}:{};
  if(usesDetailViews(akatzRecipe)){
    const native=JSON.parse(fs.readFileSync(new URL('./workflows/runninghub-web-node-schemas.json',import.meta.url))).nodes;
    schemas.MiniMaxH3ReferenceToVideo=native.MiniMaxH3ReferenceToVideo;
  }
  const editor=serializeTurbo8Editor(api,blueprint,source,schemas);
  if(usesAlignedPhoto(source)){
    editor.extra.vanta_export.source_revision=textureRevision(akatzRecipe);
    if(akatzRecipe==='turbo8-ref2v')editor.extra.vanta_export.public_turbo_model={...TURBO8_REF2V_MODEL};
    if(akatzRecipe==='turbo8-calibrated'){
      editor.extra.vanta_export.sampling_shift={video:api['8'].inputs.shift_video,audio:api['8'].inputs.shift_audio};
      editor.extra.vanta_export.model_frames_per_segment=turbo8TemporalPlan(source).segments.map(s=>s.modelFrames);
    }
    if(usesDetailViews(akatzRecipe)){
      editor.extra.vanta_export.detail_views=detailViews(source);
      for(const [id,label,y] of [[35,'Detail foto 1',3000],[36,'Referensi tampilan 2',3300],[37,'Detail foto 2',3700],[38,'Referensi tampilan 3',4000]]){
        const node=editor.nodes.find(n=>n.id===id);node.title=label;node.pos=[-740,y];
      }
    }
    editor.extra.vanta_export.texture_reference=textureReference(source);
    for(const [id,title,y] of [[33,'Ukuran foto dalam bingkai keluaran',2200],[34,'Ukuran referensi foto resolusi tinggi',2600]]){
      const node=editor.nodes.find(n=>n.id===id);
      if(node){node.title=title;node.pos=[-740,y];}
    }
  }
  editor.extra.vanta_export.first_frame_guide=firstFrameGuidePlan(source);
  if(akatzRecipe==='turbo8-face'){
    editor.extra.vanta_export.source_revision=TURBO8_FACE_REVISION;
    editor.extra.vanta_export.video_input='24 FPS motion guide prepared with scripts/akatz-face-performance.py';
    editor.nodes.find(n=>n.id===1000).title='Video panduan wajah 24 FPS yang telah disiapkan Vanta';
  }
  return editor;
}

export function turbo8EditorWorkflow({characterLoraFile,turboLoraFile,akatzRecipe}){
  const usesPublicTurbo=akatzRecipe==='turbo8-ref2v';
  if(!lora(characterLoraFile)||(!usesPublicTurbo&&!lora(turboLoraFile)))throw Error('Receipt kedua model Akatz belum tersedia.');
  const editor=clone(template),nodes=new Map(editor.nodes.map(n=>[n.id,n]));
  nodes.get(7).widgets_values_named.file_name=characterLoraFile;
  const characterSchema=JSON.parse(fs.readFileSync(new URL('./workflows/runninghub-akatz-node-schemas.json',import.meta.url))).RHLoraLoader;
  const n=nodes.get(6);
  if(usesPublicTurbo){
    n.widgets_values_named.lora_name=TURBO8_REF2V_MODEL.filename;
    n.widgets_values[0]=TURBO8_REF2V_MODEL.filename;
    n.title='Ref2V Turbo · 8 langkah';
  }else{
    const oldOutputs=n.outputs,oldModelLink=n.inputs.find(i=>i.name==='model').link;
    n.type='RHLoraLoader';n.title='TURBO8 - RECEIPT RUNNINGHUB';
    n.properties={'Node name for S&R':'RHLoraLoader'};
    n.inputs=clone(characterSchema.inputs).map(input=>({...input,link:null}));
    n.outputs=clone(characterSchema.outputs).map((output,i)=>({...output,links:i===0?oldOutputs[0].links:[]}));
    n.inputs.find(i=>i.name==='model').link=oldModelLink;
    const clipSlot=n.inputs.findIndex(i=>i.name==='clip'),id=editor.last_link_id+1;
    if(clipSlot<0)throw Error('Schema loader model Akatz tidak lengkap.');
    n.inputs[clipSlot].link=id;nodes.get(2).outputs[0].links.push(id);
    editor.links.push([id,2,0,6,clipSlot,'CLIP']);editor.last_link_id=id;
    n.widgets_values_named={...clone(characterSchema.defaults),file_name:turboLoraFile,strength_model:1,strength_clip:0};
    n.widgets_values=characterSchema.widgetOrder.map(key=>n.widgets_values_named[key]);
  }
  // RH expects the widget array as well as the named values on every import.
  const c=nodes.get(7);c.widgets_values=characterSchema.widgetOrder.map(key=>c.widgets_values_named[key]??characterSchema.defaults[key]);
  // The downloadable blueprint and duration-compiled graph share the same
  // first-only guide. Add optional ports from the inspected worker schema.
  if(nodes.has(32))throw Error('ID panduan frame awal Akatz sudah digunakan.');
  const pad=clone(nodes.get(31));pad.id=32;pad.title='FRAME AWAL - PADDING SIMETRIS';pad.order=editor.nodes.length;
  pad.pos=[pad.pos[0],pad.pos[1]+400];
  pad.inputs=pad.inputs.map(p=>({...p,link:null}));pad.outputs=pad.outputs.map(p=>({...p,links:[]}));
  Object.assign(pad.widgets_values_named,guidePadding(pad.widgets_values_named.right,pad.widgets_values_named.bottom));
  pad.widgets_values=['left','top','right','bottom','feathering'].map(k=>pad.widgets_values_named[k]);
  editor.nodes.push(pad);nodes.set(32,pad);
  const guide=nodes.get(1008),schema=JSON.parse(fs.readFileSync(new URL('./workflows/runninghub-akatz-node-schemas.json',import.meta.url))).MiniMaxH3AddGuide;
  for(const name of ['image','vae'])if(!guide.inputs.some(p=>p.name===name))
    guide.inputs.push({...clone(schema.inputs.find(p=>p.name===name)),link:null});
  for(const [from,port,to,name] of [[30,0,32,'image'],[32,0,1008,'image'],[3,0,1008,'vae']]){
    const target=nodes.get(to),slot=target.inputs.findIndex(p=>p.name===name),edge=++editor.last_link_id;
    if(slot<0||target.inputs[slot].link!=null)throw Error('Port panduan frame awal Akatz tidak tersedia.');
    target.inputs[slot].link=edge;nodes.get(from).outputs[port].links.push(edge);
    editor.links.push([edge,from,port,to,slot,target.inputs[slot].type]);
  }
  editor.extra.vanta_export={...editor.extra.vanta_export,source_revision:TURBO8_REVISION,
    source_template_sha256:TURBO8_TEMPLATE_SHA256,visual_acceptance:'pending_owner_test'};
  return editor;
}
