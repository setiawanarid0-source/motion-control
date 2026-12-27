// Opt-in, one full Ref2VA timeline. Never change a cached upload, a running
// lease, the original-E compiler or the separate FL2VA motion guide.
import {isDeepStrictEqual as equal} from 'node:util';
import {h3ModelFrames} from '../minimax-h3-motion.js';
import {texturePlan,textureQuote} from './original-e.js';
import {akatzTemplate,samModel} from './relay.js';
import {connected,invalid} from './texture-e.js';

export const sceneVersion='photo-scene-workflow-v1';
export const singleProfile='e-single-1';
// Version 1 is retained for receipts and pinned leases only.
export const priorSingleRevision='akatz-v1.5-texture-e-single.1+vast-rife60.1';

export function priorSingleQuote(staged){
  // textureQuote verifies the saved graph and returns a fresh copy. Use its
  // first branch so both photo paths, caption, seed, scheduler and LoRAs
  // follow E exactly. Only nodes reachable from the MP4 leave the server.
  const {graph:g,spec}=textureQuote(staged);
  const n=spec.frames, length=h3ModelFrames(n), padding=length-n;
  const video=g[1000], ref=g[1005].inputs, out=g.vast_part_0.inputs;
  if(video.class_type!=='VHS_LoadVideo'||video.inputs.force_rate!==24||
     video.inputs.skip_first_frames!==0||video.inputs.select_every_nth!==1||
     !equal(ref['ref_videos.ref_video_1'],['1003',0])||
     g[1008].inputs.frame_idx!==0||!equal(g[1008].inputs.image,['32',0])||
     !equal(g[1015].inputs.image,['1014',0])||g[g[1014].inputs.image[0]].class_type!=='VAEDecode'||
     out.frame_count!==n||out.start_frame!==0||g[41].inputs.steps!==8)throw invalid();

  // Read exactly the real timeline once, including inputs longer than
  // 362 frames where E would normally cap each VHS read to 124.
  video.class_type='VantaEGuide';
  Object.assign(video.inputs,{frame_load_cap:n,single_segment:true});
  ref.length=length;
  if(padding){
    Object.assign(g[1001].inputs,{image:['1000',0],batch_index:n-1});
    g[1002].inputs.amount=padding;
    g[1003].inputs.image1=['1000',0];
  }else ref['ref_videos.ref_video_1']=['1000',0];
  if(spec.hasAudio)g[1004].inputs.duration=n/24;

  // The store slices to frame_count before writing or handing off to RIFE.
  // Skip ImageFromBatch's full FP32 output copy and all continuation joins.
  g[1015].inputs.image=g[1014].inputs.image;
  out.images=['1015',0];
  connected(g,true);
  const kinds=Object.values(g).map(node=>node.class_type);
  if(['SamplerCustomAdvanced','MiniMaxH3ReferenceToVideo','MiniMaxH3AddGuide',
      'VantaEGuide','VAEDecode','VantaStoreSegment','VantaRifeEncode'].some(
       kind=>kinds.filter(k=>k===kind).length!==1)||
     kinds.includes('MiniMaxH3MotionContext')||kinds.includes('VHS_LoadVideo'))throw invalid();
  return {graph:g,spec:{...spec,revision:priorSingleRevision,eProfile:singleProfile,sceneGuide:sceneVersion,
    h3Segments:1,peakFrames:length,h3ModelFrames:length,h3Padding:padding}};
}

export function priorSingleDelivery(graph,spec,smallGpu=false){
  // Rebuild only from source dimensions, never trust cached graph mutations.
  const expected=priorSingleQuote(texturePlan(spec));
  if(spec.samBytes!=null||spec.motionGuide!=null||spec.anchorFrame!=null||
      Object.entries(expected.spec).some(([key,value])=>!equal(spec[key],value))||
      !equal(expected.graph,graph))throw invalid();
  if(smallGpu)expected.graph[490].inputs.batch_size=1;
  return expected.graph;
}

// #254 is kept only to replay the exact manifest of an existing lease.
export const relaySingleRevision='akatz-v1.5-relay-e-single.2+vast-rife60.1';

export function relaySingleQuote(staged){
  // Validate the upload, then start with the exact upstream API. Reuse E's
  // existing photo grid, first-frame pose and delivery. No caption or visual pass.
  const {graph:e,spec}=textureQuote(staged);
  const g=akatzTemplate(), n=spec.frames, length=h3ModelFrames(n);
  g.reference.inputs.image='photo.png';
  g.source.inputs.file='guide.mp4';
  g.prepare={class_type:'VantaPhotoRelaySource',inputs:{
    video:['source',0],photo:['reference',0],width:spec.width,height:spec.height,
    photo_width:spec.photoWidth,photo_height:spec.photoHeight,frames:n,audio:spec.hasAudio,
    trim_to_frames:true}};

  // SAM detects and tracks the unmodified driver. Its recovered, unexpanded
  // subject belongs on E's moving photo background. The stock expanded mask
  // still controls Akatz's latent edit. Both H3 video paths see the same scene.
  g.scene={class_type:'VantaAkatzScene',inputs:{images:['prepare',0],masks:['recover',0],
    photo:['reference',0],width:spec.width,height:spec.height,frames:n}};
  g.window.inputs.source=['scene',0];
  g.plan={class_type:'VantaAkatzSinglePlan',inputs:{source_frames:g.plan.inputs.source_frames,
    model_frames:length,seed:g.plan.inputs.seed}};
  // Keep the official window, history, noise, sampler, append and finish.
  // Anchor the one timeline at frame zero with E's existing pose input.
  g[33]=e[33];g[33].inputs.image=['reference',0];
  g[32]=e[32];
  Object.assign(g.guide.inputs,{image:['32',0],vae:['video_vae',0]});
  g[1015]=e[1015];g[1015].inputs.image=['finish',0];
  g.vast_part_0=e.vast_part_0;
  g.vast_part_0.inputs.images=['1015',0];
  g[490]=e[490];
  connected(g,true);
  delete spec.visualProfile;
  delete spec.photoEncoderBytes;
  return {graph:g,spec:{...spec,revision:relaySingleRevision,eProfile:singleProfile,sceneGuide:sceneVersion,
    motionBytes:samModel.bytes,h3Segments:1,peakFrames:length,h3ModelFrames:length,h3Padding:length-n}};
}

export function relaySingleDelivery(graph,spec,smallGpu=false){
  const expected=relaySingleQuote(texturePlan(spec));
  if(['samBytes','motionGuide','anchorFrame','visualProfile','photoEncoderBytes'].some(k=>spec[k]!=null)||
      Object.entries(expected.spec).some(([key,value])=>!equal(spec[key],value))||
      !equal(expected.graph,graph))throw invalid();
  if(smallGpu)expected.graph[490].inputs.batch_size=1;
  return expected.graph;
}

// The #256 compiler is shared. Receipts distinguish old leases from the new worker.
export const contextSingleRevision='akatz-v1.5-texture-e-single.3+vast-rife60.1';

// #246 owns the entire graph, including both photo paths and the one sampler.
// Only change how the guider's model reads the full-length reference video.
export function contextSingleQuote(staged){
  const {graph,spec}=priorSingleQuote(staged);
  if(spec.frames>124){
    const guider=graph[1010].inputs;
    if(!equal(guider.model,['8',0]) || graph.e_context)throw invalid();
    graph.e_context={class_type:'VantaEContext124',inputs:{model:guider.model,frames:spec.frames}};
    guider.model=['e_context',0];
    connected(graph,true);
  }
  return {graph,spec:{...spec,revision:contextSingleRevision}};
}

export function contextSingleDelivery(graph,spec,smallGpu=false){
  const expected=contextSingleQuote(texturePlan(spec));
  if(['samBytes','motionGuide','anchorFrame'].some(k=>spec[k]!=null)||
      Object.entries(expected.spec).some(([key,value])=>!equal(spec[key],value))||
      !equal(expected.graph,graph))throw invalid();
  if(smallGpu)expected.graph[490].inputs.batch_size=1;
  return expected.graph;
}

// Preserve #259 receipts for running jobs. Do not relabel open offers.
export const fullSingleRevision='akatz-v1.5-texture-e-single.4+vast-rife60.1';
export function fullSingleDelivery(graph,spec,smallGpu=false){
  if(spec.revision!==fullSingleRevision)throw invalid();
  return priorSingleDelivery(graph,{...spec,revision:priorSingleRevision},smallGpu);
}

export const singleRevision='akatz-v1.5-texture-e-single.5+vast-rife60.1';
export const singleRevisions=Object.freeze([singleRevision,fullSingleRevision,contextSingleRevision,relaySingleRevision,priorSingleRevision]);

export function singleQuote(staged){
  const {graph,spec}=contextSingleQuote(staged);
  return {graph,spec:{...spec,revision:singleRevision}};
}

export function singleDelivery(graph,spec,smallGpu=false){
  if(spec.revision!==singleRevision)throw invalid();
  return contextSingleDelivery(graph,{...spec,revision:contextSingleRevision},smallGpu);
}
