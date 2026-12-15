// Derived from D3voz/openjutsu advanced.api.json, pinned in openjutsu/sources.json.
// A saved job owns its recipe. No paths, code or model URLs come from the client.
import {readFileSync} from 'node:fs';
import {createHash} from 'node:crypto';
import {isDeepStrictEqual as equal} from 'node:util';
import {photoLayout} from './photo-grid.js';

export const priorOJ='openjutsu-advanced-standard.1+vast-rife60.1';
export const ojRevision='openjutsu-advanced-standard.1+vast-rife60.2';
const read=name=>readFileSync(new URL('./openjutsu/'+name,import.meta.url),'utf8');
const template=JSON.parse(read('advanced.api.json'));
const weights=JSON.parse(read('models.json'));
const files=Object.fromEntries(['__init__.py','engine.py','media.py','advanced.api.json'].map(name=>[name,read(name)]));
const pins=JSON.parse(read('sources.json'));
const repos=Object.fromEntries(['swap','loop','prompt','kj','vfi'].map(id=>[id,pins[id]]));
const digest=createHash('sha256').update(JSON.stringify({weights,files,repos})).digest('hex');
const compatibleExporters=new Set([
  'bf3102d7abeed486d430401c43c6bd3359ad077d0df0215dc7a7d8d1ff18b732',
  '20329eb00701a321aacf76b9e4d57a5c305d56476ddd6cff738b0b514bb1faa5'
]);

export const isOJ=spec=>spec?.revision===ojRevision || spec?.revision===priorOJ;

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

// Quotes bind only the visual recipe. No input download, probe or frame pass here.
export function ojRecipe(options={}){
  const {resolution,role}=ojSettings(options);
  const graph=structuredClone(template);
  graph[2].inputs.image='photo.png';
  graph[14].inputs.file='guide.mp4';
  Object.assign(graph[20].inputs,{roles:role,resolution});
  const spec={revision:ojRevision,openJutsu:true,ojDigest:digest,role,resolution,unprobed:true,
    photoGrid:true,native1080:resolution==='1080p',fps:60,pixelFormat:'yuv420p'};
  return {spec,graph};
}

export function prepareOJ(video,photo,options){
  if(!video.size || !photo.size)throw Error('Berkas foto dan video tidak boleh kosong.');
  return {...ojRecipe(options),photo:photo.path,video:video.path};
}

// An independent arithmetic check on reported measurements. Only the worker
// sees scene boundaries, so this no-cut count is never a search or billing input.
export function ojPlan(input,options={}){
  const {spec:recipe,graph}=ojRecipe(options);
  const {resolution}=recipe;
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
  const spec={...recipe,unprobed:false,photoWidth,photoHeight,sourceWidth,sourceHeight,
    frames,hasAudio,duration,outputFrames,width,height,nativeWidth:width,nativeHeight:height,
    h3Segments,peakFrames:Math.min(covered,141),h3ModelFrames:covered+39*(h3Segments-1),h3Padding:covered-frames};
  return {spec,graph};
}

// Only a job-scoped worker may bind source measurements. Do not accept a graph,
// paths, pricing fields or executable settings through the reporting channel.
export function ojMeasurements(spec,data){
  if(spec.revision!==ojRevision || !data || typeof data!=='object' || Array.isArray(data))
    throw Error('Laporan masukan OpenJutsu tidak valid.');
  const plan=ojPlan(data,spec).spec;
  const {width,height,sourceFps,sourceFrames,h3Segments,h3ModelFrames,h3Padding,peakFrames}=data;
  const int=(v,lo,hi)=>Number.isSafeInteger(v) && v>=lo && v<=hi;
  if(width!==plan.width || height!==plan.height ||
     (sourceFps!=null && !(Number.isFinite(sourceFps) && sourceFps>0)) ||
     (sourceFrames!=null && !int(sourceFrames,1,Number.MAX_SAFE_INTEGER)) ||
     !int(h3Segments,1,plan.frames+16) || !int(h3Padding,0,16) ||
     !int(peakFrames,5,141) || (peakFrames-5)%17!==0 ||
     !int(h3ModelFrames,Math.max(peakFrames,plan.frames+h3Padding),h3Segments*peakFrames) ||
     (h3ModelFrames-5*h3Segments)%17!==0)
    throw Error('Dimensi atau segmen dari worker tidak sesuai dengan OpenJutsu.');
  const measured={...plan,h3Segments,h3ModelFrames,h3Padding,peakFrames,
    ...(sourceFps!=null?{sourceFps}:{}),...(sourceFrames!=null?{sourceFrames}:{})};
  if(!spec.unprobed && (Object.entries(measured).some(([key,value])=>!equal(spec[key],value)) ||
      spec.sourceFps!==measured.sourceFps || spec.sourceFrames!==measured.sourceFrames))
    throw Error('Laporan sumber tidak boleh berubah saat render.');
  return {...spec,...measured};
}

export function ojDelivery(graph,spec){
  const bound=ojRecipe(spec);
  // Already rented v1 jobs may finish after a restart. They cannot be quoted again.
  if(spec.revision===priorOJ){
    bound.spec.revision=priorOJ;
    bound.spec.ojDigest='cb56d9ef685db8cd63f8dd297698709f02e09636de20c3b816bdbebf8262f85f';
  }
  if(!equal(bound.graph,graph)||Object.entries(bound.spec).some(([key,val])=>key!=='unprobed' && !equal(spec[key],val)))
    throw Object.assign(Error('Konfigurasi OpenJutsu berubah. Cari GPU lagi dengan referensi tersimpan.'),{status:409});
  if(!spec.unprobed){
    if(spec.revision===ojRevision)ojMeasurements(spec,spec);
    else ojPlan(spec,spec);
  }
  return bound.graph;
}

export function ojManifest(graph,spec,offer){
  if((offer.gpuCount??1)!==1)throw Error('OpenJutsu memerlukan satu GPU.');
  // A worker already rented before the FFmpeg updates can still request its
  // manifest. The graph is identical and must pass every other binding.
  const bound=spec.revision===ojRevision && compatibleExporters.has(spec.ojDigest)?{...spec,ojDigest:digest}:spec;
  return {graph:ojDelivery(graph,bound),models:weights,openjutsu:{files,repos}};
}
