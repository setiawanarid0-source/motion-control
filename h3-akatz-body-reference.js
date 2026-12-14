// RunningHub E60 only. A second still reference can describe the same body
// without locking a pose at a seam. It must never read a frame of the driver.
import {execFile} from 'node:child_process';
import {promisify} from 'node:util';
import {fileURLToPath} from 'node:url';
import {identityModel} from './h3-identity-focus.js';

const run=promisify(execFile);
const script=fileURLToPath(new URL('./scripts/h3-face-focus.py',import.meta.url));
const cap=512*512;
const skip=reason=>({active:false,reason});
const clamp=(n,high)=>Math.max(0,Math.min(n,high));

// YuNet estimates a single face, not body landmarks. Allow room for the
// shoulders, waist, and an off-centre head. Skip tight headshots and ambiguous
// detections instead of taking a fixed band from every portrait.
export function bodyView(face,width,height){
  if(!face)return skip('no_single_face');
  const {box,size,confidence}=face;
  if(!Array.isArray(box)||box.length!==4||!box.every(Number.isFinite)||
    size?.[0]!==width||size?.[1]!==height||!Number.isFinite(confidence)||confidence<.8||confidence>1)
    return skip('uncertain');
  const [x,y,w,h]=box,cx=x+w/2,top=Math.ceil(y+h);
  if(w<40||h<48||cx<0||cx>=width||top<0||y<-.2*h||x<-.2*w||x+w>width+.2*w||
    w/h<.45||w/h>1.35||width<1.85*w||height-top<1.5*h)return skip('insufficient_area');
  const span=Math.min(width,Math.max(3.35*w,2.45*h)),depth=Math.min(height-top,2.55*h);
  // The native encoder rounds each dimension to 32. Use a common integer
  // factor for the crop so that even the smaller copy has exactly its ratio.
  const scale=Math.min(1,Math.sqrt(cap/(span*depth)));
  const nx=Math.floor(span*scale/32),ny=Math.floor(depth*scale/32);
  if(nx<4||ny<4)return skip('insufficient_area');
  const unit=scale===1?32:Math.floor(Math.min(span/nx,depth/ny));
  const cw=unit*nx,ch=unit*ny;
  const left=clamp(Math.round(cx-cw/2),width-cw);
  return {active:true,crop:{x:left,y:top,width:cw,height:ch},width:32*nx,height:32*ny};
}

export async function photoBodyReference(path,spec){
  try{
    const model=await identityModel();
    const {stdout}=await run(process.env.VANTA_MEDIA_PYTHON||'python3',[script,path,model,'--bounds'],
      {timeout:8000,maxBuffer:4096,env:{...process.env,OPENBLAS_NUM_THREADS:'1',OMP_NUM_THREADS:'1'}});
    const {face,reason}=JSON.parse(stdout);
    return reason?skip('detector_unavailable'):bodyView(face,spec.photoWidth,spec.photoHeight);
  }catch{return skip('detector_unavailable');}
}

// Trial only. Bounds come from the oriented, unmodified still. The second
// view must include both sides and the lowest visible part of the person.
// Search the encoder grid for an enclosing crop with exactly the same ratio.
export function visibleBodyView(bounds,width,height){
  if(!Array.isArray(bounds)||bounds.length!==4||!bounds.every(v=>Number.isFinite(v)&&v>=0&&v<=1)||
      ![width,height].every(n=>Number.isSafeInteger(n)&&n>0)||
      bounds[0]>=bounds[2]||bounds[1]>=bounds[3])return skip('invalid_bounds');
  const x=Math.floor(bounds[0]*width),y=Math.floor(bounds[1]*height);
  const w=Math.ceil(bounds[2]*width)-x,h=Math.ceil(bounds[3]*height)-y;
  let best=null,score=-1;
  for(let nx=4;nx<=64;nx++)for(let ny=4;nx*ny<=cap/(32*32);ny++){
    const unit=Math.max(32,Math.ceil(w/nx),Math.ceil(h/ny));
    const cw=unit*nx,ch=unit*ny;
    if(cw>width||ch>height)continue;
    const value=w*h/(cw*ch)+.18*(nx*ny*32*32)/cap;
    if(value<=score)continue;
    score=value;
    best={active:true,scope:'visible_body',width:nx*32,height:ny*32,
      crop:{x:clamp(Math.floor(x+(w-cw)/2),width-cw),y:clamp(Math.floor(y+(h-ch)/2),height-ch),
        width:cw,height:ch}};
  }
  return best??skip('unrepresentable_body_crop');
}

export function bindPhotoBodyReference(graph,segments,spec,view){
  if(!view?.active)return;
  const {crop,width,height}=view;
  if(!crop||![crop.x,crop.y,crop.width,crop.height,width,height].every(Number.isSafeInteger)||
      crop.x<0||crop.y<0||crop.x+crop.width>spec.photoWidth||crop.y+crop.height>spec.photoHeight||
      width<128||height<128||width%32||height%32||width*height>cap||
      crop.width<width||crop.height<height||crop.width*height!==crop.height*width||
      graph[35]||graph[36]||graph[30]?.class_type!=='LoadImage')
    throw Error('Area acuan tubuh tidak valid. Task belum dikirim.');
  graph[35]={class_type:'ImageCrop',inputs:{image:['30',0],...crop}};
  const resize=crop.width>width;
  if(resize)graph[36]={class_type:'ImageScale',inputs:{image:['35',0],upscale_method:'area',width,height,crop:'disabled'}};
  for(const {base} of segments){
    const ref=graph[base+5];
    if(ref?.class_type!=='MiniMaxH3ReferenceToVideo'||!ref.inputs['ref_images.ref_image_1']||
        ref.inputs['ref_images.ref_image_2']||!ref.inputs['ref_videos.ref_video_1'])
      throw Error('Sambungan acuan tubuh tidak valid. Task belum dikirim.');
    ref.inputs['ref_images.ref_image_2']=[resize?'36':'35',0];
  }
  // Keep the primary photo, photo caption and performance instructions intact.
  const appearance=view.scope==='visible_body'
    ? 'Use the whole person in <Picture 1> throughout. <Picture 2> shows the same person from the neck down. '+
      'Keep the visible shoulders, arms, torso, waist, hips, clothing, skin and body proportions of this person through every movement. '
    : 'Use <Picture 2> as a detail of the same person in <Picture 1>. '+
      'Preserve the visible shoulder-to-waist proportions, silhouette, skin markings and garment edges of this person as the body moves. ';
  graph[87].inputs.string_a=appearance+
    'Do not copy tattoos, markings or body proportions from <Video 1>. The crop does not set the pose or framing. '+
    graph[87].inputs.string_a;
}
