// Akatz HF 96ea3407 and akatz-ai/h3-relay 160187b6 distribute the same API graph.
// The graph is immutable. Keep its recipe, mask, loops and conditioning independent
// of the archived RunningHub/Vast recipes. Attach delivery only after finish.
import { readFileSync } from 'node:fs';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createHash } from 'node:crypto';
import { execFile } from 'node:child_process';
import { promisify, isDeepStrictEqual } from 'node:util';
import { validateH3Probe, prepareH3Reference } from '../minimax-h3-motion.js';

const run = promisify(execFile);
export const revision = 'akatz-v1.5-relay2-sam31-96ea3407+vast-rife60.1';
const raw = readFileSync(new URL('./relay/H3-Character-Swap-Relay-V2.api.json', import.meta.url));
export const graphHash='d128d297ecb2696d9560a6eaffec261f29eb502b31c08288dc34d517f65bc476';
if (createHash('sha256').update(raw).digest('hex')!==graphHash) throw Error('Graf resmi Akatz Relay berubah.');
const official=JSON.parse(raw);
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

// Match the official Prepare Source 768 setting including aligned inputs.
// This is a prediction for quoting only. H3 Relay itself prepares the source.
export function relayCanvas(w,h) {
  const cap=1_000_000;
  if(![w,h].every(x=>Number.isFinite(x)&&x>0))
    throw Error('Dimensi referensi video tidak valid.');
  if(w*h<=cap&&w%32===0&&h%32===0)return [w,h];
  const x=Math.sqrt(cap*(w/h)), y=Math.sqrt(cap/(w/h));
  let score=Infinity, best;
  for(let a=32;a<=16384;a+=32){
    const max=Math.min(16384,Math.floor(cap/a/32)*32);
    for(const candidate of [Math.floor(y/32)*32,Math.ceil(y/32)*32]){
      const b=Math.max(32, Math.min(max,candidate));
      const s=Math.log(a/x)**2+Math.log(b/y)**2;
      if(s<score||(s===score&&a*b>best[0]*best[1])){
        score=s; best=[a,b];
      }
    }
  }
  return best;
}

export function relayPlan({frames,sourceWidth,sourceHeight,hasAudio}) {
  const windows=relayWindows(frames);
  const [nativeWidth,nativeHeight]=relayCanvas(sourceWidth,sourceHeight);
  // Standard video scaling happens only in the final encoder, after RIFE.
  const short=Math.min(nativeWidth,nativeHeight);
  const output=n=>2*Math.round(n*540/short);
  const spec={revision,frames,hasAudio,duration:frames/24,fps:60,outputFrames:Math.floor(frames*5/2),
    nativeWidth,nativeHeight,width:output(nativeWidth),height:output(nativeHeight),
    h3ModelFrames:windows.reduce((sum,w)=>sum+w.size,0),h3Segments:windows.length,
    h3Padding:windows.at(-1).padding,samBytes:samModel.bytes};
  const graph=structuredClone(official);
  graph.reference.inputs.image='photo.png';
  graph.source.inputs.file='guide.mp4';
  return {graph,spec};
}

export function relayDelivery(graph,spec,smallGpu=false) {
  if(spec.revision!==revision||!isDeepStrictEqual(graph,{...official,
    source:{...official.source,inputs:{file:'guide.mp4'}},
    reference:{...official.reference,inputs:{image:'photo.png'}}}))
    throw Error('Graf H3 Relay tidak sesuai dengan versi tersimpan. Cari GPU lagi.');
  return {...graph,
    vast_finished:{class_type:'VantaStoreSegment',inputs:{images:['finish',0],next_start:0}},
    '490':{class_type:'VantaRifeEncode',inputs:{segments:['vast_finished',0],frames:spec.frames,
      output_frames:spec.outputFrames,audio:spec.hasAudio,crf:12,model_name:rife.model_name,
      batch_size:smallGpu?1:rife.batch_size}}};
}

async function inspectVideo(path) {
  const common=['-v','error','-protocol_whitelist','file'];
  const {stdout}=await run('ffprobe',[...common,'-show_streams','-show_format','-of','json',path],
    {timeout:60000,maxBuffer:1024*1024}).catch(()=>{throw Error('Video referensi tidak dapat dibaca.');});
  const probe=JSON.parse(stdout);
  if(!probe.format?.format_name?.split(',').some(n=>['mov','mp4','matroska','webm'].includes(n)))
    throw Error('Gunakan video MP4, MOV, atau WebM.');
  const src=validateH3Probe(probe,'standard',{maxSeconds:null});
  if(src.duration>150)throw Error('Durasi melampaui batas 3.592 frame H3 Relay pada 24 FPS.');
  const stream=probe.streams.find(s=>s.codec_type==='video');
  const [num,den]=(stream.sample_aspect_ratio||'').split(':').map(Number);
  const sar=Number.isFinite(num/den)&&num/den>0?num/den:1;
  const deg=stream.side_data_list?.find(s=>s.rotation!=null)?.rotation??0;
  const rotated=Math.abs(Math.round(deg))%180===90;
  // Count decoded timestamps with the exact Relay fps policy, even for VFR.
  // No intermediate lossy file or photo-based resizing of the source video.
  const counted=await run('ffmpeg',[...common,'-nostdin','-threads','2','-i',path,'-map','0:v:0','-an',
    '-vf','setpts=PTS-STARTPTS,fps=fps=24:round=near:eof_action=round','-frames:v','3593',
    '-progress','pipe:1','-nostats','-f','null','-'],{timeout:180000,maxBuffer:1024*1024})
    .catch(()=>{throw Error('Gagal memeriksa durasi video H3 Relay.');});
  const frames=Number([...counted.stdout.matchAll(/^frame=\s*(\d+)/gm)].at(-1)?.[1]);
  if(!Number.isSafeInteger(frames)||frames<6)throw Error('Perlu setidaknya 6 frame video pada 24 FPS.');
  return relayPlan({frames,hasAudio:src.hasAudio,sourceWidth:rotated?stream.height:stream.width*sar,
    sourceHeight:rotated?stream.width*sar:stream.height});
}

export async function prepareMedia(video,image) {
  const dir=await mkdtemp(join(tmpdir(),'vanta-relay-'));
  const release=()=>rm(dir,{recursive:true,force:true});
  try {
    const photo=await prepareH3Reference(image,join(dir,'reference.png'));
    if(![photo.color.width,photo.color.height].every(n=>n>=64&&n<=8192))
      throw Error('Dimensi foto karakter harus antara 64 dan 8192 piksel.');
    return {...await inspectVideo(video.path),photo:photo.file.path,video:video.path,release};
  } catch(error) {await release();throw error;}
}

export async function restoreStagedMedia(src,media){
  // Previously uploaded guides may already be letterboxed or normalized.
  // Re-probe the bytes the worker will receive. Never reuse a previous graph.
  const dir=await mkdtemp(join(tmpdir(),'vanta-relay-'));
  try{
    const path=join(dir,'guide.mp4');
    await media.download(src.video,path);
    const {graph,spec}=await inspectVideo(path);
    const {inputBytes,photoName,videoName}=src.spec;
    return {graph,spec:{...spec,inputBytes,photoName,videoName}};
  }finally{await rm(dir,{recursive:true,force:true});}
}
