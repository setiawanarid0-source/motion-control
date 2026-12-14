import assert from 'node:assert/strict';
import fs from 'node:fs';
import vm from 'node:vm';
import {rifeProgressMessage} from '../rife-task-progress.js';
import {createExecutionTrace,createH3ExecutionMonitor,createMotionFlyExecutionMonitor,allowedProgressUrl,
  h3NodeClass,observeRegisteredH3Progress} from '../runninghub-execution-trace.js';
import {captureMotionFlyCanvasPreview} from '../runninghub-canvas-preview.js';
import {MOTIONFLY_HD_NAME,MOTIONFLY_LEGACY_ZIP_NAME,MOTIONFLY_FINAL_VIDEO_NODE,
  MOTIONFLY_CANVAS_MP4_SOURCE,MOTIONFLY_ZIP_NODE,isMotionFlyWorkflow,motionFlyRequiresOriginal} from '../motionfly-hd-workflow.js';
import {selectFinalVideoOutput,selectOriginalVideoArchive} from '../runninghub-output.js';
import {validProviderUrl} from '../motion-result-bucket.js';
const plan={revision:'motion-transfer-native-1080-v2',samplerCount:1};
assert.equal(h3NodeClass('1010',plan),'SamplerCustomAdvanced');
assert.equal(h3NodeClass('1004',plan),'MiniMaxH3ReferenceToVideo');
assert.equal(h3NodeClass('1040',plan),null);
assert.equal(h3NodeClass('1010',{}),null);
assert.equal(h3NodeClass('9',{...plan,inferenceProfile:'tara-native'}),'BFSMiniMaxH3NativeTemporal');
assert.equal(h3NodeClass('9',{...plan,inferenceProfile:'guide-kitchen'}),'ModelAttentionBackend');
assert.equal(h3NodeClass('10',{...plan,inferenceProfile:'guide-sol-focus'}),'BlockSparseAttention');
assert.equal(h3NodeClass('32',{...plan,inferenceProfile:'guide-sol-focus'}),'ImageCrop');
assert.equal(h3NodeClass('1010',{...plan,revision:'motion-transfer-native-1080-v4'}),'SamplerCustomAdvanced');
assert.equal(h3NodeClass('1010',{...plan,revision:'motion-transfer-native-1080-v5'}),'SamplerCustomAdvanced');
const character={revision:'motion-transfer-native-1080-v6',inferenceProfile:'guide-dmad4-character-caption',samplerCount:3};
for(const [node,type] of Object.entries({7:'RHLoraLoader',9:'ModelAttentionBackend',10:'BlockSparseAttention',85:'CLIPLoader',86:'TextGenerate',
  1010:'SamplerCustomAdvanced',1036:'ImageFromBatch',1044:'ImageFromBatch',1045:'ImageBatch',1074:'ImageFromBatch',1075:'ImageBatch'}))
  assert.equal(h3NodeClass(node,character),type,'Production character node '+node+' must remain observable');
assert.equal(h3NodeClass('1105',character),null,'Never classify a non-existent continuation window');
for(const url of ['wss://www.runninghub.ai/ws?token=private','wss://worker.runninghub.cn/ws'])assert.ok(allowedProgressUrl(url));
for(const url of ['ws://www.runninghub.ai/ws','wss://127.0.0.1/ws','wss://runninghub.ai.attacker.invalid/ws',
  'wss://user:secret@www.runninghub.ai/ws','wss://www.runninghub.ai:8080/ws'])assert.ok(!allowedProgressUrl(url));
let clock=0;const events=[];
const trace=createExecutionTrace({taskId:'2113333333333333333',plan,now:()=>clock,emit:x=>events.push(x)});
const send=(type,data)=>trace.message(JSON.stringify({type,data}));
trace.message(new Uint8Array([0,1,2]));trace.message('not-json');
for(const invalid of ['null','[]','true','42','{"type":"executing","data":{"node":{"toString":"private"}}}'])
  assert.doesNotThrow(()=>trace.message(invalid),'Malformed provider messages must not crash the web service');
send('executing',{node:'1004',prompt:'must not be logged'});
send('bfs-tara-monitor',{node:'9',phase:'evaluating',evaluation:1,backend:'flash partitions (no compile)',
  motion_rows:100,packed_rows:1000,prompt:'private-reference',url:'private-url'});
const telemetry=events.find(e=>e.event==='temporal_evaluation');
assert.equal(telemetry.packed_rows,1000);
assert.ok(!JSON.stringify(telemetry).includes('private'));
clock=5000;send('executing',{node:'1010'});
clock=8000;send('progress',{node:'1010',value:1,max:8,secret:'private'});
send('progress',{node:'1010',value:1,max:8});
clock=20000;send('executing',{node:'1011'});
clock=21000;send('execution_success',{outputs:['private-url']});
assert.equal(events.filter(x=>x.event==='progress').length,1,'Duplicate progress must not flood logs');
assert.deepEqual(events.filter(x=>x.event==='node_end').map(x=>[x.node,x.observedSeconds,x.partial]),
  [['1004',5,false],['1010',15,false],['1011',1,false]]);
assert.ok(!JSON.stringify(events).includes('private'));assert.ok(!JSON.stringify(events).includes('prompt'));
// A connection made mid-node must not claim the entire node's elapsed time.
const partial=[];clock=100;
const joined=createExecutionTrace({taskId:'2113333333333333333',plan,now:()=>clock,emit:x=>partial.push(x)});
joined.message(JSON.stringify({type:'progress',data:{node:'1010',value:4,max:8}}));
clock=10100;joined.message(JSON.stringify({type:'execution_success',data:{}}));
assert.equal(partial.find(x=>x.event==='node_end').partial,true);
assert.equal(partial.find(x=>x.event==='node_end').observedSeconds,10);
const interrupted=[];clock=0;
const disconnected=createExecutionTrace({taskId:'2113333333333333333',plan,now:()=>clock,emit:e=>interrupted.push(e)});
disconnected.message(JSON.stringify({type:'executing',data:{node:'1010'}}));clock=300000;disconnected.close();
assert.equal(interrupted.find(e=>e.event==='node_end').partial,true,'A mid-sampler connection close is not a completed sampler measurement');
assert.equal(interrupted.find(e=>e.event==='node_end').observedSeconds,300);
class Socket{
  static instances=[];
  constructor(url){this.url=url;this.listeners={};this.closed=false;Socket.instances.push(this);}
  addEventListener(name,fn){this.listeners[name]=fn;}
  close(){this.closed=true;}
}
const logs=[],monitor=createH3ExecutionMonitor({WebSocketImpl:Socket,log:x=>logs.push(x),now:()=>clock});
const task={taskId:'2113333333333333333',workflow:'MiniMax H3 · Motion Control · 1080p',inputDiagnostics:plan};
const url='wss://www.runninghub.ai/ws?token=do-not-log';
assert.equal(monitor.observe(task,url),true);assert.equal(monitor.observe(task,url),false);
Socket.instances[0].listeners.open();
Socket.instances[0].listeners.message({data:JSON.stringify({type:'progress',data:{node:'1010',value:3,max:8}})});
assert.ok(!JSON.stringify(logs).includes('do-not-log'));
monitor.retain([]);assert.equal(Socket.instances[0].closed,true);
assert.equal(monitor.observe({...task,workflow:'Other workflow'},url),false);
monitor.closeAll();
const akatzMonitor=createH3ExecutionMonitor({WebSocketImpl:Socket,now:()=>clock});
assert.equal(akatzMonitor.observe({...task,workflow:'MiniMax H3 · Akatz V1.5 Native · 1080p',
  inputDiagnostics:{revision:'akatz-native-1080-v1',samplerCount:1}},url),true,
  'Akatz must receive the same read-only node timing stream as existing H3');
akatzMonitor.closeAll();
const motionFlyTask={taskId:'2113333333333333341',workflow:MOTIONFLY_HD_NAME,
  motionFlyPreviewPrefix:'MotionFly_'+'a'.repeat(32),status:'running'};
const previewCandidates=[];
const canvasMonitor=createMotionFlyExecutionMonitor({WebSocketImpl:Socket,
  nodeOutput:(task,progressUrl,message)=>{
    const preview=captureMotionFlyCanvasPreview(message,task.motionFlyPreviewPrefix,progressUrl);
    if(preview)previewCandidates.push(preview.filename);
  }});
assert.ok(observeRegisteredH3Progress({registry:{get:()=>motionFlyTask},
  taskId:motionFlyTask.taskId,url,monitor:canvasMonitor}));
const canvasSocket=Socket.instances.at(-1);
const motionFlyFilename=motionFlyTask.motionFlyPreviewPrefix+'_00001-audio.mp4';
const canvasOutput=node=>JSON.stringify({type:'executed',data:{node,output:{gifs:[
  {filename:motionFlyFilename,format:'video/h264-mp4',type:'output'}
]}}});
canvasSocket.listeners.message({data:canvasOutput('493')});
assert.deepEqual(previewCandidates,[]);
canvasSocket.listeners.message({data:canvasOutput('490')});
canvasSocket.listeners.message({data:JSON.stringify({type:'execution_success',data:{}})});
assert.deepEqual(previewCandidates,[motionFlyFilename]);
assert.equal(canvasSocket.closed,true);
canvasMonitor.closeAll();
// The browser polls with an account-only credential object. Exercise the actual
// status function and verify tracing resolves the task's workflow and node plan.
const source=fs.readFileSync(new URL('../server.js',import.meta.url),'utf8');
const selectorSource=source.slice(source.indexOf('function selectTaskVideoOutput('),source.indexOf('function writeTaskState('));
const statusSource=source.slice(source.indexOf('async function runningHubTaskState('),source.indexOf('let monitorBusy=false;'));
const received=[];
const stored={...task,key:'private-task-key',accountId:'private-account-id',status:'running'};
let providerReply={code:804,data:{netWssUrl:url}};
let lookups=0;
let archiveClassifications=0;
const registry={get(id){lookups++;assert.equal(id,task.taskId);return stored;}};
const observer={observe(item,progress){received.push({item,progress});return true;}};
const observe=(taskId,url)=>observeRegisteredH3Progress({taskId,url,registry,monitor:observer});
const state=vm.runInNewContext(selectorSource+statusSource+';runningHubTaskState',{
  rhJson:async()=>providerReply,observeH3Progress:observe,rifeProgressMessage,
  MOTIONFLY_HD_NAME,MOTIONFLY_FINAL_VIDEO_NODE,MOTIONFLY_CANVAS_MP4_SOURCE,isMotionFlyWorkflow,
  MOTIONFLY_ZIP_NODE,motionFlyRequiresOriginal,
  selectFinalVideoOutput,selectOriginalVideoArchive,validProviderUrl,
  providerExecutionSeconds:()=>1067,
  classifyOutputArchives:async outputs=>{archiveClassifications++;return outputs;},
  taskRegistry:{get(){return stored;}}
});
assert.equal((await state(task.taskId,{key:'private-task-key'},'private-account-id')).state,'running');
assert.equal(received.length,1);
assert.deepEqual(received[0].item,task);
assert.ok(!JSON.stringify(received[0].item).includes('private'));
providerReply={code:0,data:[],resultStatus:'PENDING_SETTLEMENT',taskCostTime:1067,msg:'Settlement pending'};
const pending=await state(task.taskId,{key:'private-task-key'},'private-account-id');
assert.equal(pending.state,'waiting_output');
assert.equal(pending.providerStatus,'PENDING_SETTLEMENT');
assert.equal(pending.providerRuntimeSeconds,1067);
assert.equal(pending.outputs,undefined);
// Accepted-create observation is within the post-registration, protected path.
const accepted=source.slice(source.indexOf('let trackingRegistered=false;'),source.indexOf('let referencesStored=false;'));
assert.ok(accepted.indexOf('trackingRegistered=true;')<accepted.indexOf('observeH3Progress(task.taskId,task.netWssUrl)'));
assert.ok(accepted.includes('if(trackingRegistered)observeH3Progress(task.taskId,task.netWssUrl);'));
assert.equal(observe(task.taskId,'wss://attacker.invalid/ws'),false);
assert.equal(lookups,1,'Untrusted progress URLs must not trigger task lookup');
stored.status='success';assert.equal(observe(task.taskId,url),false);
assert.equal(received.length,1,'Completed tasks must not open a progress stream');
assert.doesNotThrow(()=>observeRegisteredH3Progress({taskId:task.taskId,url,
  registry:{get(){throw Error('vault unavailable');}},monitor:observer}));
stored.status='running';
assert.equal(observeRegisteredH3Progress({taskId:task.taskId,url,registry,
  monitor:{observe(){throw Error('optional diagnostics unavailable');}}}),false,
  'Observer failure cannot fail an accepted paid submission');

const finalOutput={fileType:'mp4',fileUrl:'https://rh-hk-images.xiaoyaoyou.com/owner/output/final.mp4',nodeId:'490'};
const legacyZip={fileType:'zip',fileUrl:'https://rh-hk-images.xiaoyaoyou.com/owner/output/archive.zip',nodeId:'496'};
stored.workflow=MOTIONFLY_HD_NAME;
providerReply={code:0,data:[legacyZip,finalOutput]};
const completed=await state(task.taskId,{key:stored.key},stored.accountId);
assert.equal(completed.state,'success');
assert.equal(completed.outputs.length,1);
assert.equal(completed.outputs[0].fileUrl,finalOutput.fileUrl);
assert.equal(archiveClassifications,0);
providerReply={code:0,data:[legacyZip]};
assert.equal((await state(task.taskId,{key:stored.key},stored.accountId)).state,'waiting_output');
stored.resultArchiveExpected=true;
for(const archive of [legacyZip,{...legacyZip,nodeId:null,fileType:'application/zip',
  fileUrl:'https://rh-hk-images.xiaoyaoyou.com/owner/output/archive?signature=fixture'}]){
  providerReply={code:0,data:[finalOutput,archive]};
  const released=await state(task.taskId,{key:stored.key},stored.accountId);
  assert.equal(released.state,'success');
  assert.deepEqual([...released.outputs].map(output=>output.fileUrl),[archive.fileUrl]);
}
for(const data of [[finalOutput],[finalOutput,{...legacyZip,nodeId:'494'}]]){
  providerReply={code:0,data};
  assert.equal((await state(task.taskId,{key:stored.key},stored.accountId)).state,'waiting_output');
}
providerReply={code:0,data:[legacyZip,finalOutput],resultStatus:'PENDING_SETTLEMENT',taskCostTime:1067};
assert.equal((await state(task.taskId,{key:stored.key},stored.accountId)).providerStatus,'PENDING_SETTLEMENT');
providerReply={code:0,data:[legacyZip]};
stored.workflow=MOTIONFLY_LEGACY_ZIP_NAME;
assert.equal((await state(task.taskId,{key:stored.key},stored.accountId)).state,'success');
assert.equal(archiveClassifications,1);
console.log('PASS: read-only H3 node timing, partial-stream timestamps, binary/privacy guards, trusted WSS destinations and terminal cleanup; no task submission');

// Only the fixed private inventory profile may return its text outside the log.
const captured=[],privateLog=[];
const captionTrace=createExecutionTrace({taskId:'2113333333333333333',plan:{revision:'motion-transfer-native-1080-v6',inferenceProfile:'native-photo-inventory-check'},emit:e=>privateLog.push(e),diagnosticText:e=>captured.push(e)});
const captionEvent=(node,text)=>JSON.stringify({type:'executed',data:{node,output:{text}}});
captionTrace.message(captionEvent('86',['private photo inventory']));
captionTrace.message(captionEvent('495',[{secret:'reject'}]));
captionTrace.message(captionEvent('495',['x'.repeat(8001)]));
assert.equal(captured.length,0);
captionTrace.message(captionEvent('495',['private photo inventory']));
assert.deepEqual(captured,[{taskId:'2113333333333333333',text:'private photo inventory'}]);
assert.ok(!JSON.stringify(privateLog).includes('private photo inventory'));
const ordinaryTrace=createExecutionTrace({taskId:'2113333333333333334',plan:{revision:'motion-transfer-native-1080-v6',inferenceProfile:'native-fun-global4-face-attributes'},emit:e=>privateLog.push(e),diagnosticText:e=>captured.push(e)});
ordinaryTrace.message(captionEvent('495',['must not be captured']));assert.equal(captured.length,1);

// E60 uses its own name and dynamically compiled node map. A missed name
// prevents even a valid stream from opening. No live socket is used here.
const {DIRECT_NAME,DIRECT_BODY_NAME,DIRECT_PHOTO_NAME,DIRECT_REVISION,DIRECT_PREVIOUS_REVISION,DIRECT_FIRST_REVISION}=await import('../h3-akatz-direct-e.js');
const readings=[];
const gateTrace=createExecutionTrace({taskId:task.taskId,plan:{revision:DIRECT_REVISION,nodeClasses:{760059:'VRAM_Debug'}},emit:e=>readings.push(e)});
for(const bad of ['1x2x3','private prompt','1,00x220','1x400\nsecret','2x999,999,999,999,999',null]){
  gateTrace.message(captionEvent('760059',[bad]));
}
gateTrace.message(captionEvent(86,['420x900']));
gateTrace.message(captionEvent(760059,['1,073,741,824x8,589,934,592']));
assert.deepEqual(readings,[{taskId:String(task.taskId),event:'rife_vram',node:'760059',nodeClass:'VRAM_Debug',
  beforeBytes:1073741824,afterBytes:8589934592}]);
for(const [workflow,revision] of [[DIRECT_NAME,DIRECT_FIRST_REVISION],[DIRECT_NAME,DIRECT_PREVIOUS_REVISION],[DIRECT_NAME,DIRECT_REVISION],[DIRECT_BODY_NAME,DIRECT_REVISION],[DIRECT_PHOTO_NAME,DIRECT_REVISION]]){
  const records=[],watch=createH3ExecutionMonitor({WebSocketImpl:Socket,now:()=>clock,log:r=>records.push(r)});
  const inputDiagnostics={revision,nodeClasses:{1051:'SamplerCustomAdvanced',760060:'RIFEInterpolation'}};
  assert.equal(watch.observe({...task,workflow,inputDiagnostics},url),true);
  const socket=Socket.instances.at(-1);
  const fire=(type,node)=>socket.listeners.message({data:JSON.stringify({type,data:{node}})});
  fire('executing','1051');clock+=3200;fire('executing','760060');clock+=450;fire('execution_success',null);
  assert.deepEqual(records.filter(r=>r.event==='node_end').map(r=>[r.nodeClass,r.observedSeconds,r.partial]),
    [['SamplerCustomAdvanced',3.2,false],['RIFEInterpolation',.45,false]]);
  assert.ok(socket.closed);
  watch.closeAll();
}
