// Observe progress and final MotionFly output from the accepted task stream.
// Diagnostics never include provider URLs, binary frames, prompts or credentials.
import {akatzNodeClass} from './h3-akatz-motion.js';
import {turbo8NodeClass} from './h3-akatz-turbo8.js';
import {DIRECT_NAME,DIRECT_BODY_NAME,DIRECT_PHOTO_NAME,DIRECT_REVISION,DIRECT_PREVIOUS_REVISION,DIRECT_FIRST_REVISION,DIRECT_RELEASE_ID} from './h3-akatz-direct-e.js';
import {REMAKE_REVISION,REMAKE_PREVIOUS_REVISION,REMAKE_LEGACY_REVISION,remakeNodeClass} from './h3-akatz-remake.js';
import {isMotionFlyWorkflow} from './motionfly-hd-workflow.js';
const BASE_NODES={1:'UNETLoader',2:'CLIPLoader',3:'VAELoader',4:'VAELoader',5:'LoraLoaderModelOnly',
  6:'LoraLoaderModelOnly',7:'LoraLoaderModelOnly',8:'MiniMaxH3SigmaShift',30:'LoadImage',
  31:'ImagePadForOutpaint',40:'KSamplerSelect',41:'BasicScheduler',49:'ImageBatchMulti',
  50:'VHS_LoadAudioUpload',490:'VHS_VideoCombine'};
const WINDOW_NODES=['VHS_LoadVideo','ImageFromBatch','RepeatImageBatch','ImageBatch',
  'MiniMaxH3ReferenceToVideo','MiniMaxH3AddGuide','ImageFromBatch','MiniMaxH3AddGuide',
  'RandomNoise','CFGGuider','SamplerCustomAdvanced','VAEDecode','ImageFromBatch','ImageCrop'];
export function h3NodeClass(node,plan){
  if([DIRECT_REVISION,DIRECT_PREVIOUS_REVISION,DIRECT_FIRST_REVISION,'akatz-texture-native-vae-control-v1'].includes(plan?.revision))return plan.nodeClasses?.[String(node)]||null;
  if([REMAKE_REVISION,REMAKE_PREVIOUS_REVISION,REMAKE_LEGACY_REVISION].includes(plan?.revision))return remakeNodeClass(node,plan);
  const turboNode=turbo8NodeClass(node,plan);
  if(turboNode)return turboNode;
  if(/^akatz-native-1080-v[12345678]$/.test(String(plan?.revision)))return akatzNodeClass(node,plan);
  if(!/^motion-transfer-native-1080-v[123456]$/.test(String(plan?.revision)))return null;
  if(plan.inferenceProfile==='native-photo-inventory-check')return ({30:'LoadImage',85:'CLIPLoader',86:'TextGenerate',495:'SaveText'})[node]||null;
  if(['native-fun-pose4-caption','native-fun-pose8-caption','native-fun-retarget4-caption','native-fun-retarget4-visual','native-fun-retarget4-face-performance','native-fun-retarget4-face-guard','native-fun-global4-face-attributes','native-fun-global8-face-attributes','native-fun-global4-warm-photo','native-fun-global4-face128','native-fun-global4-face128-keypoints'].includes(plan.inferenceProfile)){
    const globals={1:'UNETLoader',2:'CLIPLoader',3:'VAELoader',4:'VAELoader',6:'LoraLoaderModelOnly',13:'ModelPatchLoader',
      8:'MiniMaxH3SigmaShift',9:'ModelAttentionBackend',10:'BlockSparseAttention',16:'CheckpointLoaderSimple',17:'UNETLoader',30:'LoadImage',31:'ImagePadForOutpaint',40:'KSamplerSelect',
      49:'ImageBatchMulti',50:'VHS_LoadAudioUpload',60:'VHS_LoadVideo',61:'ImageScale',62:'RTDETR_detect',63:'SDPoseKeypointExtractor',
      64:'ImageScale',65:'RTDETR_detect',66:'SDPoseKeypointExtractor',67:'BodyRatioMapperProportionTransfer',68:'SDPoseDrawKeypoints',
      69:'BodyRatioMapperSDPoseRender',70:'ImageFromBatch',71:'ImageFromBatch',72:'ImageBatch',73:'BodyRatioMapperSDPoseRender',
      75:'ImageFromBatch',76:'RTDETR_detect',77:'SDPoseKeypointExtractor',
      78:'SDPoseFaceBBoxes',79:'CropByBBoxes',492:'SaveImage',493:'SaveImage',494:'VHS_VideoCombine',
      80:'GetImageSize',81:'MathExpression|pysssss',82:'ImageScale',
      85:'CLIPLoader',86:'TextGenerate',87:'StringConcatenate',490:'VHS_VideoCombine',495:'SaveText'};
    if(String(node)==='68'&&['native-fun-retarget4-visual','native-fun-retarget4-face-performance','native-fun-retarget4-face-guard','native-fun-global4-face-attributes','native-fun-global8-face-attributes','native-fun-global4-warm-photo','native-fun-global4-face128','native-fun-global4-face128-keypoints'].includes(plan.inferenceProfile))return 'BodyRatioMapperSDPoseRender';
    if(globals[node])return globals[node];
    const n=Number(node),index=Math.floor((n-1000)/30),offset=(n-1000)%30;
    const types=['VHS_LoadVideo','ImageFromBatch','RepeatImageBatch','ImageBatch','ResizeImageMaskNode','RTDETR_detect',
      'SDPoseKeypointExtractor','SDPoseDrawKeypoints','MiniMaxH3FunControlNetApply','MiniMaxH3ReferenceToVideo','BasicScheduler',
      'ImageFromBatch','MiniMaxH3AddGuide','RandomNoise','BasicGuider','SamplerCustomAdvanced','VAEDecode','ImageFromBatch','ImageCrop',
      'ImageFromBatch','ImageFromBatch','RepeatImageBatch','ImageBatch',
      'ImageFromBatch','ImageFromBatch','RepeatImageBatch','ImageBatch'];
    return Number.isSafeInteger(n)&&n>=1000&&index<plan.samplerCount&&offset<types.length?types[offset]:null;
  }
  const character=plan.inferenceProfile==='guide-dmad4-character-caption';
  if(character){
    if(String(node)==='7')return 'RHLoraLoader';
    if(String(node)==='85')return 'CLIPLoader';
    if(String(node)==='86')return 'TextGenerate';
  }
  if(String(node)==='9'&&plan.inferenceProfile==='tara-native')return 'BFSMiniMaxH3NativeTemporal';
  if(String(node)==='9'&&plan.inferenceProfile==='guide-kitchen')return 'ModelAttentionBackend';
  if(character||['guide-sol-focus','guide-dmad4-focus'].includes(plan.inferenceProfile)){
    if(String(node)==='9')return 'ModelAttentionBackend';
    if(String(node)==='10')return 'BlockSparseAttention';
    if(!character&&String(node)==='32')return 'ImageCrop';
  }
  if(BASE_NODES[node])return BASE_NODES[node];
  const n=Number(node),offset=(n-1000)%30,index=Math.floor((n-1000)/30);
  if(character&&Number.isSafeInteger(n)&&index>0&&index<plan.samplerCount){
    if(offset===14)return 'ImageFromBatch';
    if(offset===15)return 'ImageBatch';
  }
  return Number.isSafeInteger(n)&&n>=1000&&index<plan.samplerCount&&offset<WINDOW_NODES.length?
    WINDOW_NODES[offset]:null;
}
export function allowedProgressUrl(value){
  try{
    const url=new URL(value);
    return url.protocol==='wss:'&&!url.username&&!url.password&&(!url.port||url.port==='443')&&
      ['runninghub.ai','runninghub.cn'].some(domain=>url.hostname===domain||url.hostname.endsWith('.'+domain));
  }catch{return false;}
}
// Both status requests and accepted-create replies must resolve the task record.
// Account-only objects lack workflow/plan metadata. Pass no account credentials
// to the observer, and keep optional diagnostics out of paid-task error handling.
export function observeRegisteredH3Progress({taskId,url,registry,monitor}){
  if(!allowedProgressUrl(url))return false;
  try{
    const task=registry.get(String(taskId));
    if(!task||['success','failed'].includes(task.status))return false;
    return monitor.observe({taskId:task.taskId,workflow:task.workflow,
      inputDiagnostics:task.inputDiagnostics,
      ...(task.motionFlyPreviewPrefix?{motionFlyPreviewPrefix:task.motionFlyPreviewPrefix}:{})},url);
  }catch{return false;}
}
// KJNodes reports two comma-grouped byte counts. Never log free-form text.
function vramReadings(output){
  if(!Array.isArray(output?.text)||output.text.length!==1)return;
  const value=output.text[0];
  if(typeof value!=='string'||value.length>48||!/^\d{1,3}(?:,\d{3}){0,5}x\d{1,3}(?:,\d{3}){0,5}$/.test(value))return;
  const [beforeBytes,afterBytes]=value.replaceAll(',','').split('x').map(Number);
  if([beforeBytes,afterBytes].every(n=>Number.isSafeInteger(n)&&n<=2**44))return {beforeBytes,afterBytes};
}
export function createExecutionTrace({taskId,plan,nodeClass=h3NodeClass,now=()=>Date.now(),emit,diagnosticText,nodeOutput}){
  let current=null,startedAt=0,partial=true,lastValue=null,finished=false;
  const send=(event,fields={})=>emit({taskId:String(taskId),event,...fields});
  const nodeId=v=>(typeof v==='string'||typeof v==='number')&&/^\d{1,7}$/.test(String(v))?String(v):null;
  function finishNode(){
    if(current!==null)send('node_end',{node:current,nodeClass:nodeClass(current,plan),
      observedSeconds:Math.max(0,Math.round((now()-startedAt)/10)/100),partial});
    current=null;lastValue=null;
  }
  function select(node,isPartial){
    if(current===node)return;
    finishNode();current=node;startedAt=now();partial=isPartial;lastValue=null;
    send('node_start',{node,nodeClass:nodeClass(node,plan),partial});
  }
  return {message(raw){
    if(finished||typeof raw!=='string'||raw.length>65536)return;
    let message;try{message=JSON.parse(raw);}catch{return;}
    if(!message||typeof message!=='object'||Array.isArray(message))return;
    const data=message.data&&typeof message.data==='object'&&!Array.isArray(message.data)?message.data:{};
    if(message.type==='executed'&&plan?.revision===DIRECT_REVISION&&nodeId(data.node)===DIRECT_RELEASE_ID&&
      nodeClass(DIRECT_RELEASE_ID,plan)==='VRAM_Debug'){
      const readings=vramReadings(data.output);
      if(readings)send('rife_vram',{node:DIRECT_RELEASE_ID,nodeClass:'VRAM_Debug',...readings});
    }else if(message.type==='executed'&&plan?.inferenceProfile==='native-photo-inventory-check'&&String(data.node)==='495'&&diagnosticText){
      const text=data.output?.text;
      if(Array.isArray(text)&&text.length===1&&typeof text[0]==='string'&&text[0].length>0&&text[0].length<=8000){
        try{diagnosticText({taskId:String(taskId),text:text[0]});}catch{}
      }
    }else if(message.type==='executed'&&nodeOutput){
      const node=nodeId(data.node);
      if(node)try{nodeOutput({node,output:data.output});}catch{}
    }else if(message.type==='executing'){
      if(data.node===null){finishNode();return;}
      const node=nodeId(data.node);if(node)select(node,false);
    }else if(message.type==='progress'){
      const node=data.node===undefined?current:nodeId(data.node);
      if(!node||!Number.isFinite(data.value)||!Number.isFinite(data.max)||
        data.value<0||data.max<1||data.value>data.max||data.max>100000)return;
      select(node,true);
      if(lastValue===data.value)return;
      lastValue=data.value;
      send('progress',{node,nodeClass:nodeClass(node,plan),value:data.value,max:data.max,
        observedSeconds:Math.max(0,Math.round((now()-startedAt)/10)/100),partial});
    }else if(message.type==='bfs-tara-monitor'){
      const node=nodeId(data.node);
      if(!node||!['evaluating','evaluation_complete'].includes(data.phase)||
        !Number.isSafeInteger(data.evaluation)||data.evaluation<1||data.evaluation>100000)return;
      const fields={node,nodeClass:nodeClass(node,plan),phase:data.phase,evaluation:data.evaluation};
      if(['flash partitions (no compile)','flex (original)','comfy kitchen (experimental)'].includes(data.backend))
        fields.backend=data.backend;
      for(const name of ['motion_rows','packed_rows','duration_seconds','elapsed_seconds'])
        if(Number.isFinite(data[name])&&data[name]>=0&&data[name]<=10000000)fields[name]=data[name];
      send('temporal_evaluation',fields);
    }else if(message.type==='execution_success'||message.type==='execution_error'){
      finishNode();finished=true;send(message.type);
    }
  },close(){if(!finished&&current!==null)partial=true;finishNode();finished=true;},get finished(){return finished;}};
}
function createWorkflowExecutionMonitor({supports,nodeClass,WebSocketImpl=globalThis.WebSocket,log=()=>{},now=()=>Date.now(),diagnosticText,nodeOutput}={}){
  const connections=new Map(),attempts=new Map();
  function close(id){
    const c=connections.get(id);if(!c)return;
    connections.delete(id);c.trace.close();clearTimeout(c.timeout);
    try{c.socket.close();}catch{}
  }
  return {observe(task,url){
    const id=String(task?.taskId||'');
    if(!/^\d{10,25}$/.test(id)||!supports(task)||
      !allowedProgressUrl(url)||typeof WebSocketImpl!=='function'||connections.has(id))return false;
    const previous=attempts.get(id)||{count:0,at:0};
    if(previous.count>=3||now()-previous.at<30000&&previous.count)return false;
    attempts.set(id,{count:previous.count+1,at:now()});
    let socket;try{socket=new WebSocketImpl(url);}catch{log({taskId:id,event:'stream_unavailable'});return false;}
    const trace=createExecutionTrace({taskId:id,plan:task.inputDiagnostics,nodeClass,now,emit:log,diagnosticText,
      nodeOutput:nodeOutput&&((message)=>nodeOutput(task,url,message))});
    const timeout=setTimeout(()=>close(id),2*60*60*1000);timeout.unref?.();
    const connection={socket,trace,timeout};connections.set(id,connection);
    socket.addEventListener('open',()=>log({taskId:id,event:'stream_open'}));
    socket.addEventListener('message',event=>{
      try{trace.message(event.data);}catch{close(id);return;}
      if(trace.finished)close(id);
    });
    socket.addEventListener('error',()=>{log({taskId:id,event:'stream_unavailable'});close(id);});
    socket.addEventListener('close',()=>{if(connections.get(id)===connection){
      connections.delete(id);clearTimeout(timeout);trace.close();
      log({taskId:id,event:'stream_closed'});
    }});
    return true;
  },retain(ids){
    const keep=new Set(ids.map(String));
    for(const id of connections.keys())if(!keep.has(id))close(id);
    for(const id of attempts.keys())if(!keep.has(id))attempts.delete(id);
  },closeAll(){for(const id of connections.keys())close(id);attempts.clear();}};
}
export function createH3ExecutionMonitor(options={}){
  return createWorkflowExecutionMonitor({...options,nodeClass:h3NodeClass,
    supports:task=>task?.workflow===DIRECT_PHOTO_NAME||task?.workflow===DIRECT_NAME||task?.workflow===DIRECT_BODY_NAME||
      /^MiniMax H3 · (?:Motion Control|Akatz V1\.5 Native|Akatz Turbo8)(?: ·|$)/.test(String(task?.workflow))});
}
export function rifeNodeClass(node){return ({1:'VHS_LoadVideo',2:'RIFEInterpolation',3:'VHS_VideoCombine',
  900001:'VHS_VideoCombine',900002:'VHS_SelectFilename',900003:'CompressImages'})[node]||null;}
export function createRifeExecutionMonitor(options={}){
  return createWorkflowExecutionMonitor({...options,nodeClass:rifeNodeClass,
    supports:task=>/^RIFE ·/.test(String(task?.workflow))});
}
export function createMotionFlyExecutionMonitor(options={}){
  return createWorkflowExecutionMonitor({...options,
    supports:task=>isMotionFlyWorkflow(task.workflow)&&Boolean(task.motionFlyPreviewPrefix)});
}

