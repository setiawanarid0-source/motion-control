// Derived from D3voz/openjutsu advanced.api.json, pinned in openjutsu/sources.json.
// A saved job owns its recipe. No paths, code or model URLs come from the client.
import {readFileSync} from 'node:fs';
import {createHash} from 'node:crypto';
import {isDeepStrictEqual as equal, promisify} from 'node:util';
import {execFile} from 'node:child_process';
import {photoLayout} from './photo-grid.js';
import {prepareMedia,restoreStagedMedia} from './relay.js';

export const ojRevision='openjutsu-advanced-standard.1+vast-rife60.1';
const read=name=>readFileSync(new URL('./openjutsu/'+name,import.meta.url),'utf8');
const template=JSON.parse(read('advanced.api.json'));
const weights=JSON.parse(read('models.json'));
const files=Object.fromEntries(['__init__.py','engine.py','media.py','advanced.api.json'].map(name=>[name,read(name)]));
const pins=JSON.parse(read('sources.json'));
const repos=Object.fromEntries(['swap','loop','prompt','kj','vfi'].map(id=>[id,pins[id]]));
const digest=createHash('sha256').update(JSON.stringify({weights,files,repos})).digest('hex');
const run=promisify(execFile);
export const isOJ=spec=>spec?.revision===ojRevision;

export function ojSettings({resolution='1080p',role=''}={}){
  if(!['480p','736p','1080p'].includes(resolution) || typeof role!=='string' ||
     role.length>180 || /[\x00-\x1f\x7f]/.test(role))
    throw Error('Periksa resolusi dan deskripsi pemeran OpenJutsu. Gunakan satu baris hingga 180 karakter.');
  return {resolution,role:role.replace(/\s+/g,' ').trim()};
}

// Match Python round to nearest even on the 32-pixel H3 grid.
function grid(size){
  const x=size/32, lo=Math.floor(x);
  return Math.max(32,(x-lo===.5 && lo%2===0?lo:Math.round(x))*32);
}

export function ojPlan(input,options={}){
  const {resolution,role}=ojSettings(options);
  const {photoWidth,photoHeight,sourceWidth,sourceHeight,frames,hasAudio,duration,outputFrames}=input;
  photoLayout(photoWidth,photoHeight);
  if(![sourceWidth,sourceHeight].every(n=>Number.isSafeInteger(n)&&n>=64&&n<=8192) ||
     !Number.isSafeInteger(frames)||frames<6||frames>2880||typeof hasAudio!=='boolean'||
     !Number.isFinite(duration)||duration<.25||duration>120||Math.abs(duration*24-frames)>1.000001||
     !Number.isSafeInteger(outputFrames)||outputFrames<15||outputFrames>7200||Math.abs(duration*60-outputFrames)>.500001)
    throw Error('OpenJutsu menerima video 0,25 sampai 120 detik dengan durasi yang terbaca utuh.');
  const scale=parseInt(resolution,10)/Math.min(sourceWidth,sourceHeight);
  const width=grid(sourceWidth*scale),height=grid(sourceHeight*scale);
  if(Math.max(width,height)>4096)throw Error('Rasio video terlalu lebar atau tinggi untuk preset H3 ini. Pilih resolusi yang lebih kecil.');
  // Estimate without cuts. The worker uses the actual D3voz shot plan, including scene breaks.
  const covered=5+17*Math.ceil((frames-5)/17);
  const h3Segments=1+Math.ceil(Math.max(0,covered-141)/102);
  const graph=structuredClone(template);
  graph[2].inputs.image='photo.png';
  graph[14].inputs.file='guide.mp4';
  Object.assign(graph[20].inputs,{roles:role,resolution});
  const spec={revision:ojRevision,openJutsu:true,ojDigest:digest,role,resolution,
    photoWidth,photoHeight,sourceWidth,sourceHeight,frames,hasAudio,duration,outputFrames,
    width,height,nativeWidth:width,nativeHeight:height,photoGrid:true,native1080:resolution==='1080p',
    fps:60,pixelFormat:'yuv420p',h3Segments,peakFrames:Math.min(covered,141),h3ModelFrames:covered+39*(h3Segments-1),
    h3Padding:covered-frames,motionBytes:9000000000};
  return {spec,graph};
}

export function ojDelivery(graph,spec){
  const bound=ojPlan(spec,spec);
  if(!equal(bound.graph,graph)||Object.entries(bound.spec).some(([key,val])=>!equal(spec[key],val)))
    throw Error('Konfigurasi OpenJutsu berubah. Cari GPU lagi agar referensi dan workflow sesuai.');
  return bound.graph;
}

export function ojManifest(graph,spec,offer){
  if((offer.gpuCount??1)!==1)throw Error('OpenJutsu memerlukan satu GPU.');
  return {graph:ojDelivery(graph,spec),models:weights,openjutsu:{files,repos}};
}

async function inspect(inputs,path,_photo,probe){
  const video=probe.streams.find(s=>s.codec_type==='video'&&!s.disposition?.attached_pic);
  if(!video)throw Error('Trek video tidak ditemukan.');
  const rotation=video.side_data_list?.find(x=>x.rotation!=null)?.rotation??video.tags?.rotate??0;
  const rotate=Math.abs(Math.round(rotation))%180===90;
  const [num,den]=(video.time_base||'').split('/').map(Number);
  const ticks=Number(video.duration_ts);
  const timed=[ticks,num,den].every(x=>Number.isSafeInteger(x)&&x>0);
  const seconds=timed?ticks*num/den:Number(video.duration);
  if(seconds>120)throw Error('Video OpenJutsu melebihi 120 detik. Video tidak dipotong otomatis.');
  const {stdout}=await run('ffmpeg',['-nostdin','-v','error','-protocol_whitelist','file','-threads','2','-i',path,
    '-map','0:V:0','-an','-vf','setpts=PTS-STARTPTS,fps=fps=24:round=near:eof_action=round',
    '-frames:v','2881','-progress','pipe:1','-nostats','-f','null','-'],{timeout:240000,maxBuffer:2**20})
    .catch(()=>{throw Error('Frame video OpenJutsu tidak dapat dibaca.');});
  const frames=Number([...stdout.matchAll(/^frame=\s*(\d+)/gm)].at(-1)?.[1]);
  const duration=seconds || frames/24;
  const outputFrames=timed?Math.floor((ticks*num*120+den)/(2*den)):Math.round(duration*60);
  return {...inputs,sourceWidth:rotate?video.height:video.width,sourceHeight:rotate?video.width:video.height,
    frames,duration,outputFrames};
}
const inspector=options=>async(...args)=>ojPlan(await inspect(...args),options);
export const prepareOJ=(video,photo,options)=>prepareMedia(video,photo,inspector(options));
export const restoreOJ=(src,media,options)=>restoreStagedMedia(src,media,inspector(options));
