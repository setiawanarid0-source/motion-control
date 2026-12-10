// Owner diagnostic for the prepared, lossless 56-frame texture control.
import {execFile} from 'node:child_process';
import {promisify} from 'node:util';
import {AKATZ_PROFILE} from './h3-akatz-motion.js';
import {runningHubWorkflowContent} from './runninghub-workflow-content.js';
import {withRunningHubVideoOutputs} from './runninghub-video-output.js';

const run=promisify(execFile);
export const VAE_CONTROL_RECIPE='turbo8-vae-control';
export const VAE_CONTROL_REVISION='akatz-texture-native-vae-control-v1';
export const VAE_CONTROL_FILENAME='VANTA_AKATZ_KONTROL_VAE_56F.json';
const width=1088,height=1952,frames=56;
const positions=[0,27,45];
const vaeName='minimax_h3_video_vae_fp16.safetensors';

export async function prepareVaeControl(video,mode,image){
  const {stdout}=await run('ffprobe',['-v','error','-show_streams','-of','json',video.path],{timeout:60000,maxBuffer:262144});
  const streams=JSON.parse(stdout).streams||[],v=streams.find(s=>s.codec_type==='video');
  if(!['standard','plus'].includes(mode)||!v||v.width!==width||v.height!==height||v.r_frame_rate!=='24/1'||
    Number(v.nb_frames)!==frames||!['gbrp','rgb24','bgr24'].includes(v.pix_fmt)||streams.some(s=>s.codec_type==='audio'))
    throw Error('Kontrol VAE memerlukan klip RGB 1088 × 1952, 56 frame, 24 FPS, tanpa audio.');
  // Pass the uploaded RGB bytes directly. The driver's normal H.264 preflight would confound this measurement.
  return {inferenceProfile:AKATZ_PROFILE,file:video,referenceFile:image,totalFrames:frames,fps:24,hasAudio:false,
    duration:frames/24,canvasWidth:width,canvasHeight:height,outputWidth:width,outputHeight:height};
}
export function vaeControlGraph(video){
  const node=(class_type,inputs)=>({class_type,inputs});
  const g={
    3:node('VAELoader',{vae_name:vaeName}),
    1000:node('VHS_LoadVideo',{video,force_rate:0,force_size:'Disabled',custom_width:0,custom_height:0,
      frame_load_cap:frames,skip_first_frames:0,select_every_nth:1,format:'None'}),
    1012:node('VAEEncode',{pixels:['1000',0],vae:['3',0]}),
    1013:node('VAEDecode',{samples:['1012',0],vae:['3',0]}),
    490:node('VHS_VideoCombine',{images:['1013',0],frame_rate:24,loop_count:0,filename_prefix:'VANTA_AKATZ_VAE',
      format:'video/h264-mp4',pix_fmt:'yuv420p',crf:12,pingpong:false,save_metadata:true,trim_to_audio:false,save_output:true}),
    494:node('VHS_SelectFilename',{filenames:['493',0],index:-1}),
    496:node('CompressImages',{'images or video_path':['494',0],filename_prefix:'VANTA_AKATZ_VAE_MP4',image_format:'PNG',password:''})
  };
  g[493]=structuredClone(g[490]);g[493].inputs.save_output=false;
  g[493].inputs.filename_prefix='VANTA_AKATZ_VAE_PREVIEW';
  for(const [start,input] of [[40,'1000'],[50,'1013']]){
    positions.forEach((pos,i)=>{g[start+i]=node('ImageFromBatch',{image:[input,0],batch_index:pos,length:1});});
    g[start+3]=node('ImageBatch',{image1:[String(start),0],image2:[String(start+1),0]});
    g[start+4]=node('ImageBatch',{image1:[String(start+3),0],image2:[String(start+2),0]});
  }
  g[60]=node('EmptyImage',{width:2*width,height,batch_size:3,color:0});
  g[61]=node('ImageCompositeMasked',{destination:['60',0],source:['44',0],x:0,y:0,resize_source:false});
  g[62]=node('ImageCompositeMasked',{destination:['61',0],source:['54',0],x:width,y:0,resize_source:false});
  g[5108]=node('CompressImages',{'images or video_path':['62',0],filename_prefix:'VANTA_AKATZ_3_FRAME_PNG',image_format:'PNG',password:''});
  return g;
}
export function vaeControlPlan(){
  return {revision:VAE_CONTROL_REVISION,inferenceProfile:AKATZ_PROFILE,frames,fps:24,canvas:[width,height],
    output:[width,height],vae:vaeName,samplerCount:0,frameDiagnostics:{zipNode:'5108',positions,pairs:['loaded_input','vae_roundtrip']},
    nodeClasses:Object.fromEntries(Object.entries(vaeControlGraph('control.mp4')).map(([id,n])=>[id,n.class_type]))};
}
export function vaeControlEditor(){
  return JSON.parse(runningHubWorkflowContent(withRunningHubVideoOutputs(vaeControlGraph('UPLOAD_CONTROL_56F.mp4'))));
}
