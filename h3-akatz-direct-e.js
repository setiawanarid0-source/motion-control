// RunningHub target for Direct E. Keep all H3 decisions in the Vast compiler.
import {execFile} from 'node:child_process';
import {promisify,isDeepStrictEqual as same} from 'node:util';
import {stat,mkdtemp,rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {fileURLToPath} from 'node:url';
import {texturePlan,textureDelivery,prepareMedia,revision} from './vast/texture-e.js';
import {AKATZ_PROFILE} from './h3-akatz-motion.js';
import {turbo8GraphForInputs,turbo8TemporalPlan,turbo8ExecutionPlan} from './h3-akatz-turbo8.js';
import {withIntegratedRife60,integratedRifePlan,INTEGRATED_RIFE_ID} from './integrated-rife.js';
import {withOriginalVideoArchive} from './runninghub-output.js';
import {runningHubWorkflowContent} from './runninghub-workflow-content.js';
import {bindPhotoBodyReference,visibleBodyView} from './h3-akatz-body-reference.js';

export const DIRECT_RECIPE='turbo8-direct-e60';
export const DIRECT_NAME='MiniMax H3 · Akatz V1.5 · Tekstur E · RunningHub 60 FPS';
export const DIRECT_BODY_NAME=DIRECT_NAME+' · Acuan tubuh';
export const DIRECT_PHOTO_NAME=DIRECT_NAME+' · Acuan Foto';
export const DIRECT_FIRST_REVISION=revision+'+runninghub.1';
export const DIRECT_PREVIOUS_REVISION=revision+'+runninghub.2';
export const DIRECT_REVISION=revision+'+runninghub.3';
export const DIRECT_RELEASE_ID='760059';
export function directESource(direct=texturePlan({frames:360,photoWidth:1080,photoHeight:1920,
  sourceWidth:1080,sourceHeight:1920,hasAudio:true})){
  const s=direct.spec;
  return {direct,akatzRecipe:DIRECT_RECIPE,inferenceProfile:AKATZ_PROFILE,
    referenceWidth:s.photoWidth,referenceHeight:s.photoHeight,referencePadRight:(-s.photoWidth)&31,
    referencePadBottom:(-s.photoHeight)&31,outputWidth:s.width,outputHeight:s.height,
    canvasWidth:s.nativeWidth,canvasHeight:s.nativeHeight,padLeft:s.padLeft,padTop:s.padTop,
    totalFrames:s.frames,fps:24,hasAudio:s.hasAudio,duration:s.duration,driverCanvas:[s.driverWidth,s.driverHeight]};
}
const run=promisify(execFile);
async function prepareBodyDriver(photo,input,output,{frames,photoWidth,photoHeight}){
  try{
    const script=fileURLToPath(new URL('./scripts/rh-e60-torso.py',import.meta.url));
    const {stdout}=await run(process.env.VANTA_FACE_PYTHON||'/opt/vanta-face/bin/python',
      [script,photo,input,output,String(frames),process.env.VANTA_E60_MODELS||'/opt/vanta-face'],
      {timeout:90000+frames*1000,maxBuffer:65536,env:{...process.env,OPENBLAS_NUM_THREADS:'1',OMP_NUM_THREADS:'1'}});
    const {frames:count,tracked,active,interpolated_landmarks:filled,correction,
      photo_bounds:bounds,skin_reference:skin,verified_pairs:paired}=JSON.parse(stdout);
    const view=visibleBodyView(bounds,photoWidth,photoHeight);
    if(!view.active)throw Error('invalid_body_view');
    if(count!==frames||![tracked,active,filled].every(n=>Number.isSafeInteger(n)&&n>=0&&n<=frames)||
      typeof skin!=='boolean'||(!skin&&active!==0)||active>tracked||filled>frames*.04||
      !Number.isSafeInteger(paired)||paired<Math.min(6,frames)||paired>frames||!Array.isArray(correction)||
      correction.length!==3||!correction.every(v=>Number.isFinite(v)&&Math.abs(v)<=.09))throw Error('report');
    return {view,report:{version:'visible-body.3',frames,tracked,active,filled,correction,skin,paired}};
  }catch(error){
    const code=error.stderr?.trim().match(/ValueError: ([a-z_]+)$/)?.[1]??error.message;
    const detail={
      unreliable_photo:'Gunakan foto satu orang dengan bahu dan tubuh terlihat jelas.',
      uncertain_subject:'Gunakan satu subjek yang terlihat jelas.',
      insufficient_area:'Subjek terlalu kecil di dalam bingkai.',
      unreliable_torso:'Bahu dan tubuh belum terbaca dengan jelas.',
      insufficient_calibration:'Sudut tubuh di video sulit dibandingkan dengan foto.',
      insufficient_coverage:'Gerak tubuh tidak cukup terlihat di sepanjang video.',
      detector_checksum:'Model analisis Vanta perlu diperiksa.',
      different_segmentation_labels:'Model analisis Vanta tidak sesuai.',
      shoulders_not_improved:'Ukuran bahu pada salinan gerak belum mendekati foto.',
      insufficient_verification:'Terlalu sedikit frame yang bisa dibandingkan.',
      insufficient_visible_body:'Bagian tubuh di foto kurang terlihat.',
      invalid_body_view:'Bagian tubuh tidak muat dalam acuan kedua.',
      ambiguous_subject:'Terdeteksi lebih dari satu orang.',
      uncertain_track:'Posisi tubuh tidak terbaca secara berkelanjutan.',
      motion_cut:'Terdeteksi perpindahan subjek atau potongan mendadak.',
    };
    const why=Object.hasOwn(detail,code)?' '+detail[code]:
      error.code==='ENOENT'||/FileNotFoundError|ModuleNotFoundError/.test(error.stderr||'')?' Model analisis Vanta belum tersedia.':
      error.killed?' Waktu analisis habis.':'';
    const message='Acuan tubuh dari foto belum dapat diverifikasi.'+why+' Referensi belum dikirim ke RunningHub.';
    throw Object.assign(Error(message),{canvasMessage:message});
  }
}
export async function prepareDirectEInput(video,mode,image){
  const {graph,spec,photo,release:releaseMedia}=await prepareMedia(video,image);
  let dir;
  const release=async()=>{await Promise.all([releaseMedia(),dir&&rm(dir,{recursive:true,force:true})]);};
  try{
    const source=directESource({graph,spec}),[w,h]=source.driverCanvas;
    dir=await mkdtemp(join(tmpdir(),'vanta-rh-e60-'));
    const driver=join(dir,'motion.mp4'),samples=spec.frames*2000;
    // Independent VHS windows must all seek into the same CFR timeline.
    const filter="setpts=PTS-STARTPTS,fps=fps=24:round=near:eof_action=round,"+
      "scale=w='max(1,round(min("+w+","+h+"*dar)))':h='max(1,round(min("+h+","+w+"/dar)))':flags=bicubic,"+
      'format=rgb24,setsar=1,pad='+w+':'+h+':(ow-iw)/2:(oh-ih)/2:black';
    const common=['-v','error','-protocol_whitelist','file'];
    await run('ffmpeg',[...common,'-nostdin','-threads','2','-filter_threads','2','-i',video.path,
      '-map','0:v:0','-vf',filter,...(spec.hasAudio?['-map','0:a:0','-af',
        'asetpts=PTS-STARTPTS,aresample=48000,apad=whole_len='+samples+',atrim=end_sample='+samples,
        '-ac','2','-c:a','aac','-b:a','192k']:['-an']),'-c:v','libx264','-threads','2','-preset','fast','-crf','12',
      '-pix_fmt',(w%2||h%2)?'yuv444p':'yuv420p','-movflags','+faststart',driver],{timeout:240000});
    // Both generation modes and Canvas use the same verified RGB driver.
    const target=join(dir,'motion-body.mp4');
    const {view:bodyReference,report}=await prepareBodyDriver(photo,driver,target,spec);
    source.torsoInput=report;
    const {stdout}=await run('ffprobe',[...common,'-show_streams','-of','json',target],{timeout:30000});
    const {streams}=JSON.parse(stdout),v=streams.find(x=>x.codec_type==='video'),a=streams.find(x=>x.codec_type==='audio');
    if(v?.width!==w||v.height!==h||Number(v.nb_frames)!==spec.frames||v.avg_frame_rate!=='24/1'||
      !!a!==spec.hasAudio||(a&&!(Math.abs(Number(a.duration)-spec.duration)<.023)))throw Error('timeline');
    const file=async(path,originalname,mimetype)=>({path,originalname,mimetype,size:(await stat(path)).size});
    const mime=photo===image.path?image.mimetype.toLowerCase():'image/png';
    const extension={'image/png':'png','image/jpeg':'jpg','image/webp':'webp'}[mime];
    if(!extension)throw Error('photo');
    return {...source,bodyReference,referenceFile:await file(photo,'photo.'+extension,mime),
      file:await file(target,'motion.mp4','video/mp4'),release};
  }catch(error){
    await release();
    if(error.canvasMessage)throw error;
    throw Error('Video atau audio E tidak sesuai timeline 24 FPS. Belum dikirim ke RunningHub.');
  }
}

const scaffold=options=>turbo8GraphForInputs({...options,source:{...options.source,akatzRecipe:'turbo8-texture'}});
const incompatible=()=>Error('Pemetaan Tekstur E ke RunningHub tidak sesuai. Task belum dikirim.');
export function directEGraphForInputs(options){
  const {source}=options,{spec,graph}=source.direct;
  const canonical=textureDelivery(graph,spec),expected=directESource(source.direct);
  for(const [k,v] of Object.entries(expected))if(!same(source[k],v))throw incompatible();
  const out=scaffold(options),{segments}=turbo8TemporalPlan(source);
  // Start with the canonical E graph. The RH-only second photo view is
  // attached after all segments are built and never mutates the Vast recipe.
  const keep=new Set([6,7,30,490]);
  for(const {base:b} of segments)for(const offset of [0,9,15])keep.add(b+offset);
  for(const [id,node] of Object.entries(canonical)){
    if(!/^\d+$/.test(id)||keep.has(+id))continue;
    out[id]=structuredClone(node);
  }
  const loader=out[1000];
  delete out[1006];
  for(const [i,s] of segments.entries()){
    const b=s.base,part=canonical['vast_part_'+i].inputs,trim=out[b+14].inputs;
    if(!same(part.images,[String(b+15),0])||trim.batch_index!==part.start_frame||
      trim.length!==part.frame_count||!same(trim.image,canonical[b+15].inputs.image)||
      Number(out[s.seedNode].inputs.expression)!==canonical[b+9].inputs.noise_seed)throw incompatible();
    out[b]=structuredClone(loader);
    Object.assign(out[b].inputs,{skip_first_frames:s.loadStart,frame_load_cap:s.inputFrames,force_rate:24});
    for(const k of [b+1,b+2,b+3])if(!canonical[k])delete out[k];
    if(i){
      // RH's inspected MotionContext only exposes the two length controls.
      // Retain the E latent edge and 5 frames. Do not manufacture widgets.
      const c=out[b+7].inputs;
      if(c.hold!=='pinned'||c.geiru_drop!==false||c.sound_release!==12||
        !same(c.context_latent,[String(segments[i-1].base+11),0])||Number(c.context_length)!==5)throw incompatible();
      delete c.hold;delete c.geiru_drop;delete c.sound_release;
    }
    if(source.hasAudio){
      out[b+5].inputs['ref_video_audios.ref_video_audio_1']=[String(b+4),0];
      out[b+8].inputs.audio=[String(b+(i?17:4)),0];
    }
    const extra=canonical['e_guide_'+i];
    if(extra){
      const slot=String(700000+i),cfg=out[b+10].inputs;
      out[slot]=structuredClone(extra);
      cfg.positive=[slot,0];cfg.negative=[slot,0];
    }
  }
  const visible=source.bodyReference?.scope==='visible_body';
  if(visible!==(source.torsoInput?.version==='visible-body.3')||
      (visible&&!source.bodyReference.active))throw incompatible();
  bindPhotoBodyReference(out,segments,spec,source.bodyReference);
  for(const id of [490,493,496])out[id].inputs.filename_prefix='VANTA_E60_'+id;
  // Keep the PNG prefix so RH replies without a node ID still classify correctly.
  out[5108].inputs.filename_prefix='VANTA_AKATZ_3_FRAME_PNG';
  const result=withOriginalVideoArchive(withIntegratedRife60(out));
  // Only this RunningHub recipe owns the handoff. Follow the actual final
  // IMAGE edge: a single window has no ImageBatch, longer clips can have many.
  const rife=result[INTEGRATED_RIFE_ID],frames=rife.inputs.images;
  if(result[DIRECT_RELEASE_ID]||rife.class_type!=='RIFEInterpolation'||
    !Array.isArray(frames)||frames[1]!==0||!['ImageBatch','ImageCrop'].includes(result[frames[0]]?.class_type))
    throw incompatible();
  result[DIRECT_RELEASE_ID]={class_type:'VRAM_Debug',inputs:{
    image_pass:frames,empty_cache:true,gc_collect:true,unload_all_models:true
  }};
  // Output 0 is a wildcard. Only output 1 passes the decoded images through.
  rife.inputs.images=[DIRECT_RELEASE_ID,1];
  // Keep the reference filename in one place, just like the tested Canvas.
  for(const [id,n] of Object.entries(result)){
    const field=n.class_type==='VHS_LoadAudioUpload'?'audio':n.class_type==='VHS_LoadVideo'&&id!=='1000'?'video':null;
    if(!field)continue;
    result[200]??={class_type:'WidgetToString',inputs:{id:1000,widget_name:'video',return_all:false,
      node_title:'',allowed_float_decimals:2,any_input:['1000',0]}};
    n.inputs[field]=['200',0];
  }
  // This checks actual editor port types as well as the API graph.
  runningHubWorkflowContent(result);
  return result;
}
export function directEPlan(source){
  const graph=directEGraphForInputs({source,imageName:'inspection.png',videoName:'inspection.mp4',
    characterLoraFile:'api-lora-inspection/00000000000000000000000000000000.safetensors',
    turboLoraFile:'api-lora-inspection/11111111111111111111111111111111.safetensors'});
  const plan=integratedRifePlan(turbo8ExecutionPlan({...source,akatzRecipe:'turbo8-texture'}));
  // Report the actual post-fit dimensions, including letterbox on wide photos.
  const view=id=>{
    const {image,...padding}=graph[id].inputs,{width:w,height:h}=graph[image[0]].inputs;
    const width=w??source.referenceWidth,height=h??source.referenceHeight;
    return {content:[width,height],padding,canvas:[width+padding.left+padding.right,height+padding.top+padding.bottom]};
  };
  const anchor=view(32),semanticNode=graph[1005].inputs['ref_images.ref_image_1'][0];
  return {...plan,revision:DIRECT_REVISION,sourceRevision:revision,guideFrames:source.direct.spec.guideFrames,
    ...(source.torsoInput?{torsoInput:source.torsoInput}:{}),
    interpolation:{...plan.interpolation,releaseNode:DIRECT_RELEASE_ID,unloadBeforeRife:true},
    firstFrameGuide:{...plan.firstFrameGuide,padding:anchor.padding,source:'uploaded_photo'},
    textureReference:{anchor,semantic:view(semanticNode),semanticNode},
    bodyReference:source.bodyReference?.active?{active:true,width:source.bodyReference.width,
      height:source.bodyReference.height,node:graph[1005].inputs['ref_images.ref_image_2'][0],
      segments:plan.segments.length}:source.bodyReference??{active:false,reason:'template'},
    workBudget:{...plan.workBudget,targetSeconds:null,modelFrames:source.direct.spec.h3ModelFrames,
      referencePaddingFrames:source.direct.spec.h3Padding},
    sampling:{...plan.sampling,videoShift:graph[8].inputs.shift_video,audioShift:graph[8].inputs.shift_audio},
    outputFrames:source.direct.spec.outputFrames,driverCanvas:source.driverCanvas,hasAudio:source.hasAudio,
    nodeClasses:Object.fromEntries(Object.entries(graph).map(([id,node])=>[id,node.class_type]))};
}
