// Opt-in, one full Ref2VA timeline. Never change a cached upload, a running
// lease, the original-E compiler or the separate FL2VA motion guide.
import {isDeepStrictEqual as equal} from 'node:util';
import {h3ModelFrames} from '../minimax-h3-motion.js';
import {texturePlan,textureQuote} from './original-e.js';
import {connected,invalid} from './texture-e.js';

export const sceneVersion='photo-scene-workflow-v1';
export const fabricVersion='photo-fabric-v1';
export const singleProfile='e-single-1';
export const singleRevision='akatz-v1.5-texture-e-single.1+vast-rife60.1';

export function singleQuote(staged){
  // textureQuote verifies the saved graph and returns a fresh copy. Use its
  // first branch so both photo paths, seed, scheduler and LoRAs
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

  // The only appearance description comes from the full uploaded photo.
  // Keep the same two photo links and the original performance instructions.
  const caption=g[86].inputs, prompt=g[87].inputs;
  if(!equal(caption.image,['30',0]) || caption.video || !equal(prompt.string_b,['86',0]) ||
      !equal(ref.prompt,['87',0]))throw invalid();
  caption.prompt='Include each visible upper and lower garment, layer, cut, length, seam, pattern, accessory and any visible footwear in the photo description. '+caption.prompt;
  prompt.string_a='Keep the complete outfit from the photo throughout. Preserve each garment, its cut, layers, fabric, color, pattern and accessories through movement and after occlusion. Use the softened clothing in the video only for motion. '+prompt.string_a;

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
  // The export reads the same private photo as node 30. A versioned
  // input also passes through the existing dual-GPU RIFE handoff.
  g[490].inputs.fabric_lock=fabricVersion;
  connected(g,true);
  const kinds=Object.values(g).map(node=>node.class_type);
  if(['SamplerCustomAdvanced','MiniMaxH3ReferenceToVideo','MiniMaxH3AddGuide',
      'VantaEGuide','VAEDecode','VantaStoreSegment','VantaRifeEncode'].some(
       kind=>kinds.filter(k=>k===kind).length!==1)||
     kinds.includes('MiniMaxH3MotionContext')||kinds.includes('VHS_LoadVideo'))throw invalid();
  return {graph:g,spec:{...spec,revision:singleRevision,eProfile:singleProfile,sceneGuide:sceneVersion,fabricLock:fabricVersion,
    h3Segments:1,peakFrames:length,h3ModelFrames:length,h3Padding:padding}};
}

export function singleDelivery(graph,spec,smallGpu=false){
  // Rebuild only from source dimensions, never trust cached graph mutations.
  const expected=singleQuote(texturePlan(spec));
  if(spec.samBytes!=null||spec.motionGuide!=null||spec.anchorFrame!=null||
      Object.entries(expected.spec).some(([key,value])=>!equal(spec[key],value))||
      !equal(expected.graph,graph))throw invalid();
  if(smallGpu)expected.graph[490].inputs.batch_size=1;
  return expected.graph;
}
