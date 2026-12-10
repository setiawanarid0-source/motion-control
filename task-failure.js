// Extract only bounded, user-relevant diagnostics from RunningHub /task/openapi/outputs.
// Never return current_inputs, traceback, API keys, execution URLs, or raw task data.
import {safeTaskMetrics,nativeTaskExecutionSeconds} from './rife-task-audit.js';
export const H3_FAILURE_AUDIT_VERSION=3;
export const TURBO8_E_WORKFLOW='MiniMax H3 · Akatz V1.5 Native · 1080p · Turbo8 tekstur E';
const auditVersion=workflow=>workflow===TURBO8_E_WORKFLOW?4:H3_FAILURE_AUDIT_VERSION;
export function turbo8EAuditMessage(task,failure){
  if(task?.workflow!==TURBO8_E_WORKFLOW)return null;
  if(failure?.exceptionType==='audit.RHAuditException'){
    return String(failure.nodeId)==='490'&&failure.nodeName==='VHS_VideoCombine'?
      'RunningHub menolak hasil saat audit keluaran MP4 di node 490 (VHS_VideoCombine).':
      'RunningHub menolak hasil saat audit tugas (RHAuditException).';
  }
  return task.failureCategory==='provider_audit'?task.error:null;
}
const scalar=(value,max=400)=>typeof value==='string'||typeof value==='number'?String(value).trim().slice(0,max):'';
const object=value=>value&&typeof value==='object'&&!Array.isArray(value)?value:null;
function readReason(raw){
  if(!raw)return null;
  if(typeof raw==='object'&&!Array.isArray(raw))return raw;
  if(typeof raw==='string'){
    try{const parsed=JSON.parse(raw);return typeof parsed==='string'?{exception_message:parsed}:object(parsed);}
    catch{return {exception_message:raw};}
  }
  return null;
}
export function extractTaskFailure(result){
  const payload=object(result?.data);
  const reasons=[payload?.failedReason,payload?.failed_reason,result?.failedReason,result?.failed_reason];
  // Web /task/list wraps taskStatus/errorType/errorMessage inside data. Modern
  // API replies use status/errorCode at the root. An empty failedReason must
  // not hide those terminal-record fields.
  for(const record of [payload,object(result)]){
    if(!record||!['FAILED','ERROR','CANCELED','CANCELLED'].includes(record.taskStatus??record.status))continue;
    reasons.push(record.taskResultDesc,record.errorMessage,record);
  }
  const failure={nodeId:'',nodeName:'',exceptionType:'',message:''};
  for(const raw of reasons){
    const outer=readReason(raw);if(!outer)continue;
    for(const reason of [readReason(outer.failedReason??outer.failed_reason),outer]){
      if(!reason)continue;
      const fields={
        nodeId:scalar(reason.node_id??reason.nodeId,40),
        nodeName:scalar(reason.node_name??reason.nodeName,100),
        exceptionType:scalar(reason.exception_type??reason.exceptionType??reason.errorType??reason.errorCode,100),
        message:scalar(reason.exception_message??reason.exceptionMessage??reason.errorMessage??reason.message,400)
      };
      for(const name of Object.keys(failure))if(!failure[name]&&fields[name])failure[name]=fields[name];
    }
  }
  return Object.values(failure).some(Boolean)?failure:null;
}

export function classifyH3Failure(result){
  const failure=result?.failure||extractTaskFailure(result);
  const text=[failure?.exceptionType,failure?.message,result?.msg,result?.errorCode,result?.data?.errorCode]
    .filter(x=>typeof x==='string').join(' ');
  if(/cancel|cancell|abort(?:ed)? by user/i.test(text))return 'cancelled';
  if(/out.of.memory|cuda.*memory|memory.*exhaust|\boom\b/i.test(text))return 'out_of_memory';
  if(/timed?\s*out|timeout|time.?limit|maximum.*(?:runtime|execution time)|exceed.*(?:time|duration)/i.test(text))return 'runtime_limit';
  return 'unclassified';
}

const safeCode=value=>/^[\w.-]{1,100}$/.test(String(value??''))?String(value):null;
function evidenceScore(result,task){
  const f=result?.failure||extractTaskFailure(result);if(!f)return -1;
  if(turbo8EAuditMessage(task,f))return 200;
  return (classifyH3Failure(result)==='unclassified'?0:100)+
    (f.exceptionType&&!/^(?:CRASH|ERROR|FAILED)$/i.test(f.exceptionType)?4:0)+
    (f.nodeId?2:0)+(f.nodeName?1:0)+(f.message?1:0);
}
function technicalSignals(failure,record){
  const text=[failure?.exceptionType,failure?.message,record?.errorCode,record?.errorType,record?.errorMessage]
    .filter(x=>typeof x==='string').join(' ');
  return Object.entries({
    out_of_memory:/out.of.memory|cuda.*memory|memory.*exhaust|\boom\b/i,
    runtime_limit:/timed?\s*out|timeout|time.?limit|exceed.*(?:time|duration)/i,
    tensor_shape:/shape|dimension|size.*tensor|tensor.*size|broadcast|mat[12].*multipl/i,
    missing_file:/FileNotFoundError|No such file|file.*not found/i,
    connection_failure:/ConnectionError|ConnectionReset|connection.*(?:refused|closed|reset)/i,
    process_killed:/SIGKILL|process.*killed|exit(?:ed)?(?:\s+with)?(?:\s+code)?\s*137/i
  }).filter(([,pattern])=>pattern.test(text)).map(([name])=>name);
}

// Once-only terminal metadata lookup; no new render, retry or cancellation.
export async function auditFailedH3Tasks({tasks,query,queryV2,update,log=()=>{},now=()=>new Date().toISOString(),limit=1}){
  const candidates=tasks.filter(t=>t.status==='failed'&&
    // Recipe labels change; all H3 families need the same terminal audit.
    /^MiniMax H3 · \S/.test(String(t.workflow))&&
    (!t.failureAuditCheckedAt||queryV2&&t.failureCategory==='unclassified'&&
      (!t.failureV2CheckedAt||t.failureAuditVersion!==auditVersion(t.workflow)))).slice(0,limit);
  for(const task of candidates){
    let result=null,modern=null,lookupSucceeded=false,detailLookupSucceeded=false;
    try{result=await query(task);lookupSucceeded=true;}catch{}
    let failureV2CheckedAt=null;
    // A generic CRASH is a label, not a diagnosis. Check the second source
    // once even if the first response contains a nonempty but unclassified
    // reason. The versioned checkpoint also repairs old false "checked" flags.
    if(classifyH3Failure(result)==='unclassified'&&queryV2&&!turbo8EAuditMessage(task,extractTaskFailure(result))){
      try{
        modern=await queryV2(task);detailLookupSucceeded=true;lookupSucceeded=true;
        const detail=extractTaskFailure(modern);
        if(detail&&evidenceScore(modern,task)>evidenceScore(result,task)){
          const previous=result?.failure||extractTaskFailure(result)||{};
          result={...modern,code:result?.code??modern?.code,
            failure:{...previous,...Object.fromEntries(Object.entries(detail).filter(([,value])=>value))}};
        }
      }catch{} // A diagnostics outage never changes the terminal state.
      failureV2CheckedAt=now();
    }
    const failure=result?.failure||extractTaskFailure(result);
    const message=turbo8EAuditMessage(task,failure),category=message?'provider_audit':classifyH3Failure(result);
    const version=auditVersion(task.workflow);
    await update(task.taskId,{status:'failed',failureAuditCheckedAt:now(),failureCategory:category,
      failureAuditVersion:version,...(message?{error:message,statusDetail:message}:{}),
      ...(failureV2CheckedAt?{failureV2CheckedAt}:{})});
    const record=object(modern?.data)||object(modern);
    log({taskId:String(task.taskId),category,lookupSucceeded,detailLookupSucceeded,
      auditVersion:version,
      providerCode:result?.code!==null&&result?.code!==undefined&&Number.isFinite(Number(result.code))?Number(result.code):null,
      nodeId:/^\d{1,7}$/.test(failure?.nodeId||'')?failure.nodeId:null,
      nodeName:/^[\w .|:-]{1,100}$/.test(failure?.nodeName||'')?failure.nodeName:null,
      exceptionType:safeCode(failure?.exceptionType),
      nativeStatus:safeCode(record?.taskStatus??record?.status),
      nativeErrorCode:safeCode(record?.errorCode),nativeErrorType:safeCode(record?.errorType),
      resultDescription:{present:record?.taskResultDesc!==null&&record?.taskResultDesc!==undefined&&record?.taskResultDesc!=='',
        type:record?.taskResultDesc==null?null:typeof record.taskResultDesc,
        knownCode:typeof record?.taskResultDesc==='string'&&
          /^(?:CRASH|ERROR|FAILED|TASK_TIMEOUT|TIMEOUT|OOM|OUT_OF_MEMORY)$/.test(record.taskResultDesc)?record.taskResultDesc:null,
        fields:Object.keys(object(readReason(record?.taskResultDesc))||{}).filter(name=>
          /^[A-Za-z][A-Za-z0-9_]{0,63}$/.test(name)&&!/key|token|secret|password|prompt|url|input|output|message|traceback/i.test(name)).slice(0,30)},
      metrics:safeTaskMetrics(record),providerRuntimeSeconds:nativeTaskExecutionSeconds(record),
      technicalSignals:technicalSignals(failure,record),
      recordFields:Object.keys(record||{}).filter(name=>/^[A-Za-z][A-Za-z0-9_]{0,63}$/.test(name)&&
        !/key|token|secret|password|prompt|url|input|output/i.test(name)).slice(0,60)});
  }
  return candidates.length;
}
