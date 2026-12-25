import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import express from 'express';
import axios from 'axios';
import {KIE_MODELS,buildKieInput,createKieStudio} from '../kie-studio.js';

const contracts=JSON.parse(fs.readFileSync(new URL('./fixtures/kie-seedream55-gpt26.json',import.meta.url))).contracts;
const ids=['seedream55','flare26','sunburst26','economy26'];
const models=ids.map(id=>KIE_MODELS.find(m=>m.id===id));
assert.ok(models.every(Boolean));
for(const m of KIE_MODELS)for(const mode of ['create','edit']){
  const input=buildKieInput(m,mode,{prompt:'A natural product photograph',aspect:'1:1',
    resolution:m.resolutions[0]||'1K',urls:mode==='edit'?['https://example.com/a.png']:[]});
  if(['seedream','seedream55'].includes(m.id))assert.equal(input.nsfw_checker,false);
  else assert.ok(!Object.hasOwn(input,'nsfw_checker'),m.id+' should keep its original payload');
}
for(const model of models)for(const mode of ['create','edit']){
  const schema=contracts.find(c=>c.schema.model.includes(model[mode]))?.schema;
  assert.ok(schema,'Model ID must exist in the captured official KIE contract: '+model[mode]);
  assert.equal(model.promptMinLength||1,schema.prompt.minLength);
  assert.equal(model.promptMaxLength,schema.prompt.maxLength);
  const ratios=mode==='edit'&&model.editAspectRatios?model.editAspectRatios:model.aspectRatios;
  assert.deepEqual(ratios,schema.aspectRatios);
  for(const aspect of ratios)for(const resolution of model.resolutions.length?model.resolutions:['1K']){
    const input=buildKieInput(model,mode,{prompt:'A natural product photograph',aspect,resolution,
      urls:mode==='edit'?['https://example.com/a.png','https://example.com/b.png']:[]});
    assert.ok(Object.keys(input).every(key=>schema.properties.includes(key)),'Never invent provider parameters');
    assert.ok(schema.required.every(key=>Object.hasOwn(input,key)),'All required inputs must be present');
    if(model.resolution)assert.ok(schema[model.resolution].enum.includes(input[model.resolution]));
    if(mode==='edit')assert.equal(input[model.images].length,2);
    assert.equal(input.output_format,'png');
  }
  assert.throws(()=>buildKieInput(model,mode,{prompt:'x'.repeat(model.promptMaxLength+1),aspect:'1:1',resolution:'1K',
    urls:mode==='edit'?['https://example.com/a.png']:[]}),/Prompt/);
}
const seed=models[0],economy=models[3];
assert.throws(()=>buildKieInput(seed,'create',{prompt:'test',aspect:'1:1',resolution:'1K'}),/Prompt/);
assert.throws(()=>buildKieInput(seed,'create',{prompt:'Valid prompt',aspect:'auto',resolution:'2K'}),/Aspect ratio/);
assert.throws(()=>buildKieInput(seed,'create',{prompt:'Valid prompt',aspect:'1:1',resolution:'4K'}),/Resolusi/);
assert.throws(()=>buildKieInput(economy,'create',{prompt:'Valid prompt',aspect:'3:4',resolution:'1K'}),/Aspect ratio/);
assert.throws(()=>buildKieInput(economy,'create',{prompt:'Valid prompt',aspect:'1:1',resolution:'4K'}),/1K/);

// Exercise the real HTTP service with an isolated synthetic vault. Every Axios
// call is intercepted before networking, including reference upload and polling.
const dir=fs.mkdtempSync(path.join(os.tmpdir(),'vanta-kie-models-'));
const root=path.join(dir,'kie-studio');fs.mkdirSync(root);
const encrypt=value=>Buffer.from(JSON.stringify(value)).toString('base64');
const decrypt=value=>JSON.parse(Buffer.from(value,'base64').toString());
const secret='fixture-key-for-new-model-tests';
fs.writeFileSync(path.join(root,'accounts.enc'),encrypt({accounts:[{
  id:'fixture-account',name:'Account 01',key:secret,state:'ready',credits:50,fingerprint:'fixture',
  lastAttemptAt:new Date().toISOString()}]}));
const calls=[],submissions=[],originalAdapter=axios.defaults.adapter;
let uncertain=false,uploaded=0,recordFailure=null;
axios.defaults.adapter=async config=>{
  calls.push(config.url);assert.equal(config.headers.get('Authorization'),'Bearer '+secret);
  let data;
  if(config.url==='https://api.kie.ai/api/v1/chat/credit')data=50;
  else if(config.url==='https://kieai.redpandaai.co/api/file-stream-upload'){
    uploaded++;data={downloadUrl:'https://example.com/reference-'+uploaded+'.png'};
  }else if(config.url==='https://api.kie.ai/api/v1/jobs/createTask'){
    const body=JSON.parse(config.data);submissions.push(body);
    assert.ok(!config.data.includes(secret));
    if(uncertain)throw Error('Fixture transport timeout after create');
    data={taskId:'fixture-model-task-'+submissions.length};
  }else if(config.url.startsWith('https://api.kie.ai/api/v1/jobs/recordInfo?')){
    data=recordFailure??{state:'success',resultJson:JSON.stringify({resultUrls:['https://example.com/result.png']}),creditsConsumed:3.6};
  }else throw Error('Unexpected provider request '+config.url);
  return {status:200,statusText:'OK',headers:{},config,data:{code:200,data}};
};
const app=express();app.use(express.json());app.use('/api/kie',createKieStudio({dir,encrypt,decrypt}));
const listener=await new Promise(resolve=>{const s=app.listen(0,'127.0.0.1',()=>resolve(s));});
const base='http://127.0.0.1:'+listener.address().port+'/api/kie';
const headers={'X-Vanta-Device':'fixture-model-browser-device-123'};
async function generate(model,mode,fields={}){
  const body=new FormData();
  for(const [key,value] of Object.entries({model:model.id,mode,prompt:'A natural product photograph',
    aspect:'1:1',resolution:model.resolutions.at(-1)||'1K',accountId:'fixture-account',...fields}))body.set(key,value);
  if(mode==='edit')for(const filename of ['first.png','second.png'])
    body.append('references',new Blob(['synthetic-image'],{type:'image/png'}),filename);
  const response=await fetch(base+'/generate',{method:'POST',headers,body});
  return {status:response.status,data:await response.json()};
}
try{
  const listed=await (await fetch(base+'/models',{headers})).json();
  assert.ok(ids.every(id=>listed.models.some(m=>m.id===id)));
  assert.ok(!JSON.stringify(listed).includes(secret));
  const before=calls.length;
  for(const [model,fields] of [[seed,{prompt:'test'}],[seed,{aspect:'auto'}],[economy,{resolution:'4K'}]]){
    const rejected=await generate(model,'create',fields);assert.equal(rejected.status,400);
  }
  assert.equal(calls.length,before,'Invalid model parameters must fail before uploads, credits or paid submission');
  for(const model of models)for(const mode of ['create','edit']){
    const response=await generate(model,mode);assert.equal(response.status,202,JSON.stringify(response.data));
    const payload=submissions.at(-1);assert.equal(payload.model,model[mode]);
    if(model===seed)assert.equal(payload.input.nsfw_checker,false);
    if(mode==='edit')assert.equal(payload.input[model.images].length,2);
    else assert.equal(payload.input[model.images],undefined);
    assert.equal(response.data.task.model,model.id);assert.equal(response.data.task.modelName,model.name);
    const refreshed=await (await fetch(base+'/tasks/'+response.data.task.id,{headers})).json();
    assert.equal(refreshed.task.status,'success');assert.deepEqual(refreshed.task.resultUrls,['https://example.com/result.png']);
  }
  assert.equal(submissions.length,8,'Exactly one submission per Create/Edit action');
  const history=await (await fetch(base+'/tasks',{headers})).json();
  assert.equal(history.tasks.length,8);assert.ok(history.tasks.every(t=>t.status==='success'));
  assert.ok(!JSON.stringify(history).includes(secret));
  uncertain=true;const failed=await generate(models[1],'create');assert.equal(failed.status,502);
  assert.equal(submissions.length,9,'A timed-out create must never retry or spend another account');
  uncertain=false;
  const pro=KIE_MODELS.find(m=>m.id==='seedream');
  for(const mode of ['create','edit']){
    const accepted=await generate(pro,mode);
    assert.equal(accepted.status,202);
    assert.equal(submissions.at(-1).input.nsfw_checker,false);
    const id=accepted.data.task.id;
    const msg='Input or output flagged. '+secret+' https://example.com/private?signature=private';
    recordFailure={state:'fail',failCode:mode==='edit'?501:0,failMsg:msg,creditsConsumed:0};
    const task=(await (await fetch(base+'/tasks/'+id,{headers})).json()).task;
    assert.equal(task.status,'failed');
    assert.equal(task.failCode,String(recordFailure.failCode));
    assert.equal(task.failMsg,'Input or output flagged. [redacted] [URL]');
    assert.equal(task.error,task.failMsg);
    assert.equal(task.creditsConsumed,0);
    const saved=decrypt(fs.readFileSync(path.join(root,'tasks.enc'),'utf8')).tasks.find(t=>t.id===id);
    assert.equal(saved.failCode,task.failCode);assert.equal(saved.failMsg,task.failMsg);
    const previous=submissions.length;
    const stored=(await (await fetch(base+'/tasks',{headers})).json()).tasks.find(t=>t.id===id);
    assert.equal(stored.failCode,task.failCode);assert.equal(stored.failMsg,task.failMsg);
    assert.ok(!JSON.stringify(stored).includes(secret));
    assert.equal(submissions.length,previous);
    if(mode==='edit'){
      const previewHeaders={...headers,Accept:'image/*, application/json'};
      const [a,b]=stored.references.map(p=>new URL(p,base));
      assert.equal((await fetch(a)).status,401,'Never remove the device check for previews');
      const folder=path.join(root,'media',id);
      fs.mkdirSync(folder,{recursive:true});
      fs.writeFileSync(path.join(folder,'reference-0'),'synthetic-image');
      const cached=await fetch(a,{headers:previewHeaders,redirect:'error'});
      assert.equal(cached.status,200);assert.match(cached.headers.get('content-type'),/^image\/png/);
      assert.equal(await cached.text(),'synthetic-image');
      fs.rmSync(path.join(folder,'reference-1'),{force:true});
      const remote=await fetch(b,{headers:previewHeaders,redirect:'error'});
      assert.equal(remote.status,200);
      assert.deepEqual(await remote.json(),{url:saved.references[1]});
      assert.equal((await fetch(b,{headers,redirect:'manual'})).status,302);
      assert.equal((await fetch(base+'/tasks/'+id+'/reference/2',{headers})).status,404);
    }
  }
  assert.equal(submissions.length,11,'Failure diagnostics and previews cannot resubmit tasks');
  console.log('PASS: explicit Seedream options, independent failure fields, guarded previews and remote fallback');
  await new Promise(resolve=>setImmediate(resolve));
  console.log('PASS: Seedream 5.5 / GPT Image 2.6 official contracts, Create/Edit HTTP payloads, history results, validation-before-upload and no duplicate paid retry. No live provider requests.');
}finally{
  await new Promise(resolve=>listener.close(resolve));axios.defaults.adapter=originalAdapter;
  fs.rmSync(dir,{recursive:true,force:true});
}
