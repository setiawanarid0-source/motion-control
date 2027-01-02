// Regression test: execute the REAL Create-page bootstrap, not just individual
// handlers. querySelector returns ONE element; querySelectorAll returns a list.
// A previous '$(".workflow-card").forEach(...)' exception disabled all controls.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import vm from 'node:vm';

const app=fs.readFileSync(new URL('../public/app.js',import.meta.url),'utf8');
const html=fs.readFileSync(new URL('../public/index.html',import.meta.url),'utf8');
const start=app.indexOf("$$('.nav-item').forEach(");
const end=app.indexOf('\nbindHistoryActions();',start);
const helperStart=app.indexOf('function initDropzone(');
assert.ok(start>0&&end>start&&helperStart>0&&helperStart<start,
  'Real Create-page click bootstrap and initDropzone must exist');
const executable=app.slice(app.indexOf('function readAkatzRecipe('),app.indexOf('\nfunction workflowName('))+app.slice(helperStart,end);

function makeElement(dataset={}){
  const active=new Set();
  const callbacks=new Map();
  return {
    dataset,disabled:false,value:'',files:[],style:{},setAttribute(){},classList:{
      contains:key=>active.has(key),
      add:key=>active.add(key),
      remove:key=>active.delete(key),
      toggle(key,enabled){
        const on=enabled===undefined?!active.has(key):!!enabled;
        if(on)active.add(key);else active.delete(key);return on;
      }
    },
    addEventListener:(event,fn)=>callbacks.set(event,fn),
    listener:event=>callbacks.get(event),
    querySelector:()=>({textContent:''}),
    onclick:null,onchange:null
  };
}
const nav=['create','image-create','history','image-history','accounts','vast-accounts','kie-accounts']
  .map(view=>makeElement({view}));
const workflow=['vastAkatzE3','vastMdmz','vastMdmz469','rife60','motionflyHD','current','minimaxH3','minimaxH3AkatzV3','runninghubE60','minimaxH3Akatz']
  .map(id=>makeElement({workflow:id}));
const modes=['standard','plus'].map(mode=>makeElement({mode}));
for(const key of ['create','image-create','history','image-history','accounts','vast-accounts','kie-accounts']){
  assert.ok(html.includes('data-view="'+key+'"'),'Nav route must exist: '+key);
}
assert.deepEqual([...html.matchAll(/data-workflow="([^"]+)"/g)].map(m=>m[1]),workflow.map(x=>x.dataset.workflow));
for(const key of workflow.map(x=>x.dataset.workflow)){
  assert.ok(html.includes('data-workflow="'+key+'"'),'Workflow option must exist: '+key);
}
for(const key of ['r15','koh1AntiObject','r4Lab'])assert.ok(!html.includes('data-workflow="'+key+'"'),'Retired R4 card must be removed');
const nodeKeys=['#videoFormats','#directEResume','#directEResumePanel','#directEId','#directENotice','#directEDetail','#directEStatus','#directESave','#directEDownload','#vastOpenPool','#vastOpenWorkflow','#runningHubControls','#runningHubResult','#vastControls','#menuBtn','#sidebar','#rifeNotice','#h3Notice','#akatzNotice','#mediaRequirements',
  '#imageDrop','#referenceImage','#videoDrop',
  '#videoReference','#generateBtn','#refreshAccounts','#accountSelect','#motionGalleryRefresh',
  '#rhWebSessionPanel','#akatzRecipeSelect','#akatzRecipeStatus',
  '#copyRhSessionCode','#selectRhSessionCode','#copyRhBookmarkTestCode','#rhSessionCodeManual','#connectRhWebSession','#rhWebSessionInput'];
const nodes=new Map(nodeKeys.map(key=>[key,makeElement()]));
nodes.set('#historyFilters',null);
const requested=[],uploads=[],errors=[],state={workflow:'motionflyHD',mode:'standard'};
const generated=()=>requested.push('generate');
const refreshed=()=>requested.push('refresh');
const documentQueries={
  '.nav-item':nav,'.workflow-card':workflow,'.mode-card':modes
};
const context={
  state,URLSearchParams,location:{search:''},
  $:selector=>{
    assert.ok(nodes.has(selector),'Unexpected document.querySelector: '+selector);
    return nodes.get(selector);
  },
  $$:selector=>{
    assert.ok(Object.hasOwn(documentQueries,selector),
      'Unexpected document.querySelectorAll: '+selector);
    return [...documentQueries[selector]];
  },
  switchView:view=>requested.push(view),
  generate:generated,refreshAccounts:refreshed,
  restoreRecentRifeFailure:()=>{},
  setMedia:(kind,file)=>uploads.push({kind,file}),
  updateEstimates:()=>{},updateGenerate:()=>{},
  toast:message=>errors.push(message),
  api:async(url,options)=>{requested.push({url,options});return {updated:true,account:{canGenerate:true}};},
  loadSession:async()=>requested.push('reload-session'),
  window:{vantaMotionGallery:{refresh:async()=>{}}}
};
assert.doesNotThrow(()=>vm.runInNewContext(executable,context),
  'Whole UI bootstrap must run without NodeList/forEach runtime errors');

for(const control of [...nav,...workflow,...modes]){
  assert.equal(typeof control.onclick,'function','All selectors must get a real click handler');
}
assert.equal(nodes.get('#generateBtn').onclick,generated);
assert.equal(nodes.get('#refreshAccounts').onclick,refreshed);
assert.equal(typeof nodes.get('#accountSelect').onchange,'function');
assert.ok(!html.includes('id="rhApiKeyPanel"'));
assert.ok(!html.includes('id="apiKeyInput"'));
nodes.get('#rhWebSessionInput').value='javascript:not-json';
await nodes.get('#connectRhWebSession').listener('click')();
assert.equal(requested.filter(x=>x?.url==='/api/runninghub/access-token').length,0);
nodes.get('#rhWebSessionInput').value='{"site":"runninghub.ai","access":"fixture-access"}';
await nodes.get('#connectRhWebSession').listener('click')();
assert.equal(requested.filter(x=>x?.url==='/api/runninghub/access-token').length,1);
assert.equal(nodes.get('#rhWebSessionInput').value,'','Imported session is cleared from the form');
assert.equal(nodes.get('#connectRhWebSession').disabled,false);
assert.ok(requested.includes('reload-session'));
nodes.get('#generateBtn').onclick();
nodes.get('#refreshAccounts').onclick();
assert.ok(requested.includes('generate')&&requested.includes('refresh'));
nav.find(x=>x.dataset.view==='image-history').onclick();
assert.ok(requested.includes('image-history'),'Image history navigation is bound');
nodes.get('#menuBtn').onclick();
assert.equal(nodes.get('#sidebar').classList.contains('open'),true);

const vastSelections=[];
context.window.vantaVast={select:(...args)=>vastSelections.push(args)};
workflow.find(x=>x.dataset.workflow==='vastMdmz').onclick();
assert.equal(state.workflow,'vastMdmz');
assert.deepEqual(vastSelections.at(-1),[true,true]);
assert.equal(nodes.get('#vastControls').hidden,false);
assert.equal(nodes.get('#runningHubControls').hidden,true);
assert.equal(nodes.get('#imageDrop').classList.contains('hidden'),false);
workflow.find(x=>x.dataset.workflow==='vastMdmz469').onclick();
assert.equal(state.workflow,'vastMdmz469');
assert.deepEqual(vastSelections.at(-1),[true,true,true]);
assert.equal(nodes.get('#runningHubControls').hidden,true);
workflow.find(x=>x.dataset.workflow==='vastAkatzE3').onclick();
assert.deepEqual(vastSelections.at(-1),[true,false]);
assert.match(nodes.get('#videoFormats').textContent,/100 MB/);
assert.equal(nodes.get('#vastControls').hidden,false);
assert.equal(nodes.get('#runningHubControls').hidden,true);
assert.equal(nodes.get('#imageDrop').classList.contains('hidden'),false);
workflow.find(x=>x.dataset.workflow==='rife60').onclick();
assert.equal(nodes.get('#vastControls').hidden,true);
assert.equal(nodes.get('#runningHubControls').hidden,false);
assert.equal(nodes.get('#imageDrop').classList.contains('hidden'),true,'RIFE must hide unused image input');
assert.equal(nodes.get('#rifeNotice').classList.contains('hidden'),false);
workflow.find(x=>x.dataset.workflow==='minimaxH3').onclick();
assert.equal(state.workflow,'minimaxH3');
assert.equal(nodes.get('#imageDrop').classList.contains('hidden'),false,'H3 needs the character image');
assert.equal(nodes.get('#h3Notice').classList.contains('hidden'),false);
assert.equal(nodes.get('#rifeNotice').classList.contains('hidden'),true);
workflow.find(x=>x.dataset.workflow==='minimaxH3Akatz').onclick();
assert.equal(state.workflow,'minimaxH3Akatz');
assert.equal(state.mode,'standard','Selecting Akatz preserves the chosen Standard machine');
assert.equal(modes.find(x=>x.dataset.mode==='standard').disabled,false);
assert.equal(nodes.get('#imageDrop').classList.contains('hidden'),false);
assert.equal(nodes.get('#akatzNotice').classList.contains('hidden'),false);
assert.equal(nodes.get('#h3Notice').classList.contains('hidden'),true);
assert.match(html,/<option value="turbo8-calibrated" selected>/,'Akatz opens with Turbo8 E selected');
assert.equal(vm.runInNewContext('readAkatzRecipe()',context),'turbo8-calibrated');
nodes.get('#akatzRecipeSelect').value='turbo8-calibrated';
nodes.get('#akatzRecipeSelect').listener('change')();
assert.ok(html.includes('<p id="akatzRecipeStatus">'+nodes.get('#akatzRecipeStatus').textContent+'</p>'));
nodes.get('#akatzRecipeSelect').value='turbo8';
nodes.get('#akatzRecipeSelect').listener('change')();
assert.match(nodes.get('#akatzRecipeStatus').textContent,/Versi dasar Turbo8/);
nodes.get('#akatzRecipeSelect').value='turbo8-face';
nodes.get('#akatzRecipeSelect').listener('change')();
assert.match(nodes.get('#akatzRecipeStatus').textContent,/Kandidat 8 langkah/);
nodes.get('#akatzRecipeSelect').value='remake';
nodes.get('#akatzRecipeSelect').listener('change')();
assert.match(nodes.get('#akatzRecipeStatus').textContent,/repo Akatz aktif/);
assert.ok(!html.includes('id="akatzExpression"'),'Retired experimental selector is removed');
assert.equal(state.akatzSubjectMask,undefined);assert.equal(state.akatzFaceControl,undefined);assert.equal(state.akatzExpression,undefined);
workflow.find(x=>x.dataset.workflow==='motionflyHD').onclick();
assert.equal(nodes.get('#h3Notice').classList.contains('hidden'),true,'H3 help must not leak into old workflows');
assert.equal(nodes.get('#akatzNotice').classList.contains('hidden'),true,'Akatz help is scoped to its own option');
assert.equal(modes.find(x=>x.dataset.mode==='standard').disabled,false);
assert.equal(nodes.get('#imageDrop').classList.contains('hidden'),false,'Other motion modes need image input');
assert.equal(state.workflow,'motionflyHD');
modes.find(x=>x.dataset.mode==='plus').onclick();
assert.equal(state.mode,'plus');
workflow.find(x=>x.dataset.workflow==='current').onclick();
modes.find(x=>x.dataset.mode==='standard').onclick();
assert.equal(state.mode,'standard');
assert.equal(state.workflow,'current');
assert.equal(workflow.filter(x=>x.classList.contains('selected')).length,1);
assert.ok(!html.includes('data-workflow="characterSwap"'));
assert.ok(!app.includes("characterSwap"));

assert.equal(typeof nodes.get('#imageDrop').listener('drop'),'function');
assert.equal(typeof nodes.get('#videoDrop').listener('drop'),'function');
assert.equal(typeof nodes.get('#referenceImage').onchange,'function');
assert.equal(typeof nodes.get('#videoReference').onchange,'function');
const sample={name:'test.png'};
nodes.get('#referenceImage').files=[sample];
nodes.get('#referenceImage').onchange();
assert.deepEqual(uploads,[{kind:'image',file:sample}]);
// The replacement is a complete workflow: a fresh photo/video pair and a ready
// token account must enable Generate without any diagnostic task in History.
state.workflow='motionflyHD';state.image=sample;state.video={name:'test.mp4'};
state.accounts=[{canGenerate:true}];state.submission=null;
const readiness=app.slice(app.indexOf('function updateGenerate(){'),app.indexOf('function workflowName(){'));
vm.runInNewContext(readiness+'\nupdateGenerate();',context);
assert.equal(nodes.get('#generateBtn').disabled,false);
nodes.get('#accountSelect').value='unavailable';
context.updateGenerate();
assert.equal(nodes.get('#generateBtn').disabled,true,'An unavailable manual account cannot use another account implicitly');
nodes.get('#accountSelect').value='auto';
state.image=null;context.updateGenerate();
assert.equal(nodes.get('#generateBtn').disabled,true,'MotionFly must require its photo input');
state.image=sample;state.submission={jobId:'uploading'};context.updateGenerate();
assert.equal(nodes.get('#generateBtn').disabled,true,'Prevent duplicate uploads during submission');
console.log('PASS: complete Create boot and nav, workflow/mode clicks, image+video upload, Generate, Refresh handlers work.');
