(() => {
  'use strict';
  const el = name => document.getElementById('vast' + name);
  const usd = value => new Intl.NumberFormat('id-ID', {style:'currency',currency:'USD',minimumFractionDigits:3,maximumFractionDigits:4}).format(value);
  const number = value => new Intl.NumberFormat('id-ID', {maximumFractionDigits:1}).format(value);
  const when = time => new Date(time).toLocaleString('id-ID', {day:'numeric',month:'short',hour:'2-digit',minute:'2-digit'});
  // Keep the original labels on historical jobs and reject stale quotes.
  const relayJob=job=>job.spec?.revision?.startsWith('akatz-v1.5-relay2-');
  let openJutsu=false,ojPicked=false;
  const ojRevision='openjutsu-advanced-standard.1+vast-rife60.2';
  const ojJob=job=>job?.spec?.openJutsu===true || job?.spec?.revision===ojRevision ||
    job?.spec?.revision==='openjutsu-advanced-standard.1+vast-rife60.1';
  const ojOptions=()=>openJutsu?{workflow:'openjutsu',resolution:el('OjSize').value,
    role:el('OjRole').value.replace(/\s+/g,' ').trim()}:{};
  const autoLease=job=>ojJob(job) && job.autoExtend===true;
  const matchesOj=job=>job?.spec?.revision===ojRevision && autoLease(job) && job.maxBudget==null && job.maxHour==null &&
    job.spec.resolution===ojOptions().resolution && job.spec.role===ojOptions().role;
  const ojMinutes=()=>el('OjMinutes').value || el('OjMinutes').defaultValue;
  const currentMotion=job=>job.spec?.revision==='akatz-v1.5-texture-e-direct.1+vast-rife60.1';
  const pose1080=job=>job.spec?.revision==='akatz-v1.5-relay2-motion1080.1+vast-rife60.1';
  const motionJob=job=>pose1080(job) || job.spec?.revision==='akatz-v1.5-relay2-photo-motion.1+vast-rife60.1';
  const photoJob=job=>job.spec?.revision==='akatz-v1.5-relay2-photo-grid.1+vast-rife60.1';
  const hardwareText=r=>(r.provisional?'Profil awal, mulai ':'Kelas ')+r.vramGiB+' GB VRAM per GPU · RAM ≥ '+r.ramGiB+' GiB · disk ≥ '+r.diskGB+' GB';
  const textureE=job=>job.spec?.revision?.startsWith('akatz-native-1080-turbo8-motion-calibration-v1+');
  const workflow=job=>ojJob(job)?'OpenJutsu · Advanced Standard · '+job.spec.resolution+' · RIFE 60 FPS':currentMotion(job)?'Akatz V1.5 · Turbo8 Tekstur E · 1080p · 60 FPS':pose1080(job)?'Akatz V1.5 · Motion Control · 1080p · 60 FPS':motionJob(job)?'Akatz V1.5 · Motion Control · Resolusi foto · 60 FPS':photoJob(job)?'Akatz V1.5 · H3 Relay · Resolusi foto · 60 FPS':relayJob(job)?'Akatz V1.5 · H3 Relay 2.0 · 60 FPS':textureE(job)?'Akatz · Turbo8 tekstur E · 60 FPS':'Akatz E v3 · 60 FPS';
  const phase = {renting:'Memesan GPU',reconcile:'Memeriksa status sewa',unconfirmed:'Memeriksa pemesanan',
    boot:'Menyiapkan mesin dan koneksi',setup:'Menyiapkan model dan referensi',render:'Merender Akatz',rife:'Interpolasi RIFE',
    encode:'Menyimpan MP4 60 FPS',transfer:'Mengirim MP4 ke Vanta',returning:'Memeriksa salinan MP4',
    releasing:'Melepas GPU',done:'MP4 diterima · GPU dilepas',failed:'Gagal'};
  function modelTraffic(bytes){
    if(!bytes)return 'Menunggu data unduhan';
    const size=bytes>=1e9?number(bytes/1e9)+' GB':bytes>=1e6?number(bytes/1e6)+' MB':
      bytes>=1000?number(bytes/1000)+' KB':number(bytes)+' byte';
    return size+' diunduh';
  }
  function beforeModels(s){
    return ['setup','cuda','ojinputs','ojtools'].includes(s?.code) &&
      !s.preparation?.done && !s.preparation?.bytes;
  }
  function stageLabel(job){
    if(ojJob(job) && job.state==='render')return 'OpenJutsu · Melacak pemeran dan merender H3';
    const s=job.startup;
    if(!s || !['boot','setup'].includes(job.state))return phase[job.state] || job.state;
    const p=s.preparation;
    if(ojJob(job) && beforeModels(s))return s.label;
    if(job.state==='setup' && p && p.done<p.total)
      return s.label+' · '+p.done+'/'+p.total+' berkas · '+modelTraffic(p.bytes);
    return s.label;
  }
  const stamp=t=>new Date(t).toLocaleTimeString('id-ID',{hour:'2-digit',minute:'2-digit',second:'2-digit'});
  const quoteKey = 'vanta.vast.selectedQuote';
  const choiceKey='vanta.vast.selectedOffer';
  const gpuName=o=>o.gpuCount?o.gpuCount+'× '+o.name:o.name;
  const sourceKey='vanta.vast.savedSource';
  function validMinutes(value) {
    const minutes=Number(value);
    return /^\d+$/.test(String(value)) && Number.isSafeInteger(minutes) && minutes>0 &&
      Number.isFinite(new Date(Date.now()+minutes*60000).getTime());
  }
  const rate=value=>new Intl.NumberFormat('id-ID',{style:'currency',currency:'USD',minimumFractionDigits:2,maximumFractionDigits:4}).format(value);
  let noMatch=false,checkingGpu=false,renewingOffers=false;
  const hourKey='vanta.vast.maxHour';
  function hourlyInput(value) {
    const normalized=value.trim().replace(',','.');
    return /^\d*\.?\d+$/.test(normalized) && Number.isFinite(Number(normalized)) && Number(normalized)>0 ? normalized : '';
  }
  const savedHour=sessionStorage.getItem(hourKey);
  if(savedHour && hourlyInput(savedHour))el('Hour').value=savedHour;
  let savedSource=null;
  try{
    const stored=JSON.parse(sessionStorage.getItem(sourceKey));
    if(stored?.id && stored.expires>Date.now())savedSource=stored;
  }catch{ /* A damaged receipt can be replaced on the next upload. */ }
  if(savedSource?.oj){
    el('OjSize').value=savedSource.oj.resolution||'1080p';
    el('OjRole').value=savedSource.oj.role||'';
    if(validMinutes(savedSource.oj.initialMinutes))el('OjMinutes').value=savedSource.oj.initialMinutes;
  }
  const budgetInput=()=>{
    const value=hourlyInput(el('Budget').value);
    return value && (value.split('.')[1]?.length ?? 0)<=2 ? Number(value) : null;
  };
  let videoDuration=savedSource?.duration || 0;
  const edited=new Set();
  if(savedSource?.budget!=null){
    el('Budget').value=savedSource.budget;
    el('Minutes').value=savedSource.minutes;
    for(const key of savedSource.edited || [])edited.add(key);
  }
  function rememberSource(record) {
    savedSource=record;
    if(record)sessionStorage.setItem(sourceKey,JSON.stringify(record));
    else sessionStorage.removeItem(sourceKey);
  }
  // Each workflow has its own inputs. Ignore legacy OpenJutsu spending limits.
  function rememberLimits(){
    if(!savedSource)return;
    rememberSource(openJutsu?{...savedSource,oj:{...ojOptions(),initialMinutes:ojMinutes()}}:
      {...savedSource,budget:el('Budget').value,minutes:el('Minutes').value,duration:videoDuration,edited:[...edited]});
  }
  function durationLimits(){
    // Match the 0.1 s duration shown to the user. A short AAC tail in the
    // preview must not move a displayed 15 s video into the next price tier.
    // The full video frame count still determines GPU estimates and output.
    // Policy for search limits only. Keep a fixed allowance for preparation
    // plus 5 cents and 5 minutes per started 5 seconds of reference video.
    const blocks=Math.max(1,Math.ceil(Math.round(videoDuration*10)/50));
    const tier=15+5*blocks;
    return {target:tier/100,maxBudget:(tier+5)/100,idealMinutes:tier-5,maxMinutes:tier};
  }
  function fillDefaults(){
    if(openJutsu)return;
    const {photo,video}=sources();
    if(!(savedSource || (photo && video)) || !videoDuration)return;
    const limits=durationLimits();
    if(!edited.has('Budget'))el('Budget').value=limits.maxBudget.toFixed(2);
    if(!edited.has('Minutes'))el('Minutes').value=String(limits.maxMinutes);
    rememberLimits();
  }
  function preferredCost(job){
    if(!videoDuration || edited.has('Budget') || !job.spec?.motionBytes)return null;
    const limits=durationLimits();
    return job.maxBudget===limits.maxBudget?limits.target:null;
  }
  function useMeasuredDuration(duration){
    if(!Number.isFinite(duration) || duration<=0)return;
    videoDuration=duration;
    if(savedSource)rememberSource({...savedSource,duration,durationFromFrames:true});
  }
  let previewSize=null;
  function photoReady(file,width,height){
    if(sources().photo!==file || !width || !height)return;
    const long=Math.min(1920,2*Math.round(540*Math.max(width,height)/Math.min(width,height)));
    previewSize={native1080:true,photoWidth:width,photoHeight:height,
      width:width>height?long:1080,height:width>height?1080:long};
    controls();
  }
  function videoReady(file,duration){
    if(openJutsu || sources().video!==file || (savedSource && !savedSource.unprobed) || !Number.isFinite(duration) || duration<=0)return;
    videoDuration=duration;
    fillDefaults();
    controls();
  }
  // Older receipts may contain the preview's container duration, or none.
  async function restoreDuration(){
    if(openJutsu || !savedSource || savedSource.unprobed || (videoDuration && savedSource.durationFromFrames))return;
    const id=savedSource.id;
    try{
      const record=await api('sources/'+encodeURIComponent(id));
      if(openJutsu || savedSource?.id!==id || savedSource.durationFromFrames || !(record.duration>0))return;
      useMeasuredDuration(record.duration);
      fillDefaults();
      controls();
    }catch(error){
      if(savedSource?.id!==id)return;
      if(error.status===410)rememberSource(null);
      controls();
      message('Feedback',error.message,true);
    }
  }
  let sources = () => ({}), selected = false, ready = false, busy = false;
  let quote = null, inputVersion = 0, jobVersion = 0, pendingHistory = null, jobs = [];
  let historyVisible=false, historyStream=null, historyReadQueued=false, readingLive=false;
  let lastCard = '', connected = null, statusVersion = 0;
  const elem = (tag, text) => {const node=document.createElement(tag);if(text!=null)node.textContent=text;return node;};

  async function api(path, method='GET', body, signal) {
    const headers = {'X-Vanta-Action':'vast'};
    const options = {method,headers,credentials:'same-origin',cache:'no-store',signal};
    if(body instanceof FormData)options.body=body;
    else if(body){headers['Content-Type']='application/json';options.body=JSON.stringify(body);}
    const response=await fetch('/api/vast/'+path,options);
    const data=await response.json().catch(()=>({}));
    if(response.status===401 && data.error==='Silakan login ke VANTA terlebih dahulu.'){
      const inPool=document.getElementById('view-vast-accounts').classList.contains('active');
      location.assign('/login.html?next='+encodeURIComponent(inPool?'/?view=vast-accounts':historyVisible?'/?view=history':openJutsu?'/?workflow=openjutsu':'/?workflow=vastAkatzE3'));
      throw Error('Masuk ke Vanta untuk melanjutkan.');
    }
    if(!response.ok){const error=new Error(data.error || 'Permintaan Vast.ai gagal.');error.status=response.status;throw error;}
    return data;
  }
  function message(name,text,error=false) {
    const node=el(name);node.textContent=text;node.toggleAttribute('data-error',error);
    if(name==='Feedback')node.removeAttribute('data-checked');
  }
  let statusJobId=null;
  function generateStatus(text='',tone='normal',history=false,jobId=null) {
    statusJobId=jobId;
    const box=el('GenerateResult');
    box.hidden=!text;box.dataset.tone=tone;
    el('GenerateStatus').textContent=text;
    el('HistoryLink').hidden=!history;
    if(text && selected)box.scrollIntoView({block:'nearest',behavior:'instant'});
  }
  function controls() {
    const {photo,video}=sources();
    if(savedSource && savedSource.expires<=Date.now())rememberSource(null);
    el('OjSettings').hidden=!openJutsu;
    el('AkatzGuide').hidden=openJutsu;
    const target=openJutsu?null:quote?.spec?.photoGrid?quote.spec:
      !savedSource?.openJutsu && savedSource?.width?savedSource:previewSize;
    const label=el('PhotoTarget');
    label.hidden=!target;
    label.textContent=target?((target.photoWidth?'Foto '+target.photoWidth+' × '+target.photoHeight+' · ':'')+
      'Target MP4 '+target.width+' × '+target.height+' · RIFE 60 FPS · tanpa upscale atau refine.') : '';
    const paired=Boolean(savedSource || (photo && video));
    if(openJutsu){
      el('OjLeaseTime').textContent=validMinutes(ojMinutes())?ojMinutes()+' menit':'Periksa durasi';
    }else{
      const manual=savedSource?.unprobed && !videoDuration;
      el('Budget').placeholder=manual?'USD':'Otomatis';
      el('Minutes').placeholder=manual?'Menit':'Otomatis';
      el('Auto').hidden=manual || !(paired && videoDuration && (edited.size || el('Hour').value.trim()));
      el('Duration').textContent=manual?'Isi batas biaya dan waktu sewa':
        !paired?'Pilih foto dan video untuk mengisi batas otomatis.':
        videoDuration?'Video '+number(videoDuration)+' detik · '+(edited.size || el('Hour').value.trim()?'Batas disesuaikan':'Batas otomatis'):
        'Durasi akan diperiksa saat video diunggah.';
      const budget=budgetInput(), minutes=el('Minutes').value;
      el('Target').hidden=manual || !(paired && budget && validMinutes(minutes));
      const limits=durationLimits();
      const goals=[videoDuration && !edited.has('Minutes')?'di bawah '+limits.idealMinutes+' menit':'',
        videoDuration && !edited.has('Budget')?rate(limits.target):''].filter(Boolean);
      el('Target').textContent=el('Target').hidden?'':(goals.length?'Target '+goals.join(' · ')+'. ':'')+
        'MP4 harus diterima sebelum '+minutes+' menit dengan biaya maksimal '+rate(budget)+' per video.';
    }
    el('SavedSource').textContent=savedSource?'Referensi tersimpan: '+savedSource.photoName+' · '+savedSource.videoName+' (hingga '+when(savedSource.expires)+').':'';
    el('Search').disabled=!selected || !ready || busy || (!savedSource && (!photo || !video));
    const refreshOffer=quote && (quote.state==='expired' || quote.expires<=Date.now() || !withinBudget(quote));
    el('Generate').dataset.action=refreshOffer?'refresh':'rent';
    el('Generate').setAttribute('aria-busy',String(checkingGpu));
    el('Generate').querySelector('span').textContent=checkingGpu?'Memeriksa GPU…':refreshOffer?'Cari pengganti':'Generate · sewa GPU';
    el('Search').setAttribute('aria-busy',String(busy && !checkingGpu));
    el('Search').textContent=renewingOffers?'Mencari ulang GPU…':busy?'Sedang diproses…':noMatch?(openJutsu?'Cari GPU lagi':'Cari lagi dengan batas yang sama'):quote?'Perbarui penawaran':openJutsu?'Cari GPU':'Cari & pilih GPU';
    el('Choices').disabled=el('Return').disabled=busy || !!refreshOffer;
    el('OjChoices').disabled=busy || !!refreshOffer;
    el('Generate').hidden=!quote || (openJutsu && (!ojPicked || !!refreshOffer));
    el('Generate').disabled=!selected || !ready || busy || el('Generate').hidden;
    for(const id of ['Budget','Hour','Minutes','Auto'])el(id).disabled=busy || openJutsu;
    for(const id of ['OjSize','OjRole','OjMinutes'])el(id).disabled=busy || !openJutsu;
  }
  function pairs(list,rows) {
    list.replaceChildren();
    for(const [key,value] of rows)list.append(elem('dt',key),elem('dd',value));
  }
  function offerRows(o) {
    const unit=o.openJutsu?' GiB':' GB';
    const specs=[number(o.vram)+unit+' VRAM per GPU'];
    if(o.ram>0)specs.push(number(o.ram)+unit+' RAM');
    else if(!o.openJutsu)specs.push('RAM tidak tercantum');
    if(o.cores>0 || !o.openJutsu)specs.push(number(o.cores)+' vCPU');
    return [['Tarif GPU + disk',usd(o.hour)+'/jam'],['Spesifikasi',specs.join(' · ')],
      ...(o.openJutsu && o.computeCap>0 && o.cuda>0?[['Dukungan GPU','Compute Capability '+(o.computeCap/100).toFixed(1)+' · CUDA '+o.cuda]]:[]),
      ...(o.cpuArch?[['Arsitektur CPU',o.cpuArch.toUpperCase()]]:[]),['Disk',o.disk+' GB'+(o.diskBW>0?' · baca '+number(o.diskBW)+' MB/detik':'')],['Lokasi',o.region || 'Tidak tersedia'],
      ...(o.down>0?[['Kecepatan unduh mesin',number(o.down)+' Mbps menurut Vast.ai']]:[]),
      ...(o.openJutsu && o.up>0?[['Kecepatan unggah mesin',number(o.up)+' Mbps menurut Vast.ai']]:[]),
      ...(o.openJutsu && o.reliability>0?[['Keandalan',number(o.reliability*100)+'%'+(o.verified?' · terverifikasi':'')]]:[]),
      ['Transfer masuk / keluar',usd(o.ingress)+' / '+usd(o.egress)+' per GB'],...(o.dlperf?[['Skor DLPerf',number(o.dlperf)]]:[])];
  }
  function hasFreeTransfer(job) {
    const o=job?.offer;
    return job?.pricing==='hourly-free-transfer' && o?.ingress===0 && o.egress===0 && o.transferEstimate===0;
  }
  const totalCost=o=>o.estimate?.safety?.totalCost??o.estimatedCost;
  function leaseLimit(job,o){
    const g=job.maxBudget!=null?o.estimate?.safety:null;
    const release=g?.releaseSeconds??0;
    const budget=job.maxBudget!=null?Math.floor(job.maxBudget*3600000/o.hour/1000)-release:Infinity;
    const host=g && o.availableUntil!=null?Math.floor((o.availableUntil-Date.now())/1000)-release:Infinity;
    const limit=Math.max(0,Math.min(job.maxMinutes*60,budget,host));
    const reason=limit===job.maxMinutes*60?'waktu':host<=budget?'ketersediaan mesin':'anggaran';
    return {limit,reason,tight:!!g && (g.guardedSeconds>limit || g.guardedSeconds>=job.maxMinutes*60 || g.guardedCost>job.maxBudget)};
  }
  function ojVramAllowed(o) {
    // 16 GB is a separate class. Keep the existing 24 GB floor for all other cards.
    if(!Number.isFinite(o.vram) || !Number.isInteger(o.vramClass))return false;
    const mib=o.vram*1024;
    return o.vramClass===16 ? mib>=15800 && mib<=16384 :
      o.vramClass>=24 && o.vramClass<96 && mib>=23500 && mib<96000;
  }
  const ojRamAllowed=o=>Number.isFinite(o.ram) && o.ram>=64;
  const ojRamReason='tidak mencantumkan RAM atau memiliki RAM di bawah 64 GiB';
  function withinBudget(job) {
    const o=job.offer, guard=o.estimate?.safety;
    // Also validate quotes restored from older sessions. Vast reports usable MiB.
    if(ojJob(job))return hasFreeTransfer(job) && o.openJutsu && ojVramAllowed(o) && ojRamAllowed(o) &&
      !/\b(?:96[\s_-]*Gi?B|RTX[\s_-]*PRO[\s_-]*6000)\b/i.test(o.name) &&
      Number.isFinite(o.down) && o.down>=500 && Number.isFinite(o.up) && o.up>=500 &&
      o.disk===140 && Number.isFinite(o.diskBW) && o.diskBW>=400 &&
      Number.isFinite(o.reliability) && o.reliability>=.95 && o.reliability<=1 &&
      Number.isFinite(o.hour) && o.hour>0 && validMinutes(job.maxMinutes) && job.maxBudget==null && job.maxHour==null;
    return hasFreeTransfer(job) && o.cpuArch==='amd64' && o.hour>0 &&
      (!job.spec?.motionBytes || job.maxBudget==null || !!guard) &&
      (job.maxHour==null ? job.maxBudget>0 : o.hour<=job.maxHour) &&
      (job.maxBudget==null || (totalCost(o)<=job.maxBudget && seconds(o)<job.maxMinutes*60 &&
        seconds(o)<=leaseLimit(job,o).limit));
  }
  const seconds=o=>o.estimatedSeconds ?? o.minutes*60;
  function durationLabel(s) {
    const m=Math.floor(s/60), rest=s%60;
    return [m?m+' menit':'',rest?rest+' detik':''].filter(Boolean).join(' ');
  }
  function performanceRows(p){
    if(!p || !(p.successes+p.failures))return [];
    const change=value=>value===0?'sesuai estimasi':number(Math.abs(value))+'% '+(value>0?'di atas':'di bawah')+' estimasi';
    return [['Riwayat mesin',p.successes+' berhasil · '+p.failures+' gagal secara teknis'],
      ...(p.timeSamples?[['Waktu aktual',change(p.timeDeltaPct)+' · median '+p.timeSamples+' tugas serupa']]:[]),
      ...(p.billSamples?[['Tagihan aktual',change(p.costDeltaPct)+' · median '+p.billSamples+' tugas serupa']]:[])];
  }
  function renderBasis(job,e) {
    if(e.samples)return 'Median '+e.samples+' render selesai dengan GPU, jumlah kartu, jumlah frame dan ukuran setara.';
    if(e.scaledSamples)return 'Proyeksi dari '+e.scaledSamples+' render '+(e.fromSingle?'1× GPU':'dengan konfigurasi serupa')+
      ', disesuaikan dengan beban video ini.'+(e.fromSingle?' Waktu 2× GPU belum terukur untuk tugas ini.':'');
    if(e.sharedRifeSamples)return (currentMotion(job)?'H3':'H3 dan pose')+' masih perkiraan awal. RIFE dan MP4 memakai '+e.sharedRifeSamples+' hasil pada GPU sejenis, disesuaikan dengan ukuran dan jumlah frame.';
    if(e.h3Samples)return 'Waktu H3 diproyeksikan dari '+e.h3Samples+' render. RIFE masih perkiraan awal.';
    if(motionJob(job))return 'Proyeksi awal. Waktu analisis pose dan render H3 belum terukur pada mesin ini.';
    if(relayJob(job))return 'Proyeksi awal. Waktu pelacakan SAM dan H3 Relay belum terukur pada mesin ini.';
    return 'Perkiraan awal. Belum ada pengukuran yang sebanding.';
  }
  function showComparison(job) {
    const info=el('Comparison'), o=job.offer, choices=job.choices || [];
    info.hidden=true;
    info.textContent='';
    if(choices.length<2)return;
    const cheapest=choices.reduce((a,b)=>totalCost(b)<totalCost(a)?b:a);
    const fastest=choices.reduce((a,b)=>seconds(b)<seconds(a)?b:a);
    const goal=preferredCost(job);
    const withinGoal=goal && totalCost(o)>goal?choices.find(c=>totalCost(c)<=goal):null;
    const other=[choices[0],withinGoal,cheapest,fastest,...choices].find(c=>c && c.id!==o.id);
    if(!other)return;
    const deltaCost=Math.round((totalCost(o)-totalCost(other))*10000)/10000;
    const deltaSeconds=seconds(o)-seconds(other);
    if(o.id===choices[0].id && o.recommendation==='risk'){
      info.textContent='Vanta mengutamakan mesin tanpa kegagalan teknis terbaru untuk konfigurasi ini.';
      info.hidden=false;
      return;
    }
    if(deltaCost>0 && deltaSeconds<0 && totalCost(other)>0 && o.id===choices[0].id){
      const pct=value=>value<.05?'<0,1%':number(value)+'%';
      info.textContent='Dibanding '+gpuName(other)+' ('+durationLabel(seconds(other))+', '+usd(totalCost(other))+'), perkiraan waktu berkurang '+durationLabel(-deltaSeconds)+
        ' ('+pct(-deltaSeconds*100/seconds(other))+') dengan tambahan '+usd(deltaCost)+
        ' ('+pct(deltaCost*100/totalCost(other))+').';
      info.hidden=false;
      return;
    }
    const price=usd(Math.abs(deltaCost))+(deltaCost<0?' lebih hemat':' lebih mahal');
    const time=deltaSeconds===0?'waktunya sama':durationLabel(Math.abs(deltaSeconds))+
      ' lebih '+(deltaSeconds<0?'cepat':'lambat');
    const difference=deltaCost===0?(deltaSeconds===0?'sama cepat dan sama hemat':time+' dengan biaya yang sama'):
      deltaSeconds===0?price+' untuk waktu yang sama':price+' dan '+time;
    info.textContent='Dibanding '+gpuName(other)+' ('+rate(other.hour)+'/jam), pilihan ini diperkirakan '+difference+'.';
    info.hidden=false;
  }
  function showChoices(job) {
    const choices=job?.choices || [];
    const alternatives=el('Alternatives'),list=el('List');
    alternatives.hidden=choices.length<2;
    alternatives.open=false;
    el('Return').onclick=null;
    list.replaceChildren();
    if(choices.length<2)return;
    const cheapest=Math.min(...choices.map(totalCost));
    const quickest=Math.min(...choices.map(seconds));
    const goal=preferredCost(job);
    const withinGoal=goal && totalCost(choices[0])>goal?choices.find(c=>totalCost(c)<=goal):null;
    function selectOffer(o){
      if(busy || quote?.id!==job.id || el('Choices').disabled)return;
      for(const radio of list.querySelectorAll('input'))radio.checked=radio.value===String(o.id);
      showQuote({...job,offer:o},null,true);
    }
    el('Return').onclick=()=>{
      selectOffer(choices[0]);
      alternatives.open=false;
      alternatives.querySelector('summary').focus();
    };
    for(const o of choices){
      const row=elem('label'), radio=elem('input'), info=elem('span');
      radio.type='radio';radio.name='vastOffer';radio.value=String(o.id);
      radio.checked=o.id===job.offer.id;
      radio.onchange=()=>{if(radio.checked)selectOffer(o);};
      info.append(elem('strong',gpuName(o)),elem('b','≈ '+usd(totalCost(o))+' total'),
        elem('small','≈ '+durationLabel(seconds(o))+(o.setupMinutes>0?' termasuk '+durationLabel(Math.round(o.setupMinutes*60))+' persiapan':'')+' · '+rate(o.hour)+'/jam'),
        elem('small',number(o.vram)+' GB per GPU · '+(o.region || 'Mesin #'+o.machineId)));
      if(o.minutes>job.maxMinutes){
        const late=elem('small','Sekitar '+(o.minutes-job.maxMinutes)+' menit melebihi sewa awal');
        late.className='vast-late';info.append(late);
      }
      const badges=[o===choices[0]?'Pilihan Vanta':'',totalCost(o)===cheapest?'Paling hemat':'',seconds(o)===quickest?'Tercepat':'',
        o===withinGoal?'Tercepat hingga '+rate(goal):''].filter(Boolean);
      if(leaseLimit(job,o).tight){
        const note=elem('small','Cadangan waktu terbatas');
        note.className='vast-late';info.append(note);
      }
      if(o.estimate?.hostFailures || o.estimate?.interrupted || o.estimate?.missedMinutes){
        const risk=elem('small',o.estimate.hostFailures?'Mesin ini pernah bermasalah pada '+o.estimate.hostFailures+' tugas':o.estimate.interrupted?'Render serupa pernah berhenti sebelum MP4 selesai':
          'Tugas serupa pernah kehabisan waktu pada '+o.estimate.missedMinutes+' menit');
        risk.className='vast-late';info.append(risk);
      }
      if(badges.length && choices.some(x=>seconds(x)!==seconds(o) || totalCost(x)!==totalCost(o)))
        info.append(elem('em',badges.join(' · ')));
      row.append(radio,info);list.append(row);
    }
  }
  function clearSelectionText(){
    for(const key of ['Selection','GpuName','Specs','Hardware','Comparison','LeaseNote','QuoteAge'])el(key).replaceChildren();
  }
  const searchTime=new Intl.DateTimeFormat('id-ID',{timeZone:'Asia/Jakarta',hour:'2-digit',minute:'2-digit',second:'2-digit'});
  function showSearchResult(job,previous){
    const time=searchTime.format(job.created)+' WIB';
    let result='Pencarian selesai pukul '+time+'. Pilih kelas VRAM untuk melanjutkan.';
    if(previous){
      const old=new Map(previous.choices.map(o=>[o.vramClass,o]));
      const sameMachines=old.size===job.choices.length && job.choices.every(o=>{
        const before=old.get(o.vramClass);
        return before && String(before.machineId)===String(o.machineId) && before.name===o.name;
      });
      const summary=!sameMachines?'Pilihan mesin berubah.':
        job.choices.some(o=>old.get(o.vramClass).hour!==o.hour)?'Tarif berubah.':
        'Mesin dan tarif yang ditampilkan masih sama.';
      result='Diperbarui pukul '+time+'. '+summary;
    }
    message('Feedback',result);
    el('Feedback').setAttribute('data-checked','');
    el('Feedback').scrollIntoView({block:'nearest'});
  }
  function showOjQuote(job,choiceOnly){
    const list=el('OjList'), expired=job.state==='expired' || job.expires<=Date.now();
    if(!choiceOnly){
      const choices=(job.choices||[]).filter(o=>withinBudget({...job,offer:o}))
        .sort((a,b)=>a.vramClass-b.vramClass || a.hour-b.hour);
      if(!choices.length){
        if(job.choices?.length && job.choices.every(o=>!ojRamAllowed(o)))
          return showQuote(null,'RAM sistem minimal 64 GiB belum terkonfirmasi. Cari GPU lagi dengan referensi tersimpan.');
        if(job.choices?.length)return showQuote(null,'Spesifikasi penawaran sudah berubah. Cari GPU lagi dengan referensi tersimpan.');
        return showNoMatch(job);
      }
      // A restored first offer might be ineligible. Require an explicit radio selection.
      const filtered=choices.length!==job.choices.length;
      job={...job,offer:choices[0],choices};
      list.replaceChildren();
      for(const [index,o] of choices.entries()){
        if(o.vramClass===choices[index-1]?.vramClass)continue;
        const row=elem('label'),radio=elem('input'),info=elem('span');
        radio.type='radio';radio.name='vastOjOffer';radio.value=String(o.id);
        radio.dataset.vram=String(o.vramClass);
        radio.onchange=()=>{
          if(!radio.checked || busy || quote?.id!==job.id || el('OjChoices').disabled)return;
          if(job.expires<=Date.now())return showQuote({...job,state:'expired'});
          showQuote({...job,offer:o},null,true);
        };
        info.append(elem('strong',o.vramClass+' GB VRAM'),elem('b',rate(o.hour)+'/jam'),
          elem('small',o.name+' · Mesin #'+o.machineId+' · RAM '+number(o.ram)+' GiB'+(o.region?' · '+o.region:'')),
          elem('small','Unduh '+number(o.down)+' · unggah '+number(o.up)+' Mbps'));
        if(o.vramClass===16 && job.spec.resolution==='1080p')
          info.append(elem('small','1080p belum teruji di Vanta pada 16 GB. Render bisa gagal jika VRAM habis.'));
        row.append(radio,info);
        list.append(row);
      }
      const coverage=job.offer.comparison?.scan;
      const partial=!!(coverage?.incomplete || coverage?.failed || coverage?.throttled);
      const checked=!filtered && coverage?.received>0 && coverage.compatible!=null?
        number(coverage.compatible)+' dari '+number(coverage.received)+' penawaran yang dikirim Vast.ai memenuhi syarat. ':'';
      const ramRejected=!filtered && coverage?.rejected?.ram>0?
        number(coverage.rejected.ram)+' penawaran '+ojRamReason+'. ':'';
      message('OjCoverage',(partial?'Hasil sebagian. ':'')+checked+ramRejected+
        'Tarif termasuk disk. Transfer gratis dua arah.',partial);
      message('OjExpires',expired?'Penawaran kedaluwarsa. Tekan Perbarui penawaran.':
        'Berlaku hingga '+when(job.expires)+'.',expired);
      showChoices(null);
      el('OjChoices').hidden=false;
      el('Return').hidden=el('Comparison').hidden=true;
      clearSelectionText();
      // A saved search may be revisited, but it never constitutes a GPU choice.
      sessionStorage.setItem(quoteKey,job.id);
      sessionStorage.removeItem(choiceKey);
    }
    quote=job;
    ojPicked=choiceOnly && !expired;
    el('OjExpires').hidden=ojPicked;
    el('Selected').hidden=!ojPicked;
    if(ojPicked){
      const o=job.offer;
      el('Selection').removeAttribute('data-warning');
      el('Selection').textContent='Pilihan Anda · '+o.vramClass+' GB VRAM';
      el('GpuName').textContent=gpuName(o);
      pairs(el('Specs'),[['Tarif GPU + disk',rate(o.hour)+'/jam'],['Unduh',number(o.down)+' Mbps'],['Unggah',number(o.up)+' Mbps'],
        ['Waktu sewa awal',job.maxMinutes+' menit']]);
      el('LeaseNote').textContent='Dengan menekan Generate, Anda menyetujui sewa dan perpanjangan otomatis setiap 10 menit selama tugas berjalan (sekitar '+
        usd(Math.ceil(o.hour/6*10000)/10000)+' per 10 menit penuh). Vanta langsung meminta pelepasan GPU setelah MP4 diterima dan terverifikasi. Pemeriksaan video yang tidak valid tetap bisa dikenai biaya.';
      pairs(el('Hardware'),[['Workflow',workflow(job)],['Pemeran di video',job.spec.role||'Otomatis'],
        ['Foto',job.spec.photoName],['Video',job.spec.videoName],...offerRows(o).slice(1),
        ...(o.storageHour>0?[['Disk termasuk dalam tarif',rate(o.storageHour)+'/jam']]:[]),
        ...(o.comparison?.eligible?[['Lolos di kelas ini',o.comparison.eligible+' penawaran']]:[])]);
      el('QuoteAge').textContent='Penawaran #'+o.id+' · berlaku hingga '+when(job.expires)+'.';
    }
    controls();
  }
  function showQuote(job,notice,choiceOnly=false) {
    if(choiceOnly)generateStatus();
    if(job && (openJutsu?!matchesOj(job):ojJob(job))){
      job=null;
      notice='Pengaturan workflow atau sewa berubah. Cari GPU lagi dengan referensi tersimpan.';
    }
    if(job && !hasFreeTransfer(job)){
      job=null;
      notice='Cari GPU lagi untuk mendapatkan tarif dengan transfer gratis. Referensi Anda masih tersimpan.';
    }
    if(notice)message('Feedback',notice);
    if(ojJob(job))return showOjQuote(job,choiceOnly);
    ojPicked=false;
    el('OjChoices').hidden=true;
    el('OjList').replaceChildren();
    if(!choiceOnly)showChoices(job);
    quote=job;el('Selected').hidden=!job;
    if(job){
      sessionStorage.setItem(quoteKey,job.id);
      const o=job.offer;el('GpuName').textContent=gpuName(o);
      sessionStorage.setItem(choiceKey,String(o.id));
      const manual=job.choices?.length>1 && job.choices[0].id!==o.id;
      el('Return').hidden=!manual;
      showComparison(job);
      const extraMinutes=o.minutes-job.maxMinutes;
      const withinLease=extraMinutes>0 && job.choices?.find(c=>c.minutes<=job.maxMinutes);
      const tooShort=o.availableUntil && o.availableUntil<Date.now()+seconds(o)*1000;
      const {limit:windowSeconds,reason,tight}=leaseLimit(job,o);
      const warning=tight || extraMinutes>0 || !!tooShort || !!o.estimate?.hostFailures;
      el('Selection').toggleAttribute('data-warning',warning);
      el('Selection').textContent=manual?'Pilihan Anda':tooShort?'Waktu mesin tidak cukup':
        extraMinutes>0?'Belum ada GPU yang diperkirakan selesai dalam batas sewa':
        o.estimate?.hostFailures?'Periksa riwayat kegagalan mesin':
        o.recommendation==='balance'?'Waktu dan biaya seimbang':
        o.recommendation==='saving'?'Paling hemat dalam batas waktu':
        job.spec?.motionBytes && ['speed','cost'].includes(o.recommendation)?
          (o.recommendation==='cost'?'Tercepat dan paling hemat':'Tercepat dalam anggaran'):'Rekomendasi Vanta';
      const guard=job.maxBudget!=null?o.estimate?.safety:null;
      const goal=preferredCost(job);
      pairs(el('Specs'),[['Perkiraan selesai',durationLabel(seconds(o))],
        ['Estimasi biaya sewa',usd(totalCost(o))+' total'],
        ...(goal && totalCost(o)>goal?[['Selisih dari target',usd(totalCost(o)-goal)+' di atas target '+rate(goal)]]:[]),
        ...(o.comparison?[['Hasil pencarian',o.comparison.checked+' penawaran diperiksa · '+o.comparison.eligible+' pilihan sesuai batas']]:[]),
        ...(o.comparison?.scan?[[ 'Cakupan',scanText(o.comparison.scan)]]:[]),
        ...(o.estimate?.memory?[['Riwayat VRAM',o.estimate.memory.successes?
          o.estimate.memory.successes+' tugas setara selesai'+(o.estimate.memory.observedMiB?' · sampel H3 tertinggi '+number(o.estimate.memory.observedMiB/1024)+' GiB':''):
          'Belum ada render terverifikasi pada konfigurasi ini.']]:[]),
        ...(guard?[['Dengan cadangan',durationLabel(guard.guardedSeconds)+' hingga MP4 · '+usd(guard.guardedCost)+' hingga GPU dilepas']]:[]),
        ['Tarif mesin + disk',rate(o.hour)+'/jam'],
        ['Transfer masuk dan keluar','Gratis · US$0'],
        ...(job.maxBudget!=null?[['Anggaran per video',rate(job.maxBudget)],
          ['Batas efektif',(durationLabel(windowSeconds)||'0 detik')+' · '+reason]]:
          [['Sewa awal '+job.maxMinutes+' menit',usd(o.hour*job.maxMinutes/60)+' jika dipakai penuh']])]);
      el('LeaseNote').textContent=[
        tight?'Cadangan waktu terbatas. Jika proses melambat, sewa bisa berakhir sebelum MP4 diterima.':'',
        guard?'Estimasi total mencakup '+durationLabel(guard.releaseSeconds)+' untuk melepas GPU. '+
          (guard.samples>=3?'Berdasarkan '+guard.samples+' pekerjaan sebanding di mesin ini.':'Waktu selesai masih berupa perkiraan awal.'):'',
        reason==='anggaran'?'Pada tarif ini, anggaran tercapai sebelum '+job.maxMinutes+' menit. Perpanjangan memerlukan persetujuan Anda.':'',
        !manual && extraMinutes<=0 && job.choices?.some(c=>c.estimatedCost<o.estimatedCost && c.minutes>job.maxMinutes)?
          'Pilihan yang lebih murah diperkirakan melewati batas sewa.':'',
        o.estimate?.hostFailures?'Mesin ini pernah gagal secara teknis. Belum ada render sukses berikutnya pada konfigurasi ini.':'',
        o.estimate?.interrupted?'Pada GPU sejenis, ComfyUI pernah berhenti sebelum menghasilkan MP4 untuk tugas serupa.':'',
        o.estimate?.missedMinutes?'Pada GPU sejenis, tugas serupa pernah kehabisan waktu setelah '+o.estimate.missedMinutes+' menit.':'',
        extraMinutes>0?'Estimasi melebihi sewa awal sekitar '+extraMinutes+' menit. Tambahan sekitar '+
          usd((seconds(o)-job.maxMinutes*60)*o.hour/3600)+' sudah dihitung dalam total.':'',
        withinLease?gpuName(withinLease)+' diperkirakan selesai dalam '+withinLease.minutes+' menit dengan biaya '+usd(withinLease.estimatedCost)+'.':'',
        tooShort?'Waktu yang tersedia di mesin ini lebih pendek dari perkiraan sampai MP4 diterima.':
          o.availableUntil && o.availableUntil<Date.now()+(windowSeconds+600)*1000?
          'Sisa waktu mesin ini terbatas. Perpanjangan 10 menit mungkin tidak tersedia.':'',
        extraMinutes>0 || o.estimate?.missedMinutes?'Tanpa persetujuan perpanjangan, GPU dilepas saat batas sewa tercapai.':''
      ].filter(Boolean).join(' ');
      pairs(el('Hardware'),[...offerRows(o).slice(1),
        ...(o.storageHour!=null && o.storageHour>0?[['Disk termasuk dalam tarif',rate(o.storageHour)+'/jam untuk '+o.disk+' GB']]:[]),
        ...(o.estimate?[['Dasar waktu render',renderBasis(job,o.estimate)]]:[]),
        ...performanceRows(o.estimate?.performance),['Foto',job.spec.photoName],['Video',job.spec.videoName],
        ...((currentMotion(job)||relayJob(job))&&job.spec.nativeWidth?[['Kanvas H3',job.spec.nativeWidth+' × '+job.spec.nativeHeight+(job.spec.photoGrid?' · 24 FPS · hanya tepi tambahan yang dibuang':' · 24 FPS · ekspor lama 1080p')],
          ['Subjek',currentMotion(job)?'Foto · gerak, mimik dan kamera langsung dari video':motionJob(job)?'Foto · gerakan dan ekspresi dari video':'SAM 3.1 · orang terbesar pada frame pertama']]:[]),
        ...(currentMotion(job)?[['Panduan foto',job.spec.guideFrames?.length?
          'Awal dan '+job.spec.guideFrames.map(f=>number(f/24)+' dtk').join(', '):'Awal · foto tetap menjadi referensi di setiap segmen']]:[]),
        ['Pembagian tugas',relayJob(job)&&o.gpuCount===2?'GPU 1 menyelesaikan H3, lalu GPU 2 menjalankan RIFE. CPU menyandikan MP4.':o.gpuCount===2?'GPU 1 merender H3. GPU 2 memulai RIFE setelah segmen pertama. CPU menyandikan MP4.':
          'GPU menjalankan H3 lalu RIFE. CPU menyandikan MP4.'],
        ['Output',job.spec.width+' × '+job.spec.height+' · '+number(job.spec.duration)+' detik · 60 FPS'],
        ...(o.setupMinutes!=null?[['Perkiraan persiapan',durationLabel(Math.round(o.setupMinutes*60))],['Perkiraan render + RIFE',durationLabel(Math.round(o.renderMinutes*60))]]:[]),
        ...(o.deliveryMinutes!=null?[['Pengiriman dan verifikasi MP4',Math.ceil(o.deliveryMinutes*60)+' detik · '+
          (o.estimate?.deliverySamples?'berdasarkan '+o.estimate.deliverySamples+' pengiriman di mesin ini':
            o.estimate?.sharedDeliverySamples?'mengacu pada '+o.estimate.sharedDeliverySamples+' pengiriman sebanding':'perkiraan awal')],
          ['Dasar biaya',rate(o.hour)+'/jam × '+number(o.estimatedSeconds+(guard?.totalCost!=null?guard.releaseSeconds:0))+' detik ÷ 3.600']]:[]),
        ...(o.estimate?.modelFrames?[['Beban video',o.estimate.segments+' segmen H3 · '+number(o.estimate.modelFrames)+
          ' frame diproses · '+number(o.estimate.outputFrames)+' frame akhir']]:[]),
        ...(o.estimate?[['Profil memori',job.spec.requirements?hardwareText(job.spec.requirements):o.compact16?'Kelas 16 GB':'Kelas 24 GB ke atas'],
          ['Dasar persiapan',o.estimate.setupSamples?'Median dari '+o.estimate.setupSamples+' tugas selesai di mesin ini':
            o.estimate.sharedSetupSamples?'Mengacu pada '+o.estimate.sharedSetupSamples+' persiapan '+(o.estimate.sharedSetupLocal?'di mesin ini':'dengan jaringan sebanding')+
              ', disesuaikan untuk sekitar '+number(o.estimate.modelGB)+' GB model, jaringan, dan disk.':
            o.estimate.diskReadMinutes?'Mesin perlu sekitar 4 menit untuk mulai. Membaca '+number(o.estimate.readGB)+' GB model dari disk diperkirakan perlu '+number(o.estimate.diskReadMinutes)+' menit. Waktu unduh yang lebih singkat sudah termasuk.':
            'Asumsi mesin baru, 4 menit + sekitar '+o.estimate.coldGB+' GB pada 65% dari '+number(o.estimate.down)+' Mbps. Cache dapat mempercepat persiapan.']]:[]),
        ...(o.estimate?.h3!=null?[['Perkiraan H3'+(motionJob(job)?' dan pose':''),number(o.estimate.h3)+' menit · '+o.estimate.segments+' segmen'+
          (o.estimate.poseMinutes?' · termasuk sekitar '+durationLabel(Math.round(o.estimate.poseMinutes*60))+' analisis pose':'')],
          [o.estimate.sameDual?'Sisa RIFE dan MP4':'Perkiraan RIFE dan MP4',number(o.estimate.rife)+' menit'],
          ...(!relayJob(job) && o.gpuCount===2 && !o.estimate.sameDual?[['Bisa berjalan bersamaan',o.estimate.overlap>0?'Sekitar '+number(o.estimate.overlap)+' menit RIFE selama H3 bekerja':'Hanya satu segmen, RIFE menunggu H3 selesai']]:[])]:[]),
        ['Batas sewa',job.maxMinutes+' menit termasuk persiapan']]);
      el('QuoteAge').textContent=job.state==='expired' || job.expires<=Date.now()?
        'Penawaran sebelumnya sudah tidak aktif. Referensi masih tersimpan.':
        'Penawaran #'+o.id+' berlaku hingga '+when(job.expires)+'.';
    }else{
      clearSelectionText();
      sessionStorage.removeItem(quoteKey);sessionStorage.removeItem(choiceKey);
    }
    controls();
  }
  function mediaChanged(kind) {
    if(kind==='image')previewSize=null;
    if(kind==='video' || !sources().video){
      videoDuration=0;
      edited.clear();
      el('Budget').value=el('Minutes').value='';
    }
    rememberSource(null);
    fillDefaults();
    clearQuote();
  }
  function scanText(s){
    const cause=[];
    if(s.failed)cause.push(s.failed+' permintaan gagal');
    if(s.capped)cause.push('ada daftar yang terpotong');
    return (s.incomplete?'Hasil sebagian ('+cause.join(', ')+'). ':'')+
      s.received+' penawaran unik · '+s.free+' transfer gratis · '+s.compatible+' lolos pemeriksaan mesin'+
      (s.low?' · '+s.low+' di bawah profil VRAM awal':'')+
      (s.extra?'. '+s.extra+' dari yang lolos akan tersisih dengan filter lama '+s.previousClass+' GB':'');
  }
  function showLimits(result,area){
    const {scan,counts,comparisons}=result.availability;
    const reasons=[['time','melewati waktu'],['budget','melewati biaya'],['both','melewati kedua batas'],
      ['host','masa tersedia terlalu pendek'],['memory','pernah kehabisan VRAM pada tugas setara']];
    const why=reasons.filter(([k])=>counts?.[k]).map(([k,label])=>counts[k]+' '+label);
    const detail=why.length?why.join(', '):scan.free?
      'Tidak ada yang lolos pemeriksaan mesin dan tarif':'Transfer gratis dua arah belum terkonfirmasi';
    message('Feedback',scanText(scan)+'. '+detail+'. GPU belum disewa.');
    for(const row of comparisons||[]){
      area.append(elem('p',row.labels.join(' · ')+' — '+gpuName(row)+' · '+durationLabel(row.seconds)+' · '+usd(row.total)+' total'));
      const minutes=Math.max(result.maxMinutes,Math.floor(row.seconds/60)+1);
      const budget=Math.max(result.maxBudget,Math.ceil(row.total*100-1e-8)/100);
      if(minutes===result.maxMinutes && budget===result.maxBudget)continue;
      const set=elem('button','Isi batas '+rate(budget)+' dan '+minutes+' menit');
      set.type='button';set.className='ghost-btn';
      set.onclick=()=>{
        if(busy || !noMatch)return;
        if(minutes!==result.maxMinutes){el('Minutes').value=minutes;edited.add('Minutes');}
        if(budget!==result.maxBudget){el('Budget').value=budget.toFixed(2);edited.add('Budget');}
        rememberLimits();clearQuote();
        message('Feedback','Batas diisi. Cari kembali untuk memeriksa harga dan ketersediaan. GPU belum disewa.');
        el('Search').focus();
      };
      area.append(set);
    }
    if(result.maxHour)area.append(elem('p','Tarif per jam dibatasi '+rate(result.maxHour)+'. Kosongkan untuk membandingkan semua tarif.'));
    area.append(elem('p','Referensi tetap tersimpan. Mengisi batas hanya mengubah formulir.'));
    area.hidden=false;controls();
  }
  function showOjNoMatch(result,area){
    const scan=result.availability?.scan ?? result.offer?.comparison?.scan;
    const partial=!!(result.availability?.incomplete || scan?.incomplete || scan?.failed || scan?.throttled);
    const received=scan?.received;
    let summary='Belum ada penawaran yang bisa dipilih.';
    const other=scan?.otherRates;
    const near=scan?.closest;
    if(near && !scan.compatible){
      const upload=near.direction==='up';
      // Do not round a rejected connection speed up to the displayed minimum.
      const speed=(upload?near.up:near.down).toLocaleString('id-ID',{maximumFractionDigits:14});
      summary='Kecepatan '+(upload?'unggah':'unduh')+' GPU '+number(near.vramClass)+' GB dengan transfer gratis hanya '+
        speed+' Mbps. Minimum '+number(near.required)+' Mbps.';
    }else if(!received && other?.checked && other.checked===other.paid+other.missing)
      summary='Dari '+number(other.checked)+' penawaran dengan spesifikasi yang sesuai, tidak ada yang terkonfirmasi gratis untuk transfer dua arah.';
    else if(received>0 && scan.compatible===0)
      summary='Dari '+number(received)+' penawaran yang diperiksa, belum ada yang memenuhi syarat.';
    else if(received===0)
      summary='Vast.ai belum mengirim penawaran untuk pencarian ini.';
    message('Feedback',(partial?'Hasil sebagian. ':'')+summary+' GPU belum disewa.',partial);
    if(received>0 && (!near || scan.rejected?.ram)){
      const reasons={transfer:'tanpa konfirmasi transfer gratis',hardware:'tidak memenuhi spesifikasi mesin',
        ram:ojRamReason,network:'tidak memenuhi syarat jaringan',disk:'tidak memenuhi syarat disk',
        availability:'tidak tersedia cukup lama',invalid:'memiliki data yang tidak valid'};
      const rejected=Object.entries(reasons).filter(([key])=>scan.rejected?.[key]>0)
        .sort(([a],[b])=>scan.rejected[b]-scan.rejected[a])
        .map(([key,label])=>number(scan.rejected[key])+' '+label);
      if(rejected.length)area.append(elem('p',rejected.join(' · ')));
      else if(scan.free===0)area.append(elem('p','Transfer gratis dua arah belum terkonfirmasi.'));
    }
    if(other?.paid+other?.missing>0){
      const costs=[other.paid?number(other.paid)+' mengenakan biaya transfer':'',
        other.missing?number(other.missing)+' belum mencantumkan tarif transfer lengkap':''].filter(Boolean);
      area.append(elem('p','Dari '+number(other.checked)+' penawaran yang diperiksa dengan syarat jaringan penuh, '+costs.join(' dan ')+'.'));
    }
    if(partial){
      const reason=scan?.throttled?'Vast.ai membatasi pencarian sehingga sebagian permintaan gagal. ':
        scan?.failed>0?number(scan.failed)+' permintaan ke Vast.ai gagal. ':'';
      area.append(elem('p',reason+'Coba lagi nanti dengan referensi yang sama.'));
    }
    area.hidden=!area.childElementCount;
    controls();
  }
  function showNoMatch(result) {
    showQuote(null);
    noMatch=true;
    const area=el('Options');
    area.replaceChildren();
    if(openJutsu)return showOjNoMatch(result,area);
    if(result.photoTarget?.requirements){
      const t=result.photoTarget;
      area.append(elem('p','Target '+t.width+' × '+t.height+' · '+hardwareText(t.requirements)+'. Resolusi tetap. GPU belum disewa.'));
    }
    if(result.availability?.scan)return showLimits(result,area);
    if(result.maxBudget!=null){
      const {lowestTotal,lowestSeconds,shortestSeconds,shortestTotal,checked,transfer,near}=result.availability || {};
      const hourly=result.maxHour?' dan tarif hingga '+rate(result.maxHour)+'/jam':'';
      message('Feedback',near?'Waktu atau anggaran belum cukup sampai GPU dilepas.':
        'Belum ada GPU dengan transfer gratis yang sesuai anggaran '+rate(result.maxBudget)+
        ' dengan estimasi selesai sebelum '+result.maxMinutes+' menit'+hourly+'.');
      if(near)area.append(elem('p','MP4 diperkirakan siap dalam '+durationLabel(near.seconds)+
        ' dengan biaya '+usd(near.total)+'. Perkiraan sampai GPU dilepas '+usd(near.totalCost??near.guardedCost)+'.'));
      if(result.availability?.example){
        const example=result.availability.example;
        area.append(elem('p','Di luar batas Anda, perkiraan termurah adalah '+usd(example.total)+' untuk '+durationLabel(example.seconds)+'. Batas tetap sama.'));
      }
      if(checked>0)area.append(elem('p',checked+' penawaran diperiksa. Belum ada biaya sewa untuk pencarian ini.'));
      if(lowestTotal)area.append(elem('p','Estimasi terendah dalam batas waktu adalah '+usd(lowestTotal)+
        (lowestSeconds?' untuk '+durationLabel(lowestSeconds):'')+
        (lowestTotal>result.maxBudget?', melebihi anggaran sebesar '+usd(lowestTotal-result.maxBudget):'')+'.'));
      if(shortestSeconds)area.append(elem('p','Waktu tercepat dalam anggaran sekitar '+durationLabel(shortestSeconds)+
        (shortestTotal?' dengan biaya '+usd(shortestTotal):'')+'.'));
      if(result.availability?.comparisons?.length){
        const detail=elem('details');
        detail.append(elem('summary','Bandingkan GPU di luar batas sewa'));
        for(const row of result.availability.comparisons){
          detail.append(elem('p',row.labels.join(' · ')+' — '+gpuName(row)+' · '+durationLabel(row.seconds)+' · '+usd(row.total)));
        }
        area.append(detail);
      }
      if(transfer?.checked && transfer.checked===transfer.paid+transfer.missing)
        area.append(elem('p','Tidak ada transfer gratis yang terkonfirmasi dari '+transfer.checked+' penawaran yang diperiksa.'));
      if(checked===0 && result.maxHour)area.append(elem('p','Kosongkan tarif maksimum untuk mencari di semua harga.'));
      area.append(elem('p','Referensi tetap tersimpan. Sesuaikan batas atau cari lagi.'));
      area.hidden=false;
      controls();
      return;
    }
    const alternatives=(result.alternatives || []).filter(a=>a.ingress===0 && a.egress===0 && a.maxHour>result.maxHour);
    const {transfer,incomplete}=result.availability || {};
    const limit=rate(result.maxHour)+'/jam untuk '+result.maxMinutes+' menit';
    let summary='Belum ada GPU dengan transfer gratis hingga '+limit+'.';
    if(transfer?.checked===0){
      summary='Vast.ai belum menampilkan GPU yang memenuhi spesifikasi '+(openJutsu?'OpenJutsu':'Akatz Motion Control')+' hingga '+limit+'.';
    }else if(transfer?.checked && transfer.paid+transfer.missing===transfer.checked){
      const reasons=[];
      if(transfer.paid)reasons.push(transfer.paid+' mengenakan biaya transfer');
      if(transfer.missing)reasons.push(transfer.missing+' belum mencantumkan tarif transfer lengkap');
      summary='Dari '+transfer.checked+' penawaran hingga '+limit+' yang diperiksa, '+reasons.join(' dan ')+'.';
    }
    message('Feedback',summary);
    if(result.availability?.shortestSeconds)area.append(elem('p','Perkiraan tercepat '+durationLabel(result.availability.shortestSeconds)+' melebihi waktu sewa.'));
    if(incomplete)area.append(elem('p','Sebagian data pembanding belum tersedia. Coba cari lagi.'));
    else if(!alternatives.length)area.append(elem('p','Anda bisa mencari lagi dengan referensi yang tersimpan.'));
    for(const a of alternatives){
      const card=elem('article');
      card.append(elem('strong','Tarif terendah yang ditemukan dengan transfer gratis'));
      card.append(elem('p',gpuName(a)+' · '+rate(a.hour)+'/jam · sekitar '+a.minutes+' menit · estimasi total '+usd(a.estimatedCost)+' · transfer gratis'));
      const apply=elem('button','Cari dengan batas '+rate(a.maxHour)+'/jam');
      apply.type='button';apply.className='secondary-btn';
      apply.onclick=()=>{
        if(busy || !selected)return;
        clearQuote();
        el('Hour').value=String(a.maxHour);
        sessionStorage.setItem(hourKey,String(a.maxHour));
        el('Search').focus();
        el('Search').click();
      };
      card.append(apply);area.append(card);
    }
    area.hidden=false;
    controls();
  }
  function clearQuote() {
    stopScan();
    generateStatus();
    noMatch=false;el('Options').hidden=true;el('Options').replaceChildren();
    inputVersion++;
    showQuote(null);
    message('Feedback','');
  }
  const poolVisible=()=>document.getElementById('view-vast-accounts').classList.contains('active');
  const creditMoney=new Intl.NumberFormat('id-ID',{style:'currency',currency:'USD',minimumFractionDigits:2,maximumFractionDigits:2});
  const creditTime=new Intl.DateTimeFormat('id-ID',{timeZone:'Asia/Jakarta',day:'numeric',month:'short',hour:'2-digit',minute:'2-digit',second:'2-digit'});
  const chargeDay=new Intl.DateTimeFormat('id-ID',{timeZone:'UTC',day:'numeric',month:'short'});
  const money=value=>!Number.isFinite(value)?'—':value!==0 && Math.abs(value)<.01?
    (value<0?'−':'')+'< US$0,01':creditMoney.format(value);
  let creditVersion=0;
  function clearCredit() {
    creditVersion++;
    el('CreditPanel').hidden=true;
    el('RefreshCredit').disabled=false;
    el('CreditTitle').textContent='Saldo kredit';
    el('CreditValue').textContent=el('UsageValue').textContent='—';
    el('CreditValue').toggleAttribute('data-empty',true);
    el('CreditValue').removeAttribute('data-low');
    el('UsageLabel').textContent='Biaya mesin hari ini';
    message('CreditTime','');message('CreditNote','');
  }
  function issueText({creditIssue,usageIssue}) {
    if(!creditIssue && !usageIssue)return 'Biaya semua mesin di akun ini. Tagihan terbaru bisa terlambat masuk.';
    const issues=[creditIssue,usageIssue];
    const what=creditIssue && usageIssue?'Saldo dan biaya mesin':creditIssue?'Saldo':'Biaya mesin';
    if(issues.includes('invalid'))return 'Vast.ai menolak API key. Periksa kunci yang terpasang.';
    if(issues.includes('denied'))return what+' tidak bisa dibaca dengan izin API key ini.';
    if(issues.includes('busy'))return 'Vast.ai sedang membatasi permintaan. Coba lagi sebentar.';
    return what+' belum bisa dibaca. Coba perbarui lagi.';
  }
  async function refreshCredit() {
    if(!connected || !poolVisible() || el('RefreshCredit').disabled)return;
    const version=++creditVersion;
    el('CreditPanel').hidden=false;
    el('RefreshCredit').disabled=true;
    el('CreditReport').setAttribute('aria-busy','true');
    message('CreditTime','Memeriksa saldo…');message('CreditNote','');
    try {
      const data=await api('credit');
      if(version!==creditVersion)return;
      el('CreditTitle').textContent=data.creditField==='balance'?'Saldo akun':'Saldo kredit';
      el('CreditValue').textContent=money(data.credit);
      el('CreditValue').toggleAttribute('data-empty',!Number.isFinite(data.credit));
      el('CreditValue').toggleAttribute('data-low',Number.isFinite(data.credit) && data.credit<=0);
      el('UsageLabel').textContent='Biaya mesin · '+chargeDay.format(data.checkedAt)+' (UTC)';
      el('UsageValue').textContent=money(data.instanceCost);
      message('CreditTime','Dicek '+creditTime.format(data.checkedAt)+' WIB');
      message('CreditNote',issueText(data),Boolean(data.creditIssue || data.usageIssue));
    } catch {
      if(version!==creditVersion)return;
      el('CreditValue').textContent=el('UsageValue').textContent='—';
      el('CreditValue').removeAttribute('data-low');
      el('CreditValue').setAttribute('data-empty','');
      message('CreditTime','');
      message('CreditNote','Saldo dan biaya mesin belum bisa dibaca. Coba perbarui lagi.',true);
    } finally {
      if(version===creditVersion){
        el('RefreshCredit').disabled=false;
        el('CreditReport').setAttribute('aria-busy','false');
      }
    }
  }
  el('RefreshCredit').onclick=refreshCredit;
  async function status() {
    const version=++statusVersion;
    if(poolVisible())clearCredit();
    try{
      const s=await api('status');
      if(version!==statusVersion)return;
      connected=s.configured;
      ready=connected && s.storage && s.origin;
      const account=connected?'API key Vast.ai sudah terpasang.':'API key Vast.ai belum terpasang.';
      message('PoolState',account);
      message('SetupState',!connected?account:ready?account:'Penyimpanan atau alamat pengiriman Vanta belum siap.');
      el('OpenPool').hidden=connected;
      el('KeyForm').hidden=!s.canSaveKey;
      el('SaveKey').textContent=connected?'Ganti kunci':'Simpan kunci';
      el('KeyHelp').textContent=s.canSaveKey?'Vanta menyimpan API key secara terenkripsi.':
        connected?'Kunci ini dikelola di Railway.':'Tambahkan VAST_API_KEY di pengaturan layanan Vanta di Railway.';
    }catch(error){
      if(version!==statusVersion)return;
      connected=null;ready=false;
      message('PoolState',error.message,true);message('SetupState',error.message,true);
      el('KeyForm').hidden=true;el('OpenPool').hidden=false;el('KeyHelp').textContent='';
    }
    if(poolVisible()){
      window.vantaKiePoolSummary?.();
      if(connected)void refreshCredit();
    }
    controls();
  }
  el('KeyForm').onsubmit=async event=>{
    event.preventDefault();
    const button=el('SaveKey');
    if(button.disabled)return;
    button.disabled=true;message('KeyMsg','Menyimpan kunci…');
    try{
      await api('credential','POST',{key:el('Key').value});el('Key').value='';clearQuote();
      message('KeyMsg','API key tersimpan.');await status();
    }catch(error){message('KeyMsg',error.message,true);}
    finally{button.disabled=false;}
  };
  for(const id of ['OjSize','OjRole','OjMinutes'])el(id).addEventListener('input',()=>{
    rememberLimits();
    clearQuote();
  });
  el('Auto').onclick=()=>{
    edited.clear();
    el('Hour').value='';
    sessionStorage.removeItem(hourKey);
    fillDefaults();
    clearQuote();
  };
  for(const name of ['Budget','Minutes'])el(name).addEventListener('input',()=>{
    if(openJutsu)return;
    edited.add(name);
    rememberLimits();
    clearQuote();
  });
  el('Hour').addEventListener('input',()=>{
    if(openJutsu)return;
    const input=el('Hour');
    if(hourlyInput(input.value))sessionStorage.setItem(hourKey,input.value);
    else sessionStorage.removeItem(hourKey);
    clearQuote();
  });
  let scan=null;
  function stopScan(text=''){
    if(scan){clearTimeout(scan.timer);scan.controller.abort();scan=null;}
    el('StopSearch').hidden=true;
    el('Rounds').hidden=!text;
    el('Rounds').textContent=text;
  }
  el('StopSearch').onclick=()=>stopScan('Pencarian otomatis dihentikan. GPU belum disewa.');
  window.addEventListener('pagehide',()=>stopScan());
  // Only scan the quote endpoint. The original source and search settings
  // stay fixed, and no attempt can transition into a paid request.
  function followMarket(first,terms,version){
    let previous=first.availability?.market;
    if(!previous || !savedSource || document.hidden)return;
    const current={controller:new AbortController(),timer:null};
    scan=current;
    const schedule=(round,change='')=>{
      el('Rounds').hidden=el('StopSearch').hidden=false;
      el('Rounds').textContent=change+'Pencarian '+round+'/3 dalam 30 detik. GPU belum disewa.';
      current.timer=setTimeout(async()=>{
        if(scan!==current)return;
        if(!selected || document.hidden || busy || !ready || version!==inputVersion ||
           savedSource?.id!==terms.sourceId || savedSource.expires<=Date.now())return stopScan();
        el('Rounds').textContent='Memeriksa penawaran '+round+'/3…';
        try{
          const job=await api('quotes','POST',terms,current.controller.signal);
          if(scan!==current || version!==inputVersion || !selected)return;
          if(job.state==='quoted'){
            stopScan('Pencarian '+round+'/3 selesai.');
            noMatch=false;el('Options').hidden=true;
            showQuote(job,'Penawaran tersedia. Periksa rincian sebelum menekan Generate.');
            return;
          }
          if(job.state!=='no_match')return stopScan('Pencarian berhenti. Periksa kembali penawaran.');
          showNoMatch(job);
          const next=job.availability?.market;
          if(!next)return stopScan();
          const change=next.hosts!==previous.hosts?'Ketersediaan GPU berubah. ':
            next.prices!==previous.prices?'Tarif berubah. ':next.speeds!==previous.speeds?'Kecepatan mesin berubah. ':'';
          if(!change && !job.availability?.scan)return stopScan('Penawaran masih sama setelah '+round+' pencarian. GPU belum disewa.');
          if(round>=3)return stopScan(change+'Tiga pencarian selesai. GPU belum disewa.');
          previous=next;
          schedule(round+1,change);
        }catch(error){
          if(scan===current)stopScan('Pencarian otomatis berhenti. '+error.message);
        }
      },30000);
    };
    schedule(2);
  }
  el('Search').onclick=async()=>{
    const {photo,video}=sources();
    if(!selected || busy || !ready || (!savedSource && (!photo || !video)))return;
    const limit=openJutsu?512:100;
    if(photo?.size>20*1024**2 || video?.size>limit*1024**2)return message('Feedback','Foto maksimum 20 MB dan video maksimum '+limit+' MB.',true);
    if(openJutsu){
      if(!validMinutes(ojMinutes())){
        el('OjLease').open=true;
        el('OjMinutes').focus();
        return message('Feedback','Gunakan menit bulat di atas nol, atau kosongkan untuk 60 menit.',true);
      }
    }else{
      if(!hourlyInput(el('Hour').value) && el('Hour').value.trim()){
        el('Hour').focus();
        return message('Feedback','Masukkan tarif per jam lebih dari nol, misalnya 0,50.',true);
      }
      if((videoDuration || edited.has('Budget')) && !budgetInput()){
        el('Budget').focus();
        return message('Feedback','Isi anggaran total di atas nol, misalnya 0,30. Gunakan maksimal dua angka desimal.',true);
      }
      if((videoDuration || edited.has('Minutes')) && !validMinutes(el('Minutes').value)){
        el('Minutes').focus();
        return message('Feedback','Isi batas sewa dalam menit bulat, misalnya 60, 90 atau 120.',true);
      }
    }
    const previous=quote;
    clearQuote();const version=inputVersion;busy=true;renewingOffers=openJutsu && !!previous;controls();
    try{
      if(!savedSource){
        message('Feedback','Mengunggah dan menyiapkan referensi…');
        const form=new FormData();form.set('photo',photo);form.set('video',video);
        if(openJutsu)for(const [key,val] of Object.entries(ojOptions()))form.set(key,val);
        const receipt=await api(openJutsu?'sources?workflow=openjutsu':'sources','POST',form);
        const current=sources();
        if(current.photo!==photo || current.video!==video || version!==inputVersion)return;
        rememberSource(receipt);
        if(!openJutsu){
          useMeasuredDuration(receipt.duration);
          fillDefaults();
        }
        rememberLimits();
        controls();
      }
      if(version!==inputVersion || !selected)return;
      const terms={...ojOptions(),includeAlternatives:true,sourceId:savedSource.id};
      if(openJutsu)Object.assign(terms,{maxMinutes:Number(ojMinutes()),autoExtend:true});
      else{
        const maxBudget=budgetInput(), minutes=el('Minutes').value;
        if(!maxBudget || !validMinutes(minutes))throw Error('Durasi belum terbaca. Isi anggaran dan batas sewa atau pilih kembali video.');
        Object.assign(terms,{maxHour:hourlyInput(el('Hour').value)||null,maxBudget,maxMinutes:Number(minutes)});
      }
      message('Feedback',renewingOffers?'Memeriksa kembali penawaran di Vast.ai…':'Mencari GPU dengan referensi tersimpan…');
      const job=await api('quotes','POST',terms);
      if(version!==inputVersion || !selected)return;
      const target=job.photoTarget || job.spec;
      if(savedSource && target?.width && target?.height)
        rememberSource({...savedSource,openJutsu,resolution:openJutsu?el('OjSize').value:undefined,width:target.width,height:target.height,native1080:target.native1080,
          photoWidth:target.photoWidth,photoHeight:target.photoHeight});
      if(job.state==='no_match'){
        showNoMatch(job);
        // A single OpenJutsu search already requests several VRAM ranges.
        // Repeating the batch automatically can trigger Vast's rate limit.
        if(!openJutsu)followMarket(job,terms,version);
        return;
      }
      if(openJutsu && (job.state!=='quoted' || !job.offer || !job.choices?.length))
        throw Error('Data penawaran belum lengkap. Coba cari GPU lagi.');
      showQuote(job,openJutsu?null:'Sewa baru dimulai setelah Anda menekan Generate.');
      // Only acknowledge a fresh response that survived the local safety checks.
      if(openJutsu && quote && quote.id===job.id)showSearchResult(quote,previous);
    }catch(error){
      if(version===inputVersion){
        if(error.status===410)rememberSource(null);
        else if(!openJutsu && previous && previous.expires>Date.now())showQuote(previous);
        message('Feedback',openJutsu && error.status===429?
          'Vast.ai sedang membatasi permintaan. Tunggu sebentar lalu cari GPU lagi.':error.message,true);
      }
    }
    finally{renewingOffers=busy=false;controls();}
  };
  function receivedJob(job) {
    if(quote?.id===job.id)showQuote(null);
    acceptJob(job);
    if(job.error)generateStatus(job.error,'error',true);
    else if(job.instance)generateStatus('Sewa dikonfirmasi. '+gpuName(job.offer)+' · #'+job.instance+'. Pantau progres di Motion History.','normal',true,job.id);
    else generateStatus('Vanta sedang memeriksa konfirmasi sewa. Tidak perlu menekan Generate lagi.','review',true,job.id);
    updateReleaseStatus(job);
  }
  function updateReleaseStatus(job) {
    if(!job || job.id!==statusJobId || !job.instance)return;
    const releasing=job.state==='releasing';
    if(!releasing && !job.releasedAt)return;
    const failed=job.state==='failed' || Boolean(job.error);
    el('GenerateResult').dataset.tone=failed?'error':releasing?'review':'normal';
    el('GenerateStatus').textContent=releasing?'Vanta sedang melepas GPU #'+job.instance+'.':
      'GPU #'+job.instance+' sudah dilepas. '+(job.output?'MP4 tersedia di Motion History.':'Belum ada MP4 untuk tugas ini.');
  }
  el('Generate').onclick=async()=>{
    if(!selected || !ready || !quote || busy || (openJutsu && !ojPicked))return;
    if(openJutsu?!matchesOj(quote):ojJob(quote))return clearQuote();
    if(openJutsu && quote.maxMinutes!==Number(ojMinutes())){
      clearQuote();
      return message('Feedback','Waktu sewa berubah. Cari GPU lagi sebelum melanjutkan.',true);
    }
    const refreshOnly=el('Generate').dataset.action==='refresh';
    const id=quote.id,version=inputVersion;
    busy=checkingGpu=true;controls();message('Feedback','');
    generateStatus(refreshOnly?'Mencari penawaran terbaru…':'Memeriksa referensi, penyimpanan, '+gpuName(quote.offer)+' dan tarif '+rate(quote.offer.hour)+'/jam…');
    try{
      const job=await api('jobs/'+encodeURIComponent(id)+'/generate','POST',{...ojOptions(),...(openJutsu?{autoExtend:true}:{}),
        quoteVersion:quote.quoteVersion || 1,refreshOnly,offerId:quote.offer.id});
      if(job.existingRental && job.started && job.id && job.offer){
        showQuote(null);
        acceptJob(job);
        const note=job.state==='releasing'?'Vanta sedang melepas GPU sebelumnya.':'Tugas untuk foto dan video ini masih aktif.';
        generateStatus(note+' Tidak ada sewa baru. Pantau di Motion History.','review',true,job.id);
        return;
      }
      if(job.id!==id || !job.state || !job.offer)throw Error('Respons server tidak lengkap.');
      if(!job.started){
        if(version===inputVersion && selected){
          if(job.state==='expired' && Array.isArray(job.alternatives))showNoMatch(job);
          else showQuote(job);
          generateStatus('GPU belum disewa. '+(job.notice || 'Periksa penawaran terbaru.'),'review');
        }
        return;
      }
      receivedJob(job);
    }catch(error){
      // If the response was lost, read the original job once. Never resend a rental request.
      const snapshot=await api('jobs').catch(()=>null);
      const existing=snapshot?.jobs?.find(j=>j.id===id);
      if(existing?.started){receivedJob(existing);return;}
      if(version!==inputVersion || !selected)return;
      if(error.status===410 && quote?.id===id)showQuote(null);
      if(existing && existing.quoteVersion!==quote?.quoteVersion && error.status!==410)showQuote(existing);
      if(!error.status || error.status>=500)
        generateStatus('Status sewa belum terkonfirmasi. Periksa Motion History sebelum mencoba lagi. '+error.message,'review',true);
      else generateStatus(error.message,'error');
    }finally{checkingGpu=busy=false;controls();}
  };

  const progressText=j=>stageLabel(j)+(j.progress?.segment?' · segmen '+j.progress.segment+'/'+j.progress.segments:'')+
    (j.progress?.unit==='bytes'?' · '+Math.floor(100*j.progress.value/j.progress.max)+'% terkirim':j.progress?.max?' · langkah '+j.progress.value+'/'+j.progress.max:'');
  const cards=new Map(),warningCards=new Map(),leaseCards=new Map(),dismissed=new Set();
  const starting=new Set();
  function startButton(job,showError){
    const button=elem('button','Nyalakan mesin ini');
    button.type='button';button.className='ghost-btn';
    button.onclick=async()=>{
      if(starting.has(job.id))return;
      starting.add(job.id);button.disabled=true;button.textContent='Memeriksa mesin…';
      try{
        acceptJob(await api('jobs/'+encodeURIComponent(job.id)+'/start','POST',{instance:job.instance}));
      }catch(error){
        showError(error.message);
      }finally{
        starting.delete(job.id);
        button.disabled=false;button.textContent='Nyalakan mesin ini';
        await refresh().catch(()=>{});
      }
    };
    return button;
  }
  function showWarnings(host){
    const visible=new Set();
    for(const j of jobs){
      const a=j.alert;
      if(!a || j.releasedAt)continue;
      const id=j.id+'|'+a.kind+'|'+a.at;
      if(dismissed.has(id))continue;
      visible.add(id);
      let card=warningCards.get(id);
      if(!card){
        card=elem('section');card.dataset.warning=a.kind;card.setAttribute('role','alert');
        const actions=elem('div'),close=elem('button','Tutup'),stop=elem('button','Hentikan sewa');
        close.type=stop.type='button';close.className=stop.className='ghost-btn';
        const link=elem('a','Periksa Vast.ai ↗');
        link.href='https://cloud.vast.ai/instances/';link.target='_blank';link.rel='noreferrer';
        close.onclick=()=>{dismissed.add(id);showDecisions();};
        stop.onclick=async()=>{
          stop.disabled=true;
          try{await cancel(j.id);}catch(e){card.lastChild.textContent=e.message;}
          finally{stop.disabled=false;}
        };
        actions.append(stop,link);
        if(a.kind==='inactive')actions.append(startButton(j,text=>{card.lastChild.textContent=text;}));
        actions.append(close);
        card.append(elem('h3',a.title),elem('p'),elem('p'),actions,elem('p'));
        warningCards.set(id,card);host.prepend(card);
      }
      const [,detail,info,actions]=card.children;
      const explanation=a.kind==='inactive'?gpuName(j.offer)+' · '+usd(j.offer.hour)+'/jam · batas '+when(j.deadline)+'. '+a.message:a.message;
      if(detail.textContent!==explanation)detail.textContent=explanation;
      const label=(j.instance?'GPU #'+j.instance+' · ':'')+j.spec.videoName+
        (ojJob(j)?' · '+rate(j.offer.hour)+'/jam':' · Perkiraan pada tarif penuh '+usd(j.estimatedRental));
      if(info.textContent!==label)info.textContent=label;
      actions.firstChild.hidden=!canCancel(j) || Boolean(j.decision);
      actions.children[1].hidden=a.kind!=='release';
    }
    for(const [id,card] of warningCards)if(!visible.has(id)){card.remove();warningCards.delete(id);}
  }
  function showLeaseNotices(host){
    const visible=new Set(),now=Date.now();
    for(const j of jobs){
      const d=j.leaseNotice;
      if(!autoLease(j) || !canCancel(j) || !d || d.deadline!==j.deadline || d.deadline<=now)continue;
      // Dismiss just this reminder. The next lead time or renewal opens its own card.
      const id=[j.id,'lease',d.kind,d.deadline,d.leadMinutes].join('|');
      if(dismissed.has(id))continue;
      visible.add(id);
      let card=leaseCards.get(id);
      if(!card){
        card=elem('section');card.dataset.leaseNotice=d.kind;
        card.setAttribute('role','region');card.setAttribute('aria-label','Sewa GPU OpenJutsu');
        const title=elem('h3',d.kind==='blocked'?'Sewa tidak bisa diperpanjang otomatis':
          d.kind==='renewed'?'Sewa diperpanjang '+d.minutes+' menit':'Waktu sewa hampir habis');
        title.setAttribute('role',d.kind==='blocked'?'alert':'status');
        const actions=elem('div'),close=elem('button','Tutup'),stop=elem('button','Hentikan sewa'),error=elem('p');
        error.setAttribute('role','status');
        close.type=stop.type='button';close.className=stop.className='ghost-btn';
        close.onclick=()=>{dismissed.add(id);showDecisions();};
        stop.onclick=async()=>{
          stop.disabled=true;
          try{await cancel(j.id);}catch(e){error.textContent=e.message;}
          finally{stop.disabled=false;}
        };
        actions.append(stop,close);
        card.append(title,elem('p'),elem('p'),elem('p'),actions,error);
        leaseCards.set(id,card);host.append(card);
      }
      const [,progress,time,detail]=card.children;
      const left=Math.ceil((d.deadline-now)/60000);
      const current=j.spec.videoName+' · '+progressText(j);
      const remaining='Sisa waktu '+left+' menit · hingga '+when(d.deadline)+'.';
      const terms=d.kind==='blocked'?(d.reason || 'Periksa status mesin di Vast.ai.')+' Tarif '+rate(j.offer.hour)+'/jam.':
        'Jika tugas masih berjalan dan mesin tersedia, sewa otomatis bertambah '+d.minutes+' menit. Sekitar '+
        usd(d.extraRental)+' per '+d.minutes+' menit penuh.';
      if(progress.textContent!==current)progress.textContent=current;
      if(time.textContent!==remaining)time.textContent=remaining;
      if(detail.textContent!==terms)detail.textContent=terms;
    }
    for(const [id,card] of leaseCards)if(!visible.has(id)){card.remove();leaseCards.delete(id);}
  }
  function showDecisions() {
    const host=el('Decisions');
    const active=jobs.filter(j=>!autoLease(j) && j.decision && j.decision.deadline>Date.now());
    for(const [id,card] of cards){
      if(!active.some(j=>j.id===id)){card.remove();cards.delete(id);}
    }
    showWarnings(host);
    showLeaseNotices(host);
    host.hidden=!active.length && !warningCards.size && !leaseCards.size;
    for(const job of active){
      const d=job.decision;
      let card=cards.get(job.id);
      if(!card){
        card=elem('section');card.setAttribute('role','region');card.setAttribute('aria-label','Keputusan render');
        const title=elem('h3','Lanjutkan render?'), info=elem('p'), costs=elem('p'), expiry=elem('p'), actions=elem('div');
        const extend=elem('button'),stop=elem('button','Berhenti sekarang'),feedback=elem('p');
        feedback.setAttribute('role','status');extend.className='primary-btn';stop.className='ghost-btn';
        for(const [button,action] of [[extend,'extend'],[stop,'stop']]){
          button.type='button';
          button.onclick=async()=>{
            extend.disabled=stop.disabled=true;
            try{
              const updated=await api('jobs/'+encodeURIComponent(job.id)+'/decision','POST',{action,deadline:Number(card.dataset.deadline)});
              acceptJob(updated);
              message('Feedback',action==='extend'?'Sewa diperpanjang hingga '+when(updated.deadline)+'.':'Pelepasan GPU diminta.');
            }catch(error){feedback.textContent=error.message;await refresh().catch(()=>{});}
            finally{extend.disabled=stop.disabled=false;}
          };
        }
        actions.append(extend,stop);card.append(title,info,costs,expiry,actions,feedback);
        cards.set(job.id,card);host.append(card);
      }
      card.dataset.deadline=String(d.deadline);
      const [title,info,costs,expiry,actions]=card.children;
      title.textContent=job.state==='transfer'?'MP4 belum selesai dikirim':'Lanjutkan render?';
      info.textContent=job.spec.videoName+' · '+progressText(job);
      costs.textContent=ojJob(job)?
        'Tambahan '+d.minutes+' menit pada tarif '+rate(job.offer.hour)+'/jam ≈ '+usd(d.extraRental)+' jika dipakai penuh.':
        (job.budgetDeadline?'Anggaran hampir habis. ':'')+'Tambahan sewa '+d.minutes+' menit ≈ '+usd(d.extraRental)+'. Estimasi total jika dipakai penuh '+usd(d.projectedTotal)+'.';
      expiry.textContent='Tanpa pilihan, Vanta meminta pelepasan GPU pukul '+when(d.deadline)+'.'+
        (job.state==='transfer'?' Jika pengiriman belum selesai saat itu, video bisa hilang.':'');
      actions.firstChild.textContent='Lanjutkan +'+d.minutes+' menit';
    }
  }

  const pushSupported='serviceWorker' in navigator && 'PushManager' in window && 'Notification' in window;
  const notifyButton=el('Notify');
  async function pushState() {
    if(!pushSupported){
      notifyButton.hidden=true;message('NotifyState',openJutsu?'Pengingat progres dan perpanjangan tampil saat Vanta terbuka.':'Peringatan biaya tersedia saat Vanta terbuka.');return;
    }
    const registration=await navigator.serviceWorker.getRegistration('/');
    const existing=await registration?.pushManager.getSubscription();
    if(existing) await api('notifications/device','POST',existing.toJSON());
    notifyButton.textContent=existing?'Nonaktifkan notifikasi perangkat':'Aktifkan notifikasi perangkat';
    message('NotifyState',existing?(openJutsu?'Notifikasi progres dan perpanjangan sewa aktif di perangkat ini.':'Notifikasi batas sewa aktif di perangkat ini.'):
      openJutsu?'Aktifkan notifikasi untuk menerima progres saat tersisa 10 dan 5 menit serta setiap kali sewa diperpanjang.':
      'Vanta menampilkan pilihan biaya lima menit sebelum batas sewa. Aktifkan notifikasi untuk menerimanya saat tab ditutup.');
  }
  notifyButton.onclick=async()=>{
    notifyButton.disabled=true;
    try{
      const permission=await Notification.requestPermission();
      if(permission!=='granted'){message('NotifyState','Izin notifikasi belum diberikan. Peringatan tetap muncul di Vanta.');return;}
      await navigator.serviceWorker.register('/vast-notifications-sw.js');
      const reg=await navigator.serviceWorker.ready;
      const sub=await reg.pushManager.getSubscription();
      if(sub){
        await api('notifications/device','DELETE',{endpoint:sub.endpoint});await sub.unsubscribe();
      }else{
        const {key}=await api('notifications/key');
        const bytes=Uint8Array.from(atob(key.replace(/-/g,'+').replace(/_/g,'/')),v=>v.charCodeAt(0));
        await reg.pushManager.subscribe({userVisibleOnly:true,applicationServerKey:bytes});
      }
      await pushState();
    }catch(error){message('NotifyState','Notifikasi perangkat belum terkonfirmasi. '+error.message,true);}
    finally{notifyButton.disabled=false;}
  };
  if(pushSupported)navigator.serviceWorker.addEventListener('message',event=>{
    if(event.data?.type==='vast-decision')refresh().catch(report);
  });
  function segmentTime(job) {
    if(ojJob(job))return '';
    const p=job.progress;
    if(job.state!=='render' || !(p?.stepMs>0) || !(p.max>p.value) || !p.segment ||
        job.alert?.kind==='offline' || job.alert?.kind==='progress' || !job.deadline)return '';
    const end=p.at+(p.max-p.value)*p.stepMs;
    const left=(end-Date.now())/60000;
    if(!(left>0))return 'Menunggu laporan langkah berikutnya.';
    const margin=(job.deadline-end)/60000;
    const after=p.segment<p.segments?'segmen berikutnya, RIFE dan pengiriman':'RIFE dan pengiriman';
    return 'Sekitar '+number(left)+' menit lagi untuk langkah di segmen '+p.segment+' ('+number(p.stepMs/1000)+' detik per langkah). '+
      (margin>0?'Sisa sewa setelah itu sekitar '+number(margin)+' menit untuk '+after+'.':
       'Perkiraan sudah melewati batas sewa sebelum '+after+'.');
  }
  function billText(job) {
    const previous=job.charges!=null ? usd(job.charges)+' · '+when(job.chargesAt) : '';
    if(previous && (!job.chargeStatus || job.chargeStatus==='reported'))
      return previous+(job.chargesAt-job.releasedAt<3600000?' · Laporan awal, jumlah masih bisa berubah.':'');
    if(!job.releasedAt)return 'Tersedia setelah GPU dilepas';
    if(!job.instance)return 'Tidak ada mesin yang disewa';
    const status=job.chargeStatus==='denied'?'Vast.ai menolak akses ke tagihan.':
      job.chargeStatus==='unavailable'?'Tagihan belum bisa dibaca. Coba perbarui lagi.':'Menunggu laporan Vast.ai';
    return (previous?previous+' · ':'')+status+(job.chargeCheckedAt?' · Dicek '+stamp(job.chargeCheckedAt):'');
  }
  function preparationRows(p) {
    if(!p)return [];
    const mode={prepared:'paket terverifikasi',fallback:'pemasangan cadangan',standard:'pemasangan standar'};
    const elapsed=ms=>ms<60000?number(ms/1000)+' detik':number(ms/60000)+' menit';
    const rows=[['Model dan RIFE',p.done+'/'+p.total+' berkas siap · '+p.cached+' dari cache'+
      (p.bytes || p.done<p.total?' · '+modelTraffic(p.bytes):'')]];
    if(p.done<p.total && p.mbps!=null)rows.push(['Unduhan model saat ini',p.mbps>0?number(p.mbps)+' Mbps':'Belum ada data baru']);
    if(p.parallel)rows.push(['Unduhan paralel',p.parallel+' model besar selesai']);
    if(p.installMs)rows.push(['Program siap dalam',elapsed(p.installMs)+(mode[p.runtimeKind]?' · '+mode[p.runtimeKind]:'')]);
    if(p.modelMs)rows.push(['Model siap dalam',elapsed(p.modelMs)]);
    if(p.installMs && p.modelMs)rows.push(['Waktu persiapan','Program dan model disiapkan bersamaan. Waktunya tidak dijumlahkan.']);
    return rows;
  }
  function usageRows(job) {
    const {resources:r,forecast:f}=job,rows=[];
    if(!ojJob(job) && f && !job.releasedAt){
      const basis={plan:'waktu tiap tahap',steps:'laju langkah H3',windows:'durasi segmen H3 yang selesai',rife:'laju RIFE',transfer:'laju unggahan'};
      rows.push(['Perkiraan MP4 diterima',when(f.finishAt)+' · '+usd(f.total)+' total berdasarkan '+(basis[f.basis]||'progres terbaru')]);
      if(f.exceedsLease)rows.push(['Perkiraan lewat batas',Math.ceil((f.finishAt-job.deadline)/60000)+' menit. Sewa tetap berakhir sesuai batas kecuali Anda memperpanjangnya.']);
    }
    for(const [key,label] of Object.entries({pose:ojJob(job)?'SAM':'Pose',h3:'H3',decode:'Dekode',rife:'RIFE'})){
      const samples=job.sampledMiB?.[key];
      if(samples?.length)rows.push(['VRAM teramati · '+label,samples.map(n=>number(n/1024)+' GiB').join(' / ')]);
    }
    if(!r)return rows;
    rows.push(['Sampel penggunaan',stamp(r.at)+(job.releasedAt?' · terakhir':Date.now()-r.at>90000?' · menunggu data baru':'')]);
    for(const [i,g] of (r.gpus||[]).entries()){
      rows.push(['GPU '+(i+1),g.use+'% · VRAM '+number(g.usedMiB/1024)+' / '+number(g.totalMiB/1024)+' GiB']);
    }
    if(r.cpuCores!=null)rows.push(['CPU terpakai',number(r.cpuCores)+(r.cpuLimit?' / '+number(r.cpuLimit):'')+' vCPU']);
    if(r.ramMiB!=null)rows.push(['RAM termasuk cache',number(r.ramMiB/1024)+' GiB']);
    if(r.freeDiskMiB!=null)rows.push(['Disk tersedia',number(r.freeDiskMiB/1024)+' GiB']);
    return rows;
  }
  function ojMeasurements(job){
    const rows=[],m=job.ojMetrics||{},s=job.spec;
    if(job.offer.vramClass)rows.push(['Kelas VRAM',job.offer.vramClass+' GB']);
    if(m.sourceWidth && m.sourceHeight)rows.push(['Video sumber',[
      m.sourceWidth+' × '+m.sourceHeight,m.sourceFps?number(m.sourceFps)+' FPS':'',
      m.duration?number(m.duration)+' detik':''].filter(Boolean).join(' · ')]);
    if(s.h3Segments)rows.push(['Segmen H3',String(s.h3Segments)]);
    const timings={inputMs:'Pengambilan input',toolsMs:'Persiapan alat sistem',probeMs:'Pemeriksaan video',
      modelDelayMs:'Jeda sebelum mulai menyiapkan model',firstByteMs:'Waktu tunggu data model pertama',decodeMs:'Dekode video',
      samMs:'Pelacakan SAM',h3Ms:'Render H3',exportMs:'Ekspor RIFE dan MP4'};
    for(const [key,label] of Object.entries(timings)){
      const ms=m[key];
      if(Number.isFinite(ms))rows.push([label,ms<1000?ms+' ms':durationLabel(Math.round(ms/1000))]);
    }
    const resources={peakVramMiB:'Puncak VRAM',peakRamMiB:'Puncak RAM',minFreeDiskMiB:'Sisa disk terendah'};
    for(const [key,label] of Object.entries(resources)){
      if(Number.isFinite(m[key]))rows.push([label,number(m[key]/1024)+' GiB']);
    }
    if(m.samplesPartial)rows.push(['Pengukuran','Sebagian sampel tidak tersedia.']);
    return rows;
  }
  function jobRows(job) {
    const timing=segmentTime(job);
    const last=job.lastRenderProgress;
    return [...(job.releasedAt?[['Tagihan tercatat Vast.ai',billText(job)]]:[]),
      ['GPU',gpuName(job.offer)],...offerRows(job.offer),['Instance',job.instance?'#'+job.instance:'Menunggu konfirmasi'],
      ...(ojJob(job)?ojMeasurements(job):[['Estimasi awal',durationLabel(seconds(job.offer))+' · '+usd(totalCost(job.offer))+(hasFreeTransfer(job)?' · transfer gratis':' termasuk transfer')]]),
      ...(ojJob(job)?[['Waktu sewa awal',job.maxMinutes+' menit']]:job.maxBudget!=null?[['Anggaran disetujui',usd(job.maxBudget)],
        ['Batas sewa efektif',durationLabel(Math.floor(job.rentalWindowMs/1000))+(job.hostDeadline?' · ketersediaan mesin':job.budgetDeadline?' · anggaran':' · waktu')]]:[]),
      ...(autoLease(job)?[['Perpanjangan otomatis',job.extensions?job.extensions+' kali × 10 menit':job.releasedAt?'Tidak digunakan':'Belum digunakan']]:[]),
      ...(job.output && job.deliveredMs>0?[['Waktu sampai MP4 diterima',durationLabel(Math.ceil(job.deliveredMs/1000))]]:[]),
      ...usageRows(job),
      ...(timing?[['Berdasarkan langkah yang selesai',timing]]:[]),
      ...(last?[['Progres terakhir','Segmen '+last.segment+'/'+last.segments+
        (last.max?' · langkah '+last.value+'/'+last.max:'')+
        (last.stepMs>0?' · '+number(last.stepMs/1000)+' detik per langkah':'')+' · '+stamp(last.at)]]:[]),
      ...(job.deadline && !job.releasedAt?[[autoLease(job)?'Akhir periode sewa':'Batas pelepasan GPU',when(job.deadline)],
        [autoLease(job)?'Sisa waktu periode ini':'Sisa waktu hingga batas',number(Math.max(0,job.deadline-Date.now())/60000)+' menit']]:[]),
      ['Waktu sewa',number(job.billedMs/60000)+' menit'+(job.releasedAt?'':' sejauh ini')],
      ...Object.entries(job.phaseMs || {}).map(([stage,ms])=>[(ojJob(job) && stage==='render'?'SAM dan H3':phase[stage]||stage)+' · aktual',
        ms<1000?'< 1 detik':durationLabel(Math.round(ms/1000))]),
      ...(!ojJob(job) && job.charges==null?[['Estimasi sejauh ini pada tarif penuh',usd(job.estimatedRental)+(hasFreeTransfer(job)?'':' sebelum transfer')]]:[]),
      ...(job.startup?.log?.length?[['Riwayat persiapan',job.startup.log.map(e=>stamp(e.at)+' · '+e.label).join('\n')]]:[]),
      ...(ojJob(job) && beforeModels(job.startup)?[]:preparationRows(job.startup?.preparation)),
      ...(!job.releasedAt?[['Tagihan tercatat Vast.ai',billText(job)]]:[]),
      ...(job.lastContact?[['Kontak terakhir',when(job.lastContact)]]:[]),
      ...(job.alert?[['Peringatan sewa',job.alert.message]]:[]),
      ...(job.alert?.kind==='release' && job.releaseAttempts?[['Upaya pelepasan gagal',String(job.releaseAttempts)]]:[]),
      ['Pelepasan GPU',job.releasedAt && job.instance?when(job.releasedAt):job.releasedAt?'Pemesanan ditolak':'Belum dikonfirmasi']];
  }
  const canCancel=job=>Boolean(job.started && !job.releasedAt && !job.output && job.state!=='releasing');
  async function cancel(id) {
    if(!window.confirm('Hentikan render ini dan lepaskan GPU?'))return;
    acceptJob(await api('jobs/'+encodeURIComponent(id)+'/cancel','POST'));
    await refresh();
  }
  function displayLatest() {
    const focus=new URLSearchParams(location.search).get('decision');
    const job=(focus && jobs.find(j=>j.id===focus)) || jobs.find(j=>ojJob(j)===openJutsu);el('Task').hidden=!selected || !job;
    if(!selected || !job){if(!selected)el('Job').querySelector('video')?.pause();return;}
    const key=[job.id,job.state,job.startup?.at,job.startup?.checkedAt,JSON.stringify(job.startup?.preparation),job.alert?.kind,job.releaseAttempts,job.lastContact,job.resources?.at,job.forecast?.basis,job.instance,job.releasedAt,job.chargesAt,job.chargeCheckedAt,job.output?.url,job.error,job.deadline,job.leaseNotice?.reason,job.progress?.at,Math.floor(job.billedMs/60000)].join('|');
    if(lastCard===key)return;
    el('TaskTitle').textContent='VAST.AI · '+workflow(job);
    const host=el('Job'),open=host.dataset.job===job.id && host.querySelector('details')?.open;
    const oldPlayer=host.dataset.job===job.id?host.querySelector('video'):null;
    const billingTitle=job.releasedAt && job.charges!=null
      ?'Tagihan tercatat Vast.ai · '+usd(job.charges):'Komputasi dan biaya';
    // A later billing report must not detach an already playing MP4.
    if(oldPlayer && job.output && job.releasedAt && host.dataset.released==='yes' &&
        oldPlayer.getAttribute('src')===job.output.url){
      host.querySelector('summary').textContent=billingTitle;
      pairs(host.querySelector('dl'),jobRows(job));lastCard=key;return;
    }
    host.replaceChildren(elem('h3',stageLabel(job)),elem('p',gpuName(job.offer)+' · '+
      (job.spec.duration?number(job.spec.duration)+' detik · ':'')+when(job.started)));
    if(job.state==='boot')host.append(elem('p',ojJob(job)?'Vast.ai sedang menyiapkan mesin. Sewa sudah berjalan.':
      'Render belum dimulai. Estimasi biaya memakai tarif penuh sejak pemesanan. Tagihan aktual mengikuti Vast.ai.'));
    if(!ojJob(job) && !job.releasedAt && !job.output && job.billedMs>job.offer.minutes*60000 && canCancel(job))
      host.append(elem('p','Proses melewati estimasi awal. Batas pelepasan GPU '+when(job.deadline)+'.'));
    if(job.progress)host.append(elem('p',progressText(job)));
    const timing=segmentTime(job);
    if(timing)host.append(elem('p',timing));
    if(autoLease(job) && canCancel(job) && job.deadline){
      host.append(elem('p',job.leaseNotice?.kind==='blocked'?'Sewa belum bisa diperpanjang. '+job.leaseNotice.reason:
        'Periode sewa hingga '+when(job.deadline)+' · perpanjangan otomatis setiap 10 menit jika diperlukan.'));
    }else if(!autoLease(job) && job.extensions)host.append(elem('p','Perpanjangan disetujui hingga '+when(job.deadline)+'.'));
    if(job.alert)host.append(elem('strong',job.alert.title));
    if(job.error)host.append(elem('p',job.error));
    const details=elem('details');details.open=Boolean(open);details.append(elem('summary',billingTitle));
    const dl=elem('dl');pairs(dl,jobRows(job));details.append(dl);host.append(details);
    if(job.output){
      const o=job.output,player=oldPlayer || elem('video');
      if(!oldPlayer){player.controls=true;player.preload='none';player.playsInline=true;player.src=o.url;}
      const link=elem('a','Unduh MP4');link.href=o.url+'?download=1';link.className='download-btn';link.download='';
      host.append(elem('p',o.width+' × '+o.height+' · '+o.fps+' FPS · '+o.frames+' frame · '+number(o.bytes/1e6)+' MB'),player,link);
    }else if(canCancel(job)){
      if(job.alert?.kind==='inactive'){
        host.append(elem('p','#'+job.instance+' · '+usd(job.offer.hour)+'/jam · hingga '+when(job.deadline)+'. '+job.alert.message),
          startButton(job,text=>message('Feedback',text,true)));
      }
      const button=elem('button','Hentikan sewa');button.type='button';button.className='ghost-btn';
      button.onclick=async()=>{button.disabled=true;try{await cancel(job.id);}catch(error){message('Feedback',error.message,true);}finally{button.disabled=false;}};
      host.append(button);
    }
    host.dataset.job=job.id;host.dataset.released=job.releasedAt?'yes':'no';lastCard=key;
  }
  function publish(list) {
    jobs=list.filter(j=>j.started).sort((a,b)=>b.started-a.started);
    if(statusJobId)updateReleaseStatus(jobs.find(job=>job.id===statusJobId));
    showDecisions();displayLatest();window.vantaMotionGallery?.redraw();
  }
  function acceptJob(job) {
    jobVersion++;publish([job,...jobs.filter(j=>j.id!==job.id)]);
  }
  function refresh(id) {
    if(id && jobs.some(j=>j.id===id && j.releasedAt && j.instance)){
      return api('jobs/'+encodeURIComponent(id)+'/charges','POST').then(acceptJob);
    }
    if(pendingHistory)return pendingHistory;
    const version=jobVersion,inputs=inputVersion;
    // A poll begun during a search can finish after its new quote. Its snapshot
    // can update running jobs but cannot invalidate a quote it never saw.
    const stored=busy?null:sessionStorage.getItem(quoteKey);
    pendingHistory=api('jobs').then(({jobs:list})=>{
      if(version!==jobVersion)return;
      publish(list);
      if(inputs!==inputVersion || busy || !selected || !stored || stored!==sessionStorage.getItem(quoteKey))return;
      const found=list.find(j=>j.id===stored && !j.started && ['quoted','expired'].includes(j.state));
      if(!found){showQuote(null);return;}
      if(!quote && !sources().photo && !sources().video){
        if(!savedSource && found.sourceId && found.mediaExpires>Date.now())
          rememberSource({id:found.sourceId,...(found.spec.native1080?{native1080:true,width:found.spec.width,height:found.spec.height,photoWidth:found.spec.photoWidth,photoHeight:found.spec.photoHeight}:{}),expires:found.mediaExpires,photoName:found.spec.photoName,videoName:found.spec.videoName});
        if(!openJutsu && !ojJob(found) && (!savedSource || savedSource.id===found.sourceId))useMeasuredDuration(found.spec.duration);
        fillDefaults();
        if(openJutsu?!matchesOj(found):!currentMotion(found)){
          showQuote(null,openJutsu && ojJob(found) && !autoLease(found)?
            'Ketentuan sewa berubah. Cari GPU lagi dengan referensi tersimpan.':'Workflow berubah. Cari GPU lagi dengan referensi tersimpan.');
          return;
        }
        if(openJutsu){
          if(savedSource?.id!==found.sourceId || found.maxMinutes!==Number(ojMinutes()))
            return showQuote(null,'Waktu sewa atau referensi berubah. Cari GPU lagi.');
          showQuote(found,found.notice || 'Pilih kembali kelas VRAM untuk melanjutkan.');
          return;
        }
        // A quote from an older policy must not restore larger automatic
        // limits or replace an explicit cap saved on the current source.
        const hour=hourlyInput(el('Hour').value);
        if(!validMinutes(found.maxMinutes) || found.maxBudget==null || found.choices?.[0]?.recommendation==='value' ||
           savedSource?.id!==found.sourceId || found.maxBudget!==budgetInput() ||
           found.maxMinutes!==Number(el('Minutes').value) || (found.maxHour??null)!==(hour?Number(hour):null)){
          showQuote(null,'Periksa batas sewa lalu cari GPU lagi. Referensi Anda masih tersimpan.');
          return;
        }
        if(!hasFreeTransfer(found)){
          showQuote(null,'Cari GPU lagi untuk mendapatkan tarif dengan transfer gratis. Referensi Anda masih tersimpan.');
          return;
        }
        el('Hour').value=hour;
        el('Budget').value=Number(found.maxBudget).toFixed(2);
        rememberLimits();
        const chosen=found.choices?.find(o=>String(o.id)===sessionStorage.getItem(choiceKey));
        showQuote(chosen?{...found,offer:chosen}:found,found.notice || 'Penawaran sebelumnya memakai foto dan video yang tertera di atas.');
      }
    }).finally(()=>{pendingHistory=null;});
    return pendingHistory;
  }
  function select(value,oj=false) {
    const switched=value && openJutsu!==oj;
    if(selected===value && !switched)return;
    stopScan();
    if(value)openJutsu=oj;
    selected=value;inputVersion++;
    if(switched && (quote||noMatch))clearQuote();
    else if(switched)message('Feedback','');
    if(selected && savedSource && !quote)fillDefaults();
    controls();displayLatest();
    if(selected){
      Promise.all([status(),refresh(),restoreDuration(),pushState().catch(()=>message('NotifyState','Status notifikasi perangkat belum tersedia.'))]).catch(error=>message('Feedback',error.message,true));
    }else if(busy){message('Feedback','');}
  }
  // A change received during an older read needs one more snapshot after that read ends.
  async function readLiveHistory() {
    historyReadQueued=true;
    if(readingLive)return;
    readingLive=true;
    try{
      while(historyVisible && !document.hidden && historyReadQueued){
        historyReadQueued=false;
        if(pendingHistory)await pendingHistory;
        await refresh();
      }
    }catch{ /* The normal poll or EventSource reconnect will request a fresh snapshot. */ }
    finally{readingLive=false;}
  }
  function watchHistory(visible) {
    historyVisible=visible;
    if(!visible || document.hidden){
      historyStream?.close();historyStream=null;historyReadQueued=false;return;
    }
    if('EventSource' in window && !historyStream){
      historyStream=new EventSource('/api/vast/history/events');
      historyStream.onmessage=readLiveHistory;
    }
  }
  function historyItems(){
    return jobs.map(j=>({provider:'vast',taskId:j.id,workflow:workflow(j),startedAt:new Date(j.started).toISOString(),
      finishedAt:j.releasedAt?new Date(j.releasedAt).toISOString():null,runtimeMs:j.billedMs,
      status:j.state==='done'?'success':j.state==='failed'?'failed':'processing',statusDetail:j.alert?.title || stageLabel(j),
      live:!j.releasedAt && !['done','failed'].includes(j.state)?{
        stage:j.alert?.title || stageLabel(j),progress:j.progress,reportedAt:j.reportedAt || j.progress?.at || j.started
      }:null,error:j.error,video:j.spec.videoName,resultUrl:j.output?.url,canCancel:canCancel(j),
      details:[['Tahap',stageLabel(j)],...(ojJob(j)?[['Pemeran',j.spec.role||'Otomatis']]:[]),['Foto',j.spec.photoName],['Video',j.spec.videoName],
        ['Keluaran',j.spec.width && j.spec.height && j.spec.duration?
          j.spec.width+' × '+j.spec.height+' · '+number(j.spec.duration)+' detik · 60 FPS':
          'Target '+j.spec.resolution+' · 60 FPS'],...jobRows(j)]}));
  }
  const report=error=>message('Feedback',error.message,true);
  let lastBillRead=0;
  document.addEventListener('visibilitychange',()=>{
    if(document.hidden && scan)stopScan('Pencarian otomatis berhenti saat tab tidak aktif.');
    watchHistory(historyVisible);
    if(!document.hidden && (historyVisible || selected || jobs.some(j=>!j.releasedAt)))refresh().catch(report);
  });
  setInterval(()=>{
    const latest=jobs[0],now=Date.now();
    // Motion History gets server events. The Create tab stops polling as soon
    // as the GPU is released, before the first bill may have arrived.
    const checkBill=selected && !historyVisible && el('Task').getClientRects().length &&
      latest?.releasedAt && latest.instance && now-latest.releasedAt<3600000 &&
      now-lastBillRead>=(latest.charges==null?60000:300000);
    if(!document.hidden && (jobs.some(j=>!j.releasedAt) || (historyVisible && historyStream?.readyState!==1) || checkBill)){
      if(checkBill)lastBillRead=now;
      refresh().catch(report);
    }
    if(quote && quote.state!=='expired' && quote.expires<=Date.now()){showQuote({...quote,state:'expired'});message('Feedback',openJutsu?'Penawaran kedaluwarsa. Tekan Perbarui penawaran lalu pilih kembali kelas VRAM.':'Penawaran kedaluwarsa. Tekan Cari pengganti. Referensi masih tersimpan.');}
  },5000);
  window.vantaVast={bindSources(reader){sources=reader;},get connected(){return connected;},status,select,mediaChanged,photoReady,videoReady,refresh,historyItems,watchHistory,cancel};
})();
