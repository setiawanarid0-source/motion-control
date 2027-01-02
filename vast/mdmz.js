// MDMZ H3 Character Swap v1, https://www.patreon.com/MDMZ/posts/h3-character-172119619
// Source SHA256 8140c43d6743e366e53a3be7d40166e3a9e8ec61ec4ef797f974c5b03701c5fa.
// Resolve the editor's switches to Image background / Normal with automatic photo captioning.
// Keep the source IDs for diagnosis. Vanta owns input timing, output geometry
// and MP4 delivery. The only shared E logic is the photo captioner.
import {isDeepStrictEqual as equal} from 'node:util';
import {readFileSync} from 'node:fs';
import {turbo8PhotoIdentityNodes} from '../h3-akatz-turbo8.js';
import {h3ModelFrames} from '../minimax-h3-motion.js';
import {photoLayout} from './photo-grid.js';
import {models} from './workflow.js';
import {samModel} from './relay.js';
import {textureDelivery} from './original-e.js';
import {connected} from './texture-e.js';

export const mdmzProfile='mdmz-v1';
export const previousMdmzRevision='mdmz-h3-v1.1+vast-rife60.1';
export const mdmzRevision='mdmz-h3-v1.2+vast-rife60.1';
export const mdmzPromptMode='qwen-photo-v1';
export const mdmzSpec=spec=>spec?.eProfile===mdmzProfile &&
  [mdmzRevision,previousMdmzRevision].includes(spec.revision);
const caption=turbo8PhotoIdentityNodes();
const photoEncoder=models.find(m=>m.path==='text_encoders/'+caption[85].inputs.clip_name);
export const mdmzModels=[...models.slice(0,4),samModel,photoEncoder];
const file=i=>mdmzModels[i].path.split('/').at(-1);
const rife=JSON.parse(readFileSync(new URL('../workflows/rife60-api.json',import.meta.url)))['2'].inputs;

// Node 910 and the six RegexReplace operations in their original order.
// Keep the MDMZ sections fixed. Only the description within Subject 1 varies.
const defaultPrompt=`subject_definitions:
<Subject 1> is the adult person shown in <Picture 1>, with the exact face, skin tone, hairstyle, body proportions and complete outfit from that image.
<Video 1> is the source clip; use its performer's motion, timing and camera movement.
<Audio 1> is the source soundtrack.

summary:
[reference generation] From the very first frame, <Subject 1> fully replaces the performer in <Video 1> and performs the same actions with the same timing for the entire clip.

retention_analysis:
<Subject 1>: attribute_transfer - transfer the face, hairstyle, outfit and body proportions consistently to every frame.
<Video 1>: partially_preserved - preserve the performer's action, pose, timing and camera movement; do not preserve the original performer's face, makeup or face paint, hair, hair accessories, clothing or props.
<Audio 1>: reference - keep the timing and ambience of the source audio.

detailed_description:
Photorealistic, continuous shot.
[Shot 1] <Subject 1>, already fully transformed in the opening frame, performs the exact movement from <Video 1>. The camera follows the same path and framing as <Video 1>. Stable face, stable outfit, natural body motion, no identity drift, no morphing, no duplicated limbs.

overall_soundscape:
Natural ambience and physical sounds matching the source clip. No invented dialogue.

non_diegetic_music:
N/A`;
const rules=[
  [1010,"^\\s*```[a-zA-Z]*\\s*$","",true,true,false,0],
  [1011,"^[\\s*#_`]*subject[_ ]definitions[\\s*_`]*:[ \\t*]*","subject_definitions:\\n",true,true,false,0],
  [1012,"^[\\s*#_`]*retention[_ ]analysis[\\s*_`]*:[ \\t*]*","retention_analysis:\\n",true,true,false,0],
  [963,"^[ \\t>*_`#]*subject[ _]definitions[ \\t*_`]*:[*_`]*","subject_definitions:\nBackground rule: <Subject 1> appears in the environment shown in <Picture 1>; keep that background, setting and lighting. Use <Video 1> only for motion, timing and camera movement; ignore its background and setting. Light <Subject 1> exactly as in <Picture 1>. Do not bring any coloured lights, haze, smoke or effects from <Video 1> into the scene.\nFraming rule: start from the framing, shot size and lens of <Picture 1>, and apply the camera movement of <Video 1> relative to that framing. Keep <Subject 1>'s full body in frame whenever the action needs it.",true,true,false,1],
  [964,"^[ \\t>*_`#]*retention[ _]analysis[ \\t*_`]*:[*_`]*","retention_analysis:\nEnvironment: taken from <Picture 1> - keep the background, setting and lighting of <Picture 1>; do not reproduce the setting of <Video 1>.",true,true,false,1],
  [995,"Setting\\s+in\\s+<Video\\s*1>\\s*:[^\\n]*\\n?|(Scene\\s+lighting|Framing)\\s+on\\s+the\\s+performer\\s+in\\s+<Video\\s*1>\\s*:.*?(?=\\n\\s*\\n|(Scene\\s+lighting|Framing)\\s+on\\s+the\\s+performer|\\Z)","",true,false,true,0],
];

const invalid=message=>Object.assign(Error(message),{status:400});
function photoPrompt(node,photo,hasAudio){
  // Use E's exact model, decoding settings and visible-appearance instructions.
  // The same original photo is also passed directly to H3. Never caption the video.
  const clip=node(85,caption[85].class_type,{...caption[85].inputs});
  const description=node(86,caption[86].class_type,{...caption[86].inputs,clip,image:photo});
  // Flatten model prose so it cannot supply new H3 sections or reference tags.
  const line=node(88,'RegexReplace',{string:description,regex_pattern:'[\\s<>]+',
    replace:' ',case_insensitive:false,multiline:false,dotall:false,count:0});
  const split=defaultPrompt.indexOf('\n<Video 1>');
  const subject=node(87,'StringConcatenate',{string_a:defaultPrompt.slice(0,split),
    string_b:line,delimiter:' '});
  const rest=defaultPrompt.slice(split);
  return node(910,'StringConcatenate',{string_a:subject,delimiter:'',
    string_b:hasAudio?rest:rest.replace(/^<Audio 1>.*\n/gm,'')});
}

function compile(source,mdmzResolution){
  if(![720,1080].includes(mdmzResolution))throw invalid('Pilih 720p atau 1080p untuk MDMZ.');
  const {photoWidth,photoHeight,sourceWidth,sourceHeight,frames,hasAudio}=source;
  if(!Number.isSafeInteger(frames)||frames<6||frames>362)
    throw invalid('MDMZ menerima 6–362 frame pada 24 FPS (sekitar 0,25–15 detik). Video tidak dipotong otomatis.');
  if(typeof hasAudio!=='boolean'||![sourceWidth,sourceHeight].every(n=>Number.isFinite(n)&&n>0))
    throw invalid('Metadata video MDMZ tidak lengkap.');
  // Resolve 501 for the actual photo, not the demo's fixed portrait preset.
  // Render at the chosen size on H3's 32-pixel grid, then remove only the
  // excess at the edges. Never resize the decoded video to fake a larger job.
  photoLayout(photoWidth,photoHeight);
  const size=n=>2*Math.round(n*mdmzResolution/(2*Math.min(photoWidth,photoHeight)));
  const grid=photoLayout(size(photoWidth),size(photoHeight));
  const length=h3ModelFrames(frames);
  const spec={revision:mdmzRevision,eProfile:mdmzProfile,mdmzResolution,mdmzPromptMode,
    classMarket:true,directE:true,photoGrid:true,native1080:mdmzResolution===1080,...grid,
    photoWidth,photoHeight,sourceWidth,sourceHeight,
    driverWidth:Math.max(1,Math.round(sourceWidth)),driverHeight:Math.max(1,Math.round(sourceHeight)),
    frames,hasAudio,duration:frames/24,outputFrames:Math.floor(frames*5/2),fps:60,
    h3Segments:1,peakFrames:length,h3ModelFrames:length,h3Padding:length-frames,
    motionBytes:samModel.bytes+photoEncoder.bytes,photoEncoderBytes:photoEncoder.bytes};
  const graph={};
  const node=(id,class_type,inputs)=>{
    graph[id]={class_type,inputs};
    return [String(id),0];
  };
  const photo=node(496,'LoadImage',{image:'photo.png'});
  const rate=node(1020,'PrimitiveFloat',{value:24});
  const video=node(970,'VantaMdmzVideo',{video:'guide.mp4',force_rate:rate,
    frame_load_cap:frames,skip_first_frames:0,select_every_nth:1});
  const sam=node(504,'CheckpointLoaderSimple',{ckpt_name:file(4)});
  const person=node(502,'CLIPTextEncode',{clip:['504',1],text:'person'});
  const mask=node(503,'SAM3_Detect',{model:sam,image:video,conditioning:person,
    threshold:0.5,refine_iterations:2,individual_masks:false});
  const inverted=node(457,'ImageInvert',{image:video});
  const width=node(991,'GetImageSize',{image:video});
  const grey=node(992,'EmptyImage',{width,height:['991',1],batch_size:['991',2],color:0x808080});
  const isolated=node(993,'ImageCompositeMasked',{destination:grey,source:inverted,mask,
    x:0,y:0,resize_source:false});
  // The tutorial's 0.20 MP setting applies only to the reference video.
  let guide=node(456,'ImageScaleToTotalPixels',{image:isolated,upscale_method:'nearest-exact',
    megapixels:0.20,resolution_steps:1});
  // For 481 round UP to a valid 17k+5 timeline instead of dropping the
  // end of the clip. Pad after segmentation. Never include fill in RIFE.
  if(spec.h3Padding){
    const last=node(1101,'ImageFromBatch',{image:guide,batch_index:frames-1,length:1});
    const fill=node(1102,'RepeatImageBatch',{image:last,amount:spec.h3Padding});
    guide=node(1103,'ImageBatch',{image1:guide,image2:fill});
  }
  let prompt=photoPrompt(node,photo,hasAudio);
  for(const [id,regex_pattern,replace,case_insensitive,multiline,dotall,count] of rules){
    prompt=node(id,'RegexReplace',{string:prompt,regex_pattern,replace,case_insensitive,multiline,dotall,count});
  }

  const model=node(463,'UNETLoader',{unet_name:file(0),weight_dtype:'default'});
  const clip=node(465,'CLIPLoader',{clip_name:file(1),type:'minimax',device:'default'});
  const vae=node(470,'VAELoader',{vae_name:file(2)});
  const audio_vae=node(474,'VAELoader',{vae_name:file(3)});
  const conditioning=node(464,'MiniMaxH3ReferenceToVideo',{clip,vae,audio_vae,prompt,
    width:grid.nativeWidth,height:grid.nativeHeight,length,ref_image_size:'match',
    'ref_images.ref_image_0':photo,'ref_videos.ref_video_0':guide,
    ...(hasAudio?{'ref_audios.ref_audio_0':['970',2]}:{})});
  const guider=node(466,'BasicGuider',{model,conditioning});
  const noise=node(467,'RandomNoise',{noise_seed:150020260820});
  const sampler=node(468,'KSamplerSelect',{sampler_name:'res_multistep'});
  const sigmas=node(473,'BasicScheduler',{model,scheduler:'simple',steps:20,denoise:1});
  const value=node(469,'SamplerCustomAdvanced',{noise,guider,sampler,sigmas,latent_image:['464',1]});
  const samples=node(1021,'UnloadAllModels',{value});
  const image=node(472,'VAEDecode',{samples,vae});
  const images=node(1104,'ImageCrop',{image,width:grid.width,height:grid.height,x:grid.padLeft,y:grid.padTop});
  const segments=node('vast_part_0','VantaStoreSegment',{images,next_start:0,start_frame:0,frame_count:frames});
  node(490,'VantaRifeEncode',{segments,frames,output_frames:spec.outputFrames,audio:hasAudio,
    crf:12,model_name:rife.model_name,batch_size:rife.batch_size});
  connected(graph);
  return {spec,graph};
}

export function mdmzQuote(staged,mdmzResolution,manualPrompt){
  if(manualPrompt!==undefined)throw invalid('MDMZ membuat prompt otomatis dari foto. Muat ulang halaman.');
  // Verify the shared upload plan against its compiler. Only source metadata is used.
  textureDelivery(staged.graph,staged.spec);
  const plan=compile(staged.spec,mdmzResolution);
  for(const key of ['inputBytes','photoName','videoName'])
    if(staged.spec[key]!==undefined)plan.spec[key]=staged.spec[key];
  return plan;
}

export function mdmzDelivery(graph,spec,smallGpu=false){
  const expected=compile(spec,spec.mdmzResolution);
  if(['mdmzPrompt','originalE','visualProfile','sceneGuide','motionGuide','anchorFrame','samBytes','nativeResolution']
      .some(key=>spec[key]!==undefined)||
      Object.entries(expected.spec).some(([key,v])=>!equal(spec[key],v))||!equal(graph,expected.graph))
    throw invalid('Graf atau pengaturan MDMZ berubah. Cari GPU lagi.');
  if(smallGpu)expected.graph[490].inputs.batch_size=1;
  return expected.graph;
}
