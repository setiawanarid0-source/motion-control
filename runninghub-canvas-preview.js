import {MOTIONFLY_FINAL_VIDEO_NODE} from './motionfly-hd-workflow.js';

const prefixPattern=/^MotionFly_[a-f0-9]{32}$/;
const videoName=/^[A-Za-z0-9_.-]{1,240}\.mp4$/i;
const cdnHost=/^rh(?:-[a-z0-9]+)*-images(?:-[a-z0-9]+)*\.xiaoyaoyou\.com$/i;
const cosHost=/^rh(?:-[a-z0-9]+)*-images-\d+\.cos\.[a-z0-9-]+\.myqcloud\.com$/i;

function outputVideoUrl(value){
  if(typeof value!=='string'||value.length>4096)return null;
  try{
    const url=new URL(value);
    return url.protocol==='https:'&&!url.username&&!url.password&&!url.port&&!url.hash&&
      url.pathname.split('/').includes('output')?url:null;
  }catch{return null;}
}

export function publishedRunningHubMp4Filename(value){
  const url=outputVideoUrl(value);
  if(!url||!cdnHost.test(url.hostname)&&!cosHost.test(url.hostname))return null;
  const filename=url.pathname.split('/').at(-1);
  return videoName.test(filename)?filename:null;
}

function publishedVideoUrl(value,filename){
  if(typeof value!=='string'||value.length>2048)return null;
  const url=outputVideoUrl(value);
  return url&&!url.search&&cdnHost.test(url.hostname)&&
    url.pathname.endsWith('/'+filename)?url.href:null;
}

export function captureMotionFlyCanvasPreview({node,output},prefix,progressUrl){
  if(node!==MOTIONFLY_FINAL_VIDEO_NODE||!prefixPattern.test(prefix)||!Array.isArray(output?.gifs))return null;
  const clip=output.gifs.find(item=>item?.type==='output'&&item.format==='video/h264-mp4'&&
    typeof item.filename==='string'&&videoName.test(item.filename)&&item.filename.startsWith(prefix+'_'));
  if(!clip)return null;
  const subfolder=clip.subfolder||'';
  if(typeof subfolder!=='string'||subfolder.length>255||
    (subfolder&&!subfolder.split('/').every(folder=>/^[A-Za-z0-9_-]+$/.test(folder))))return null;
  const ticket=new URL(progressUrl).searchParams.get('Rh-Comfy-Auth');
  return {filename:clip.filename,subfolder,ticket,storageUrl:publishedVideoUrl(clip.cos_url,clip.filename)};
}

export async function resolveMotionFlyCanvasPreview(preview,session,http){
  const auth=preview.ticket||session.comfyAuth;
  if(!auth)return null;
  const view=new URL('https://www.runninghub.ai/view');
  view.search=new URLSearchParams({filename:preview.filename,subfolder:preview.subfolder,
    type:'output',format:'video/h264-mp4','Rh-Comfy-Auth':auth}).toString();
  if(session.identify)view.searchParams.set('Rh-Identify',session.identify);
  if(preview.storageUrl)view.searchParams.set('cos_url',preview.storageUrl);
  const get=(url,headers)=>http.request({method:'GET',url,headers:{Accept:'video/mp4',
    Range:'bytes=0-0',...headers},responseType:'stream',timeout:5000,maxRedirects:0,validateStatus:()=>true});
  let response;
  try{
    // Ask the normal editor preview endpoint to authorize and resolve the file.
    // Only the published redirect can become a result in Vanta.
    response=await get(view.href,{Authorization:'Bearer '+session.access});
    if(![301,302,303,307,308].includes(response.status))return null;
    const published=publishedVideoUrl(response.headers?.location,preview.filename);
    if(!published)return null;
    response.data?.destroy?.();
    response=await get(published);
    const mime=String(response.headers?.['content-type']||'').split(';')[0].trim().toLowerCase();
    return [200,206].includes(response.status)&&mime==='video/mp4'?published:null;
  }catch{return null;}
  finally{response?.data?.destroy?.();}
}
