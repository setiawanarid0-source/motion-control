import {spawn} from 'node:child_process';
import {createInterface} from 'node:readline';
import {fileURLToPath} from 'node:url';

const instructions='Render <Picture 1> in motion. Keep its facial identity, skin texture and tone, individual hair highlights, clothing, fabric, background materials and lighting throughout the shot. Use <Video 1> for the timing and amplitude of facial movement, gaze, head, body, hands and camera. Match the expression at each corresponding time, including quiet intervals. Keep detail on moving surfaces as their orientation and illumination change.';
const mouthNames=['','lips resting','mouth open','mouth corners lifted slightly','smiling'];

// Each byte covers one observation on the normalized 24 FPS driver, every two
// frames. Zero means uncertain. Bit 3 means narrowing eyelids, bits 0-2 mouth.
function intervals(samples,begin,end,predicate,minSamples){
  const result=[];
  let start=begin;
  for(let i=begin;i<=end;i++){
    if(i<end&&predicate(samples[i]))continue;
    if(i-start>=minSamples)result.push([start,i]);
    start=i+1;
  }
  return result;
}

// Keep coverage from the start through the end of a busy window. Reserve
// space for both eyes and mouth when both have measured events.
function spreadEvents(events,limit){
  if(events.length<=limit)return events;
  if(limit===1)return [events[0]];
  return Array.from({length:limit},(_,i)=>events[Math.round(i*(events.length-1)/(limit-1))]);
}

export function performancePrompt(segment,samples){
  const first=segment.loadStart,limit=first+segment.inputFrames;
  const begin=Math.ceil(first/2),end=Math.min(Math.ceil(limit/2),samples?.length??0);
  if(begin>=end)return instructions;
  const mouth=[],eyes=[];
  const seconds=frame=>(frame/24).toFixed(2);
  for(const [value,label] of mouthNames.entries()){
    if(value===0)continue;
    for(const [a,b] of intervals(samples,begin,end,x=>(x&7)===value,3))
      mouth.push([a,label+' from '+seconds(2*a-first)+' to '+seconds(Math.min(2*b,limit)-first)+' s']);
  }
  for(const [a,b] of intervals(samples,begin,end,x=>(x&8)!==0,1)){
    const timing=b-a<4?'around '+seconds(a+b-1-first):'from '+seconds(2*a-first)+' to '+seconds(Math.min(2*b,limit)-first);
    eyes.push([a,'eyelids narrow '+timing+' s']);
  }
  if(!mouth.length&&!eyes.length)return instructions;
  mouth.sort((a,b)=>a[0]-b[0]);
  const mouthLimit=Math.min(mouth.length,10-Math.min(5,eyes.length));
  const moments=[...spreadEvents(mouth,mouthLimit),...spreadEvents(eyes,10-mouthLimit)];
  return instructions+' Timing observed in this section of <Video 1>: '+moments.sort((a,b)=>a[0]-b[0]).map(x=>x[1]).join(', ')+'.';
}

export function performanceCoverage(segments,samples=[]){
  return {sampleRate:12,samplesRead:samples.length,segmentsWithCues:
    segments.filter(s=>performancePrompt(s,samples)!==instructions).length};
}

let activeReader=false;
const readerScript=fileURLToPath(new URL('./scripts/akatz-expression-cues.py',import.meta.url));

// Run alongside account checks and uploads. Freeze the available observations
// when the normal submission path is ready, without waiting for the detector.
export function readTurbo8Performance(source){
  if(activeReader)return;
  const samples=[];
  const child=spawn(process.env.VANTA_FACE_PYTHON||'/opt/vanta-face/bin/python',[readerScript,source.file.path],
    {stdio:['ignore','pipe','ignore'],env:{...process.env,OPENBLAS_NUM_THREADS:'1',OMP_NUM_THREADS:'1'}});
  activeReader=true;
  let frozen=false;
  const lines=createInterface({input:child.stdout});
  lines.on('line',line=>{
    if(!frozen && samples.length<Math.ceil(source.totalFrames/2) && /^(?:[0-9]|1[0-2])$/.test(line))samples.push(Number(line));
  });
  child.on('error',()=>{}); // The full-rate video path also handles unavailable CPU dependencies.
  child.once('close',()=>{activeReader=false;});
  source.finishExpressionRead=()=>{
    if(frozen)return;
    frozen=true;
    lines.close();
    if(child.exitCode===null&&!child.killed)child.kill();
    source.expressionCues=samples;
  };
  const release=source.release;
  source.release=()=>{source.finishExpressionRead();return release();};
}
