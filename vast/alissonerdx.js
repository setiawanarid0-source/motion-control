// Alissonerdx Character Swap v1.1 Native, first pass only. Official 8-step
// workflows/minimax_h3_character_swap_workflow_native_nodes_v1.1.json
// at 54518712 (blob 341be82dc8b738245b58a4a597fba701886c3fd0).
// Set/Get and previews are folded into direct edges. Nodes 59, 60, 753
// and 194 are bypassed upstream. No context windows or second sampler.
import {isDeepStrictEqual as equal} from 'node:util';
import {h3ModelFrames} from '../minimax-h3-motion.js';
import {models, photoEncoderBytes} from './workflow.js';
import {textureDelivery, revision as sourceRevision} from './original-e.js';
import {layoutFor, connected} from './texture-e.js';
import {photoLayout} from './photo-grid.js';
import {readFileSync} from 'node:fs';

import {nativeProfile,nativeRevision} from './native-memory.js';
export {nativeProfile,nativeRevision};
const release='54518712e6e2f23a97c048e6f3d7e3a84aa93fb1';
const turbo='minimax_h3_dmd_ref2va_8step_turbo_pruned.safetensors';
const swap='minimax_h3_character_swap_v1.1_ref2va_fro.safetensors';
const caption=JSON.parse(readFileSync(new URL('./character-swap-v11.json',import.meta.url)));
const matte={path:'background_removal/BiRefNet-general.safetensors',bytes:884878856,
  url:'https://huggingface.co/1038lab/BiRefNet/resolve/4d000788a9698c7f8d67c8c6ce2b40c768f5b909/BiRefNet-general.safetensors',
  sha256:'77277264c0e8c74149d3ff2fade4fd8176965b7108f3c5fc3b8c9c811edb4519'};
const rife=JSON.parse(readFileSync(new URL('../workflows/rife60-api.json',import.meta.url)))['2'].inputs;
const adapters=[
  {path:'loras/'+turbo,bytes:2285989092,
    url:'https://huggingface.co/drbaph/MiniMax-H3-Turbo-Lora-ComfyUI/resolve/bb2bc497cbaca89dadd0bcf1856eed4f8275be20/experimental/'+turbo,
    sha256:'693f41129785f31a820d32100b698cdcc42182c27c291f37f47d1ca5f38f5c20'},
  {path:'loras/'+swap,bytes:80673112,
    url:'https://huggingface.co/Alissonerdx/Minimax-H3-ComfyUI/resolve/'+release+'/loras/'+swap,
    sha256:'ab21167bed71db99ac09527ad1f26f5f3517687ebf2e1f1bd5e91cc0bdf9b9c3'}
];
const shared=models.filter(m=>!m.path.startsWith('loras/'));
export const nativeModels=[...shared,...adapters,matte];
const invalid=()=>Object.assign(Error('Versi Alissonerdx berubah. Cari GPU lagi sebelum Generate.'),{status:409});
const node=(class_type,inputs)=>({class_type,inputs});
const link=id=>[String(id),0];
const modelFile=prefix=>{
  const selected=shared.filter(m=>m.path.startsWith(prefix));
  if(selected.length!==1)throw invalid();
  return selected[0].path.split('/').at(-1);
};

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
    motionBytes:photoEncoderBytes+matte.bytes+adapters.reduce((n,a)=>n+a.bytes,0)-models.filter(m=>m.path.startsWith('loras/')).reduce((n,a)=>n+a.bytes,0),
    h3Segments:1,peakFrames:length,h3ModelFrames:length,h3Padding:padding};
  const g={
    1:node('CLIPLoader',{clip_name:modelFile('text_encoders/qwen3vl_'),type:'minimax',device:'default'}),
    2:node('UNETLoader',{unet_name:modelFile('diffusion_models/minimax_h3_ref2va_'),weight_dtype:'default'}),
    3:node('VAELoader',{vae_name:modelFile('vae/minimax_h3_video_')}),
    29:node('VAELoader',{vae_name:modelFile('vae/minimax_h3_audio_')}),
    9:node('MiniMaxH3SigmaShift',{model:link(2),shift_video:12,shift_audio:3}),
    58:node('ModelAttentionBackend',{model:link(9),attention:'comfy kitchen attention'}),
    64:node('LoraLoaderModelOnly',{model:link(58),lora_name:turbo,strength_model:1}),
    586:node('LoraLoaderModelOnly',{model:link(64),lora_name:swap,strength_model:1}),
    349:node('LoadImage',{image:'photo.png'}),
    // Reproduce 868 with the pinned ComfyUI core and the same General
    // checkpoint. White mask pixels take the subject, black the neutral grey.
    bgModel:node('LoadBackgroundRemovalModel',{bg_removal_name:matte.path.split('/').at(-1)}),
    mask:node('RemoveBackground',{bg_removal_model:link('bgModel'),image:link(349),resolution:1024}),
    grey:node('EmptyImage',{width:spec.photoWidth,height:spec.photoHeight,batch_size:1,color:0x808080}),
    868:node('ImageCompositeMasked',{destination:link('grey'),source:link(349),mask:link('mask'),x:0,y:0,resize_source:false}),
    866:node('ResizeImageMaskNode',{input:link(868),resize_type:'scale total pixels',
      'resize_type.megapixels':0.5,scale_method:'lanczos'}),
    320:node('VHS_LoadVideo',{video:'guide.mp4',force_rate:24,custom_width:0,custom_height:0,
      frame_load_cap:n,skip_first_frames:0,select_every_nth:1,format:'None'}),
    85:node('CLIPLoader',{clip_name:modelFile('text_encoders/qwen3.5_'),type:'minimax',device:'default'}),
    // The author supplies a single photo-only caption including body_swap:.
    826:node('TextGenerate',{clip:link(85),image:link(866),...caption}),
    400:node('MiniMaxH3ReferenceToVideo',{clip:link(1),vae:link(3),audio_vae:link(29),
      'ref_images.ref_image_0':link(866),ref_image_size:'match',width,height,length,prompt:link(826)}),
    289:node('EmptyMiniMaxH3LatentAV',{width,height,length}),
    81:node('MiniMaxH3AddGuide',{positive:link(400),latent:link(289),vae:link(3),
      image:link(padding?924:320),frame_idx:0,...(hasAudio?{audio_vae:link(29),audio:link(863)}:{})}),
    11:node('CFGGuider',{model:link(586),positive:link(81),negative:link(81),cfg:1}),
    13:node('RandomNoise',{noise_seed:42}),
    15:node('KSamplerSelect',{sampler_name:'euler'}),
    181:node('BasicScheduler',{model:link(586),scheduler:'simple',steps:8,denoise:1}),
    14:node('SamplerCustomAdvanced',{noise:link(13),guider:link(11),sampler:link(15),sigmas:link(181),latent_image:link(289)}),
    22:node('LTXVSeparateAVLatent',{av_latent:link(14)}),
    45:node('VAEDecode',{samples:link(22),vae:link(3)}),
    crop:node('ImageCrop',{image:link(45),width:spec.width,height:spec.height,x:spec.padLeft,y:spec.padTop}),
    vast_part_0:node('VantaStoreSegment',{images:link('crop'),start_frame:0,frame_count:n,next_start:0}),
    490:node('VantaRifeEncode',{segments:link('vast_part_0'),frames:n,output_frames:spec.outputFrames,
      audio:hasAudio,crf:12,model_name:rife.model_name,batch_size:rife.batch_size})
  };
  if(hasAudio)g[863]=node('VHS_LoadAudioUpload',{audio:'guide.mp4',start_time:0,duration:n/24});
  // Complete the final 17k+5 group from the actual guide length, then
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
