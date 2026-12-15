const state = {
  view: 'create', workflow: 'motionflyHD', mode: 'standard', session: null, accounts: [],poolRefresh:null,poolReading:false,
  image: null, video: null, videoDuration: 0, task: null, pollTimer: null, elapsedTimer: null, startedAt: null,
  historyPollTimer: null, historyClockTimer: null, historyPollBusy: false, historyFilter: 'all',
  registeredTaskIds: new Set(), submission:null, submissionTimer:null, submissionPolling:false,
};
const $ = s => document.querySelector(s);
const $$ = s => [...document.querySelectorAll(s)];

function getDeviceId(){
  const key='vantaDeviceIdV1';
  let id=localStorage.getItem(key);
  if(!id){
    if(globalThis.crypto?.randomUUID) id=crypto.randomUUID().replaceAll('-','');
    else id=`${Date.now().toString(36)}_${Math.random().toString(36).slice(2)}_${Math.random().toString(36).slice(2)}`;
    localStorage.setItem(key,id);
  }
  return id;
}

function toast(message, error=false){ const el=$('#toast'); el.textContent=message; el.classList.toggle('error',error); el.classList.add('show'); clearTimeout(toast.t); toast.t=setTimeout(()=>el.classList.remove('show'),4200); }
function fmtTime(seconds){ seconds=Math.max(0,Math.round(seconds||0)); const m=Math.floor(seconds/60),s=seconds%60; return m?`${m}m ${String(s).padStart(2,'0')}s`:`${s}s`; }
function fmtElapsed(ms){
  const sec=Math.floor(Math.max(0,Number(ms)||0)/1000);
  const h=Math.floor(sec/3600),m=Math.floor(sec%3600/60),s=sec%60;
  return [h,m,s].map(n=>String(n).padStart(2,'0')).join(':');
}
function renderLiveTaskDuration(){
  if(!state.task||!['running','processing','waiting_output','finalizing'].includes(state.task.currentState))return;
  const el=$('#taskEstimate');
  if(!el)return;
  if(state.task.currentState==='waiting_output'){
    if(Number.isFinite(state.task.providerRuntimeSeconds)&&state.task.providerRuntimeSeconds>=0)
      el.textContent='Durasi render · '+fmtElapsed(state.task.providerRuntimeSeconds*1000);
    return;
  }
  const started=Date.parse(state.task.submittedAt||'');
  if(!Number.isFinite(started))return;
  el.textContent='Sejak dikirim · '+fmtElapsed(Date.now()-started);
}
function machineLabel(mode){return mode==='plus'?'Plus':mode==='lite'?'Lite':'Standard';}
function fileSize(n){ if(!n)return '0 B'; const u=['B','KB','MB','GB']; let i=0,v=n; while(v>=1024&&i<u.length-1){v/=1024;i++} return `${v.toFixed(i?1:0)} ${u[i]}`; }
function escapeHtml(s=''){ return String(s).replace(/[&<>'"]/g,c=>({'&':'&amp;','<':'&lt;','>':'&gt;',"'":'&#39;','"':'&quot;'}[c])); }

function switchView(view){
  if(!document.getElementById('view-'+view))return;
  state.view=view;
  document.querySelectorAll('.view').forEach(v=>v.classList.toggle('active',v.id===`view-${view}`));
  document.querySelectorAll('.nav-item').forEach(b=>b.classList.toggle('active',b.dataset.view===view));
  const titles={create:'Motion Control','image-create':'Image Generation',history:'Motion History',
    'image-history':'Image History',accounts:'RunningHub Pool','kie-accounts':'kie.ai Pool','vast-accounts':'Vast.ai Pool'};
  $('#pageTitle').textContent=titles[view]||'VANTA Studio';
  const group=['create','image-create'].includes(view)?'create':
    ['history','image-history'].includes(view)?'history':'accounts';
  document.querySelectorAll('.nav-group').forEach(x=>{
    const opened=x.dataset.group===group;
    x.classList.toggle('expanded',opened);
    x.querySelector('[data-nav-group]')?.setAttribute('aria-expanded',String(opened));
  });
  $('#sidebar').classList.remove('open');
  $('#sidebarOverlay')?.classList.remove('visible');
  document.body.classList.remove('sidebar-open');
  window.vantaVast?.watchHistory(view==='history');
  if(view==='history'){
    renderHistory();
    window.vantaVast?.refresh().catch(error=>toast(error.message,true));
  }
  if(view==='accounts')refreshAccounts();
  if(view==='vast-accounts')window.vantaVast?.status();
  window.vantaKieNavigation?.(view);
}

async function api(url, options={}){ const r=await fetch(url,{...options,headers:{'X-Vanta-Device':getDeviceId(),...(options.body instanceof FormData?{}:{'Content-Type':'application/json'}),...(options.headers||{})}}); let data={}; try{data=await r.json()}catch{} if(!r.ok){const error=new Error(data.error||`HTTP ${r.status}`);error.status=r.status;error.code=data.code;throw error;}return data; }

async function claimBrowserHistory(){
  const selected=history()
    .filter(x=>x.taskId&&x.accountId)
    .sort((a,b)=>(isActiveHistoryStatus(b.status)?1:0)-(isActiveHistoryStatus(a.status)?1:0))
    .slice(0,30);
  if(!selected.length)return true;
  try{
    const claimed=await api('/api/tasks/claim',{method:'POST',body:JSON.stringify({tasks:selected.map(x=>({
      taskId:x.taskId,accountId:x.accountId,startedAt:x.startedAt,workflow:x.workflow,
      mode:x.mode,video:x.video,outputKind:x.outputKind
    }))})});
    // When a legacy task is still active, never retire its account until the
    // server has safely captured its credential for independent monitoring.
    const accepted=new Set((claimed.restoredIds||[]).map(String));
    const mustPreserve=selected.filter(x=>isActiveHistoryStatus(x.status)||x.status==='success');
    if(mustPreserve.some(x=>!accepted.has(String(x.taskId))))return false;
    return true;
  }catch(error){
    console.warn('History claim will retry',error.message);
    return false;
  }
}
async function syncServerHistory(){
  try{
    const data=await api('/api/tasks/history');
    const remote=Array.isArray(data.tasks)?data.tasks:[];
    state.registeredTaskIds=new Set(remote.map(x=>String(x.taskId)));
    const locals=history();
    const merged=new Map(locals.map(x=>[String(x.taskId),x]));
    for(const task of remote){
      const id=String(task.taskId),local=merged.get(id)||{};
      const preserveSuccess=local.status==='success'&&task.status==='check_error';
      merged.set(id,{...local,taskId:id,accountId:task.accountId,account:task.accountName,
        workflow:task.workflow||local.workflow,mode:task.mode||local.mode,
        outputKind:task.outputKind||local.outputKind,video:task.video||local.video,
        startedAt:task.submittedAt||local.startedAt,
        status:preserveSuccess?'success':task.status,
        ...(preserveSuccess?{}:{finishedAt:task.finishedAt||local.finishedAt,
          resultUrl:task.resultUrl||local.resultUrl,
          referenceMaskUrl:task.referenceMaskUrl||local.referenceMaskUrl,
          hasFrameDiagnostics:task.hasFrameDiagnostics||local.hasFrameDiagnostics||false,
          cameraQA:task.cameraQA||local.cameraQA,
          inputDiagnostics:task.inputDiagnostics||local.inputDiagnostics,
          providerProgress:task.providerProgress||local.providerProgress,
          providerRuntimeSeconds:task.providerRuntimeSeconds??local.providerRuntimeSeconds??null,
          error:task.error||null,statusDetail:task.statusDetail||null,
          ...(task.failureCategory==='provider_audit'?{diagnosis:null,diagnosisChecked:true}:{}),
          providerCode:task.providerCode??null,deliveryNote:task.deliveryNote||null})});
    }
    setHistory([...merged.values()].sort((a,b)=>Date.parse(b.startedAt||0)-Date.parse(a.startedAt||0)));
    if(state.view==='history')renderHistory();
  }catch(error){console.warn('Server History synchronization pending',error.message);}
}
async function loadSession(){
  state.session=await api('/api/session');
  state.accounts=state.session.accounts||[];
  state.poolRefresh=state.session.poolRefresh||null;renderPoolRefresh();
  renderAccountSelect();renderAccounts();updatePoolSummary();
  // Balance-based removal is independent from browser History recovery.
  // Retired account credentials remain encrypted on the server so legacy tasks
  // can be recovered even after their account leaves Account Pool.
  await syncServerHistory();
  await refreshAccounts();
  claimBrowserHistory().then(async claimed=>{
    state.historyClaimed=Boolean(claimed);
    if(!claimed)console.warn('History recovery can retry using retired account escrow');
    await syncServerHistory();
  }).catch(error=>console.warn('Background History recovery',error.message));
}
function sortedRunningHubAccounts(){
  const coins=a=>{const s=a.status,value=s?.billingVersion==='NEW'?s.balancePoint:s?.remainCoins;
    return s&&!s.error&&value!=null&&Number.isFinite(Number(value))?Number(value):null;};
  return [...state.accounts].sort((a,b)=>{
    const x=coins(a),y=coins(b);
    if(x===null&&y!==null)return 1;
    if(y===null&&x!==null)return -1;
    if(x!==null&&y!==null){
      if((x>0)!==(y>0))return Number(y>0)-Number(x>0);
      if((a.status?.billingVersion==='NEW')===(b.status?.billingVersion==='NEW')&&x!==y)return y-x;
      if(a.status?.billingVersion==='NEW'&&b.status?.billingVersion==='NEW'&&x===y){
        const rh=Number(b.status.transitionCoinRemained||0)-Number(a.status.transitionCoinRemained||0);
        if(Number.isFinite(rh)&&rh)return rh;
      }
    }
    const recent=Date.parse(b.addedAt||'')-Date.parse(a.addedAt||'');
    return Number.isFinite(recent)&&recent!==0?recent:String(a.id).localeCompare(String(b.id));
  });
}
function renderAccountSelect(){ const sel=$('#accountSelect'); const current=sel.value||'auto'; sel.innerHTML='<option value="auto">Automatic · akun terhubung</option>'+sortedRunningHubAccounts().map(a=>{
  const reason=a.canGenerate===false?(a.status?.billingConverting?' (saldo sedang dikonversi)':' (belum siap)'):'';
  return `<option value="${a.id}" ${a.canGenerate===false?'disabled':''}>${escapeHtml(a.name)} · Access token${reason}</option>`;
}).join(''); sel.value=[...sel.options].some(o=>o.value===current)?current:'auto'; }

async function refreshAccounts(event){
  const manual=event?.type==='click';
  if(!manual&&state.poolReading)return;
  if(!manual)state.poolReading=true;
  const refreshBtn=$('#refreshAccounts');
  if(manual&&refreshBtn){ refreshBtn.disabled=true; refreshBtn.classList.add('refreshing'); }
  if(manual&&!state.accounts.length){
    state.accounts=[];
    renderAccounts();
    updatePoolSummary();
    if(refreshBtn){ refreshBtn.disabled=false; refreshBtn.classList.remove('refreshing'); }
    return;
  }
  try{
    const data=manual?await api('/api/accounts/refresh',{method:'POST',body:'{}'}):await api('/api/accounts/status');
    state.accounts=data.accounts||[];
    state.poolRefresh=data.poolRefresh||state.poolRefresh;renderPoolRefresh();
    renderAccounts();
    renderAccountSelect();
    updatePoolSummary();
    if(event?.type==='click'&&data.tokenRenewal){
      const {renewed,failed,accessOnly}=data.tokenRenewal;
      if(failed)toast(`${renewed} token diperbarui. ${failed} akun belum bisa diperbarui. Lihat keterangan pada akun.`,true);
      else if(renewed)toast(`Token ${renewed} akun berhasil diperbarui. Saldo dan task sudah diperbarui.`);
      else if(accessOnly)toast('Saldo dan task sudah diperbarui. Access token masih aktif.');
    }
    if(data.autoRemovedCount>0)toast(`${data.autoRemovedCount} akun dikeluarkan dari pilihan generasi. Task lama tetap dipantau.`);
  }catch(e){
    if(manual)toast(e.message,true);
    else console.warn('Pool status synchronization pending',e.message);
  }finally{
    if(!manual)state.poolReading=false;
    if(manual&&refreshBtn){ refreshBtn.disabled=false; refreshBtn.classList.remove('refreshing'); }
  }
}
function renderPoolRefresh(){
  const data=state.poolRefresh||{};
  const timestamp=value=>{
    const date=new Date(value||'');
    return Number.isFinite(date.getTime())?date.toLocaleString('id-ID',{
      day:'2-digit',month:'short',hour:'2-digit',minute:'2-digit',timeZone:'Asia/Jakarta'})+' WIB':null;
  };
  const checked=$('#poolLastChecked'),renewed=$('#poolLastTokenRefresh'),notice=$('#poolRefreshNotice'),next=$('#poolNextCheck');
  if(next)next.textContent=timestamp(data.nextAutomaticCheckAt)?
    'Berikutnya: '+timestamp(data.nextAutomaticCheckAt):'Jadwal otomatis setiap 2 jam';
  if(checked)checked.textContent=timestamp(data.lastAutomaticCheckAt)?
    'Pemeriksaan otomatis: '+timestamp(data.lastAutomaticCheckAt):'Menunggu pemeriksaan otomatis';
  if(renewed)renewed.textContent=timestamp(data.lastTokenRefreshAt)?
    'Token terakhir diperbarui: '+timestamp(data.lastTokenRefreshAt):'Token belum diperbarui';
  if(notice){notice.textContent=data.reconnectRequired?data.reconnectRequired+' akun perlu dihubungkan ulang':'';
    notice.hidden=!data.reconnectRequired;}
}
function runningHubPoolFunding(status){
  if(!status||status.error||status.stale)return 'unverified';
  if(status.billingConverting)return 'converting';
  const finite=value=>value!=null&&value!==''&&typeof value!=='boolean'&&Number.isFinite(Number(value));
  const known=value=>finite(value)&&Number(value)>=0;
  if(status.billingVersion==='NEW'){
    const points=status.balancePoint,rh=status.transitionCoinRemained;
    if(finite(points)&&Number(points)>0||known(rh)&&Number(rh)>0)return 'available';
    if(finite(points)&&Number(points)<0)return 'negative';
    return finite(points)&&known(rh)?'empty':'unverified';
  }
  if(status.apiType==='WEB_SESSION'&&status.billingVersion!=='OLD')return 'unverified';
  return known(status.remainCoins)?Number(status.remainCoins)>0?'available':'empty':'unverified';
}
function updatePoolSummary(){
  if(['image-create','image-history','kie-accounts','vast-accounts'].includes(state.view)){
    window.vantaKiePoolSummary?.();updateGenerate();return;
  }
  const funded=state.accounts.filter(a=>a.canGenerate===true&&runningHubPoolFunding(a.status)==='available');
  $('#poolCount').textContent=`${funded.length} akun bersaldo`; $('#poolCredits').textContent=String(funded.length);
  const unit=$('#poolReadyUnit'); if(unit)unit.textContent='akun bersaldo';
  $('#poolDot').classList.toggle('ready',funded.length>0); updateGenerate();
}
function renderAccounts(){
  const root=$('#accountList'); if(!state.accounts.length){root.innerHTML='<div class="empty-state">Belum ada akun di pool.<br>Hubungkan access token RunningHub dari panel di sebelah kiri.</div>';return;}
  const amount=value=>value!=null&&value!==''&&typeof value!=='boolean'&&Number.isFinite(Number(value))?Number(value).toLocaleString('id-ID',{maximumFractionDigits:12}):'—';
  const funds=s=>s?.error?'Saldo —':s?.billingVersion==='NEW'?`Points ${amount(s.balancePoint)}`:
    s?.apiType==='WEB_SESSION'&&s.billingVersion!=='OLD'?`RH lama ${amount(s.remainCoins)} · Points belum tersedia`:`RH ${amount(s?.remainCoins)}`;
  const renewal=s=>{
    if(s.error)return '';
    const value=s.sessionRenewal;
    if(value?.refreshAvailable===false)return 'Access token masih aktif; refresh token belum tersimpan untuk pembaruan otomatis.';
    if(value?.state==='failed')return value.code==='RH_WEB_REFRESH_MISSING'?
      'Access token masih aktif; refresh token belum tersimpan untuk pembaruan otomatis.':
      value.code==='RH_WEB_REFRESH_REJECTED'?'Access token masih aktif; refresh token ditolak RunningHub.':
      'Access token masih aktif; pembaruan token belum berhasil. Coba Refresh kembali.';
    if(value?.refreshedAt)return 'Token diperbarui '+new Date(value.refreshedAt).toLocaleTimeString('id-ID',
      {hour:'2-digit',minute:'2-digit',timeZone:'Asia/Jakarta'})+' WIB';
    return '';
  };
  const daily=s=>{
    const gift=s.dailyCredit;
    if(!gift)return '';
    if(['claimed','already_claimed'].includes(gift.state)&&runningHubPoolFunding(s)==='unverified')
      return 'Klaim harian dikonfirmasi; saldo belum terverifikasi';
    if(['claimed','already_claimed'].includes(gift.state)&&runningHubPoolFunding(s)==='negative')
      return 'Klaim harian dikonfirmasi; saldo points masih negatif';
    if(gift.state==='claimed')return 'Kredit gratis: diklaim'+(gift.amount>0?' +'+amount(gift.amount)+' points':'');
    return {already_claimed:'Kredit gratis: sudah diklaim',unavailable:'Kredit gratis belum tersedia',
      pending:'Klaim kredit sedang dipastikan',failed:'Klaim kredit belum berhasil',
      requires_action:'Klaim perlu pemeriksaan di RunningHub'}[gift.state]||'';
  };
  root.innerHTML=sortedRunningHubAccounts().map(a=>{const s=a.status||{};const ok=!s.error&&a.status,ready=a.canGenerate===true;return `<div class="account-card"><div><div class="account-card-main"><div class="account-icon">◎</div><div><strong>${escapeHtml(a.name)}</strong><small>Access token · ${ready?runningHubPoolFunding(s)==='available'?'Saldo terverifikasi':runningHubPoolFunding(s)==='negative'?'Saldo points negatif':runningHubPoolFunding(s)==='empty'?'Sesi aktif · saldo 0':'Sesi aktif · saldo belum terverifikasi':s.billingConverting?'Saldo sedang dikonversi':'Status tidak tersedia'}</small></div></div><div class="account-metrics"><span>${funds(s)}</span>${ok&&s.billingVersion==='NEW'?`<span>RH ${amount(s.transitionCoinRemained)}</span>`:''}${ok&&s.walletBalance>0&&s.currency?`<span>Wallet ${escapeHtml(s.currency)} ${amount(s.walletBalance)}</span>`:''}<span>Tasks ${ok?amount(s.currentTaskCounts):'—'}</span>${s.error?`<span>${escapeHtml(s.error)}</span>`:''}${renewal(s)?`<span>${escapeHtml(renewal(s))}</span>`:''}${daily(s)?`<span>${escapeHtml(daily(s))}</span>`:''}</div></div><button class="delete-account" data-delete="${a.id}" type="button" aria-label="Remove ${escapeHtml(a.name)}" title="Remove account"><span class="delete-account-icon" aria-hidden="true"><svg viewBox="0 0 24 24" focusable="false"><path d="M9 3h6l1 2h4v2H4V5h4l1-2Zm-2 6h10l-1 11H8L7 9Zm3 2v7h2v-7h-2Zm4 0v7h2v-7h-2Z"/></svg></span><span class="delete-account-label">Remove</span></button></div>`}).join('');
  $$('[data-delete]').forEach(btn=>btn.onclick=async()=>{try{
    // Claim browser-only completed History BEFORE changing the provider key vault.
    await claimBrowserHistory();
    const existing=history().filter(x=>x.accountId===btn.dataset.delete&&x.status==='success');
    if(existing.length){
      const remote=await api('/api/tasks/history');
      const captured=new Set((remote.tasks||[]).map(x=>String(x.taskId)));
      if(existing.some(x=>!captured.has(String(x.taskId))))
        throw Error('Akun belum dihapus: ada hasil lama yang belum aman didaftarkan di History VANTA.');
    }
    await api(`/api/accounts/${btn.dataset.delete}`,{method:'DELETE'});
    toast('Akun dikeluarkan dari pool; hasil History tetap disimpan di VANTA.');
    await loadSession();
  }catch(e){toast(e.message,true)}});
}

function setMedia(kind,file){
  $('#directEStatus').textContent='';
  state[kind]=file;
  if(!file)$(kind==='image'?'#referenceImage':'#videoReference').value='';
  window.vantaVast?.mediaChanged(kind);
  if(kind==='image'){const p=$('#imagePreview'); if(!file){p.innerHTML='';p.classList.remove('active');updateGenerate();return} const url=URL.createObjectURL(file);p.innerHTML=`<img src="${url}" alt="Reference preview"><div class="media-overlay"><div><strong>${escapeHtml(file.name)}</strong><small>${fileSize(file.size)}</small></div><button class="remove-media" data-remove="image">×</button></div>`;p.classList.add('active');const preview=p.querySelector('img');
    preview.onload=()=>{if(state.image===file && preview.isConnected)window.vantaVast?.photoReady(file,preview.naturalWidth,preview.naturalHeight);};
  }
  else renderVideoPreview(file);
  bindMediaRemoval();
  updateGenerate();
}
function bindMediaRemoval(){
  $$('[data-remove]').forEach(btn=>btn.onclick=e=>{e.preventDefault();e.stopPropagation();setMedia(btn.dataset.remove,null)});
}
function renderVideoPreview(file){
  const p=$('#videoPreview'),old=p.querySelector('video');
  if(old)URL.revokeObjectURL(old.src);
  state.videoDuration=0;
  p.classList.toggle('active',!!file);
  if(!file){p.innerHTML='';updateEstimates();return;}
  // OpenJutsu stages the untouched file. Only the rented worker inspects it.
  const oj=state.workflow==='vastOpenJutsu';
  const preview=oj?'<span class="vast-oj-video">Video dipilih</span>':
    `<video src="${URL.createObjectURL(file)}" muted playsinline preload="metadata"></video>`;
  p.innerHTML=preview+`<div class="media-overlay"><div><strong>${escapeHtml(file.name)}</strong><small id="videoFileMeta">${fileSize(file.size)}</small></div><button class="remove-media" aria-label="Hapus video" data-remove="video">×</button></div>`;
  if(oj)return;
  const v=p.querySelector('video');
  v.onloadedmetadata=()=>{
    if(state.video!==file || !v.isConnected || state.workflow==='vastOpenJutsu')return;
    state.videoDuration=v.duration||0;
    window.vantaVast?.videoReady(file,state.videoDuration);
    $('#videoFileMeta').textContent=`${fileSize(file.size)} · ${fmtTime(v.duration)}`;
    updateEstimates();
  };
}
function updateEstimates(){
  // Plus runtime/credit estimates are not validated for these custom workflows.
  // Preserve the existing Standard estimate for Current only; do not invent a Plus value.
  for(const id of ['standardCredits','standardTime','plusCredits','plusTime'])$('#'+id).textContent='—';
  if(state.workflow!=='current'||!state.videoDuration)return;
  const standardRuntime=state.videoDuration*21.2;
  $('#standardTime').textContent=`± ${fmtTime(standardRuntime)}`;
  $('#standardCredits').textContent=`~ ${(standardRuntime*.20).toFixed(1)} RH`;
}
function updateGenerate(){
  if(state.workflow==='runninghubE60')updateDirectE();
  // RunningHub accepts independent paid tasks; only the current reference
  // upload/submission is exclusive. Accepted tasks continue in History.
  const ready=Boolean((state.workflow==='rife60'||state.image)&&state.video&&hasReadyRunningHubAccount()&&
    !state.submission);
  $('#generateBtn').disabled=!ready || ['vastAkatzE3','vastOpenJutsu'].includes(state.workflow)||(state.workflow==='runninghubE60'&&!!state.savingCanvas);
  if(!state.submission)$('#generateBtn').querySelector('span:first-child').textContent=
    state.workflow==='rife60'?'Interpolasi 60 FPS':state.workflow==='runninghubE60'?'Generate di RunningHub · 60 FPS':'Generate motion';
}
function hasReadyRunningHubAccount(){
  const selected=$('#accountSelect')?.value||'auto';
  return state.accounts.some(account=>account.canGenerate===true&&(selected==='auto'||account.id===selected));
}
function readAkatzRecipe(){
  return $('#akatzRecipeSelect')?.value||'turbo8-calibrated';
}
function workflowName(){
  if(state.workflow==='runninghubE60')return 'MiniMax H3 · Akatz V1.5 · Tekstur E · RunningHub 60 FPS · Acuan Foto';
  if(state.workflow==='motionflyHD')return 'MotionFly · 1080 HD';
  if(state.workflow==='minimaxH3AkatzV3')return 'MiniMax H3 · Akatz v3 · 1080p';
  if(state.workflow==='minimaxH3Akatz'){
    const recipe=readAkatzRecipe();
    if(recipe==='remake')return 'MiniMax H3 · Akatz · Viggle Remake · 1080p';
    if(recipe==='turbo8-vae-control')return 'MiniMax H3 · Akatz · Kontrol VAE';
    if(recipe==='turbo8-ref2v')return 'MiniMax H3 · Akatz V1.5 Native · 1080p · Turbo8 Ref2V F';
    if(recipe==='turbo8-calibrated')return 'MiniMax H3 · Akatz V1.5 Native · 1080p · Turbo8 tekstur E';
    if(recipe==='turbo8-detail')return 'MiniMax H3 · Akatz V1.5 Native · 1080p · Turbo8 tekstur bergerak';
    if(recipe==='turbo8-texture')return 'MiniMax H3 · Akatz V1.5 Native · 1080p · Turbo8 tekstur foto';
    return 'MiniMax H3 · Akatz V1.5 Native · 1080p · '+(recipe==='turbo8-face'?'Turbo8 wajah dan mimik':'Versi dasar');
  }
  if(state.workflow==='minimaxH3')return 'MiniMax H3 · Motion Control · 1080p';
  if(state.workflow==='rife60')return 'RIFE Adaptive · hingga 60 FPS';
  return 'Current Workflow';
}
function estimateSeconds(){ if(state.workflow!=='current'||state.mode!=='standard'||!state.videoDuration)return 0; return state.videoDuration*21.2; }
function startVisibleTimer(){
  // Internal task timestamps are retained for History; no unsolicited duration UI.
  state.startedAt=Date.now();
}
// Keep provider preflight errors visible rather than relying on a disappearing toast.
function clearFailureDetail(){
  const el=$('#taskFailureDetail');
  if(el){el.textContent='';el.classList.add('hidden');}
}
function displaySubmissionFailure(data,{restored=false}={}){
  modelProgressBar(null,true);
  const msg=String(data?.error||'Alasan kegagalan tidak dikembalikan provider.').trim().slice(0,950);
  const providerStage=data?.failureStage==='submitting';
  const ambiguous=data?.stage==='uncertain';
  const rejectedGraph=/prompt_outputs_failed_validation|RUNNINGHUB_WORKFLOW_VALIDATION|vhs_filenames_removed/i.test(msg);
  const capacityFull=/TASK_QUEUE_MAXED/i.test(String(data.error||''));
  const paidBalanceRequired=data?.failureCode==='RUNNINGHUB_PAID_BALANCE_REQUIRED';
  const insufficientBalance=data?.failureCode==='RUNNINGHUB_INSUFFICIENT_BALANCE';
  const missingWorkflow=data?.failureCode==='RH_WEB_WORKSPACE_NOT_FOUND';
  $('#taskSection').classList.remove('hidden');
  $('#taskStatus').textContent=ambiguous?'Status penerimaan belum pasti':
    missingWorkflow?'Workflow tidak ditemukan':
    insufficientBalance?'Kredit akun tidak mencukupi':
    paidBalanceRequired?'Pengiriman ditolak RunningHub':
    capacityFull?'Antrean akun penuh':
    rejectedGraph?'Workflow ditolak RunningHub':
    providerStage?'Pengiriman gagal':'Persiapan belum berhasil';
  $('#taskEstimate').textContent=ambiguous?
    'Jangan kirim ulang sebelum memeriksa History':
    insufficientBalance?'Task belum dibuat oleh RunningHub':
    providerStage||rejectedGraph?'Belum ada task ID dari RunningHub':
    'Gagal sebelum pengiriman task';
  $('#taskId').textContent='Belum ada task ID';
  if(data?.submissionAccount?.name)$('#taskAccount').textContent=data.submissionAccount.name;
  if(restored)$('#taskWorkflow').textContent='RIFE · ≤60 → 60 FPS';
  const el=$('#taskFailureDetail');
  if(el){
    el.textContent='Penyebab: '+msg+(restored?'\nKegagalan terakhir disimpan dari percobaan sebelumnya.':'');
    el.classList.remove('hidden');
  }
}
async function restoreRecentRifeFailure(){
  if(state.workflow!=='rife60'||state.task||state.submission)return;
  try{
    const data=await api('/api/generate/jobs');
    const latestRife=(data.jobs||[]).find(item=>item.workflow==='rife60');
    const recentFailure=latestRife&&['error','uncertain'].includes(latestRife.stage)&&
      Number.isFinite(Date.parse(latestRife.updatedAt))&&
      Date.now()-Date.parse(latestRife.updatedAt)<12*60*60*1000;
    // Pre-deploy FPS errors are obsolete after the repaired FPS preflight.
    const oldFpsRejection=/FPS video harus mulai dari 1 dan lebih rendah dari 60 FPS|Video terdeteksi [\\d.]+ FPS\\. RIFE ini hanya menerima FPS sumber di bawah 60/i.test(String(latestRife?.error||''));
    const obsoleteCadenceRejection=/Pola frame tertahan terlalu tidak teratur/i.test(String(latestRife?.error||''));
    if(state.workflow==='rife60'&&!state.task&&!state.submission&&recentFailure&&!oldFpsRejection&&!obsoleteCadenceRejection)
      displaySubmissionFailure(latestRife,{restored:true});
  }catch(error){console.warn('RIFE failure recovery unavailable',error.message);}
}
function showStartingTask(){
  modelProgressBar(null);
  clearFailureDetail();
  state.startedAt=null;
  clearInterval(state.elapsedTimer);
  $('#taskSection').classList.remove('hidden');
  $('#resultSection').classList.add('hidden');
  $('#taskStatus').textContent='Mengunggah referensi…';
  $('#taskWorkflow').textContent=workflowName();
  $('#taskAccount').textContent=$('#accountSelect').value==='auto'?'Automatic':'Akun dipilih';
  $('#taskMode').textContent=machineLabel(state.mode);
  $('#taskId').textContent='Menunggu task ID';
  const est=estimateSeconds();
  $('#taskEstimate').textContent=est?`Estimasi ± ${fmtTime(est)}`:'Estimasi —';
  $('#taskSection').scrollIntoView({behavior:'smooth',block:'center'});
}

const ACTIVE_UPLOAD_KEY='vantaActiveUploadV1';
function uploadReferences(fd,requestId,progress){
  return new Promise((resolve,reject)=>{
    const xhr=new XMLHttpRequest();
    xhr.open('POST','/api/generate',true);
    xhr.setRequestHeader('X-Vanta-Device',getDeviceId());
    xhr.setRequestHeader('X-Vanta-Request-Id',requestId);
    xhr.responseType='json';
    xhr.timeout=7*60*1000; // Transport timeout only; media processing runs separately on the server.
    xhr.upload.onprogress=e=>{
      if(e.lengthComputable)progress(Math.min(100,Math.round(e.loaded/e.total*100)));
    };
    xhr.onload=()=>{
      const data=xhr.response||{};
      if(xhr.status>=200&&xhr.status<300)return resolve(data);
      const err=new Error(data.error||'Upload belum berhasil. Periksa koneksi lalu coba kembali.');
      err.status=xhr.status;reject(err);
    };
    xhr.onerror=()=>reject(new Error('Koneksi terputus ketika mengunggah referensi.'));
    xhr.ontimeout=()=>reject(new Error('Upload belum mendapat respons dari server. Memeriksa apakah file sudah diterima.'));
    xhr.onabort=()=>reject(new Error('Upload terputus sebelum selesai.'));
    xhr.send(fd);
  });
}
async function requestRifeUpload(url,options,timeoutMs=45000){
  const delays=[0,600,1800,4200];
  for(const [attempt,delay] of delays.entries()){
    if(delay)await new Promise(resolve=>setTimeout(resolve,delay));
    const controller=new AbortController();
    const timeout=setTimeout(()=>controller.abort(),timeoutMs);
    try{
      const data=await api(url,{...options,signal:controller.signal});
      if(data?.jobId||Number.isSafeInteger(data?.receivedBytes))return data;
      throw new Error('Server belum mengonfirmasi unggahan.');
    }catch(error){
      const retryable=!error.status||[408,429,500,502,503,504].includes(error.status)||error.code==='RIFE_PART_BUSY';
      if(!retryable)throw error;
      if(attempt===delays.length-1){
        if(error.status)throw error;
        throw new Error('Koneksi ke Vanta terputus saat mengunggah video. Coba lagi setelah koneksi stabil.');
      }
    }finally{clearTimeout(timeout);}
  }
}
async function uploadRifeParts(endpoint,video,{mode,accountId},progress){
  const upload=await requestRifeUpload(endpoint,{method:'PUT',
    body:JSON.stringify({name:video.name,size:video.size,type:video.type,mode,accountId})});
  if(upload.jobId)return upload;
  const {partBytes,receivedBytes}=upload;
  if(!Number.isSafeInteger(partBytes)||partBytes<=0||!Number.isSafeInteger(receivedBytes)||receivedBytes<0||receivedBytes>video.size)
    throw new Error('Server belum bisa memulai unggahan video. Muat ulang Vanta lalu coba lagi.');
  progress(Math.floor(receivedBytes/video.size*100));
  for(let offset=receivedBytes;offset<video.size;offset+=partBytes){
    const end=Math.min(offset+partBytes,video.size);
    const response=await requestRifeUpload(`${endpoint}/parts/${offset}`,{method:'PUT',
      headers:{'Content-Type':'application/octet-stream'},body:video.slice(offset,end)});
    if(response.receivedBytes!==end)throw new Error('Server belum mengonfirmasi potongan video yang dikirim.');
    progress(Math.floor(end/video.size*100));
  }
  return null;
}
function displayUploadFailure(message){
  $('#taskStatus').textContent='Unggahan belum berhasil';
  $('#taskEstimate').textContent='Pengiriman video terhenti';
  $('#taskId').textContent='Belum ada task ID';
  const detail=$('#taskFailureDetail');
  detail.textContent=message;
  detail.classList.remove('hidden');
  modelProgressBar(null,true);
  toast(message,true);
}
function clearSubmission(){
  clearInterval(state.submissionTimer);
  state.submissionTimer=null;
  state.submission=null;
  state.submissionPolling=false;
  localStorage.removeItem(ACTIVE_UPLOAD_KEY);
  clearInterval(state.elapsedTimer);
  updateGenerate();
}
function stageDescription(stage,info){
  if(stage==='saving_upload')return 'Menyimpan video…';
  // Internal preprocessing steps must not clutter the user's flow.
  if(stage==='preparing_models'){
    const label=info?.component==='accelerator'?'akselerator':'model karakter';
    const percent=Number.isSafeInteger(info?.loaded)&&Number.isSafeInteger(info?.total)&&info.total>0?
      ' · '+Math.min(100,Math.floor(info.loaded/info.total*100))+'%':'';
    if(info?.phase==='downloading')return 'Mengunduh '+label+percent;
    if(info?.phase==='uploading')return 'Mengunggah '+label+percent;
    if(info?.phase==='waiting_confirmation')return 'Menunggu konfirmasi unggahan…';
    if(info?.phase==='verifying')return 'Memeriksa '+label+'…';
    if(info?.phase==='ready')return 'Model Akatz siap';
    return 'Menyiapkan model Akatz…';
  }
  return stage==='submitting'?'Mengirim task…':'Memulai generate…';
}
function modelProgressBar(info,stopped=false){
  const track=$('#taskProgressTrack'),bar=$('#taskProgressBar');
  track.hidden=stopped;
  const known=info&&['downloading','uploading','waiting_confirmation'].includes(info.phase)&&
    Number.isSafeInteger(info.loaded)&&info.loaded>=0&&Number.isSafeInteger(info.total)&&info.total>0;
  track.classList.toggle('indeterminate',!known&&!stopped);
  if(known){const percent=Math.min(100,info.loaded/info.total*100);
    bar.style.width=percent+'%';track.setAttribute('aria-valuemin','0');
    track.setAttribute('aria-valuemax','100');track.setAttribute('aria-valuenow',String(Math.floor(percent)));
  }else{bar.style.width=stopped?'0%':'';track.removeAttribute('aria-valuenow');}
}
function showSubmissionStage(data){
  $('#taskSection').classList.remove('hidden');
  const model=data.stage==='preparing_models'?data.modelPreparation:null;
  $('#taskStatus').textContent=stageDescription(data.stage,model);
  $('#taskId').textContent='Menunggu task ID';
  $('#taskEstimate').textContent=Number.isSafeInteger(model?.loaded)&&Number.isSafeInteger(model?.total)&&model.total>0?
    Math.round(model.loaded/1048576)+' / '+Math.round(model.total/1048576)+' MB':
    data.stage==='submitting'?'Menunggu konfirmasi':'Sedang diproses';
  modelProgressBar(model);
  $('#generateBtn').querySelector('span:first-child').textContent='Memproses…';
}
function completedSubmission(data){
  const task=data.task;
  if(!task?.taskId)return;
  // A completed submission is processed once even after a refresh.
  const already=history().some(x=>String(x.taskId)===String(task.taskId));
  state.task=task;
  state.task.currentState=task.taskStatus==='RUNNING'?'running':'queued';
  const iso=task.submittedAt||new Date().toISOString();
  const ms=Date.parse(iso);state.startedAt=Number.isFinite(ms)?ms:Date.now();
  clearSubmission();
  showTask(task);
  if(!already)saveHistory({taskId:task.taskId,accountId:task.accountId,
    workflow:task.workflow.name,outputKind:task.workflow.outputKind||'video',
    mode:task.mode,account:task.accountName,video:state.video?.name||'Video referensi',
    videoSeconds:state.videoDuration,status:task.taskStatus==='RUNNING'?'processing':'queued',
    startedAt:iso,runtimeMs:null,resultUrl:null,referenceMaskUrl:null,error:null});
  if(state.image&&state.video)saveReferenceMedia(String(task.taskId),state.image,state.video).catch(()=>{});
  if(task.trackingRegistered!==false)state.registeredTaskIds.add(String(task.taskId));
  startPolling();
}
async function checkSubmission(){
  const current=state.submission;
  if(!current||state.submissionPolling)return;
  state.submissionPolling=true;
  try{
    const data=await api('/api/generate/jobs/'+encodeURIComponent(current.jobId));
    if(state.submission?.jobId!==current.jobId)return;
    current.notFound=0;
    if(data.stage==='accepted'){
      completedSubmission(data);
    }else if(data.stage==='error'){
      displaySubmissionFailure(data);
      toast('Proses gagal. Detail penyebab ditampilkan di Live Task.',true);
      clearSubmission();
    }else if(data.stage==='uncertain'){
      displaySubmissionFailure(data);
      toast('Status RunningHub belum pasti. Jangan kirim ulang sebelum memeriksa History.',true);
      clearSubmission();
    }else{
      showSubmissionStage(data);
    }
  }catch(error){
    if(state.submission?.jobId!==current.jobId)return;
    if(error.status===404){
      current.notFound=(current.notFound||0)+1;
      if(current.notFound>=3){
        displayUploadFailure(current.uploadError||'Unggahan belum tercatat. Pilih kembali video lalu coba lagi.');
        clearSubmission();
        return;
      }
    }
    $('#taskStatus').textContent='Menghubungkan kembali…';
    $('#taskEstimate').textContent='Memeriksa status upload tanpa mengirim ulang';
  }finally{state.submissionPolling=false;}
}
function trackSubmission(jobId,uploadError){
  clearInterval(state.submissionTimer);
  state.submission={jobId,uploadError};
  localStorage.setItem(ACTIVE_UPLOAD_KEY,jobId);
  showStartingTask();
  startVisibleTimer();
  $('#generateBtn').disabled=true;
  checkSubmission();
  state.submissionTimer=setInterval(checkSubmission,3500);
}
async function resumeSubmission(){
  if(state.task||state.submission)return;
  let id=localStorage.getItem(ACTIVE_UPLOAD_KEY);
  if(!id){
    try{
      const data=await api('/api/generate/jobs');
      const active=(data.jobs||[]).find(x=>!['accepted','error','uncertain'].includes(x.stage));
      id=active?.jobId||null;
    }catch(error){console.warn('Submission restore deferred',error.message);}
  }
  if(id)trackSubmission(id);
}
async function generate(){
  if(['vastAkatzE3','vastOpenJutsu'].includes(state.workflow))return;
  if((state.workflow!=='rife60'&&!state.image)||!state.video||state.submission)return;
  if(!hasReadyRunningHubAccount()){
    toast('Akun RunningHub belum siap. Periksa status akun di Pool.',true);
    return;
  }
  const rife=state.workflow==='rife60';
  const fd=new FormData();
  if(!rife){
    fd.append('referenceImage',state.image);
    fd.append('videoReference',state.video);
    fd.append('workflow',state.workflow==='runninghubE60'?'minimaxH3Akatz':state.workflow);
    if(state.workflow==='runninghubE60')fd.append('akatzRecipe','turbo8-direct-e60');
    if(state.workflow==='minimaxH3Akatz')fd.append('akatzRecipe',readAkatzRecipe());
    fd.append('mode',state.mode);
    fd.append('accountId',$('#accountSelect').value||'auto');
  }
  // Stop the old single-task Live panel poll before showing a new upload.
  // No provider cancel/delete is sent: the accepted task remains in the
  // encrypted server registry and is monitored in Motion History.
  if(state.task){
    clearInterval(state.pollTimer);
    state.pollTimer=null;
    state.task=null;
  }
  const id=crypto.randomUUID();
  state.submission={jobId:id};
  localStorage.setItem(ACTIVE_UPLOAD_KEY,id);
  $('#generateBtn').disabled=true;
  showStartingTask();
  startVisibleTimer();
  const progress=percent=>{
    if(state.submission?.jobId!==id)return;
    $('#taskStatus').textContent='Mengunggah referensi…';
    $('#taskEstimate').textContent=percent+'% terkirim';
    $('#generateBtn').querySelector('span:first-child').textContent='Mengunggah '+percent+'%';
    modelProgressBar({phase:'uploading',loaded:percent,total:100});
  };
  let checkAfterFailure=!rife;
  try{
    let data;
    if(rife){
      const endpoint='/api/generate/rife-upload/'+id;
      const mode=state.mode,accountId=$('#accountSelect').value||'auto';
      data=await uploadRifeParts(endpoint,state.video,{mode,accountId},progress);
      if(state.submission?.jobId!==id)return;
      checkAfterFailure=true;
      if(!data){
        showSubmissionStage({stage:'saving_upload'});
        data=await requestRifeUpload(endpoint+'/complete',{method:'POST'},90000);
      }
    }else data=await uploadReferences(fd,id,progress);
    if(state.submission?.jobId!==id)return;
    if(data.jobId!==id)throw new Error('Server belum mengonfirmasi penerimaan unggahan.');
    trackSubmission(data.jobId);
  }catch(error){
    if(state.submission?.jobId!==id)return;
    if(checkAfterFailure&&!(error.status>=400&&error.status<500&&![408,429].includes(error.status))){
      // A lost acknowledgement may still refer to the original persisted job.
      trackSubmission(id,error.message);
      $('#taskStatus').textContent='Menghubungkan kembali…';
      $('#taskEstimate').textContent='Memeriksa konfirmasi unggahan';
      return;
    }
    displayUploadFailure(error.message);
    clearSubmission();
  }
}

function showTask(data){
  modelProgressBar(null);
  clearInterval(state.elapsedTimer);
  $('#taskSection').classList.remove('hidden');
  $('#resultSection').classList.add('hidden');
  $('#taskStatus').textContent=data.taskStatus==='RUNNING'?'Memproses':'Dalam antrean';
  $('#taskWorkflow').textContent=data.workflow.name;
  $('#taskAccount').textContent=data.accountName;
  $('#taskMode').textContent=machineLabel(data.mode);
  $('#taskId').textContent=`#${data.taskId}`;
  const est=estimateSeconds();
  $('#taskEstimate').textContent=est?`Estimasi ± ${fmtTime(est)}`:'Estimasi —';
  renderLiveTaskDuration();
  toast('Task dikirim ke RunningHub. Kamu bisa generate lagi; prosesnya tetap dipantau di Motion History.');
}
function startPolling(){clearInterval(state.pollTimer);pollTask();state.pollTimer=setInterval(pollTask,6000)}
async function pollTask(){
  const tracked=state.task;
  if(!tracked)return;
  try{
    const data=await api(`/api/tasks/${tracked.taskId}`,{method:'POST',body:JSON.stringify({accountId:tracked.accountId})});
    // An older request may finish after the next generation begins. Never
    // let its delayed result overwrite the new upload/Live Task UI.
    if(state.task!==tracked)return;
    if(data.state==='queued'||data.state==='running'||data.state==='finalizing'||data.state==='waiting_output'){
      const labels={queued:'Antrean RunningHub',running:'Diproses RunningHub',
        finalizing:'Menyiapkan video final',waiting_output:'Menunggu hasil RunningHub'};
      $('#taskStatus').textContent=data.providerStatus==='PENDING_SETTLEMENT'?'Menunggu penyelesaian tagihan':labels[data.state];
      state.task.currentState=data.state;
      state.task.providerRuntimeSeconds=data.providerRuntimeSeconds??null;
      $('#taskEstimate').textContent=data.message||'Status diperbarui dari RunningHub';
      renderLiveTaskDuration();
      updateHistory(state.task.taskId,{status:data.state,error:null,statusDetail:data.message||null,
        providerCode:data.rawCode??null,providerRuntimeSeconds:data.providerRuntimeSeconds??null});
    }
    if(data.state==='check_error'){
      state.task.currentState='check_error';
      $('#taskStatus').textContent='Menghubungkan kembali…';
      $('#taskEstimate').textContent=data.message||'Status terbaru belum tersedia';
      updateHistory(state.task.taskId,{status:'check_error',
        error:data.message||'Pemantauan dilanjutkan otomatis saat RunningHub merespons.',runtimeMs:null});
    }
    if(data.state==='failed') finishFailed(data.message||'Task gagal.',data.failure||null);
    if(data.state==='success'){
      const results=selectTaskOutputs(data.outputs, state.task.workflow.outputKind,state.task.taskId,state.task.accountId);
      if(!results.videoUrl) return finishFailed('RunningHub tidak mengembalikan video mask/generasi.');
      results.cameraQA=data.cameraQA||null;
      results.deliveryNote=data.deliveryNote||null;
      finishSuccess(results);
    }
  }catch(e){
    if(state.task!==tracked)return;
    console.warn('poll',e.message);
    $('#taskStatus').textContent='Menghubungkan kembali…';
    $('#taskEstimate').textContent='Memeriksa status secara otomatis';
    updateHistory(state.task.taskId,{status:'check_error',
      error:'Status terbaru belum tersedia. Pemeriksaan akan diulang.',runtimeMs:null});
  }
}
function selectTaskOutputs(outputs,kind,taskId,accountId){
  const items=Array.isArray(outputs)?outputs:[];
  const isFrame=o=>String(o.nodeId)==='5108'||/VANTA_AKATZ_3_FRAME_PNG/i.test(String(o.fileUrl||'')+' '+String(o.filename||o.fileName||''));
  const isArchive=o=>/zip/i.test(String(o.fileType||''))||/\.zip(?:\?|$)/i.test(String(o.fileUrl||''));
  const archive=items.find(o=>isArchive(o)&&!isFrame(o));
  const frames=items.find(o=>isArchive(o)&&isFrame(o));
  const video=(kind==='diagnostic'?items.find(o=>String(o.nodeId)==='393'):null)
    ||items.find(o=>/video|^mp4$/i.test(String(o.fileType||''))||/\.mp4(?:\?|$)/i.test(String(o.fileUrl||'')));
  const referenceMask=kind==='diagnostic'
    ?(items.find(o=>String(o.nodeId)==='394')||items.find(o=>String(o.fileType||'').toLowerCase().includes('image')))
    :null;
  const preview=(video||archive)&&taskId&&accountId?'/api/tasks/'+encodeURIComponent(taskId)+'/preview?accountId='+
    encodeURIComponent(accountId)+'&deviceId='+encodeURIComponent(getDeviceId()):null;
  const frameZipUrl=frames&&taskId&&accountId?'/api/tasks/'+encodeURIComponent(taskId)+'/frames?accountId='+
    encodeURIComponent(accountId)+'&deviceId='+encodeURIComponent(getDeviceId()):null;
  return {videoUrl:preview||video?.fileUrl||null,referenceMaskUrl:referenceMask?.fileUrl||null,frameZipUrl};
}
function finishFailed(msg,failure=null){
  clearInterval(state.pollTimer);clearInterval(state.elapsedTimer);
  const elapsed=Date.now()-state.startedAt;
  $('#taskEstimate').textContent='Task gagal';
  toast(msg,true);
  updateHistory(state.task.taskId,{status:'failed',finishedAt:new Date().toISOString(),runtimeMs:elapsed,error:msg,...(failure?{diagnosis:formatTaskDiagnosis(failure,msg),diagnosisChecked:true}:{})});
  state.task=null;$('#taskStatus').textContent='Failed';updateGenerate();
}
function finishSuccess(result){
  clearInterval(state.pollTimer);clearInterval(state.elapsedTimer);
  const elapsed=Date.now()-state.startedAt;
  $('#taskEstimate').textContent='Selesai';
  $('#taskStatus').textContent='Selesai';
  $('#resultSection').classList.remove('hidden');
  $('#resultVideo').src=result.videoUrl;
  // Final files are served through separate inline-preview and attachment endpoints.
  const finalDownload=(typeof result.videoUrl==='string'&&
    /^\/api\/tasks\/\d+\/preview\?accountId=/.test(result.videoUrl))
      ?result.videoUrl.replace('/preview?','/download?'):result.videoUrl;
  $('#downloadBtn').href=finalDownload;
  const framesDownload=$('#framesDownloadBtn');
  if(framesDownload){framesDownload.classList.toggle('hidden',!result.frameZipUrl);if(result.frameZipUrl)framesDownload.href=result.frameZipUrl;else framesDownload.removeAttribute('href');}
  const diagnostic=state.task.workflow.outputKind==='diagnostic';
  $('#resultHeading').textContent=diagnostic?'Tes SAM3 selesai — hasil mask':'Generation completed';
  $('#resultMediaLabel').textContent=diagnostic?'Mask gerakan SAM3 (BUKAN hasil motion transfer)':'Video hasil generasi';
  // The Camera QA classification is an internal, advisory diagnostic.
  // A successful RunningHub video does not imply camera validation has passed.
  $('#resultCacheState').textContent=diagnostic?'Hasil diagnostik siap diperiksa':'Hasil siap diputar';
  $('#downloadBtn').textContent=diagnostic?'Download video mask':'Download video';
  $('#referenceMaskWrap').classList.toggle('hidden',!diagnostic||!result.referenceMaskUrl);
  if(result.referenceMaskUrl){$('#referenceMaskPreview').src=result.referenceMaskUrl;$('#referenceMaskDownload').href=result.referenceMaskUrl;}
  $('#resultWorkflow').textContent=state.task.workflow.name;
  updateHistory(state.task.taskId,{status:'success',finishedAt:new Date().toISOString(),runtimeMs:elapsed,resultUrl:result.videoUrl,referenceMaskUrl:result.referenceMaskUrl,hasFrameDiagnostics:Boolean(result.frameZipUrl),cameraQA:result.cameraQA||null,deliveryNote:result.deliveryNote||null});
  state.task=null;updateGenerate();
  $('#resultSection').scrollIntoView({behavior:'smooth',block:'start'});
  toast(result.deliveryNote|| (diagnostic?'Tes SAM3 selesai.':'Video berhasil dibuat.'));
}

const HISTORY_RETENTION_MS=3*24*60*60*1000;
const MEDIA_DB_NAME='vanta-history-references-v1';
function openReferenceDB(){
  return new Promise((resolve,reject)=>{
    if(!globalThis.indexedDB)return reject(new Error('Penyimpanan browser tidak didukung.'));
    const req=indexedDB.open(MEDIA_DB_NAME,1);
    req.onupgradeneeded=()=>{
      const store=req.result.createObjectStore('media',{keyPath:'taskId'});
      store.createIndex('createdAt','createdAt');
    };
    req.onsuccess=()=>resolve(req.result);
    req.onerror=()=>reject(req.error||new Error('Tidak dapat membuka penyimpanan referensi.'));
  });
}
async function saveReferenceMedia(taskId,image,video){
  if(!taskId||!image||!video)return;
  const db=await openReferenceDB();
  try{
    await new Promise((resolve,reject)=>{
      const tx=db.transaction('media','readwrite');
      tx.objectStore('media').put({taskId:String(taskId),image,video,createdAt:Date.now()});
      tx.oncomplete=()=>resolve();
      tx.onerror=()=>reject(tx.error||new Error('Gagal menyimpan referensi.'));
      tx.onabort=()=>reject(tx.error||new Error('Penyimpanan penuh.'));
    });
  }finally{db.close();}
}
async function loadReferenceMedia(taskId){
  const db=await openReferenceDB();
  try{return await new Promise((resolve,reject)=>{
    const req=db.transaction('media','readonly').objectStore('media').get(String(taskId));
    req.onsuccess=()=>resolve(req.result||null);
    req.onerror=()=>reject(req.error);
  });}finally{db.close();}
}
async function cleanupReferenceMedia(){
  const db=await openReferenceDB();
  try{await new Promise((resolve,reject)=>{
    const tx=db.transaction('media','readwrite');
    const index=tx.objectStore('media').index('createdAt');
    const cursor=index.openCursor(IDBKeyRange.upperBound(Date.now()-HISTORY_RETENTION_MS));
    cursor.onsuccess=()=>{if(cursor.result){cursor.result.delete();cursor.result.continue();}};
    tx.oncomplete=()=>resolve();
    tx.onerror=()=>reject(tx.error);
  });}finally{db.close();}
}
let previewVersion=0;
let previewUrls=[];
function releasePreviewMedia(){
  for(const media of ['historyPreviewVideo','historyPreviewSourceVideo']){
    const el=$('#'+media);
    if(el){el.pause();el.removeAttribute('src');el.load();}
  }
  $('#historyPreviewImage')?.removeAttribute('src');
  previewUrls.forEach(url=>URL.revokeObjectURL(url));previewUrls=[];
}

function history(){
  try{
    const raw=JSON.parse(localStorage.getItem('vantaHistoryV2')||'[]');
    const items=Array.isArray(raw)?raw:[];
    const now=Date.now();
    const kept=items.filter(item=>{
      const status=String(item?.status||'').toLowerCase();
      if(status!=='success'&&status!=='failed')return true;
      const terminalAt=Date.parse(item.finishedAt||item.startedAt||'');
      return !Number.isFinite(terminalAt)||(now-terminalAt)<=HISTORY_RETENTION_MS;
    });
    if(kept.length!==items.length)localStorage.setItem('vantaHistoryV2',JSON.stringify(kept.slice(0,100)));
    return kept;
  }catch{return[]}
}
function setHistory(items){localStorage.setItem('vantaHistoryV2',JSON.stringify(items.slice(0,100)))}
function saveHistory(item){setHistory([item,...history().filter(x=>x.taskId!==item.taskId)])}
function updateHistory(taskId,patch){
  setHistory(history().map(x=>x.taskId===taskId?{...x,...patch}:x));
  if(state.view==='history')renderHistory();
}
function isActiveHistoryStatus(status){return ['uploading','queued','running','processing','waiting_output','finalizing','check_error','unavailable'].includes(String(status||'').toLowerCase())}
function historyElapsed(item){
  const start=Date.parse(item.startedAt||'');
  const status=String(item.status||'').toLowerCase();
  if(status==='waiting_output'&&Number.isFinite(item.providerRuntimeSeconds)&&item.providerRuntimeSeconds>=0)
    return item.providerRuntimeSeconds*1000;
  if(['success','failed'].includes(status)&&Number.isFinite(start)){
    const finished=Date.parse(item.finishedAt||'');
    // Server synchronization supplies the terminal timestamps. A suspended
    // browser can retain a later local runtimeMs; it must not override them.
    if(Number.isFinite(finished))return Math.max(0,finished-start);
  }
  if(item.runtimeMs!=null&&Number.isFinite(Number(item.runtimeMs)))
    return Math.max(0,Number(item.runtimeMs));
  if(!Number.isFinite(start))return null;
  if(['running','processing','waiting_output','finalizing','check_error','unavailable'].includes(status))
    return Math.max(0,Date.now()-start);
  return null;
}
function historyStatusLabel(status){
  const s=String(status||'').toLowerCase();
  if(s==='queued')return 'Antrean RunningHub';
  if(s==='running'||s==='processing')return 'Diproses RunningHub';
  if(s==='waiting_output')return 'Menunggu hasil RunningHub';
  if(s==='finalizing')return 'Menyiapkan video final';
  if(s==='success')return 'Berhasil';
  if(s==='failed')return 'Gagal';
  if(s==='unavailable'||s==='check_error')return 'Status belum tersedia';
  return status||'—';
}
function historyStatusClass(status){
  const s=String(status||'').toLowerCase();
  if(s==='success')return 'success';
  if(s==='failed')return 'failed';
  if(s==='queued')return 'queued';
  if(['running','processing','finalizing','waiting_output'].includes(s))return 'processing';
  if(s==='unavailable'||s==='check_error')return 'processing';
  return 'neutral';
}
function resolveHistoryAccountId(item){
  if(item.accountId)return item.accountId;
  return state.accounts.find(a=>a.name===item.account)?.id||null;
}
function formatTaskDiagnosis(failure,fallback='APIKEY_TASK_STATUS_ERROR'){
  if(!failure)return 'RunningHub tidak menyertakan detail failedReason pada respons task ini.';
  const position=[failure.nodeName,failure.nodeId?`ID ${failure.nodeId}`:''].filter(Boolean).join(' · ');
  const kind=failure.exceptionType||'Error';
  return [position,kind,failure.message].filter(Boolean).join(' | ')||fallback;
}
async function diagnoseFailedTask(item){
  const accountId=resolveHistoryAccountId(item);
  if(!accountId)throw new Error('Akun task tidak lagi ada di Account Pool.');
  const result=await api(`/api/tasks/${encodeURIComponent(item.taskId)}`,{method:'POST',body:JSON.stringify({accountId})});
  if(result.state!=='failed')throw new Error(`Status task sekarang: ${result.state||'tidak diketahui'}`);
  if(result.failureCategory==='provider_audit'){
    updateHistory(item.taskId,{accountId,error:result.message,diagnosis:null,diagnosisChecked:true});
    return result.message;
  }
  const diagnosis=formatTaskDiagnosis(result.failure,result.message);
  updateHistory(item.taskId,{accountId,diagnosis,diagnosisChecked:true});
  return diagnosis;
}
async function inspectRecentFailedTasks(){
  const candidates=history().filter(item=>item.status==='failed'&&item.taskId&&!item.diagnosisChecked).slice(0,3);
  for(const item of candidates){
    try{await diagnoseFailedTask(item);}
    catch(error){console.warn('task diagnosis',String(item.taskId),error.message);}
  }
}
function historyFilterMatches(item){
  const status=String(item?.status||'').toLowerCase();
  if(state.historyFilter==='success')return status==='success';
  if(state.historyFilter==='failed')return status==='failed';
  if(state.historyFilter==='process')return ['uploading','queued','running','processing','waiting_output','finalizing','unavailable','check_error'].includes(status);
  return true;
}
function syncHistoryFilterUI(){
  $$('.history-filter').forEach(btn=>btn.classList.toggle('active',btn.dataset.historyFilter===state.historyFilter));
}
function renderHistory(){
  syncHistoryFilterUI();
  const allItems=history();
  const items=allItems.filter(historyFilterMatches);
  const root=$('#historyBody');
  // The table is a legacy fallback. Do not construct rows for every task
  // on each one-second refresh when the Nora gallery is available.
  if(window.vantaGallery){
    items.push(...(window.vantaVast?.historyItems() || []).filter(historyFilterMatches));
    window.vantaGallery.renderMotion(items);
    return;
  }
  if(!items.length){
    window.vantaGallery?.renderMotion([]);
    const message=allItems.length?'Tidak ada generation pada filter ini.':'Belum ada riwayat generation.';
    root.innerHTML=`<tr class="history-empty-row"><td colspan="7">${message}</td></tr>`;
    return;
  }
  root.innerHTML=items.map(x=>{
    const statusClass=historyStatusClass(x.status);
    const statusLabel=historyStatusLabel(x.status);
    const elapsed=historyElapsed(x);
    const renderTime=x.status==='waiting_output'&&Number.isFinite(x.providerRuntimeSeconds)&&x.providerRuntimeSeconds>=0;
    const durationLabel=renderTime?'Durasi render':(['success','failed'].includes(String(x.status||'').toLowerCase())?'Total waktu':'Sejak dikirim');
    const durationTitle=renderTime?'Durasi render yang dilaporkan RunningHub':'Dihitung sejak task diterima RunningHub';
    const duration=elapsed===null?'':`<small class="history-duration" title="${durationTitle}">${durationLabel} · ${fmtElapsed(elapsed)}</small>`;
    const error=x.error?`<small class="history-error" title="${escapeHtml(x.error)}">${escapeHtml(x.error)}</small>`:'';
    const diagnosis=x.diagnosis?`<small class="history-diagnosis">${escapeHtml(x.diagnosis)}</small>`:'';
    // Keep cameraQA on the task for audit, but never show raw internal classifications in History.
    const cameraInfo='';
    const statusDetail=x.statusDetail&&isActiveHistoryStatus(x.status)?
      `<small class="history-diagnosis">${escapeHtml(x.statusDetail)}</small>`:'';
    const deliveryNote=x.deliveryNote?
      `<small class="history-diagnosis">${escapeHtml(x.deliveryNote)}</small>`:'';
    const inspect=x.status==='failed'&&x.taskId?`<button type="button" class="history-diagnose-btn" data-diagnose-task="${escapeHtml(x.taskId)}">Periksa penyebab</button>`:x.status==='unavailable'&&x.taskId?`<button type="button" class="history-diagnose-btn" data-recover-task="${escapeHtml(x.taskId)}">Periksa lagi</button>`:'';

    const safeUrl=x.resultUrl?escapeHtml(x.resultUrl):'';
    const resolvedAccountId=resolveHistoryAccountId(x);
    const accountStillAvailable=state.accounts.some(a=>a.id===resolvedAccountId)||state.registeredTaskIds.has(String(x.taskId));
    const rawDownloadUrl=(accountStillAvailable&&x.taskId)
      ? `/api/tasks/${encodeURIComponent(x.taskId)}/download?accountId=${encodeURIComponent(resolvedAccountId)}&deviceId=${encodeURIComponent(getDeviceId())}`
      : (x.resultUrl||'');
    const rawPreviewUrl=(accountStillAvailable&&x.taskId)
      ? `/api/tasks/${encodeURIComponent(x.taskId)}/preview?accountId=${encodeURIComponent(resolvedAccountId)}&deviceId=${encodeURIComponent(getDeviceId())}`
      : (x.resultUrl||'');
    const safeDownloadUrl=escapeHtml(rawDownloadUrl);
    const safePreviewUrl=escapeHtml(rawPreviewUrl);
    const extraMask=x.referenceMaskUrl?`<a class="history-action-btn download" href="${escapeHtml(x.referenceMaskUrl)}" target="_blank" rel="noopener noreferrer">Mask referensi</a>`:'';
    const frameLink=x.hasFrameDiagnostics&&accountStillAvailable?`<a class="history-action-btn download" href="/api/tasks/${encodeURIComponent(x.taskId)}/frames?accountId=${encodeURIComponent(resolvedAccountId)}&deviceId=${encodeURIComponent(getDeviceId())}">3 frame PNG</a>`:'';
    const result=x.resultUrl
      ? `<div class="history-actions"><button type="button" class="history-action-btn preview" data-preview-url="${safePreviewUrl}" data-download-url="${safeDownloadUrl}" data-preview-task="${escapeHtml(x.taskId||'')}">Lihat detail</button><a class="history-action-btn download" href="${safeDownloadUrl}">Download</a>${frameLink}${extraMask}</div>`
      : (isActiveHistoryStatus(x.status)?'<span class="history-pending"><span class="history-live-dot"></span>Menunggu hasil</span>':'—');
    return `<tr data-task-id="${escapeHtml(x.taskId||'')}">
      <td data-label="Time">${new Date(x.startedAt).toLocaleString('id-ID')}</td>
      <td data-label="Workflow">${escapeHtml(x.workflow)}</td>
      <td data-label="Mode">${escapeHtml(machineLabel(x.mode))}</td>
      <td data-label="Account">${escapeHtml(x.account)}</td>
      <td data-label="Video" class="history-video-name">${escapeHtml(x.video)}</td>
      <td data-label="Status"><span class="history-status ${statusClass}"><span></span>${escapeHtml(statusLabel)}</span>${duration}${error}${diagnosis}${statusDetail}${deliveryNote}${cameraInfo}${inspect}</td>
      <td data-label="Result">${result}</td>
    </tr>`;
  }).join('');
  window.vantaGallery?.renderMotion(items);
}
const historyStatusChecks=new Map();
function refreshHistoryTask(item){
  const id=String(item.taskId);
  const pending=historyStatusChecks.get(id);
  if(pending)return pending;
  const accountId=resolveHistoryAccountId(item);
  const accountMissing='Akun pemilik task belum ditemukan. Gunakan Pulihkan akun task di detail History.';
  if(!accountId){
    updateHistory(item.taskId,{status:'unavailable',error:accountMissing,runtimeMs:null});
    return;
  }
  const check=api('/api/tasks/'+encodeURIComponent(id),{method:'POST',body:JSON.stringify({accountId})}).then(data=>{
    if(['queued','running','finalizing','waiting_output'].includes(data.state)){
      updateHistory(item.taskId,{accountId,status:data.state,error:null,statusDetail:data.message||null,
        providerCode:data.rawCode??null,providerRuntimeSeconds:data.providerRuntimeSeconds??null});
    }else if(data.state==='check_error'){
      updateHistory(item.taskId,{status:'check_error',
        error:data.message||'Memeriksa kembali status RunningHub secara otomatis.',runtimeMs:null});
    }else if(data.state==='failed'){
      updateHistory(item.taskId,{accountId,status:'failed',finishedAt:new Date().toISOString(),runtimeMs:historyElapsed(item),error:data.message||'Task gagal.',...(data.failure?{diagnosis:formatTaskDiagnosis(data.failure,data.message),diagnosisChecked:true}:{})});
    }else if(data.state==='success'){
      const outputs=selectTaskOutputs(data.outputs,item.outputKind,item.taskId,accountId);
      if(!outputs.videoUrl)throw new Error('Output video tidak tersedia pada respons RunningHub.');
      updateHistory(item.taskId,{accountId,status:'success',finishedAt:new Date().toISOString(),runtimeMs:historyElapsed(item),resultUrl:outputs.videoUrl,referenceMaskUrl:outputs.referenceMaskUrl,cameraQA:data.cameraQA||null,
        deliveryNote:data.deliveryNote||null,statusDetail:null,error:null,providerRuntimeSeconds:data.providerRuntimeSeconds??null});
    }
  }).catch(error=>{
    console.warn('history poll',item.taskId,error.message);
    if(error.status===409)updateHistory(item.taskId,{status:'unavailable',error:accountMissing,runtimeMs:null});
    else updateHistory(item.taskId,{status:'check_error',error:'Koneksi sementara terputus. Pemantauan akan diulang.',runtimeMs:null});
  }).finally(()=>historyStatusChecks.delete(id));
  historyStatusChecks.set(id,check);
  return check;
}
async function pollHistoryTasks(){
  if(state.historyPollBusy)return;
  state.historyPollBusy=true;
  try{
    // The server monitors registered tasks. Poll legacy browser history in small batches.
    const legacy=history().filter(item=>isActiveHistoryStatus(item.status)&&String(item.status).toLowerCase()!=='unavailable'&&item.taskId&&!state.registeredTaskIds.has(String(item.taskId)));
    const active=legacy.slice(0,2);
    for(const item of active){
      if(state.task&&String(state.task.taskId)===String(item.taskId))continue;
      await refreshHistoryTask(item);
    }
  }finally{
    state.historyPollBusy=false;
  }
}
function referenceLink(taskId,kind,accountId){
  return '/api/task-references/'+encodeURIComponent(taskId)+'/'+kind+
    '?accountId='+encodeURIComponent(accountId)+'&deviceId='+encodeURIComponent(getDeviceId());
}
async function renderReferenceDetails(taskId,version){
  const item=history().find(x=>String(x.taskId)===String(taskId));
  const accountId=item?resolveHistoryAccountId(item):null;
  const stored=await loadReferenceMedia(taskId).catch(()=>null);
  let onServer={image:false,video:false};
  if(accountId){
    try{onServer=await api('/api/task-references/'+encodeURIComponent(taskId)+
       '?accountId='+encodeURIComponent(accountId));}catch{}
  }
  if(version!==previewVersion)return;
  const entries=[
    {kind:'image',id:'historyPreviewImage',empty:'historyPreviewImageEmpty',blob:stored?.image},
    {kind:'video',id:'historyPreviewSourceVideo',empty:'historyPreviewSourceEmpty',blob:stored?.video}
  ];
  let available=0;
  for(const entry of entries){
    const element=$('#'+entry.id),empty=$('#'+entry.empty);
    element.hidden=true;empty.hidden=false;
    element.removeAttribute('src');
    if(entry.kind==='video'){element.pause();element.load();}
    const foundServer=!!onServer[entry.kind]&&!!accountId;
    if(foundServer){
      available++;
      element.src=referenceLink(taskId,entry.kind,accountId);
      element.hidden=false;empty.hidden=true;
      if(entry.kind==='video')element.load();
      element.onerror=()=>{if(version===previewVersion){element.hidden=true;empty.hidden=false;
        empty.textContent='Referensi tidak dapat diputar dari penyimpanan.';}};
    }else if(entry.blob){
      available++;
      const objectUrl=URL.createObjectURL(entry.blob);
      previewUrls.push(objectUrl);element.src=objectUrl;element.hidden=false;empty.hidden=true;
      if(entry.kind==='video')element.load();
    }else{
      empty.textContent='Referensi tidak tersedia pada riwayat lama ini.';
    }
  }
  $('#historyPreviewReferences').hidden=available===0;
  $('#historyPreviewLegacyNotice').hidden=available!==0;
  $('#historyPreviewLayout').classList.toggle('refs-unavailable',available===0);
}
async function openHistoryPreview(url,taskId='',downloadUrl=''){
  const modal=$('#historyPreviewModal'),result=$('#historyPreviewVideo');
  if(!modal||!result)return;
  const version=++previewVersion;
  releasePreviewMedia();
  $('#historyPreviewTitle').textContent=taskId?'Task #'+taskId:'Detail generasi';
  $('#historyPreviewDownload').href=downloadUrl||url;
  $('#historyPreviewDownload').removeAttribute('download');
  for(const empty of ['historyPreviewImageEmpty','historyPreviewSourceEmpty']){
    $('#'+empty).textContent='Memeriksa referensi…';
    $('#'+empty).hidden=false;
  }
  $('#historyPreviewImage').hidden=true;
  $('#historyPreviewSourceVideo').hidden=true;
  $('#historyPreviewReferences').hidden=false;
  $('#historyPreviewLegacyNotice').hidden=true;
  $('#historyPreviewLayout').classList.remove('refs-unavailable');
  modal.classList.remove('hidden');document.body.classList.add('modal-open');
  result.preload='metadata';result.src=url;result.load();
  result.onerror=()=>{if(version===previewVersion)toast('Video hasil tidak dapat dimuat.',true);};
  result.oncanplay=()=>{if(version===previewVersion)result.play().catch(()=>{});};
  if(taskId)await renderReferenceDetails(taskId,version);
}
function closeHistoryPreview(){
  ++previewVersion;
  releasePreviewMedia();
  $('#historyPreviewModal')?.classList.add('hidden');
  document.body.classList.remove('modal-open');
}
function bindHistoryActions(){
  const body=$('#historyBody');
  if(body){
    body.addEventListener('click',async e=>{
      const recovery=e.target.closest('[data-recover-task]');
      if(recovery){
        e.preventDefault();recovery.disabled=true;recovery.textContent='Memeriksa…';
        try{
          const taskId=recovery.dataset.recoverTask;
          const found=await api(`/api/tasks/${encodeURIComponent(taskId)}/recover`,{method:'POST',body:'{}'});
          updateHistory(taskId,{accountId:found.accountId,account:found.accountName,status:'check_error',error:null});
          await pollHistoryTasks();
          toast('Akun task ditemukan. Status sedang diperiksa.');
        }catch(error){
          updateHistory(recovery.dataset.recoverTask,{status:'unavailable',error:error.message,runtimeMs:null});
          toast(error.message,true);
        }finally{if(recovery.isConnected){recovery.disabled=false;recovery.textContent='Periksa lagi';}}
        return;
      }
      const diagnostic=e.target.closest('[data-diagnose-task]');
      if(diagnostic){
        e.preventDefault();
        const item=history().find(x=>String(x.taskId)===String(diagnostic.dataset.diagnoseTask));
        if(!item)return;
        diagnostic.disabled=true;diagnostic.textContent='Memeriksa…';
        try{await diagnoseFailedTask(item);}
        catch(error){toast('Tidak dapat mengambil detail task: '+error.message,true);}
        finally{if(diagnostic.isConnected){diagnostic.disabled=false;diagnostic.textContent='Periksa penyebab';}}
        return;
      }
      const btn=e.target.closest('[data-preview-url]');
      if(!btn)return;
      e.preventDefault();
      openHistoryPreview(btn.dataset.previewUrl,btn.dataset.previewTask||'',btn.dataset.downloadUrl||'');
    });
  }
  $('#historyPreviewClose')?.addEventListener('click',closeHistoryPreview);
  $('#historyPreviewCloseBottom')?.addEventListener('click',closeHistoryPreview);
  $$('[data-close-preview]').forEach(el=>el.addEventListener('click',closeHistoryPreview));
  document.addEventListener('keydown',e=>{if(e.key==='Escape')closeHistoryPreview();});
}

window.vantaMotionGallery={
  redraw(){renderHistory();},
  framesUrl(item){
    const id=String(item.taskId||''),accountId=resolveHistoryAccountId(item);
    if(!item.hasFrameDiagnostics||!/^\d{10,25}$/.test(id)||!accountId)return null;
    return '/api/tasks/'+encodeURIComponent(id)+'/frames?accountId='+encodeURIComponent(accountId)+'&deviceId='+encodeURIComponent(getDeviceId());
  },
  videoUrl(item){
    if(item.provider==='vast')return item.resultUrl;
    const id=String(item.taskId||'');
    if(!/^\d{10,25}$/.test(id)||!item.resultUrl)return null;
    const accountId=resolveHistoryAccountId(item);
    if(!accountId)return item.resultUrl;
    return '/api/tasks/'+encodeURIComponent(id)+'/preview?accountId='+
      encodeURIComponent(accountId)+'&deviceId='+encodeURIComponent(getDeviceId());
  },
  referenceUrl(item){
    if(item.provider==='vast')return null;
    if(/^RIFE ·/.test(String(item.workflow)))return null;
    const accountId=resolveHistoryAccountId(item);
    if(!accountId||!item.taskId)return null;
    return referenceLink(item.taskId,'image',accountId);
  },
  elapsed:historyElapsed,
  formatDuration:fmtElapsed,
  showReferences(item){
    const accountId=resolveHistoryAccountId(item);
    const preview=window.vantaMotionGallery.videoUrl(item);
    const download=accountId?'/api/tasks/'+encodeURIComponent(item.taskId)+'/download?accountId='+
      encodeURIComponent(accountId)+'&deviceId='+encodeURIComponent(getDeviceId()):item.resultUrl;
    if(preview)openHistoryPreview(preview,item.taskId,download);
  },
  async refresh(item){
    if(item?.provider==='vast')return window.vantaVast.refresh(item.taskId);
    await Promise.all([syncServerHistory(),item?null:window.vantaVast?.refresh()]);
    const selected=history().find(entry=>String(entry.taskId)===String(item?.taskId));
    if(selected&&isActiveHistoryStatus(selected.status)){
      if(state.task&&String(state.task.taskId)===String(selected.taskId))await pollTask();
      else await refreshHistoryTask(selected);
    }
    renderHistory();
  },
  async recover(item){
    const id=String(item.taskId||'');
    if(!/^\d{10,25}$/.test(id))throw Error('Task ID tidak valid.');
    // Recovery only checks existing RunningHub outputs; never creates a paid task.
    const found=await api('/api/tasks/'+encodeURIComponent(id)+'/recover',{method:'POST',body:'{}'});
    state.registeredTaskIds.add(id);
    updateHistory(id,{accountId:found.accountId,account:found.accountName,
      status:'check_error',error:null,statusDetail:'Akun berhasil dipulihkan; status akan diperiksa.',runtimeMs:null});
    await syncServerHistory();
    renderHistory();
    toast('Akun task berhasil dipulihkan. Pemantauan History dilanjutkan.');
  },
  async diagnose(item){
    await diagnoseFailedTask(item);
    renderHistory();
  },
  retry(){
    switchView('create');
    toast('Pilih kembali gambar dan video referensi, lalu kirim task baru bila sudah siap.');
  },
  async remove(item){
    const id=String(item.taskId||''),accountId=resolveHistoryAccountId(item);
    if(!['success','failed'].includes(String(item.status||'')))throw Error('Task masih aktif.');
    try{
      await api('/api/tasks/'+encodeURIComponent(id)+'/history',{
        method:'DELETE',body:JSON.stringify({accountId})});
    }catch(error){
      if(error.status!==404)throw error;
      // Legacy task not in server vault: remove browser-only history.
    }
    setHistory(history().filter(x=>String(x.taskId)!==id));
    state.registeredTaskIds.delete(id);
    renderHistory();
    toast('Hasil dihapus dari Motion History.');
  }
};
function startHistoryMonitor(){
  clearInterval(state.historyPollTimer);
  clearInterval(state.historyClockTimer);
  state.historyPollTimer=setInterval(pollHistoryTasks,8000);
  state.historyClockTimer=setInterval(()=>{
    if(state.view==='history'){
      renderHistory();
      window.vantaGallery?.refreshDurations();
    }
    renderLiveTaskDuration();
  },1000);
  setInterval(()=>{void syncServerHistory();if(!document.hidden)void refreshAccounts();},30000);
  pollHistoryTasks();
  inspectRecentFailedTasks();
}

// The internal control accepts a prepared measurement clip, not ordinary motion media.
if(new URLSearchParams(location.search).get('akatz')==='kontrol-vae'){
  $('#akatzRecipeSelect')?.add(new Option('Kontrol VAE · RGB 56 frame','turbo8-vae-control'));
}
document.querySelector('.akatz-editor-download')?.addEventListener('click',async event=>{
  event.preventDefault();const link=event.currentTarget;
  if(link.getAttribute('aria-busy')==='true')return;
  link.setAttribute('aria-busy','true');let url;
  try{
    const endpoint=new URL(link.href,location.href);
    endpoint.searchParams.set('akatzRecipe',readAkatzRecipe());
    if(Number.isFinite(state.videoDuration)&&state.videoDuration>0){
      endpoint.searchParams.set('frames',String(Math.max(6,Math.round(state.videoDuration*24))));
      const photo=$('#imagePreview')?.querySelector('img');
      if(photo?.naturalWidth&&photo?.naturalHeight){endpoint.searchParams.set('width',String(photo.naturalWidth));endpoint.searchParams.set('height',String(photo.naturalHeight));}
    }
    const response=await fetch(endpoint.href,{credentials:'same-origin'});
    if(!response.ok){const body=await response.json().catch(()=>({}));throw Error(body.error||'Workflow belum dapat diunduh.');}
    const workflow=await response.json();
    if(!Array.isArray(workflow.nodes)||!Array.isArray(workflow.links))throw Error('File workflow belum valid.');
    url=URL.createObjectURL(new Blob([JSON.stringify(workflow,null,2)+'\n'],{type:'application/json'}));
    const save=document.createElement('a');save.href=url;save.download=({remake:'VANTA_AKATZ_SOURCE_VIGGLE_REMAKE_6STEP_RUNNINGHUB.json','turbo8-face':'VANTA_AKATZ_TURBO8_FACE_GUIDE_RUNNINGHUB.json','turbo8-texture':'VANTA_AKATZ_TURBO8_TEKSTUR_RUNNINGHUB.json','turbo8-ref2v':'VANTA_AKATZ_TURBO8_REF2V_F_RUNNINGHUB.json','turbo8-calibrated':'VANTA_AKATZ_TURBO8_TEKSTUR_E_RUNNINGHUB.json','turbo8-detail':'VANTA_AKATZ_TURBO8_TEKSTUR_GERAK_RUNNINGHUB.json','turbo8-vae-control':'VANTA_AKATZ_KONTROL_VAE_56F.json'}[readAkatzRecipe()]||'VANTA_AKATZ_TURBO8_TIGA_FRAME_ZIP_R2_RUNNINGHUB.json');
    document.body.append(save);save.click();save.remove();toast('Workflow diunduh.');
  }catch(error){toast(error.message||'Unduhan workflow gagal.',true);}
  finally{link.removeAttribute('aria-busy');if(url)setTimeout(()=>URL.revokeObjectURL(url),1000);}
});

function initDropzone(label,input,kind){label.addEventListener('dragover',e=>{e.preventDefault();label.classList.add('dragover')});label.addEventListener('dragleave',()=>label.classList.remove('dragover'));label.addEventListener('drop',e=>{e.preventDefault();label.classList.remove('dragover');const f=e.dataTransfer.files?.[0];if(f)setMedia(kind,f)});input.onchange=()=>{const f=input.files?.[0];if(f)setMedia(kind,f)};}

$$('.nav-item').forEach(b=>b.onclick=()=>switchView(b.dataset.view));$('#menuBtn').onclick=()=>$('#sidebar').classList.toggle('open');
$$('.workflow-card').forEach(b=>b.onclick=()=>{
  $$('.workflow-card').forEach(x=>{x.classList.remove('selected');x.setAttribute('aria-pressed',String(x===b));});
  const wasOj=state.workflow==='vastOpenJutsu';
  b.classList.add('selected'); state.workflow=b.dataset.workflow;
  const oj=state.workflow==='vastOpenJutsu';
  const vast=oj || state.workflow==='vastAkatzE3';
  $('#runningHubControls').hidden=vast;
  $('#runningHubResult').hidden=vast;
  $('#vastControls').hidden=!vast;
  window.vantaVast?.select(vast,oj);
  if(state.video && wasOj!==oj){
    renderVideoPreview(state.video);
    bindMediaRemoval();
  }
  $('#videoFormats').textContent='MP4, MOV, WEBM · maks. '+(oj?'512':'100')+' MB';
  const videoOnly=state.workflow==='rife60';
  $('#imageDrop').classList.toggle('hidden',videoOnly);
  // One-video mode fills the media panel rather than leaving a blank image column.
  $('#videoDrop').style.gridColumn=videoOnly?'1 / -1':'';
  $('#mediaRequirements').textContent=oj?'Satu foto dan video 0,25–120 detik':videoOnly?'Cukup satu video dengan FPS ≤60 · gambar tidak diperlukan':'Kedua file wajib diisi';
  $('#videoDrop').querySelector('strong').textContent=videoOnly?'Source Video (≤60 FPS)':'Video Reference';
  $('#rifeNotice').classList.toggle('hidden',!videoOnly);
  $('#h3Notice').classList.toggle('hidden',state.workflow!=='minimaxH3');
  $('#directENotice').classList.toggle('hidden',state.workflow!=='runninghubE60');
  $('#akatzNotice').classList.toggle('hidden',state.workflow!=='minimaxH3Akatz');
  $$('.mode-card').forEach(x=>{x.disabled=false;});
  updateEstimates();updateGenerate();
  if(state.workflow==='rife60')restoreRecentRifeFailure();
});
function updateDirectE(){
  const both=!!(state.image&&state.video),partial=!!(state.image||state.video)&&!both;
  $('#directESave').textContent=both?'Simpan ke RunningHub dengan referensi':'Simpan template ke RunningHub';
  $('#directEDetail').textContent=partial?'Lengkapi foto dan video. Pilih satu orang dengan bahu dan tubuh terlihat jelas.':
    both?'Tekan Generate untuk memproses kedua referensi dan merender. Jika tubuh sulit terbaca, Vanta berhenti sebelum mengirim tugas. Untuk memeriksa Canvas tanpa render, pilih Simpan atau Unduh JSON.':
    'Pilih foto dan video satu orang dengan bahu dan tubuh terlihat jelas. Durasi mengikuti video. Tanpa referensi, tombol di bawah hanya menyiapkan template 15 detik.';
  $('#directESave').disabled=partial||state.savingCanvas||!!state.submission;
  $('#directEDownload').disabled=partial||state.savingCanvas;
  $('#directEResumePanel').hidden=both||partial;
  $('#directEResume').disabled=both||partial||!!state.savingCanvas||!!state.submission;
}
async function exportDirectE(action){
  if(state.savingCanvas||state.workflow!=='runninghubE60')return;
  const image=state.image,video=state.video,accountId=$('#accountSelect').value||'auto';
  if(!!image!==!!video)return;
  const data=new FormData();
  data.append('action',action);data.append('accountId',accountId);
  if(action==='resume')data.append('canvasId',$('#directEId').value.trim());
  if(image){data.append('referenceImage',image);data.append('videoReference',video);}
  const status=$('#directEStatus');
  state.savingCanvas=true;updateGenerate();
  status.textContent=action==='resume'?'Memeriksa ID tanpa render…':action==='save'?'Menyimpan di RunningHub tanpa render…':'Menyusun JSON…';
  try{
    const response=await fetch('/api/workflows/minimaxH3Akatz/direct-e60',{method:'POST',body:data,
      headers:{'X-Vanta-Device':getDeviceId()}});
    if(!response.ok)throw Error((await response.json().catch(()=>({}))).error||'Canvas belum terverifikasi. Periksa sesi RunningHub.');
    const bodyStatus=response.headers.get('X-Vanta-Body-Reference');
    if(action!=='download'){
      const result=await response.json();
      status.textContent=(result.reused?'Sudah tersimpan':'Tersimpan')+' di '+result.account+' · '+result.name+
        ' · ID '+result.id+(result.nodes?' · '+result.nodes+' node, '+result.links+' sambungan terverifikasi':'')+'. Buka workflow di RunningHub untuk menguji. Render belum dimulai.';
    }else{
      const file=await response.blob(),url=URL.createObjectURL(file),link=document.createElement('a');
      link.href=url;link.download=response.headers.get('Content-Disposition')?.match(/filename="([\w.-]+)"/)?.[1]||'VANTA-Akatz-E60-RunningHub.json';
      link.click();setTimeout(()=>URL.revokeObjectURL(url),30000);
      status.textContent=image?'JSON berisi susunan node tanpa media. Pilih Simpan untuk membuka Canvas dengan kedua referensi yang sudah diproses.':'JSON siap diimpor. Pilih foto yang sama di node 30 dan video 24 FPS di node 1000 sesuai durasi template.';
    }
    if(bodyStatus==='active')status.textContent+=' Acuan tubuh dari foto aktif di semua segmen.';
    if(bodyStatus==='full-photo')status.textContent+=' Vanta memakai foto utuh saja karena area tubuh belum bisa dipastikan.';
    if(image!==state.image||video!==state.video)status.textContent+=' Referensi berubah. Hasil ini memakai pilihan sebelumnya.';
  }catch(error){status.textContent=error.message;}
  finally{state.savingCanvas=false;updateGenerate();}
}
$('#directEResume').onclick=()=>exportDirectE('resume');
$('#directESave').onclick=()=>exportDirectE('save');
$('#directEDownload').onclick=()=>exportDirectE('download');
$('#akatzRecipeSelect')?.addEventListener('change',()=>{
  const descriptions={
    remake:'Resep repo Akatz aktif · 6 langkah. Hasil visual menunggu tes.',
    turbo8:'Versi dasar Turbo8 aktif · 8 langkah.',
    'turbo8-vae-control':'Pemeriksaan encoder dan decoder pada klip kontrol RGB 56 frame.',
    'turbo8-ref2v':'Uji F · Model gerak Ref2V delapan langkah. Foto memandu tampilan dan video asli memandu gerak di setiap segmen.',
    'turbo8-calibrated':'Turbo8 E memakai foto sebagai acuan tampilan di setiap segmen. Video referensi memandu gerak dan mimik.',
    'turbo8-detail':'Uji D · Seluruh segmen menerima tampilan foto lengkap dan dua cuplikan detail dari foto asli.',
    'turbo8-texture':'Uji C · Foto mengikuti bingkai yang sama di awal dan di setiap segmen video.',
    'turbo8-face':'Kandidat 8 langkah. Vanta menyiapkan gerak wajah dari foto dan video Anda sebelum generate.'
  };
  $('#akatzRecipeStatus').textContent=descriptions[readAkatzRecipe()];
  updateGenerate();
});
$$('.mode-card').forEach(b=>b.onclick=()=>{
  if(b.disabled)return;
  $$('.mode-card').forEach(x=>x.classList.remove('selected'));b.classList.add('selected');state.mode=b.dataset.mode;
});
initDropzone($('#imageDrop'),$('#referenceImage'),'image');initDropzone($('#videoDrop'),$('#videoReference'),'video');
window.vantaVast?.bindSources(()=>({photo:state.image,video:state.video}));
$('#vastOpenPool').onclick=()=>switchView('vast-accounts');
$('#vastOpenWorkflow').onclick=()=>{
  switchView('create');
  if(!['vastAkatzE3','vastOpenJutsu'].includes(state.workflow))$('[data-workflow="vastAkatzE3"]').click();
};
const launchParams=new URLSearchParams(location.search);
if(launchParams.get('view')==='history'){
  switchView('history');
}else if(launchParams.get('view')==='vast-accounts'){
  switchView('vast-accounts');
}else if(launchParams.get('workflow')==='runninghub-e60'){
  $('[data-workflow="runninghubE60"]').click();
}else if(['openjutsu','vastOpenJutsu'].includes(launchParams.get('workflow'))){
  $('[data-workflow="vastOpenJutsu"]').click();
}else if(['akatz-relay','vastAkatzE3'].includes(launchParams.get('workflow'))){
  $('[data-workflow="vastAkatzE3"]').click();
}
$('#generateBtn').onclick=generate;$('#refreshAccounts').onclick=refreshAccounts;
$('#accountSelect').onchange=updateGenerate;
$('#motionGalleryRefresh')?.addEventListener('click',()=>window.vantaMotionGallery.refresh()
  .catch(error=>toast('Status Motion History belum tersedia: '+error.message,true)));
const historyFilters=$('#historyFilters');
if(historyFilters) historyFilters.onclick=e=>{
  const btn=e.target.closest('[data-history-filter]');
  if(!btn)return;
  state.historyFilter=btn.dataset.historyFilter||'all';
  window.vantaGallery?.reset('motion');
  renderHistory();
};
$('#copyRhSessionCode')?.addEventListener('click',async()=>{
  const code=window.vantaRunningHubSessionCode;
  if(!code)return toast('Kode belum tersedia. Muat ulang halaman.',true);
  const copied=await window.vantaCopyRunningHubCode();
  toast(copied?'Kode tersalin. Simpan sebagai URL bookmark, lalu jalankan pada tab RunningHub yang sudah login.':'Kode ditampilkan. Tekan dan tahan teks kode, lalu pilih Salin.',!copied);
});
$('#selectRhSessionCode')?.addEventListener('click',()=>window.vantaSelectRunningHubCode());
$('#copyRhBookmarkTestCode')?.addEventListener('click',async()=>{
  const copied=await window.vantaCopyRunningHubBookmarkTest();
  toast(copied?'Kode uji tersalin. Simpan sebagai bookmark terpisah, lalu jalankan pada tab RunningHub.':'Pilih teks kode uji, lalu salin secara manual.',!copied);
});
const rhSessionCodeManual=$('#rhSessionCodeManual');
if(rhSessionCodeManual)rhSessionCodeManual.value=window.vantaRunningHubSessionCode||'';
$('#connectRhWebSession')?.addEventListener('click',async()=>{
  const input=$('#rhWebSessionInput'),value=input.value.trim(),button=$('#connectRhWebSession');
  if(!value)return toast('Tempel access token atau JSON RunningHub.',true);
  let session=value;
  if(value.startsWith('{')){try{session=JSON.parse(value);}catch{return toast('JSON token tidak valid.',true);}}
  else if(!/^(?:Bearer\s+)?[A-Za-z0-9._~+\/=:-]{12,16384}$/.test(value)||/^javascript:/i.test(value))
    return toast('Tempel access token atau isi popup, bukan kode javascript.',true);
  button.disabled=true;button.textContent='Memeriksa token…';
  try{
    const result=await api('/api/runninghub/access-token',{method:'POST',body:JSON.stringify({session})});
    input.value='';session=null;
    if(result.account?.canGenerate)toast(result.updated?'Access token akun diperbarui.':'Akun RunningHub terhubung.');
    else toast(result.account?.status?.error||'Akun tersimpan. Tekan Refresh untuk memeriksa statusnya.',true);
    await loadSession();
  }catch(error){toast(error.message,true);}
  finally{button.disabled=false;button.textContent='Hubungkan akun';}
});

bindHistoryActions();
resumeSubmission().catch(error=>console.warn('Upload resume pending',error.message));
loadSession().then(()=>{startHistoryMonitor();cleanupReferenceMedia().catch(()=>{});})
  .catch(e=>toast(e.message,true));updateEstimates();updateGenerate();renderHistory();

