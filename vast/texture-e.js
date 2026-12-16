// Vast Motion Control. Leave the historical RunningHub recipe and rented
// Relay jobs untouched. Compile E with the same runner at staging and delivery.
import {isDeepStrictEqual as equal} from 'node:util';
import {turbo8TemporalPlan} from '../h3-akatz-turbo8.js';
import {readFileSync} from 'node:fs';
import {originalEGraph,nativeGraph,compactGraph,photoEncoderBytes} from './workflow.js';
import {motionLayout,photoLayout} from './photo-grid.js';
import {prepareMedia as prepare,restoreStagedMedia as restore} from './relay.js';
import {matchedGuides} from './e-guides.js';

const rife=JSON.parse(readFileSync(new URL('../workflows/rife60-api.json',import.meta.url)))['2'].inputs;
export const revision='akatz-v1.5-texture-e-original.1+vast-rife60.1';
export const legacyRevision='akatz-v1.5-texture-e-direct.1+vast-rife60.1';
const invalid=()=>Error('Graf, parameter atau sambungan Tekstur E berubah. Cari GPU lagi.');
function layoutFor({photoWidth,photoHeight,frames,hasAudio,sourceWidth,sourceHeight},original=false){
  if(!Number.isSafeInteger(frames)||frames<6||frames>3592||typeof hasAudio!=='boolean'||
    ![sourceWidth,sourceHeight].every(n=>Number.isFinite(n)&&n>0))throw invalid();
  const grid=motionLayout(photoWidth,photoHeight);
  // The Dec 10 graph used the even short-edge 1080 grid (1080x1924
  // for 862x1536). Keep the letterboxed fallback outside its 2:1 range.
  if(original && Math.max(photoWidth,photoHeight)<=2*Math.min(photoWidth,photoHeight)){
    const scale=1080/Math.min(photoWidth,photoHeight);
    Object.assign(grid,photoLayout(2*Math.round(photoWidth*scale/2),2*Math.round(photoHeight*scale/2)));
  }
  const source={referenceWidth:photoWidth,referenceHeight:photoHeight,
    referencePadRight:(-photoWidth)&31,referencePadBottom:(-photoHeight)&31,
    outputWidth:grid.width,outputHeight:grid.height,canvasWidth:grid.nativeWidth,canvasHeight:grid.nativeHeight,
    padLeft:grid.padLeft,padTop:grid.padTop,totalFrames:frames,fps:24,hasAudio,akatzRecipe:'turbo8-texture'};
  const {segments}=turbo8TemporalPlan(source);
  // Keep the driver's own aspect and all of its framing. Limit the work
  // copy of an oversized video, never enlarge a small driver to the photo.
  const fit=Math.min(1,1920/Math.max(sourceWidth,sourceHeight),Math.sqrt(2073600/(sourceWidth*sourceHeight)));
  const spec={revision:legacyRevision,directE:true,photoGrid:true,...grid,sourceWidth,sourceHeight,
    driverWidth:Math.max(1,Math.round(sourceWidth*fit)),driverHeight:Math.max(1,Math.round(sourceHeight*fit)),
    frames,hasAudio,duration:frames/24,outputFrames:Math.floor(frames*5/2),fps:60,
    h3Segments:segments.length,peakFrames:124,h3ModelFrames:124*segments.length,h3Padding:124-segments.at(-1).inputFrames,
    // The motion accounting field is the extra download beyond the six
    // shared weights. Here that is the captioner only, counted once.
    motionBytes:photoEncoderBytes,photoEncoderBytes};
  if(original){
    const even=n=>Math.max(2,2*Math.round(n*fit/2));
    const w=even(sourceWidth),h=even(sourceHeight);
    Object.assign(spec,{revision,originalE:true,guideFrames:[],driverContentWidth:w,driverContentHeight:h,
      driverWidth:32*Math.ceil(w/32),driverHeight:32*Math.ceil(h/32)});
  }
  return {spec,source,segments};
}

function fitStill(g,spec){
  // E assumes the canvas has the photo's aspect. The new Full HD long-edge
  // cap requires letterboxing for wider/taller inputs, never stretching them.
  for(const [resize,border] of [['33','32'],['34','31']]){
    if(!g[resize])continue;
    const size=g[resize].inputs,pad=g[border].inputs;
    const scale=Math.min(size.width/spec.photoWidth,size.height/spec.photoHeight);
    for(const [key,dim,a,b] of [['width',spec.photoWidth,'left','right'],['height',spec.photoHeight,'top','bottom']]){
      const extra=size[key]-Math.max(1,Math.round(scale*dim));
      if(extra<2)continue; // preserve E's own nearest-pixel alignment
      size[key]-=extra;pad[a]+=Math.floor(extra/2);pad[b]+=Math.ceil(extra/2);
    }
  }
}

function connected(g,prune=false){
  const seen=new Set(),active=new Set();
  function walk(id){
    if(active.has(id)||!g[id]?.inputs)throw invalid();
    if(seen.has(id))return;
    active.add(id);
    for(const edge of Object.values(g[id].inputs)){
      if(!Array.isArray(edge))continue;
      if(edge.length!==2||typeof edge[0]!=='string'||!Number.isSafeInteger(edge[1])||edge[1]<0)throw invalid();
      walk(edge[0]);
    }
    active.delete(id);seen.add(id);
  }
  walk('490');
  if(prune)for(const id of Object.keys(g))if(!seen.has(id))delete g[id];
  if(seen.size!==Object.keys(g).length)throw invalid();
}

// Frozen direct.1 reconstruction only for jobs already submitted.
function build({source,segments,spec},guides){
  const g=compactGraph(nativeGraph(source),spec);
  fitStill(g,spec);
  g.driver={class_type:'LoadVideo',inputs:{file:'guide.mp4'}};
  g.timeline={class_type:'VantaEDriver',inputs:{video:['driver',0],width:spec.driverWidth,
    height:spec.driverHeight,frames:spec.frames,audio:spec.hasAudio}};
  const used=[];
  for(const [index,s] of segments.entries()){
    const b=s.base,window=String(b),ref=g[b+5].inputs,part=g['vast_part_'+index].inputs;
    const skip=index?['vast_part_'+(index-1),1]:0;
    if(!equal(g[b].inputs.skip_first_frames,skip)||g[b].inputs.frame_load_cap!==s.inputFrames||
        part.next_start!==(segments[index+1]?.loadStart??0)||part.start_frame!==s.contextFrames||
        part.frame_count!==s.frames||ref.length!==124||!equal(ref.prompt,['87',0])||
        !equal(ref['ref_videos.ref_video_1'],[String(b+3),0]))throw invalid();
    g[b]={class_type:'VantaEWindow',inputs:{source:['timeline',0],start:skip,count:s.inputFrames,context:s.contextFrames}};
    if(spec.hasAudio){
      ref['ref_video_audios.ref_video_audio_1']=[window,1];
      g[b+8].inputs.audio=[window,index?2:1];
      delete g[b+4];if(index)delete g[b+17];
    }
    // A complete window already contains 124 frames. The old graph added
    // a 125th copy that H3 immediately cropped. Pad only a short final input.
    if(s.inputFrames===124){
      ref['ref_videos.ref_video_1']=[window,0];
      for(const id of [b+1,b+2,b+3])delete g[id];
    }
    const frame=guides.find(f=>Number.isSafeInteger(f)&&f>=s.start+36&&f<s.start+s.frames-12);
    if(frame!==undefined){
      const id='e_guide_'+index,cfg=g[b+10].inputs;
      // Append the timed image after E's audio/context. No second photo at
      // a seam. H3 frame_idx is local to the loaded window, including history.
      g[id]={class_type:'MiniMaxH3AddGuide',inputs:{positive:cfg.positive,latent:[String(b+5),1],
        vae:['3',0],image:['32',0],frame_idx:frame-s.loadStart}};
      cfg.positive=cfg.negative=[id,0];used.push(frame);
    }
  }
  if(!equal(used,guides))throw invalid();
  connected(g);
  return g;
}

export function legacyTexturePlan(inputs,timeline={}){
  const layout=layoutFor(inputs);
  const {photoWidth:w,photoHeight:h,sourceWidth:x,sourceHeight:y}=layout.spec;
  const guides=Math.abs((w/h)/(x/y)-1)<.01?matchedGuides(timeline,layout.segments):[];
  return {spec:{...layout.spec,guideFrames:guides},graph:build(layout,guides)};
}

export function legacyTextureDelivery(graph,spec,smallGpu=false){
  const layout=layoutFor(spec);
  if(!Array.isArray(spec.guideFrames)||spec.samBytes!=null||
    Object.entries(layout.spec).some(([key,value])=>!equal(spec[key],value)))throw invalid();
  const executable=build(layout,spec.guideFrames);
  if(!equal(graph,executable))throw invalid();
  if(smallGpu)executable['490'].inputs.batch_size=1;
  return executable;
}

// Use the original generator directly. Do not compact, substitute time
// windows or inject timed photo conditioning between H3 and the output.
export function texturePlan(inputs){
  const {spec,source}=layoutFor(inputs,true);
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
  if(smallGpu)expected.graph[490].inputs.batch_size=1;
  return expected.graph;
}
export const prepareMedia=(video,image)=>prepare(video,image,texturePlan);
export const restoreStagedMedia=(src,media)=>restore(src,media,texturePlan);
