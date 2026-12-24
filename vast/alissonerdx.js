// Native Guide Latents first pass. Ported from Alissonerdx/Minimax-H3-ComfyUI
// workflows/minimax_h3_motion_transfer_workflow_native_nodes_v1.0.json at the
// revision below. IDs follow the active editor branches, not the E graph.
// "akatz-" and originalE select Vanta's existing owner-only market and lazy
// VHS/colour readers. Neither supplies a model or conditioning to this graph.
import {isDeepStrictEqual as equal} from 'node:util';
import {h3ModelFrames} from '../minimax-h3-motion.js';
import {models, photoEncoderBytes} from './workflow.js';
import {textureDelivery, revision as sourceRevision} from './original-e.js';
import {layoutFor, connected} from './texture-e.js';
import {photoLayout} from './photo-grid.js';
import {readFileSync} from 'node:fs';

import {nativeProfile,nativeRevision} from './native-memory.js';
export {nativeProfile,nativeRevision};
const release='5da7d6851a8f333e045f11ef6664cac3a544a82d';
const turbo='minimax_h3_dmd_ref2va_8step_turbo_pruned.safetensors';
const transfer='minimax_h3_motion_transfer_v1.0_ref2va.safetensors';
const rife=JSON.parse(readFileSync(new URL('../workflows/rife60-api.json',import.meta.url)))['2'].inputs;
const adapters=[
  {path:'loras/'+turbo,bytes:2285989092,
    url:'https://huggingface.co/drbaph/MiniMax-H3-Turbo-Lora-ComfyUI/resolve/bb2bc497cbaca89dadd0bcf1856eed4f8275be20/experimental/'+turbo,
    sha256:'693f41129785f31a820d32100b698cdcc42182c27c291f37f47d1ca5f38f5c20'},
  {path:'loras/'+transfer,bytes:184840504,
    url:'https://huggingface.co/Alissonerdx/Minimax-H3-ComfyUI/resolve/'+release+'/loras/'+transfer,
    sha256:'7512973749c3658e0fa2b398b5810dfc8666a32aba6262cf689d407e297076da'}
];
// Use only the common Ref2VA base, two encoders and two VAEs. v1.0 already
// includes the training adapter. The second pass in the editor is switched off.
const shared=models.filter(m=>!m.path.startsWith('loras/'));
export const nativeModels=[...shared,...adapters];
const invalid=()=>Object.assign(Error('Versi Alissonerdx berubah. Cari GPU lagi sebelum Generate.'),{status:409});
const node=(class_type,inputs)=>({class_type,inputs});
const link=id=>[String(id),0];
const modelFile=prefix=>{
  const selected=shared.filter(m=>m.path.startsWith(prefix));
  if(selected.length!==1)throw invalid();
  return selected[0].path.split('/').at(-1);
};

// The two text encodes are inside ComfyUI. Only the first sees sampled video
// frames. The second sees one reference picture and the ordered action notes.
// Assign the setting explicitly: the stock prompt can keep the driver backdrop.
const describeMotion='Describe the action in these chronological video frames for motion transfer. Follow the main subject from the first pose through the last. Record posture, weight shifts, torso, hands, gaze, expressions, interactions, occlusions, camera framing and movement in order. Omit the setting, lighting and personal appearance of the performer. Return only the action and camera description in English.';
const describePicture=`Write an English MiniMax H3 motion transfer caption. The one supplied photo is <Picture 1>. Use it for the subject, all visible clothing and accessories, the setting and light, including plain backgrounds. The following notes describe the performance and camera of the guide:
{action}
Write only the following six sections in order. Begin directly with subject_definitions:
subject_definitions: Identify <Subject 1> in <Picture 1> by visible features, face, hair, skin, build, and all garments from head to toe, including material, texture, pattern, trim, cut, colours and fit. Describe only visible details.
summary: Have <Subject 1> perform the guide action in the scene of <Picture 1>.
retention_analysis: Retain the appearance, proportions, entire outfit, accessories, background and illumination of <Picture 1> through motion, turns and occlusions.
detailed_description: [Shot 1] Describe the original timing and order of the guide poses, gestures, facial expressions and camera motion, starting at the first pose. Preserve the framing and perspective through movement.
overall_soundscape: Keep source audio if present.
non_diegetic_music: No additions.`;
function caption(image,prompt,max_length){
  return node('TextGenerate',{clip:link(85),image:link(image),prompt,max_length,sampling_mode:'on',
    'sampling_mode.temperature':0.7,'sampling_mode.top_k':64,'sampling_mode.top_p':0.95,
    'sampling_mode.min_p':0.05,'sampling_mode.repetition_penalty':1.05,'sampling_mode.seed':0,
    'sampling_mode.presence_penalty':0,thinking:false,use_default_template:true,mtp:'auto'});
}
function promptImage(id,w,h,size){
  const snap=d=>Math.max(16,16*Math.round(d*size/Math.max(w,h)/16));
  return node('ImageScale',{image:link(id),width:snap(w),height:snap(h),upscale_method:'lanczos',crop:'disabled'});
}

function compile(inputs,nativeResolution=1080){
  if(nativeResolution!==768 && nativeResolution!==1080)throw invalid();
  const {spec:base}=layoutFor(inputs,sourceRevision);
  // Never scale an already rounded 1080p canvas or the cached upload. Match
  // the original aspect policy, including the fallback for ratios above 2:1.
  if(nativeResolution===768){
    const {photoWidth:w,photoHeight:h}=base;
    const short=Math.min(w,h),long=Math.max(w,h);
    const edge=2*Math.round((long<=2*short?long/short:16/9)*nativeResolution/2);
    const target=w>h?photoLayout(edge,nativeResolution):photoLayout(nativeResolution,edge);
    Object.assign(base,target,{native1080:false,nativeResolution});
  }
  const {frames:n,nativeWidth:width,nativeHeight:height,hasAudio}=base;
  const length=h3ModelFrames(n),padding=length-n;
  // Fit the entire driving frame in the same spatial grid as AddGuide.
  // No centre crop, distortion or second full-resolution resize by the VAE.
  const ratio=Math.min(base.width/base.sourceWidth,base.height/base.sourceHeight);
  const fit=d=>Math.max(2,2*Math.round(d*ratio/2));
  const spec={...base,revision:nativeRevision,eProfile:nativeProfile,classMarket:true,
    driverWidth:width,driverHeight:height,driverContentWidth:fit(base.sourceWidth),driverContentHeight:fit(base.sourceHeight),
    motionBytes:photoEncoderBytes+adapters.reduce((n,a)=>n+a.bytes,0)-models.filter(m=>m.path.startsWith('loras/')).reduce((n,a)=>n+a.bytes,0),
    h3Segments:1,peakFrames:length,h3ModelFrames:length,h3Padding:padding};
  const g={
    1:node('CLIPLoader',{clip_name:modelFile('text_encoders/qwen3vl_'),type:'minimax',device:'default'}),
    2:node('UNETLoader',{unet_name:modelFile('diffusion_models/minimax_h3_ref2va_'),weight_dtype:'default'}),
    3:node('VAELoader',{vae_name:modelFile('vae/minimax_h3_video_')}),
    29:node('VAELoader',{vae_name:modelFile('vae/minimax_h3_audio_')}),
    9:node('MiniMaxH3SigmaShift',{model:link(2),shift_video:12,shift_audio:3}),
    58:node('ModelAttentionBackend',{model:link(9),attention:'comfy kitchen attention'}),
    64:node('LoraLoaderModelOnly',{model:link(58),lora_name:turbo,strength_model:1}),
    586:node('LoraLoaderModelOnly',{model:link(64),lora_name:transfer,strength_model:1}),
    native_memory:node('VantaNativeH3Memory',{model:link(586)}),
    349:node('LoadImage',{image:'photo.png'}),
    866:node('ResizeImageMaskNode',{input:link(349),resize_type:'scale total pixels',
      'resize_type.megapixels':1,scale_method:'lanczos'}),
    320:node('VHS_LoadVideo',{video:'guide.mp4',force_rate:24,custom_width:0,custom_height:0,
      frame_load_cap:n,skip_first_frames:0,select_every_nth:1,format:'None'}),
    85:node('CLIPLoader',{clip_name:modelFile('text_encoders/qwen3.5_'),type:'minimax',device:'default'}),
    888:promptImage(349,spec.photoWidth,spec.photoHeight,768),
    896:node('VHS_SelectEveryNthImage',{images:link(320),select_every_nth:24,skip_first_images:0}),
    898:promptImage(896,width,height,512),
    902:caption(898,describeMotion,600),
    909:node('StringReplace',{string:describePicture,find:'{action}',replace:link(902)}),
    826:caption(888,link(909),2048),
    916:node('StringConcatenate',{string_a:'motion_transfer:\n',string_b:link(826),delimiter:''}),
    400:node('MiniMaxH3ReferenceToVideo',{clip:link(1),vae:link(3),audio_vae:link(29),
      'ref_images.ref_image_0':link(866),ref_image_size:'max',width,height,length,prompt:link(916)}),
    289:node('EmptyMiniMaxH3LatentAV',{width,height,length}),
    81:node('MiniMaxH3AddGuide',{positive:link(400),latent:link(289),vae:link(3),
      image:link(padding?924:320),frame_idx:0,...(hasAudio?{audio_vae:link(29),audio:link(863)}:{})}),
    11:node('CFGGuider',{model:link('native_memory'),positive:link(81),negative:link(81),cfg:1}),
    13:node('RandomNoise',{noise_seed:42}),
    15:node('KSamplerSelect',{sampler_name:'euler'}),
    181:node('BasicScheduler',{model:link('native_memory'),scheduler:'simple',steps:8,denoise:1}),
    14:node('SamplerCustomAdvanced',{noise:link(13),guider:link(11),sampler:link(15),sigmas:link(181),latent_image:link(289)}),
    22:node('LTXVSeparateAVLatent',{av_latent:link(14)}),
    45:node('VAEDecode',{samples:link(22),vae:link(3)}),
    crop:node('ImageCrop',{image:link(45),width:spec.width,height:spec.height,x:spec.padLeft,y:spec.padTop}),
    vast_part_0:node('VantaStoreSegment',{images:link('crop'),start_frame:0,frame_count:n,next_start:0}),
    490:node('VantaRifeEncode',{segments:link('vast_part_0'),frames:n,output_frames:spec.outputFrames,
      audio:hasAudio,crf:12,model_name:rife.model_name,batch_size:rife.batch_size})
  };
  if(hasAudio)g[863]=node('VHS_LoadAudioUpload',{audio:'guide.mp4',start_time:0,duration:n/24});
  // The editor rounds down. Complete the final 17k+5 group instead, then
  // discard the extra images in the store, before the 60 fps interpolation.
  if(padding){
    g.last=node('ImageFromBatch',{image:link(320),batch_index:n-1,length:1});
    g.tail=node('RepeatImageBatch',{image:link('last'),amount:padding});
    g[924]=node('ImageBatch',{image1:link(320),image2:link('tail')});
  }
  connected(g);
  return {spec,graph:g};
}

export function nativeQuote(staged,nativeResolution){
  if(staged.spec.eProfile!==undefined)throw invalid();
  textureDelivery(staged.graph,staged.spec);
  const {graph,spec}=compile(staged.spec,nativeResolution);
  for(const key of ['inputBytes','photoName','videoName'])if(staged.spec[key]!==undefined)spec[key]=staged.spec[key];
  return {graph,spec};
}
export function nativeDelivery(graph,spec,smallGpu=false){
  const expected=compile(spec,spec.nativeResolution);
  if(['samBytes','sceneGuide','motionGuide','anchorFrame','visualProfile'].some(k=>spec[k]!=null) ||
    Object.entries(expected.spec).some(([k,v])=>!equal(spec[k],v)) || !equal(graph,expected.graph))throw invalid();
  if(smallGpu)expected.graph[490].inputs.batch_size=1;
  return expected.graph;
}
