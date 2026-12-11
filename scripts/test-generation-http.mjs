import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import net from 'node:net';
import {execFileSync,spawn} from 'node:child_process';
import {createGenerationQueue} from '../generation-queue.js';
import {AKATZ_ASSET} from '../h3-akatz-motion.js';
import {TURBO8_CALIBRATED_EDITOR_FILENAME,TURBO8_CALIBRATED_REVISION} from '../h3-akatz-turbo8.js';

const dir=fs.mkdtempSync(path.join(os.tmpdir(),'vanta-upload-http-'));
fs.writeFileSync(path.join(dir,'h3-akatz-character-loras.json'),JSON.stringify({
  fixture:{sha256:AKATZ_ASSET.sha256,name:'api-lora-usa/'+'1'.repeat(32)+'.safetensors'}
}));
const port=await new Promise((resolve,reject)=>{
  const s=net.createServer();s.once('error',reject);
  s.listen(0,'127.0.0.1',()=>{const p=s.address().port;s.close(()=>resolve(p));});
});
const server=spawn(process.execPath,['server.js'],{
  cwd:new URL('..',import.meta.url).pathname,
  env:{...process.env,PORT:String(port),VANTA_DATA_DIR:dir,
    VANTA_RESULTS_BUCKET_ENDPOINT:'',VANTA_RESULTS_BUCKET_NAME:'',
    VANTA_RESULTS_BUCKET_ACCESS_KEY_ID:'',VANTA_RESULTS_BUCKET_SECRET_ACCESS_KEY:'',
    APP_MASTER_KEY:'integration-test-only-not-production',VANTA_REFERENCE_AUDIT_TASK:'',
    AGENT_INTERNAL_TOKEN:'integration-fixture-for-http-agent-private-network-123',
    VANTA_AGENT_OWNER_KEY:'integration-fixture-for-http-owner-login-1234'},
  stdio:['ignore','pipe','pipe']
});
let output='';
server.stdout.on('data',chunk=>output+=String(chunk).slice(-1000));
server.stderr.on('data',chunk=>output+=String(chunk).slice(-1000));
const url='http://127.0.0.1:'+port,device='01234567890123456789012345678901';
const headers={'X-Vanta-Device':device};
async function waitForServer(){
  for(let i=0;i<100;i++){
    if(server.exitCode!==null)throw Error('Test server exited: '+output.slice(-400));
    try{const r=await fetch(url+'/health');if(r.ok)return;}catch{}
    await new Promise(r=>setTimeout(r,100));
  }
  throw Error('Test server did not boot: '+output.slice(-600));
}
try{
  await waitForServer();
  const guest = await fetch(url+'/api/generate/jobs',{headers});
  assert.equal(guest.status,401);
  const initial = process.env.VANTA_HTTP_TEST_PASSWORD || 'integration-fixture-for-http-owner-login-1234';
  const res = await fetch(url+'/api/auth/login', {
    method:'POST',headers:{'Content-Type':'application/json','X-Vanta-Auth':'1'},
    body:JSON.stringify({password:initial})
  });
  assert.equal(res.status,200);
  const firstCookie = res.headers.get('set-cookie').split(';')[0];
  const changed = await fetch(url+'/api/auth/change-password', {
    method:'POST',headers:{'Content-Type':'application/json','X-Vanta-Auth':'1',Cookie:firstCookie},
    body:JSON.stringify({oldPassword:initial,newPassword:'integration-fixture-changed-password-5678'})
  });
  assert.equal(changed.status,200);
  headers.Cookie = changed.headers.get('set-cookie').split(';')[0];
  const editorUrl=url+'/api/workflows/minimaxH3Akatz/runninghub?frames=206';
  const defaultEditor=await fetch(editorUrl,{headers});
  const explicitE=await fetch(editorUrl+'&akatzRecipe=turbo8-calibrated',{headers});
  assert.equal(defaultEditor.status,200);
  assert.equal(explicitE.status,200);
  assert.ok(defaultEditor.headers.get('content-disposition').includes(TURBO8_CALIBRATED_EDITOR_FILENAME));
  const editor=await defaultEditor.json();
  assert.equal(editor.extra.vanta_export.source_revision,TURBO8_CALIBRATED_REVISION);
  assert.deepEqual(editor.extra.vanta_export.sampling_shift,{video:12,audio:3});
  assert.deepEqual(editor,await explicitE.json());
  const jobId=crypto.randomUUID();
  const form=(mode='standard',workflow='motionflyHD')=>{
    const data=new FormData();
    data.append('referenceImage',new Blob([Buffer.alloc(1024,1)],{type:'image/jpeg'}),'source.jpg');
    data.append('videoReference',new Blob([Buffer.alloc(4096,2)],{type:'video/mp4'}),'source.mp4');
    data.append('workflow',workflow);data.append('mode',mode);
    data.append('accountId','auto');return data;
  };
  const started=Date.now();
  const response=await fetch(url+'/api/generate',{
    method:'POST',headers:{...headers,'X-Vanta-Request-Id':jobId},body:form()
  });
  const first=await response.json();
  assert.equal(response.status,202,JSON.stringify(first));
  assert.equal(first.jobId,jobId);
  assert.ok(Date.now()-started<8000,'Upload must respond before expensive preprocessing');
  const owned=await fetch(url+'/api/generate/jobs/'+jobId,{headers});
  assert.equal(owned.status,200);
  const foreignUnauth=await fetch(url+'/api/generate/jobs/'+jobId,{
    headers:{'X-Vanta-Device':'other-device-012345678901234567'}
  });
  assert.equal(foreignUnauth.status,401,'Owner session required before checking device isolation');
  const foreign=await fetch(url+'/api/generate/jobs/'+jobId,{
    headers:{...headers,'X-Vanta-Device':'other-device-012345678901234567'}
  });
  assert.equal(foreign.status,404,'Authorized Owner cannot cross device-scoped jobs');
  let state=null;
  for(let i=0;i<50;i++){
    const r=await fetch(url+'/api/generate/jobs/'+jobId,{headers});
    state=await r.json();
    if(state.stage==='error')break;
    await new Promise(r=>setTimeout(r,100));
  }
  assert.equal(state.stage,'error','No RunningHub accounts: preflight rejects without paid task');
  assert.equal(state.task,null);
  const replay=await fetch(url+'/api/generate',{
    method:'POST',headers:{...headers,'X-Vanta-Request-Id':jobId},body:form()
  });
  assert.equal(replay.status,202);
  assert.equal((await replay.json()).jobId,jobId);
  for(const retired of ['r15','koh1AntiObject','r4Lab']){
    const retiredId=crypto.randomUUID();
    const reply=await fetch(url+'/api/generate',{
      method:'POST',headers:{...headers,'X-Vanta-Request-Id':retiredId},body:form('standard',retired)
    });
    assert.equal(reply.status,410,'Retired R4 must never enter the submission queue');
    assert.match((await reply.json()).error,/R4 sudah diganti/);
    const missing=await fetch(url+'/api/generate/jobs/'+retiredId,{headers});
    assert.equal(missing.status,404);
  }
  const latest=await fetch(url+'/api/generate/jobs',{headers});
  assert.ok((await latest.json()).jobs.some(x=>x.jobId===jobId));
  for(const flag of ['akatzExpression','akatzFaceControl','akatzSubjectMask'])for(const workflow of ['current','minimaxH3Akatz']){
    const requestId=crypto.randomUUID(),retired=form('plus',workflow);retired.append(flag,'true');
    const response=await fetch(url+'/api/generate',{method:'POST',headers:{...headers,'X-Vanta-Request-Id':requestId},body:retired});
    assert.equal(response.status,410,'Retired variants stop before durable queueing');
    assert.equal((await response.json()).code,'AKATZ_VARIANT_RETIRED');
    assert.equal((await fetch(url+'/api/generate/jobs/'+requestId,{headers})).status,404,'No retired job may be staged');
    const invalid=form('plus',workflow);invalid.append(flag,'yes');
    assert.equal((await fetch(url+'/api/generate',{method:'POST',headers:{...headers,'X-Vanta-Request-Id':crypto.randomUUID()},body:invalid})).status,400);
  }
  for(const mode of ['standard','plus'])for(const recipe of [null,'remake']){
    const id=crypto.randomUUID(),sourceForm=form(mode,'minimaxH3Akatz');
    if(recipe)sourceForm.append('akatzRecipe',recipe);
    const response=await fetch(url+'/api/generate',{method:'POST',headers:{...headers,'X-Vanta-Request-Id':id},body:sourceForm});
    assert.equal(response.status,202,'Source recipe enters the real durable HTTP path on both machines');
    const persisted=createGenerationQueue({dir}).read(id);
    assert.equal(persisted.body.akatzRecipe,recipe??'turbo8-calibrated');assert.equal(persisted.body.mode,mode);
  }
  const invalidRecipeId=crypto.randomUUID(),invalidRecipe=form('plus','minimaxH3Akatz');invalidRecipe.append('akatzRecipe','mask-v3');
  assert.equal((await fetch(url+'/api/generate',{method:'POST',headers:{...headers,'X-Vanta-Request-Id':invalidRecipeId},body:invalidRecipe})).status,400);
  assert.equal((await fetch(url+'/api/generate/jobs/'+invalidRecipeId,{headers})).status,404);
  // Only Standard and Plus are offered/accepted for NEW requests.
  const plusId=crypto.randomUUID();
  const plusResponse=await fetch(url+'/api/generate',{
    method:'POST',headers:{...headers,'X-Vanta-Request-Id':plusId},body:form('plus')
  });
  assert.equal(plusResponse.status,202);
  assert.equal((await plusResponse.json()).jobId,plusId);
  const liteResponse=await fetch(url+'/api/generate',{
    method:'POST',headers:{...headers,'X-Vanta-Request-Id':crypto.randomUUID()},body:form('lite')
  });
  assert.equal(liteResponse.status,400,'Legacy Lite must not be available for new uploads');
  assert.match((await liteResponse.json()).error,/Standard atau Plus/);
  // RIFE accepts one source video without referenceImage and never creates
  // a paid task with malformed media; other motion workflows still require both.
  const rifeId=crypto.randomUUID();
  const rifeForm=new FormData();
  rifeForm.append('videoReference',new Blob([Buffer.alloc(4096,3)],{type:'video/mp4'}),'source.mp4');
  rifeForm.append('workflow','rife60');rifeForm.append('mode','standard');rifeForm.append('accountId','auto');
  const rifeStart=await fetch(url+'/api/generate',{
    method:'POST',headers:{...headers,'X-Vanta-Request-Id':rifeId},body:rifeForm
  });
  assert.equal(rifeStart.status,202,'RIFE only requires video input');
  assert.equal((await rifeStart.json()).jobId,rifeId);
  let rifeJob;
  for(let i=0;i<50;i++){
    const reply=await fetch(url+'/api/generate/jobs/'+rifeId,{headers});
    rifeJob=await reply.json();
    if(rifeJob.stage==='error')break;
    await new Promise(r=>setTimeout(r,100));
  }
  assert.equal(rifeJob.stage,'error','Invalid 30fps source must be rejected without paid task');
  assert.equal(rifeJob.task,null);

  const splitId=crypto.randomUUID();
  const splitUrl=url+'/api/generate/rife-upload/'+splitId;
  const source=path.join(dir,'source.mp4');
  execFileSync('ffmpeg',['-v','error','-f','lavfi','-i','testsrc2=size=160x96:rate=24',
    '-t','0.5','-c:v','libx264','-threads','1','-pix_fmt','yuv420p',source],{timeout:15000});
  const encoded=fs.readFileSync(source);
  const free=Buffer.alloc(1024*1024+4096-encoded.length);
  free.writeUInt32BE(free.length,0);
  free.write('free',4);
  const media=Buffer.concat([encoded,free]);
  const init={method:'PUT',headers:{...headers,'Content-Type':'application/json'},body:JSON.stringify({
    name:'source.mp4',type:'application/octet-stream',size:media.length,mode:'standard',accountId:'account-from-vault'
  })};
  const put=async (offset,bytes,deviceHeaders=headers)=>fetch(`${splitUrl}/parts/${offset}`,{
    method:'PUT',headers:{...deviceHeaders,'Content-Type':'application/octet-stream'},body:bytes
  });
  const complete=()=>fetch(`${splitUrl}/complete`,{method:'POST',headers});
  const readSplitJob=()=>fetch(`${url}/api/generate/jobs/${splitId}`,{headers});
  const initReply=await fetch(splitUrl,init);
  assert.equal(initReply.status,200,'Mobile video with a generic MIME type uses its supported extension');
  const {partBytes,receivedBytes}=await initReply.json();
  assert.equal(receivedBytes,0);
  assert.ok(partBytes<media.length);
  const part=media.subarray(0,partBytes),tail=media.subarray(partBytes);
  await new Promise((resolve,reject)=>{
    const socket=http.request(`${splitUrl}/parts/0`,{method:'PUT',headers:{
      ...headers,'Content-Type':'application/octet-stream','Content-Length':part.length
    }});
    socket.once('error',error=>error.code==='ECONNRESET'?resolve():reject(error));
    socket.write(part.subarray(0,1024),()=>socket.destroy());
  });
  const afterAbort=await fetch(splitUrl,init);
  assert.equal((await afterAbort.json()).receivedBytes,0,'Disconnect during a part leaves its offset unchanged');
  assert.equal((await readSplitJob()).status,404,'An incomplete transfer does not create a job');
  assert.equal((await put(0,part,{'X-Vanta-Device':device})).status,401);
  assert.equal((await put(0,part,{...headers,'X-Vanta-Device':'other-device-012345678901234567'})).status,404);
  assert.equal((await put(partBytes,tail)).status,409,'Later parts cannot skip missing bytes');
  const firstPart=await put(0,part);
  assert.equal(firstPart.status,200);
  assert.equal((await firstPart.json()).receivedBytes,partBytes);
  const replayPart=await put(0,part);
  assert.equal((await replayPart.json()).receivedBytes,partBytes,'A lost acknowledgement does not append the same part twice');
  assert.equal((await complete()).status,409);
  assert.equal((await readSplitJob()).status,404);
  const lastPart=await put(partBytes,tail);
  assert.equal((await lastPart.json()).receivedBytes,media.length);
  const completed=await Promise.all([complete(),complete()]);
  for(const response of completed){
    assert.equal(response.status,202);
    const splitJob=await response.json();
    assert.equal(splitJob.jobId,splitId);
    assert.equal(splitJob.workflow,'rife60');
  }
  const resumed=await fetch(splitUrl,init);
  assert.equal(resumed.status,202);
  assert.equal((await resumed.json()).jobId,splitId);
  const persistedSplit=createGenerationQueue({dir}).read(splitId);
  assert.equal(persistedSplit.body.mode,'standard');
  assert.equal(persistedSplit.body.accountId,'account-from-vault');
  let checkedSplit;
  for(let i=0;i<50;i++){
    checkedSplit=await (await readSplitJob()).json();
    if(checkedSplit.stage==='error')break;
    await new Promise(r=>setTimeout(r,100));
  }
  assert.equal(checkedSplit.stage,'error');
  assert.match(checkedSplit.error,/Belum ada akun RunningHub/,'Reconstructed video passes RIFE video validation before account lookup');
  assert.equal(checkedSplit.task,null);
  const splitJobs=(await (await fetch(`${url}/api/generate/jobs`,{headers})).json()).jobs;
  assert.equal(splitJobs.filter(job=>job.jobId===splitId).length,1,'Only one job is queued across retries');
  const workflowsReply=await fetch(url+'/api/workflows',{headers});
  const workflows=await workflowsReply.json();
  assert.equal(workflows.workflows.find(workflow=>workflow.id==='minimaxH3Akatz').revision,TURBO8_CALIBRATED_REVISION);
  assert.ok(workflows.workflows.some(w=>w.id==='motionflyHD'&&w.outputKind==='video'));
  assert.equal(workflows.workflows.length,6);
  assert.ok(!workflows.workflows.some(w=>['r15','koh1AntiObject','r4Lab'].includes(w.id)));
  assert.ok(workflows.workflows.some(w=>w.id==='minimaxH3'&&w.outputKind==='video'));
  const h3Info=workflows.workflows.find(w=>w.id==='minimaxH3');
  for(const workflow of workflows.workflows){
    assert.equal(workflow.requiredMode,undefined,'No workflow is locked to one machine');
    assert.deepEqual(workflow.supportedModes,['standard','plus']);
  }
  assert.ok(h3Info.name.includes('Motion Control'));
  assert.ok(!workflows.workflows.some(w=>w.id==='minimaxH3Review'));
  const legacyVast=await fetch(url+'/vast-akatz.html',{headers,redirect:'manual'});
  assert.equal(legacyVast.status,302);
  assert.equal(legacyVast.headers.get('location'),'/?workflow=vastAkatzE3');
  const retiredPage=await fetch(url+'/h3-review.html',{headers});
  const retiredHtml=await retiredPage.text();
  assert.equal(retiredPage.status,200,'Removed page falls back to the main application');
  assert.ok(retiredHtml.includes('data-workflow="minimaxH3"'));
  assert.ok(!retiredHtml.includes('H3 Aligned Head'),'Standalone head-only page is retired');
  const h3Id=crypto.randomUUID();
  const h3Start=await fetch(url+'/api/generate',{
    method:'POST',headers:{...headers,'X-Vanta-Request-Id':h3Id},body:form('plus','minimaxH3')
  });
  assert.equal(h3Start.status,202,'H3 must reuse the durable async upload endpoint');
  let h3Job;
  for(let i=0;i<50;i++){
    const reply=await fetch(url+'/api/generate/jobs/'+h3Id,{headers});
    h3Job=await reply.json();
    if(h3Job.stage==='error')break;
    await new Promise(r=>setTimeout(r,100));
  }
  assert.equal(h3Job.workflow,'minimaxH3','New workflow key survives the persistent queue');
  assert.equal(h3Job.stage,'error');
  assert.match(h3Job.error,/video H3 tidak dapat dibaca/,'H3 must validate the actual source before checking provider accounts');
  assert.equal(h3Job.task,null,'Invalid H3 source must not start a paid task');
  console.log('PASS: async HTTP upload, Standard/Plus validation, RIFE interruption recovery, session isolation, and idempotency');
}finally{
  server.kill('SIGTERM');
  await new Promise(resolve=>{if(server.exitCode!==null||server.killed){setTimeout(resolve,300);}else{server.once('exit',resolve);setTimeout(resolve,2000);}});
  fs.rmSync(dir,{recursive:true,force:true});
}
