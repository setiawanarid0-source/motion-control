// Akatz HF 96ea3407 and akatz-ai/h3-relay 160187b6 distribute the same API graph.
// Preserve the immutable upstream template and pose plans for earlier leases.
// The active direct E route reuses the media checks with its own planner.
import { bindPhotoMotion, motionBytes } from './photo-motion.js';
import { motionLayout,photoLayout,photoRequirements } from './photo-grid.js';
import { readFileSync } from 'node:fs';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createHash } from 'node:crypto';
import { execFile } from 'node:child_process';
import { promisify, isDeepStrictEqual } from 'node:util';
import { validateH3Probe, prepareH3Reference } from '../minimax-h3-motion.js';

const run = promisify(execFile);
export const revision = 'akatz-v1.5-relay2-motion1080.1+vast-rife60.1';
export const priorMotionRevision = 'akatz-v1.5-relay2-photo-motion.1+vast-rife60.1';
export const photoRelayRevision = 'akatz-v1.5-relay2-photo-grid.1+vast-rife60.1';
export const fixedRelayRevision = 'akatz-v1.5-relay2-sam31-96ea3407+vast-rife60.1';
const raw = readFileSync(new URL('./relay/H3-Character-Swap-Relay-V2.api.json', import.meta.url));
export const graphHash='d128d297ecb2696d9560a6eaffec261f29eb502b31c08288dc34d517f65bc476';
if (createHash('sha256').update(raw).digest('hex')!==graphHash) throw Error('Graf resmi Akatz Relay berubah.');
const official=JSON.parse(raw);
// Only expose a fresh copy of the hash-checked upstream Character Swap.
export const akatzTemplate=()=>structuredClone(official);
const rife=JSON.parse(readFileSync(new URL('../workflows/rife60-api.json',import.meta.url)))['2'].inputs;
export const samModel={
  path:'checkpoints/sam3.1_multiplex_fp16.safetensors',
  url:'https://huggingface.co/Comfy-Org/sam3.1/resolve/7bb8374780a725b4353ed31f3a9395c9742b5621/checkpoints/sam3.1_multiplex_fp16.safetensors',
  sha256:'9ba99c92703c2e8b4f47de2d34a539bb8e18923049e238b780d70dbe6368eb03', bytes:1745546848
};
export const adapterPath='loras/'+official.adapter.inputs.lora_name;

// Mirror h3_relay/planning.py. Only one boundary frame is in both sampled
// windows. The other 17 frames are preceding context, not output frames.
export function relayWindows(count) {
  if(!Number.isSafeInteger(count)||count<1||count>3592)
    throw Error('H3 Relay menerima hingga 3.592 frame pada 24 FPS. Video tidak dipotong.');
  const result=[];
  for(let covered=0;covered<count;){
    const history=covered?18:0;
    const start=covered-(history?1:0);
    const needed=Math.min(count-start,124);
    const size=Math.max(22,5+17*Math.ceil((needed-5)/17));
    const end=Math.min(count,start+size);
    result.push({start,end,size,history,padding:size-(end-start),kept:end-covered});
    covered=end;
  }
  return result;
}

// Keep the pinned upstream template intact. Bind the new preparation and
// disk-backed assembly only to the new revision. Old leases keep their graph.
function boundGraph(spec){
  const graph=structuredClone(official);
  graph.reference.inputs.image='photo.png';
  graph.source.inputs.file='guide.mp4';
  if(spec.revision===fixedRelayRevision)return graph;
  const native=spec.revision===revision, motion=native || spec.revision===priorMotionRevision;
  if(![revision,priorMotionRevision,photoRelayRevision].includes(spec.revision) || !spec.photoGrid)throw Error('Revisi foto tidak cocok. Cari GPU lagi.');
  if(motion && (spec.motionBytes!==motionBytes || spec.samBytes!=null))
    throw Error('Spesifikasi kontrol gerak tidak sesuai. Cari GPU lagi.');
  if(native!==!!spec.native1080)throw Error('Revisi kanvas tidak sesuai. Cari GPU lagi.');
  const layout=native?motionLayout(spec.photoWidth,spec.photoHeight):photoLayout(spec.width,spec.height);
  const windows=relayWindows(spec.frames);
  if(native && (spec.h3ModelFrames!==windows.reduce((s,w)=>s+w.size,0) ||
      spec.h3Segments!==windows.length || spec.h3Padding!==windows.at(-1).padding ||
      spec.duration!==spec.frames/24 || spec.fps!==60))throw Error('Rencana waktu H3 berubah. Cari GPU lagi.');
  if(Object.entries(layout).some(([k,v])=>spec[k]!==v) ||
      spec.peakFrames!==Math.max(...windows.map(w=>w.size)) ||
      spec.outputFrames!==Math.floor(spec.frames*5/2))
    throw Error('Ukuran atau durasi H3 berubah. Cari GPU lagi.');
  graph.prepare={class_type:'VantaPhotoRelaySource',inputs:{
    video:['source',0],photo:['reference',0],width:spec.width,height:spec.height,
    frames:spec.frames,audio:spec.hasAudio}};
  graph.reference_conditioning.inputs['ref_images.ref_image_0']=['prepare',2];
  graph.append.class_type='VantaAppendRelay';
  graph.sampling_memory.inputs.activation_memory_gib=Math.min(128,photoRequirements(spec).activationGiB);
  if(!motion)return graph;
  bindPhotoMotion(graph);
  if(native){
    // A smaller portrait remains a smaller reference image. The pose map
    // defines the full latent canvas. No video RGB or enlarged first frame.
    const dims={photo_width:spec.photoWidth,photo_height:spec.photoHeight};
    Object.assign(graph.prepare.inputs,dims);
    Object.assign(graph.motion.inputs,dims,{width:spec.width,height:spec.height});
    graph.dimensions.inputs.image=['motion',0];
    // History 0 ignores the anchor (first_frame_guide=false). Later windows
    // consume the previous generated frames. Skip the unused Lanczos resize.
    delete graph.window.inputs.anchor;
    graph.window.inputs.resize_anchor=false;
  }
  return graph;
}

export const relayPlan=inputs=>plan(inputs,revision);
// Preserve old plans for reproducibility and in-flight leases only.
export const priorMotionPlan=inputs=>plan(inputs,priorMotionRevision);
function plan({frames,photoWidth,photoHeight,sourceWidth,sourceHeight,hasAudio},version){
  const windows=relayWindows(frames);
  const layout=version===revision?motionLayout:photoLayout;
  const spec={revision:version,photoGrid:true,...layout(photoWidth,photoHeight),
    sourceWidth,sourceHeight,frames,hasAudio,duration:frames/24,fps:60,outputFrames:Math.floor(frames*5/2),
    peakFrames:Math.max(...windows.map(w=>w.size)),
    h3ModelFrames:windows.reduce((sum,w)=>sum+w.size,0),h3Segments:windows.length,
    h3Padding:windows.at(-1).padding,motionBytes};
  return {graph:boundGraph(spec),spec};
}

export function relayDelivery(graph,spec,smallGpu=false) {
  if(!isDeepStrictEqual(graph,boundGraph(spec)))
    throw Error('Graf H3 Relay tidak sesuai dengan versi tersimpan. Cari GPU lagi.');
  return {...graph,
    vast_finished:{class_type:'VantaStoreSegment',inputs:{images:['finish',0],next_start:0}},
    '490':{class_type:'VantaRifeEncode',inputs:{segments:['vast_finished',0],frames:spec.frames,
      output_frames:spec.outputFrames,audio:spec.hasAudio,crf:12,model_name:rife.model_name,
      batch_size:smallGpu?1:rife.batch_size}}};
}

async function inspectVideo(path,photo,planner,photoFile) {
  const common=['-v','error','-protocol_whitelist','file'];
  const {stdout}=await run('ffprobe',[...common,'-show_streams','-show_format','-of','json',path],
    {timeout:60000,maxBuffer:1024*1024}).catch(()=>{throw Error('Video referensi tidak dapat dibaca.');});
  const probe=JSON.parse(stdout);
  if(!probe.format?.format_name?.split(',').some(n=>['mov','mp4','matroska','webm'].includes(n)))
    throw Error('Gunakan video MP4, MOV, atau WebM.');
  const src=validateH3Probe(probe,'standard',{maxSeconds:null});
  if(src.duration>150)throw Error('Durasi melampaui batas 3.592 frame H3 pada 24 FPS.');
  const stream=probe.streams.find(s=>s.codec_type==='video');
  const [num,den]=(stream.sample_aspect_ratio||'').split(':').map(Number);
  const sar=Number.isFinite(num/den)&&num/den>0?num/den:1;
  const deg=stream.side_data_list?.find(s=>s.rotation!=null)?.rotation??0;
  const rotated=Math.abs(Math.round(deg))%180===90;
  const inputs={photoWidth:photo.width,photoHeight:photo.height,hasAudio:src.hasAudio,
    sourceWidth:rotated?stream.height:stream.width*sar,sourceHeight:rotated?stream.width*sar:stream.height};
  // RunningHub Direct E retains its own image and timeline inspection.
  if(typeof planner==='function')return planner(inputs,path,photoFile);
  if(planner?.metadataOnly){
    // Use the video stream (not a longer audio track). Matroska often has
    // only container duration, so read video packet timestamps, never pixels.
    let frames=src.totalFrames;
    if(!Number(stream.duration) || stream.avg_frame_rate!==stream.r_frame_rate){
      const {stdout}=await run('ffprobe',[...common,'-select_streams','v:0','-show_entries',
        'packet=pts_time,duration_time','-of','csv=p=0',path],{timeout:60000,maxBuffer:4*1024*1024});
      let first=Infinity,end=-Infinity;
      for(const row of stdout.split('\n')){
        const [pts,duration]=row.split(',').map(Number);
        if(Number.isFinite(pts) && duration>0){
          first=Math.min(first,pts);
          end=Math.max(end,pts+duration);
        }
      }
      if(end>first)frames=Math.min(frames,Math.round((end-first)*24));
    }
    return planner.fromFrames({...inputs,frames});
  }
  // Count decoded timestamps with the exact Relay fps policy, even for VFR.
  // No intermediate lossy file or photo-based resizing of the source video.
  const counted=await run('ffmpeg',[...common,'-nostdin','-threads','2','-i',path,'-map','0:v:0','-an',
    '-vf','setpts=PTS-STARTPTS,fps=fps=24:round=near:eof_action=round','-frames:v','3593',
    '-progress','pipe:1','-nostats','-f','null','-'],{timeout:180000,maxBuffer:1024*1024})
    .catch(()=>{throw Error('Gagal memeriksa durasi video H3.');});
  const frames=Number([...counted.stdout.matchAll(/^frame=\s*(\d+)/gm)].at(-1)?.[1]);
  if(!Number.isSafeInteger(frames)||frames<6)throw Error('Perlu setidaknya 6 frame video pada 24 FPS.');
  if(planner)return planner.fromFrames({...inputs,frames:Math.min(frames,src.totalFrames)});
  return relayPlan({...inputs,frames});
}

export async function prepareMedia(video,image,planner) {
  const dir=await mkdtemp(join(tmpdir(),'vanta-relay-'));
  const release=()=>rm(dir,{recursive:true,force:true});
  try {
    const photo=await prepareH3Reference(image,planner?.metadataOnly?'--metadata':join(dir,'reference.png'));
    if(![photo.color.width,photo.color.height].every(n=>n>=64&&n<=8192))
      throw Error('Dimensi foto karakter harus antara 64 dan 8192 piksel.');
    return {...await inspectVideo(video.path,photo.color,planner,photo.file.path),photo:photo.file.path,video:video.path,
      convertToSrgb:planner?.metadataOnly && photo.color.profilePresent,release};
  } catch(error) {await release();throw error;}
}

export async function restoreStagedMedia(src,media,planner){
  // Previously uploaded guides may already be letterboxed or normalized.
  // Re-probe the bytes the worker will receive. Never reuse a previous graph.
  const dir=await mkdtemp(join(tmpdir(),'vanta-relay-'));
  try{
    const path=join(dir,'guide.mp4');
    const image=join(dir,'original');
    await media.download(src.video,path);
    await media.download(src.photo,image);
    const photo=await prepareH3Reference({path:image,size:src.photo.size},planner?.metadataOnly?'--metadata':join(dir,'checked.png'));
    const {graph,spec}=await inspectVideo(path,photo.color,planner,photo.file.path);
    const {inputBytes,photoName,videoName}=src.spec;
    return {graph,spec:{...spec,inputBytes,photoName,videoName}};
  }finally{await rm(dir,{recursive:true,force:true});}
}
