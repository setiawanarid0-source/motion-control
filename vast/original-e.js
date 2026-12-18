// Active Vast recipe. Keep the separate Direct E compiler for RunningHub and old leases.
import {isDeepStrictEqual as equal} from 'node:util';
import {readFileSync} from 'node:fs';
import {originalEGraph,models} from './workflow.js';
import {h3ModelFrames} from '../minimax-h3-motion.js';
import {prepareMedia as prepare,restoreStagedMedia as restore,samModel} from './relay.js';
import {connected,fitStill,layoutFor,invalid} from './texture-e.js';

const rife=JSON.parse(readFileSync(new URL('../workflows/rife60-api.json',import.meta.url)))['2'].inputs;
export const revision='akatz-v1.5-texture-e-original.1+vast-rife60.1';

// Use the original generator directly. Do not compact, substitute time
// windows or inject timed photo conditioning between H3 and the output.
export function texturePlan(inputs){
  return compile(inputs);
}

// Bind the original E worker pass to each new quote, never to an upload.
// A saved job without this flag still has its original manifest.
export const visualProfile='e-visual-1';

// Only the person track and luminance changes are sent to H3 as video.
// The photo continues to drive both the image encoder and the captioner.
// Run SAM on real frames only. The pre-existing padding then repeats
// the final protected frame, never a frame from the original RGB loader.
export const photoMotionProfile='e-photo-motion-1';
export const shapeMotionProfile='e-shape-motion-1';
function protectAppearance(graph,segments,spec,guideClass){
  const text=graph[87].inputs;
  if(!equal(text.string_b,['86',0]) || !equal(graph[86].inputs.image,['30',0]))throw invalid();
  text.string_a='Use the grayscale motion guide only for movement. Take all colors, lighting, clothing and scenery from <Picture 1>. '+text.string_a;
  graph.e_sam={class_type:'CheckpointLoaderSimple',inputs:{ckpt_name:samModel.path.slice('checkpoints/'.length)}};
  graph.e_person={class_type:'CLIPTextEncode',inputs:{clip:['e_sam',1],text:'person'}};
  let previous;
  for(const {base:b,contextFrames,inputFrames} of segments){
    const ref=graph[b+5].inputs, batch=graph[b+3].inputs, last=graph[b+1].inputs;
    const raw=batch.image1;
    if(!equal(ref['ref_videos.ref_video_1'],[String(b+3),0]) ||
       !equal(last.image,raw) || last.batch_index!==inputFrames-1 ||
       !equal(ref.prompt,['87',0]) || contextFrames!==(previous?5:0))throw invalid();
    const track='e_track_'+b, mask='e_mask_'+b, guide='e_guide_'+b;
    graph[track]={class_type:'SAM3_VideoTrack',inputs:{images:raw,model:['e_sam',0],
      conditioning:['e_person',0],detection_threshold:0.5,max_objects:1,detect_interval:2}};
    graph[mask]={class_type:'SAM3_TrackToMask',inputs:{track_data:[track,0],object_indices:''}};
    graph[guide]={class_type:guideClass,inputs:{images:raw,mask:[mask,0],
      ...(previous?{previous:[previous,1]}:{})}};
    batch.image1=[guide,0];
    last.image=[guide,0];
    previous=guide;
  }
  spec.motionBytes+=samModel.bytes;
}

function compile(inputs,profile){
  const {spec,source,segments}=layoutFor(inputs,revision);
  const graph=originalEGraph(source);
  if(Math.max(spec.photoWidth,spec.photoHeight)>2*Math.min(spec.photoWidth,spec.photoHeight))fitStill(graph,spec);
  for(const node of Object.values(graph)){
    // Explicit conditioning mode for the pinned ComfyUI release. VHS
    // ignores the obsolete force_size option (zero custom dimensions).
    if(node.class_type==='MiniMaxH3MotionContext')
      Object.assign(node.inputs,{hold:'pinned',geiru_drop:false,sound_release:12});
    if(node.class_type==='VHS_LoadVideo')delete node.inputs.force_size;
  }
  const {images,crf}=graph[490].inputs;
  graph.vast_part_0={class_type:'VantaStoreSegment',inputs:{images,next_start:0,start_frame:0,frame_count:spec.frames}};
  graph[490]={class_type:'VantaRifeEncode',inputs:{segments:['vast_part_0',0],frames:spec.frames,
    output_frames:spec.outputFrames,audio:spec.hasAudio,crf,model_name:rife.model_name,batch_size:rife.batch_size}};
  if(profile!==undefined){
    spec.eProfile=profile;
    if(profile===photoMotionProfile || profile===shapeMotionProfile){
      protectAppearance(graph,segments,spec,profile===shapeMotionProfile?'VantaEShapeGuide':'VantaEMotionGuide');
    }else if(profile==='e-no-caption-1'){
      // Keep the same visual references, seed and performance instructions.
      // Disconnect only the generated description and its literal introduction.
      const text=graph[87].inputs, label=' Visible photo appearance: ';
      if(graph[87].class_type!=='StringConcatenate' || !equal(text.string_b,['86',0]) ||
          text.delimiter!=='' || !text.string_a.endsWith(label))throw invalid();
      text.string_a=text.string_a.slice(0,-label.length);
      text.string_b='';
    }else if(profile==='e-short-tail-1'){
      // Independent of the caption test. Only the final continuation can shrink.
      // Its five context frames are already part of inputFrames.
      const last=segments.at(-1);
      const length=Math.max(56,h3ModelFrames(last.inputFrames));
      if(segments.length>1 && length<last.modelFrames){
        const ref=graph[last.base+5].inputs;
        const batch=graph[last.base+3].inputs;
        if(ref.length!==last.modelFrames || !equal(ref['ref_videos.ref_video_1'],[String(last.base+3),0]))
          throw invalid();
        ref.length=length;
        spec.h3ModelFrames-=last.modelFrames-length;
        spec.h3Padding=length-last.inputFrames;
        if(spec.h3Padding)graph[last.base+2].inputs.amount=spec.h3Padding;
        else ref['ref_videos.ref_video_1']=batch.image1;
      }
    }else throw invalid();
  }
  connected(graph,true); // prune only nodes unreachable from the final MP4
  return {spec,graph};
}

// Staged uploads always retain the original plan. Bind the server choice once
// per new quote, including a fresh search on media staged before deployment.
// Never apply today's setting to a quoted, pending or already running job.
export function textureQuote(staged,profile='original'){
  if(staged.spec.eProfile!==undefined)throw invalid();
  textureDelivery(staged.graph,staged.spec);
  const {spec,graph}=compile(staged.spec,profile==='original'?undefined:profile);
  const quoted={...staged.spec,...spec,classMarket:true};
  // Older receipts may also be quote records. Do not inherit their worker mode.
  if(profile==='original')quoted.visualProfile=visualProfile;
  else delete quoted.visualProfile;
  return {spec:quoted,graph};
}

// Keep the original disk reserve and market rules on both sides of the test.
// Only fetch encoders actually used by the validated graph.
export function textureModels(graph){
  const encoders=new Set(Object.values(graph).filter(n=>n.class_type==='CLIPLoader')
    .map(n=>'text_encoders/'+n.inputs.clip_name));
  const selected=models.filter(m=>!m.path.startsWith('text_encoders/') || encoders.has(m.path));
  return graph.e_sam?[...selected,samModel]:selected;
}

export function textureDelivery(graph,spec,smallGpu=false){
  if(spec.visualProfile!==undefined && (spec.visualProfile!==visualProfile || spec.eProfile!==undefined))throw invalid();
  const expected=compile(spec,spec.eProfile);
  if(spec.samBytes!=null||Object.entries(expected.spec).some(([key,value])=>!equal(spec[key],value))||
    !equal(graph,expected.graph))throw invalid();
  if(smallGpu)expected.graph[490].inputs.batch_size=1;
  return expected.graph;
}

const planner={fromFrames:texturePlan,metadataOnly:true};
export const prepareMedia=(video,image)=>prepare(video,image,planner);
export const restoreStagedMedia=(src,media)=>restore(src,media,planner);
