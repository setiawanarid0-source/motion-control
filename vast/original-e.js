// Active Vast recipe. Keep the separate Direct E compiler for RunningHub and old leases.
import {isDeepStrictEqual as equal} from 'node:util';
import {readFileSync} from 'node:fs';
import {originalEGraph,models} from './workflow.js';
import {h3ModelFrames} from '../minimax-h3-motion.js';
import {prepareMedia as prepare,restoreStagedMedia as restore} from './relay.js';
import {connected,fitStill,layoutFor,invalid} from './texture-e.js';

const rife=JSON.parse(readFileSync(new URL('../workflows/rife60-api.json',import.meta.url)))['2'].inputs;
export const revision='akatz-v1.5-texture-e-original.1+vast-rife60.1';

// Use the original generator directly. Do not compact, substitute time
// windows or inject timed photo conditioning between H3 and the output.
export function texturePlan(inputs){
  return compile(inputs);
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
    if(profile==='e-no-caption-1'){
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
export function textureQuote(staged,profile='e-no-caption-1'){
  if(staged.spec.eProfile!==undefined)throw invalid();
  textureDelivery(staged.graph,staged.spec);
  const {spec,graph}=compile(staged.spec,profile==='original'?undefined:profile);
  return {spec:{...staged.spec,...spec,classMarket:true},graph};
}

// Keep the original disk reserve and market rules on both sides of the test.
// Only fetch encoders actually used by the validated graph.
export function textureModels(graph){
  const encoders=new Set(Object.values(graph).filter(n=>n.class_type==='CLIPLoader')
    .map(n=>'text_encoders/'+n.inputs.clip_name));
  return models.filter(m=>!m.path.startsWith('text_encoders/') || encoders.has(m.path));
}

export function textureDelivery(graph,spec,smallGpu=false){
  const expected=compile(spec,spec.eProfile);
  if(spec.samBytes!=null||Object.entries(expected.spec).some(([key,value])=>!equal(spec[key],value))||
    !equal(graph,expected.graph))throw invalid();
  if(smallGpu)expected.graph[490].inputs.batch_size=1;
  return expected.graph;
}

const planner={fromFrames:texturePlan};
export const prepareMedia=(video,image)=>prepare(video,image,planner);
export const restoreStagedMedia=(src,media)=>restore(src,media,planner);
