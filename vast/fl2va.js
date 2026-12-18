// Opt-in adaptation of akatz-labs/h3-character-swap-tool at e4a764e05342,
// workflows/pika/Pika Guided Character Swap.api.json and docker/resource-catalog.json.
// Keep the existing two-file upload, photo canvas, private delivery and 60 fps export.
import {isDeepStrictEqual as equal} from 'node:util';
import {h3ModelFrames} from '../minimax-h3-motion.js';
import {texturePlan,textureQuote} from './original-e.js';
import {connected} from './texture-e.js';

export const fl2vaMotion='landmarks-workflow-v1';
export const fl2vaProfile='e-fl2va-1';
export const fl2vaRevision='akatz-v1.5-pika-fl2va.1+vast-rife60.1';
export const fl2vaModels=[
  {
    path:'diffusion_models/minimax_h3_fl2va_int8_convrot.safetensors',
    bytes:34038892334,
    sha256:'7ad4c73e6e378b822ffd1629f27f632d3787d95f5e468e3af958f98c58df96a5',
    url:'https://huggingface.co/Comfy-Org/MiniMax-H3/resolve/54472221d27c695fca9621b0c3ed52f06c4af707/diffusion_models/minimax_h3_fl2va_int8_convrot.safetensors'
  },
  {
    path:'loras/pika_h3_flex_fl2va_v1_bf16.safetensors',
    bytes:1956172304,
    sha256:'cc5453aeecd6189468409003fe4cf1b57e52ff3a830a0a154b87decbe07358b7',
    url:'https://huggingface.co/Comfy-Org/MiniMax-H3/resolve/54472221d27c695fca9621b0c3ed52f06c4af707/loras/pika_h3_flex_fl2va_v1_bf16.safetensors'
  },
  {
    path:'loras/h3_character_swap_v1.5.safetensors',
    bytes:155110792,
    sha256:'8f2c3c3eba161df8d0c6099598b4730f641f5ce01e04cd16d2427cff8a35218f',
    url:'https://huggingface.co/akatz-ai/MiniMax-H3-Character-Swap-LoRA/resolve/0f409f0c2a18f123f3985041ec52982c813f5a9c/h3_character_swap_v1.5.safetensors'
  },
  {
    path:'text_encoders/qwen3vl_32b_minimax_h3_nvfp4_awq.safetensors',
    bytes:15687142551,
    sha256:'35a88d51044231fe332301d7a62aa81e3f2cba62febeb446e2c1e3e0ef76f2c6',
    url:'https://huggingface.co/Comfy-Org/MiniMax-H3/resolve/e5eb578a89295337b8ff433a035929ce0279e0b6/text_encoders/qwen3vl_32b_minimax_h3_nvfp4_awq.safetensors'
  },
  {
    path:'vae/minimax_h3_video_vae_fp16.safetensors',
    bytes:5207808496,
    sha256:'7c1f131492e7eddacaac9069a61b81bdd39de5cc96561e677c5eab1cdce5e522',
    url:'https://huggingface.co/Comfy-Org/MiniMax-H3/resolve/e5eb578a89295337b8ff433a035929ce0279e0b6/vae/minimax_h3_video_vae_fp16.safetensors'
  },
  {
    path:'vae/minimax_h3_audio_vae_fp32.safetensors',
    bytes:605254808,
    sha256:'8e505d95dd1561d47abd43d4238fd40d9bb1ae9e147ed0a4cba778d76ae4db48',
    url:'https://huggingface.co/Comfy-Org/MiniMax-H3/resolve/e5eb578a89295337b8ff433a035929ce0279e0b6/vae/minimax_h3_audio_vae_fp32.safetensors'
  }
];
const file=i=>fl2vaModels[i].path.split('/').at(-1);
const bytes=fl2vaModels.reduce((s,m)=>s+m.bytes,0);
const instructions='Replace the motion mannequin in <Video 1> with the person in <Picture 1>. Animate the photograph with the same body, hand and head movements, gaze, facial expressions, timing and camera motion as the performance. Preserve the face, hair, skin, body proportions, clothing, accessories, lighting and background of <Picture 1> in every frame.';

// Use the smallest common 17k+5 window that keeps the final pass balanced.
// Above a single 175-frame HD pass, the native guide accepts 5 (not 18)
// decoded frames. Trim this overlap exactly once, before spooling to RIFE.
export function fl2vaWindows(frames){
  if(!Number.isSafeInteger(frames)||frames<6||frames>3592)throw Error('Durasi video FL2VA tidak valid.');
  const segments=Math.ceil((frames-5)/170);
  const stride=17*Math.ceil((frames-5)/(segments*17));
  const list=[];
  for(let offset=0;offset+5<frames;offset+=stride){
    const context=offset?5:0;
    const count=Math.min(stride+5,frames-offset);
    list.push({offset,count,context,length:h3ModelFrames(count)});
  }
  return list;
}

export function fl2vaQuote(staged,anchor=0){
  // Validate the immutable upload with its original compiler. Only the
  // framing and output settings survive. Never mutate an E graph in place.
  const {spec:source,graph:base}=textureQuote(staged);
  const {originalE,visualProfile,...spec}=source;
  if(!Number.isSafeInteger(anchor)||anchor<0||anchor>=spec.frames)
    throw Error('Pilih waktu pose di dalam durasi video.');
  const windows=fl2vaWindows(spec.frames);
  const last=windows.at(-1);
  // Limit only the geometry guide. The identity photo, canvas and export
  // retain the full resolution. Keep both preprocessing and decoding in sync.
  const scale=Math.min(1,768/Math.max(spec.sourceWidth,spec.sourceHeight));
  const even=n=>Math.max(2,2*Math.round(n*scale/2));
  const w=even(spec.sourceWidth),h=even(spec.sourceHeight);
  Object.assign(spec,{motionGuide:fl2vaMotion,driverContentWidth:w,driverContentHeight:h,
    driverWidth:32*Math.ceil(w/32),driverHeight:32*Math.ceil(h/32),
    revision:fl2vaRevision,eProfile:fl2vaProfile,anchorFrame:anchor,guideFrames:[anchor],
    h3Segments:windows.length,h3ModelFrames:windows.reduce((s,w)=>s+w.length,0),
    peakFrames:windows[0].length,h3Padding:last.length-last.count,photoEncoderBytes:0,
    // Keep the existing disk allowance for the base weights. Account for
    // the FL2VA delta relative to the shared 44.65 GB estimate separately.
    modelBytes:bytes,motionBytes:bytes-44650000000});
  const graph={};
  const node=(key,class_type,inputs)=>{
    graph[key]={class_type,inputs};
    return [String(key),0];
  };
  const unet=node(1,'UNETLoader',{unet_name:file(0),weight_dtype:'default'});
  const flex=node(2,'LoraLoaderModelOnly',{model:unet,lora_name:file(1),strength_model:1});
  const swap=node(3,'LoraLoaderModelOnly',{model:flex,lora_name:file(2),strength_model:1});
  const encoder=node(4,'CLIPLoader',{clip_name:file(3),type:'minimax',device:'default'});
  const vae=node(5,'VAELoader',{vae_name:file(4)});
  const sampler=node(9,'KSamplerSelect',{sampler_name:'lcm'});
  const sigmas=node(10,'ManualSigmas',{sigmas:'1.0, 0.972973, 0.923077, 0.8, 0.571429, 0.333333, 0.0'});
  // LoadVideo passes the local file to node 24. Only its verified landmarks reach the windows.
  const video=node(11,'LoadVideo',{file:'guide.mp4'});
  const photo=node(12,'LoadImage',{image:'photo.png'});
  const audio_vae=node(13,'VAELoader',{vae_name:file(5)});
  const clip=node(22,'H3RelayTextMemory',{clip:encoder});
  const sourceVideo=node(24,'VantaFL2VADriver',{video,width:spec.driverContentWidth,height:spec.driverContentHeight,
    frames:spec.frames,audio:spec.hasAudio});
  const guide=node(26,'ImageScale',{image:photo,upscale_method:'bicubic',width:spec.nativeWidth,
    height:spec.nativeHeight,crop:'center'});
  let previous,history;
  for(const [i,{offset,count,context,length}] of windows.entries()){
    const b=1000+40*i;
    const dims={width:spec.nativeWidth,height:spec.nativeHeight,length};
    const frames=node(b,'VantaFL2VAWindow',{source:sourceVideo,start:offset,count,length,
      ...(previous?{after:[previous[0],1]}:{})});
    let conditioning=node(b+5,'MiniMaxH3ReferenceToVideo',{clip,vae,audio_vae,...dims,prompt:instructions,
      ref_image_size:'match','ref_images.ref_image_0':photo,'ref_videos.ref_video_0':frames,
      'ref_video_audios.ref_video_audio_0':[frames[0],1]});
    const latent=node(b+6,'EmptyMiniMaxH3LatentAV',dims);
    if(history)conditioning=node(b+7,'MiniMaxH3AddGuide',{positive:conditioning,latent,vae,image:history,frame_idx:0});
    // Character reference on every pass, timed pose only once, never in padding.
    if(anchor>=offset+context && anchor<offset+count)
      conditioning=node(b+8,'MiniMaxH3AddGuide',{positive:conditioning,latent,vae,image:guide,frame_idx:anchor-offset});
    const noise=node(b+9,'RandomNoise',{noise_seed:904239+i});
    const model=node(b+23,'H3RelaySamplingMemory',{model:swap,latent,conditioning,activation_memory_gib:17});
    const guider=node(b+10,'BasicGuider',{model,conditioning});
    const av_latent=node(b+11,'SamplerCustomAdvanced',{noise,guider,sampler,sigmas,latent_image:latent});
    const samples=node(b+12,'LTXVSeparateAVLatent',{av_latent});
    const image=node(b+13,'VAEDecode',{samples,vae});
    if(i+1<windows.length)history=node(b+14,'ImageFromBatch',{image,batch_index:count-5,length:5});
    const trimmed=node(b+15,'ImageFromBatch',{image,batch_index:context,length:count-context});
    const images=node(b+16,'ImageCrop',{image:trimmed,width:spec.width,height:spec.height,x:spec.padLeft,y:spec.padTop});
    previous=node('fl2va_part_'+i,'VantaStoreSegment',{images,next_start:offset+count-5,
      start_frame:0,frame_count:count-context,...(previous?{previous}:{})});
  }
  node(490,'VantaRifeEncode',{...base[490].inputs,segments:previous});
  connected(graph);
  return {spec,graph};
}

export function fl2vaDelivery(graph,spec,smallGpu=false){
  const expected=fl2vaQuote(texturePlan(spec),spec.anchorFrame);
  if(spec.originalE!==undefined||spec.visualProfile!==undefined||spec.samBytes!=null||
      Object.entries(expected.spec).some(([k,v])=>!equal(v,spec[k]))||!equal(expected.graph,graph))
    throw Error('Konfigurasi E FL2VA berubah. Cari GPU lagi.');
  if(smallGpu)expected.graph[490].inputs.batch_size=1;
  return expected.graph;
}
