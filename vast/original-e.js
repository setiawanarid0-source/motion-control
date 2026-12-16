// Active Vast recipe. Keep the separate Direct E compiler for RunningHub and old leases.
import {isDeepStrictEqual as equal} from 'node:util';
import {readFileSync} from 'node:fs';
import {originalEGraph} from './workflow.js';
import {prepareMedia as prepare,restoreStagedMedia as restore} from './relay.js';
import {connected,fitStill,layoutFor,invalid} from './texture-e.js';

const rife=JSON.parse(readFileSync(new URL('../workflows/rife60-api.json',import.meta.url)))['2'].inputs;
export const revision='akatz-v1.5-texture-e-original.1+vast-rife60.1';
export const alignedPhotoProfile='e-anchor-1';

// Use the original generator directly. Do not compact, substitute time
// windows or inject timed photo conditioning between H3 and the output.
export function texturePlan(inputs){
  const {spec,source}=layoutFor(inputs,revision);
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
  connected(graph,true); // remove only obsolete RH outputs and their private dependencies
  return {spec,graph};
}

export function textureDelivery(graph,spec,smallGpu=false){
  const expected=texturePlan(spec);
  if(spec.samBytes!=null||Object.entries(expected.spec).some(([key,value])=>!equal(spec[key],value))||
    !equal(graph,expected.graph))throw invalid();
  // Only new quotes opt in. Validate the stored graph first, then change the
  // execution copy. Share the first-frame photo grid, not a new timed guide.
  if(spec.photoProfile!==undefined){
    const run=expected.graph, anchor=run[1008].inputs.image;
    if(spec.photoProfile!==alignedPhotoProfile||!equal(anchor,['32',0]))throw invalid();
    if(run[31]){
      for(const node of Object.values(run)){
        if(node.class_type==='MiniMaxH3ReferenceToVideo')
          node.inputs['ref_images.ref_image_1']=[...anchor];
      }
      connected(run,true);
    }
  }
  if(smallGpu)expected.graph[490].inputs.batch_size=1;
  return expected.graph;
}

const planner={fromFrames:texturePlan};
export const prepareMedia=(video,image)=>prepare(video,image,planner);
export const restoreStagedMedia=(src,media)=>restore(src,media,planner);
