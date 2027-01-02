(() => {
  'use strict';
  const el = name => document.getElementById('vast' + name);
  const usd = value => new Intl.NumberFormat('id-ID', {style:'currency',currency:'USD',minimumFractionDigits:3,maximumFractionDigits:4}).format(value);
  const number = value => new Intl.NumberFormat('id-ID', {maximumFractionDigits:1}).format(value);
  const when = time => new Date(time).toLocaleString('id-ID', {day:'numeric',month:'short',hour:'2-digit',minute:'2-digit'});
  // Keep the original labels on historical jobs and reject stale quotes.
  const relayJob=job=>job.spec?.revision?.startsWith('akatz-v1.5-relay2-');
  const nativeTitle=job=>job.spec.revision===nativeVersion
    ?'Alissonerdx · Character Swap v1.1 Native (uji coba)'
    :'Alissonerdx · Motion Transfer v1.0 · Native Guide Latents (uji coba)';
  const nativeVersion='akatz-alissonerdx-swap-v1.1-native.1+vast-rife60.1';
  const usesNative=job=>[nativeVersion,'akatz-alissonerdx-native.2+vast-rife60.1','akatz-alissonerdx-native.1+vast-rife60.1'].includes(job?.spec?.revision) &&
    job.spec.eProfile==='alissonerdx-native-v1' && job.spec.h3Segments===1;
  const singleVersion='akatz-v1.5-texture-e-single.5+vast-rife60.1';
  const tracedVersions=[singleVersion,'akatz-v1.5-texture-e-single.4+vast-rife60.1'];
  const usesSingle=job=>[...tracedVersions,'akatz-v1.5-texture-e-single.3+vast-rife60.1','akatz-v1.5-relay-e-single.2+vast-rife60.1','akatz-v1.5-texture-e-single.1+vast-rife60.1'].includes(job?.spec?.revision) &&
    job.spec.eProfile==='e-single-1' && job.spec.h3Segments===1;
  const usesFl2va=job=>job?.spec?.revision==='akatz-v1.5-pika-fl2va.1+vast-rife60.1' && job.spec.eProfile==='e-fl2va-1';
  const mdmzVersion='mdmz-h3-v1.2+vast-rife60.1';
  const mdmzPromptMode='qwen-photo-v1';
  const optimizedVersion='mdmz-h3-469-v1+vast-rife60.1';
  const uses469=job=>job?.spec?.revision===optimizedVersion && job.spec.eProfile==='mdmz-469-v1';
  const usesMdmz=job=>(uses469(job) || [mdmzVersion,'mdmz-h3-v1.1+vast-rife60.1'].includes(job?.spec?.revision) && job.spec.eProfile==='mdmz-v1') &&
    job.spec.h3Segments===1 && [720,1080].includes(job.spec.mdmzResolution);
  const hasTrace=job=>tracedVersions.includes(job.spec.revision) || usesMdmz(job);
  const mdmzTitle='MDMZ · H3 Character Swap v1';
  const mdmzName=job=>uses469(job)?'MDMZ · H3 Character Swap · Optimasi 469':mdmzTitle;
  let mdmz=false,optimized=false;
  const selectedMdmz=job=>usesMdmz(job) && optimized===uses469(job);
  const resolution=()=>Number(el('MdmzResolution').value);
  function restoreMdmz(settings){
    el('MdmzResolution').value=settings.mdmzResolution===720?'720':'1080';
  }
  const motionClip=job=>usesFl2va(job) && ['landmarks-v1','landmarks-workflow-v1'].includes(job.spec.motionGuide);
  const currentMotion=job=>(usesMdmz(job) && (job.started || uses469(job) || job.spec.revision===mdmzVersion))||Boolean(job.started && usesNative(job))||(usesSingle(job)&&(job.started||job.spec.revision===singleVersion))||usesFl2va(job)||job.spec?.revision==='akatz-v1.5-texture-e-original.1+vast-rife60.1';
  const legacyMotion=job=>job.spec?.revision==='akatz-v1.5-texture-e-direct.1+vast-rife60.1';
  let picked=false;
  const marketOptions={workflow:'akatz',classMarket:true,autoExtend:true};
  const marketJob=job=>job?.spec?.classMarket===true && (currentMotion(job)||Boolean(job.started&&legacyMotion(job)));
  const photoMotion=()=>{
    if(mdmz)return optimized?'mdmz469':'mdmz';
    const mode=el('Guide').value;
    return mode==='single'||mode==='fl2va'||mode==='motion'||mode==='shape'?mode:mode==='photo';
  };
  const usesMotionTrial=job=>job?.spec?.eProfile==='e-motion-trial-1';
  const usesPhotoMotion=job=>job?.spec?.eProfile==='e-photo-motion-1';
  const usesShape=job=>job?.spec?.eProfile==='e-shape-motion-1';
  function poseFrame(){
    const seconds=el('PoseTime').valueAsNumber;
    return seconds>=0?Math.floor(seconds*24):null;
  }
  const guideTerms=()=>mdmz?{mdmzResolution:resolution(),mdmzPromptMode}:photoMotion()==='fl2va'?{anchorFrame:poseFrame()}:{};
  const guideMatches=job=>mdmz || usesMdmz(job)?
    mdmz && selectedMdmz(job) && job.spec.revision===(optimized?optimizedVersion:mdmzVersion) && job.spec.mdmzResolution===resolution() &&
      Math.min(job.spec.width,job.spec.height)===resolution() && job.spec.mdmzPromptMode===mdmzPromptMode && job.spec.mdmzPrompt===undefined:
    usesSingle(job)?photoMotion()==='single':usesFl2va(job)?photoMotion()==='fl2va' && poseFrame()===job.spec.anchorFrame:
    usesMotionTrial(job)
    ?photoMotion()==='motion' && job.spec.visualProfile==='e-visual-1'
    :(usesShape(job)?'shape':usesPhotoMotion(job))===photoMotion() && job?.spec?.eProfile!=='e-no-caption-1';
  const photoHint=el('GuideHint').textContent;
  function renderGuideHint(){
    el('GuideLabel').hidden=mdmz;
    el('MdmzSettings').hidden=!mdmz;
    if(mdmz){
      el('PoseTiming').hidden=true;
      el('GuideHint').hidden=true;
      return;
    }
    if(!el('Guide').value){
      el('PoseTiming').hidden=true;
      el('GuideHint').hidden=false;
      el('GuideHint').textContent='Alissonerdx sudah dihapus. Pilih panduan gerak untuk memakai kembali referensi ini.';
      return;
    }
    el('GuideHint').hidden=!photoMotion();
    el('PoseTiming').hidden=photoMotion()!=='fl2va';
    el('GuideHint').textContent=photoMotion()==='single'
      ?'Saat Generate, workflow memakai latar foto di seluruh panduan gerak. Waktu persiapan termasuk waktu sewa, meski panduan gagal. H3 memproses seluruh video sekali, dengan foto sebagai patokan pose awal. Area yang tertutup di foto diperkirakan. Kebutuhan VRAM belum terukur. Di atas 15 detik, gerakan dan tampilan bisa berubah.'
      :photoMotion()==='fl2va'
      ?'Foto menjadi acuan orang dan latar. Saat Generate, workflow melacak gerakan, mimik dan kamera untuk membuat panduan tanpa gambar asli video. Waktu persiapan termasuk waktu sewa, meski panduan gagal. Gerak yang tertutup atau terlalu cepat bisa meleset.'
      :photoMotion()==='motion'
      ?'Vanta memakai foto yang sama di setiap segmen tanpa membuat deskripsi otomatis. Bentuk dan gerak subjek dari video menjadi panduan. Detail pakaian masih bisa terbawa. Unduhan tambahan 1,75 GB jika model belum tersedia.'
      :photoMotion()==='shape'
      ?'Vanta memakai bentuk tubuh untuk melacak gerakan lambat. Detail pakaian dari video bisa ikut terlihat. Model tambahan perlu diunduh jika belum tersedia (1,75 GB).'
      :photoHint;
  }
  const autoLease=job=>marketJob(job) && job.autoExtend===true;
  const matchesMarket=job=>autoLease(job) && job.maxBudget==null && job.maxHour==null;
  const initialMinutes=()=>el('Minutes').value || el('Minutes').defaultValue;
  const pose1080=job=>job.spec?.revision==='akatz-v1.5-relay2-motion1080.1+vast-rife60.1';
  const motionJob=job=>pose1080(job) || job.spec?.revision==='akatz-v1.5-relay2-photo-motion.1+vast-rife60.1';
  const photoJob=job=>job.spec?.revision==='akatz-v1.5-relay2-photo-grid.1+vast-rife60.1';
  const textureE=job=>job.spec?.revision?.startsWith('akatz-native-1080-turbo8-motion-calibration-v1+');
  const isAkatz=job=>!job.spec?.revision || job.spec.revision.startsWith('akatz-');
  const workflow=job=>usesMdmz(job)?mdmzName(job)+' · '+job.spec.mdmzResolution+'p · RIFE 60 FPS':
    usesNative(job)?nativeTitle(job)+' · '+(job.spec.nativeResolution??1080)+'p · 60 FPS':
    usesSingle(job)?'E Satu Segmen · Akatz V1.5 (uji coba) · 1080p · 60 FPS':
    usesFl2va(job)?'E FL2VA · Akatz V1.5 (uji coba) · 1080p · 60 FPS':
    usesMotionTrial(job)?'Akatz V1.5 · E Gerak (uji coba) · 1080p · 60 FPS':
    usesShape(job)?'Akatz V1.5 · Gerak dan bentuk · 1080p · 60 FPS':usesPhotoMotion(job)?'Akatz V1.5 · Prioritaskan foto · 1080p · 60 FPS':currentMotion(job)?'Akatz V1.5 · Motion Control · E asli · 1080p · 60 FPS':
    legacyMotion(job) || pose1080(job)?'Akatz V1.5 · Motion Control · 1080p · 60 FPS':
    motionJob(job)?'Akatz V1.5 · Motion Control · Resolusi foto · 60 FPS':
    photoJob(job)?'Akatz V1.5 · H3 Relay · Resolusi foto · 60 FPS':relayJob(job)?'Akatz V1.5 · H3 Relay 2.0 · 60 FPS':
    textureE(job)?'Akatz · Turbo8 tekstur E · 60 FPS':isAkatz(job)?'Akatz E v3 · 60 FPS':'Vast.ai · Riwayat';
  const phaseName=(job,name)=>usesMdmz(job) && name==='render'?'Merender MDMZ':
    usesNative(job) && name==='render'?'Merender Alissonerdx':phase[name] || name;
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
  function stageLabel(job){
    const s=job.startup;
    if(!s || !['boot','setup'].includes(job.state))return phaseName(job,job.state);
    const p=s.preparation;
    if(job.state==='setup' && p && p.done<p.total)
      return s.label+' · '+p.done+'/'+p.total+' berkas · '+modelTraffic(p.bytes);
    return s.label;
  }
  const stamp=t=>new Date(t).toLocaleTimeString('id-ID',{hour:'2-digit',minute:'2-digit',second:'2-digit'});
  const quoteKey = 'vanta.vast.selectedQuote';
  const gpuName=o=>o.gpuCount?o.gpuCount+'× '+o.name:o.name;
  const sourceKey='vanta.vast.savedSource';
  function validMinutes(value) {
    const minutes=Number(value);
    return /^\d+$/.test(String(value)) && Number.isSafeInteger(minutes) && minutes>0 &&
      Number.isFinite(new Date(Date.now()+minutes*60000).getTime());
  }
  const rate=value=>new Intl.NumberFormat('id-ID',{style:'currency',currency:'USD',minimumFractionDigits:2,maximumFractionDigits:4}).format(value);
  let noMatch=false,checkingGpu=false,renewingOffers=false;
  let savedSource=null;
  try{
    const stored=JSON.parse(sessionStorage.getItem(sourceKey));
    if(stored?.id && !Object.hasOwn(stored,'unprobed') && !stored.resolution && stored.expires>Date.now())savedSource=stored;
    else if(stored)sessionStorage.removeItem(sourceKey);
  }catch{ /* A damaged receipt can be replaced on the next upload. */ }
  if(validMinutes(savedSource?.initialMinutes))el('Minutes').value=savedSource.initialMinutes;
  if(['mdmz','mdmz469'].includes(savedSource?.photoMotion)){
    optimized=savedSource.photoMotion==='mdmz469';
    mdmz=true;
    el('MdmzResolution').value=savedSource.mdmzResolution===720?'720':'1080';
  }
  if(savedSource?.photoMotion==='fl2va' && Number.isFinite(savedSource.poseSeconds) && savedSource.poseSeconds>=0)
    el('PoseTime').value=String(savedSource.poseSeconds);
  if(savedSource?.photoMotion==='alissonerdx'){
    // Keep the original upload, never the retired offer or its 768p target.
    const {nativeResolution,width,height,native1080,...source}=savedSource;
    rememberSource(source);
    sessionStorage.removeItem(quoteKey);
    el('Guide').selectedIndex=-1;
  }else el('Guide').value=['motion','shape','fl2va','single'].includes(savedSource?.photoMotion)?savedSource.photoMotion:savedSource?.photoMotion===true?'photo':'original';
  renderGuideHint();
  let videoDuration=savedSource?.duration || 0;
  function rememberSource(record) {
    savedSource=record;
    if(record)sessionStorage.setItem(sourceKey,JSON.stringify(record));
    else sessionStorage.removeItem(sourceKey);
  }
  function rememberLease(){
    if(savedSource)rememberSource({...savedSource,initialMinutes:initialMinutes(),
      photoMotion:mdmz || el('Guide').value?photoMotion():'alissonerdx',
      mdmzResolution:mdmz?resolution():undefined,
      poseSeconds:photoMotion()==='fl2va'?el('PoseTime').valueAsNumber:undefined});
  }
  function useMeasuredDuration(duration){
    if(!Number.isFinite(duration) || duration<=0)return;
    videoDuration=duration;
    if(savedSource)rememberSource({...savedSource,duration,durationFromFrames:true});
  }
  let previewSize=null;
  function photoReady(file,width,height){
    if(sources().photo!==file || !width || !height)return;
    const short=Math.min(width,height),large=Math.max(width,height);
    const long=large<=2*short?2*Math.round(large*(1080/short)/2):1920;
    previewSize={native1080:true,photoWidth:width,photoHeight:height,
      width:width>height?long:1080,height:width>height?1080:long};
    controls();
  }
  function videoReady(file,duration){
    if(sources().video!==file || savedSource || !Number.isFinite(duration) || duration<=0)return;
    videoDuration=duration;
    controls();
  }
  // Older receipts may contain the preview's container duration, or none.
  async function restoreDuration(){
    if(!savedSource || (videoDuration && savedSource.durationFromFrames))return;
    const id=savedSource.id;
    try{
      const record=await api('sources/'+encodeURIComponent(id));
      if(savedSource?.id!==id || savedSource.durationFromFrames || !(record.duration>0))return;
      useMeasuredDuration(record.duration);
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
      location.assign('/login.html?next='+encodeURIComponent(inPool?'/?view=vast-accounts':historyVisible?'/?view=history':optimized?'/?workflow=vastMdmz469':mdmz?'/?workflow=vastMdmz':'/?workflow=vastAkatzE3'));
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
  function outputTarget(){
    if(quote && (quote.spec.photoGrid || usesMdmz(quote)))return quote.spec;
    const source=savedSource?.width?savedSource:previewSize;
    if(!mdmz)return source;
    const {photoWidth:w,photoHeight:h}=source??{};
    if(!w || !h || !resolution())return null;
    const short=resolution(),long=2*Math.round(short*Math.max(w,h)/Math.min(w,h)/2);
    return {photoWidth:w,photoHeight:h,width:w>h?long:short,height:w>h?short:long};
  }
  function controls() {
    const {photo,video}=sources();
    if(savedSource && savedSource.expires<=Date.now())rememberSource(null);
    const target=outputTarget();
    const label=el('PhotoTarget');
    label.hidden=!target;
    label.textContent=target?((target.photoWidth?'Foto '+target.photoWidth+' × '+target.photoHeight+' · ':'')+
      'Target MP4 '+target.width+' × '+target.height+' · RIFE 60 FPS · tanpa upscale atau refine.') : '';
    el('LeaseTime').textContent=validMinutes(initialMinutes())?initialMinutes()+' menit':'Periksa durasi';
    el('Duration').hidden=!(videoDuration && (savedSource || video));
    el('Duration').textContent=el('Duration').hidden?'':'Video '+number(videoDuration)+' detik';
    el('SavedSource').textContent=savedSource?'Referensi tersimpan: '+savedSource.photoName+' · '+savedSource.videoName+' (hingga '+when(savedSource.expires)+').':'';
    const reuse=el('ReuseSource');
    if(reuse)reuse.hidden=!!(savedSource || photo || video || quote || busy || !selected || !ready);
    el('Search').disabled=(!mdmz && !el('Guide').value) || !selected || !ready || busy || (!savedSource && (!photo || !video));
    const stale=quote && (quote.state!=='quoted' || quote.expires<=Date.now() || !eligible(quote) || !guideMatches(quote));
    el('Generate').setAttribute('aria-busy',String(checkingGpu));
    el('Generate').querySelector('span').textContent=checkingGpu?'Memeriksa GPU…':'Generate · sewa GPU';
    el('Search').setAttribute('aria-busy',String(busy && !checkingGpu));
    el('Search').textContent=renewingOffers?'Mencari ulang GPU…':busy?'Sedang diproses…':noMatch?'Cari GPU lagi':quote?'Perbarui penawaran':'Cari GPU';
    el('Choices').disabled=busy || !!stale;
    el('Generate').hidden=!quote || !picked || !!stale;
    el('Generate').disabled=!selected || !ready || busy || el('Generate').hidden;
    el('Minutes').disabled=busy;
    el('Guide').disabled=busy || mdmz;
    el('MdmzResolution').disabled=busy || !mdmz;
    el('PoseTime').disabled=busy;
  }
  function pairs(list,rows) {
    list.replaceChildren();
    for(const [key,value] of rows)list.append(elem('dt',key),elem('dd',value));
  }
  function offerRows(o) {
    const unit=o.classMarket?' GiB':' GB';
    const specs=[number(o.vram)+unit+' VRAM per GPU'];
    if(o.ram>0)specs.push(number(o.ram)+unit+' RAM');
    else if(!o.classMarket)specs.push('RAM tidak tercantum');
    if(o.cores>0 || !o.classMarket)specs.push(number(o.cores)+' vCPU');
    return [['Tarif GPU + disk',usd(o.hour)+'/jam'],['Spesifikasi',specs.join(' · ')],
      ...(o.classMarket && o.computeCap>0 && o.cuda>0?[['Dukungan GPU','Compute Capability '+(o.computeCap/100).toFixed(1)+' · CUDA '+o.cuda]]:[]),
      ...(o.cpuArch?[['Arsitektur CPU',o.cpuArch.toUpperCase()]]:[]),['Disk',o.disk+' GB'+(o.diskBW>0?' · baca '+number(o.diskBW)+' MB/detik':'')],['Lokasi',o.region || 'Tidak tersedia'],
      ...(o.down>0?[['Kecepatan unduh mesin',number(o.down)+' Mbps menurut Vast.ai']]:[]),
      ...(o.classMarket && o.up>0?[['Kecepatan unggah mesin',number(o.up)+' Mbps menurut Vast.ai']]:[]),
      ...(o.classMarket && o.reliability>0?[['Keandalan',number(o.reliability*100)+'%'+(o.verified?' · terverifikasi':'')]]:[]),
      ['Transfer masuk / keluar',usd(o.ingress)+' / '+usd(o.egress)+' per GB'],...(o.dlperf?[['Skor DLPerf',number(o.dlperf)]]:[])];
  }
  function hasFreeTransfer(job) {
    const o=job?.offer;
    return job?.pricing==='hourly-free-transfer' && o?.ingress===0 && o.egress===0 && o.transferEstimate===0;
  }
  const totalCost=o=>o.estimate?.safety?.totalCost??o.estimatedCost;
  function vramAllowed(o) {
    // 16 GB is a separate class. Keep the existing 24 GB floor for all other cards.
    if(!Number.isFinite(o.vram) || !Number.isInteger(o.vramClass))return false;
    const mib=o.vram*1024;
    return o.vramClass===16 ? mib>=15800 && mib<=16384 :
      o.vramClass>=24 && o.vramClass<96 && mib>=23500 && mib<96000;
  }
  function eligible(job) {
    const o=job.offer;
    // A restored quote must pass today's terms, just like a fresh response.
    return (!usesSingle(job) || job.spec.sceneGuide==='photo-scene-workflow-v1') &&
      (!usesFl2va(job) || job.spec.motionGuide==='landmarks-workflow-v1') && matchesMarket(job) && hasFreeTransfer(job) && o.classMarket===true && vramAllowed(o) &&
      Number.isSafeInteger(o.id) && o.id>0 && Number.isSafeInteger(Number(o.machineId)) && o.machineId>0 &&
      o.gpuCount===1 && o.verified===true && o.cpuArch==='amd64' && o.gpuArch==='nvidia' &&
      Number.isFinite(o.computeCap) && o.computeCap>=800 && Number.isFinite(o.cuda) && o.cuda>=13 &&
      typeof o.name==='string' && !!o.name.trim() && o.releaseSeconds===5 &&
      !/\b(?:96[\s_-]*Gi?B|RTX[\s_-]*PRO[\s_-]*6000)\b/i.test(o.name) &&
      Number.isFinite(o.down) && o.down>=500 && Number.isFinite(o.up) && o.up>=500 &&
      Number.isSafeInteger(o.disk) && o.disk>=140 && o.disk===(job.spec.requirements?.diskGB ?? 140) &&
      Number.isFinite(o.reliability) && o.reliability>=.95 && o.reliability<=1 &&
      Number.isFinite(o.hour) && o.hour>0 && validMinutes(job.maxMinutes);
  }
  const seconds=o=>o.estimatedSeconds ?? o.minutes*60;
  function durationLabel(s) {
    const m=Math.floor(s/60), rest=s%60;
    return [m?m+' menit':'',rest?rest+' detik':''].filter(Boolean).join(' ');
  }
  function clearSelectionText(){
    for(const key of ['Selection','GpuName','Specs','Hardware','LeaseNote','QuoteAge'])el(key).replaceChildren();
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
  function showMarketQuote(job,choiceOnly){
    const list=el('List'), expired=job.state==='expired' || job.expires<=Date.now();
    if(!choiceOnly){
      const choices=(job.choices||[]).filter(o=>eligible({...job,offer:o}))
        .sort((a,b)=>a.vramClass-b.vramClass || a.hour-b.hour);
      if(!choices.length){
        if(job.choices?.length)return showQuote(null,'Spesifikasi penawaran sudah berubah. Cari GPU lagi dengan referensi tersimpan.');
        return showNoMatch(job);
      }
      // A restored first offer might be ineligible. Require an explicit radio selection.
      const filtered=choices.length!==job.choices.length;
      job={...job,offer:choices[0],choices,...(expired?{state:'expired'}:{})};
      list.replaceChildren();
      for(const [index,o] of choices.entries()){
        if(o.vramClass===choices[index-1]?.vramClass)continue;
        const row=elem('label'),radio=elem('input'),info=elem('span');
        radio.type='radio';radio.name='vastOffer';radio.value=String(o.id);
        radio.dataset.vram=String(o.vramClass);
        radio.onchange=()=>{
          if(!radio.checked || busy || quote?.id!==job.id || el('Choices').disabled)return;
          if(job.expires<=Date.now())return showQuote({...job,state:'expired'});
          showQuote({...job,offer:o},null,true);
        };
        info.append(elem('strong',o.vramClass+' GB VRAM'),elem('b',rate(o.hour)+'/jam'),
          elem('small',o.name+' · Mesin #'+o.machineId+(o.ram>0?' · RAM '+number(o.ram)+' GiB':'')+(o.region?' · '+o.region:'')),
          elem('small','Unduh '+number(o.down)+' · unggah '+number(o.up)+' Mbps'));
        if(o.comparison?.avoidedMachine)
          info.append(elem('small','Mesin #'+o.comparison.avoidedMachine+' mengalami dua kegagalan pemasangan dalam 24 jam. Vanta menampilkan alternatif di kelas ini.'));
        if(o.comparison?.toolRiskAt)
          info.append(elem('small','Pemasangan alat sistem di mesin ini gagal dua kali dalam 24 jam. Pilih mesin lain atau cari lagi.'));
        if(o.vramClass===16)
          info.append(elem('small','Render '+(usesMdmz(job)?job.spec.mdmzResolution:1080)+'p bisa gagal jika VRAM 16 GB tidak cukup.'));
        // Keep every quote. A multi-segment ImageBatch can hold its input
        // and output float32 tensors at once, in addition to model memory.
        if(job.spec.originalE && job.spec.h3Segments>1){
          const batchGiB=job.spec.width*job.spec.height*job.spec.frames*3*4*2/2**30;
          if(!(o.ram>=batchGiB))info.append(elem('small',
            (o.ram>0?'RAM berisiko kurang. ':'RAM mesin tidak tercantum. ')+
            'Penggabungan frame saja bisa memakai sekitar '+number(batchGiB)+' GiB RAM.'));
        }
        row.append(radio,info);
        list.append(row);
      }
      const coverage=job.offer.comparison?.scan;
      const partial=!!(coverage?.incomplete || coverage?.failed || coverage?.throttled);
      const checked=!filtered && coverage?.received>0 && coverage.compatible!=null?
        number(coverage.compatible)+' dari '+number(coverage.received)+' penawaran yang dikirim Vast.ai memenuhi syarat. ':'';
      message('Coverage',(partial?'Hasil sebagian. ':'')+checked+
        'Tarif termasuk disk '+job.offer.disk+' GB. Transfer gratis dua arah.',partial);
      message('Expires',expired?'Penawaran kedaluwarsa. Tekan Perbarui penawaran.':
        'Berlaku hingga '+when(job.expires)+'.',expired);
      el('Choices').hidden=false;
      clearSelectionText();
      // A saved search may be revisited, but it never constitutes a GPU choice.
      sessionStorage.setItem(quoteKey,job.id);
    }
    quote=job;
    picked=choiceOnly && !expired;
    el('Expires').hidden=picked;
    el('Selected').hidden=!picked;
    if(picked){
      const o=job.offer;
      el('Selection').textContent='Pilihan Anda · '+o.vramClass+' GB VRAM';
      el('GpuName').textContent=gpuName(o);
      pairs(el('Specs'),[['Tarif GPU + disk',rate(o.hour)+'/jam'],['Unduh',number(o.down)+' Mbps'],['Unggah',number(o.up)+' Mbps'],
        ['Waktu sewa awal',job.maxMinutes+' menit']]);
      el('LeaseNote').textContent=(usesMdmz(job)?
        (uses469(job)?'MDMZ Optimasi 469 ':'MDMZ ')+job.spec.mdmzResolution+'p · 60 FPS. Kebutuhan VRAM belum terukur. Jika memori kurang, proses dapat gagal dan waktu sewa tetap ditagih. ':
        usesSingle(job)?
        'E Satu Segmen masih dalam uji coba. Jika VRAM kurang, proses bisa gagal dan waktu sewa tetap ditagih. Vanta tidak akan membagi video atau mencoba ulang otomatis. ':'')+
        (o.comparison?.toolRiskAt?
        'Mesin ini sudah dua kali gagal memasang alat sistem. Biaya sewa tetap berjalan selama persiapan. ':'')+
        'Dengan menekan Generate, Anda menyetujui sewa dan perpanjangan otomatis setiap 10 menit selama tugas berjalan (sekitar '+
        usd(Math.ceil(o.hour/6*10000)/10000)+' per 10 menit penuh). Vanta langsung meminta pelepasan GPU setelah MP4 diterima dan terverifikasi. Waktu persiapan juga termasuk dalam sewa.';
      pairs(el('Hardware'),[['Workflow',workflow(job)],
        ...(job.spec.nativeWidth?[['Kanvas H3',job.spec.nativeWidth+' × '+job.spec.nativeHeight+' · 24 FPS']]:[]),
        ['Subjek',motionClip(job)?'Tampilan dari foto · panduan gerak tanpa gambar asli video':usesMotionTrial(job)?'Tampilan dari foto · bentuk dan gerak dari video':'Foto · gerak, mimik dan kamera langsung dari video'],
        ...(usesMdmz(job)?[['Proses H3','1 segmen · 20 langkah · '+job.spec.frames+' frame gerakan'],
          ['Latar dan cahaya','Foto referensi'],['Prompt H3',job.spec.mdmzPromptMode===mdmzPromptMode?'Otomatis dari foto · Qwen 3.5 9B':job.spec.mdmzPrompt?'Teks khusus':'Bawaan MDMZ']]:
        usesSingle(job)?[['Proses H3','1 segmen · 8 langkah · '+job.spec.frames+' frame gerakan'],
          ['Patokan pose','Foto pada frame pertama'],
          ...(['photo-scene-v2','photo-scene-workflow-v1'].includes(job.spec.sceneGuide)?[['Latar panduan','Foto referensi di seluruh durasi']]:[]),
          ...(Number.isSafeInteger(job.outfitFrames)?[['Pakaian di video gerak',job.outfitFrames
            ? 'Detail disaring pada '+job.outfitFrames+' dari '+job.spec.frames+' frame · hasil bisa berbeda dari foto'
            : 'Tidak terdeteksi. Detail pakaian dari video bisa ikut terbawa.']]:[]),
          ['Durasi H3',job.spec.h3ModelFrames+' frame'+(job.spec.h3Padding?' · '+job.spec.h3Padding+' frame pengisi dibuang sebelum RIFE':'')]]:
          usesFl2va(job)?[['Model','MiniMax H3 FL2VA · Pika Flex · Akatz V1.5'],
          ['Proses H3',job.spec.h3Segments+' segmen · 6 langkah per segmen'],
          ['Pose foto','Frame '+(job.spec.anchorFrame+1)+' pada 24 FPS · '+(job.spec.anchorFrame/24).toLocaleString('id-ID',{maximumFractionDigits:3})+' detik']]:
          [['Panduan foto',job.spec.originalE?'Satu foto utuh yang sama di setiap segmen':job.spec.guideFrames?.length?'Awal dan '+job.spec.guideFrames.map(f=>number(f/24)+' dtk').join(', '):
          'Awal · foto tetap menjadi referensi di setiap segmen']]),
        ['Output',job.spec.width+' × '+job.spec.height+' · '+number(job.spec.duration)+' detik · 60 FPS'],
        ['Foto',job.spec.photoName],['Video',job.spec.videoName],...offerRows(o).slice(1),
        ...(o.storageHour>0?[['Disk termasuk dalam tarif',rate(o.storageHour)+'/jam']]:[]),
        ...(o.comparison?.eligible?[['Lolos di kelas ini',o.comparison.eligible+' penawaran']]:[])]);
      el('QuoteAge').textContent='Penawaran #'+o.id+' · berlaku hingga '+when(job.expires)+'.';
    }
    controls();
  }
  function showQuote(job,notice,choiceOnly=false) {
    if(choiceOnly)generateStatus();
    if(job && (!matchesMarket(job) || !guideMatches(job) || !job.id || !Number.isSafeInteger(job.quoteVersion) ||
        job.quoteVersion<1 || job.maxMinutes!==Number(initialMinutes()) ||
        !Number.isFinite(job.expires) || job.sourceId!==savedSource?.id)){
      job=null;
      notice='Pengaturan workflow atau sewa berubah. Cari GPU lagi dengan referensi tersimpan.';
    }
    if(job && !hasFreeTransfer(job)){
      job=null;
      notice='Cari GPU lagi untuk mendapatkan tarif dengan transfer gratis. Referensi Anda masih tersimpan.';
    }
    if(job && (job.state==='expired' || job.expires<=Date.now()))
      notice='Penawaran kedaluwarsa. Tekan Perbarui penawaran lalu pilih kembali kelas VRAM.';
    if(notice)message('Feedback',notice);
    if(job)return showMarketQuote(job,choiceOnly);
    picked=false;
    el('Choices').hidden=true;
    el('List').replaceChildren();
    quote=null;
    el('Selected').hidden=true;
    clearSelectionText();
    sessionStorage.removeItem(quoteKey);
    controls();
  }
  function mediaChanged(kind) {
    if(kind==='image')previewSize=null;
    if(kind==='video' || !sources().video){
      videoDuration=0;
    }
    rememberSource(null);
    clearQuote();
  }
  function showMarketNoMatch(result,area){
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
    if(received>0 && !near){
      const reasons={transfer:'tanpa konfirmasi transfer gratis',hardware:'tidak memenuhi spesifikasi mesin',
        network:'tidak memenuhi syarat jaringan',disk:'belum terkonfirmasi punya ruang disk '+(result.photoTarget?.requirements?.diskGB ?? 140)+' GB',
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
    showMarketNoMatch(result,area);
  }
  function clearQuote() {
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
  el('Guide').addEventListener('change',()=>{
    renderGuideHint();
    rememberLease();
    clearQuote();
    controls();
  });
  el('PoseTime').addEventListener('input',()=>{
    rememberLease();
    clearQuote();
  });
  el('MdmzResolution').addEventListener('change',()=>{
    if(!mdmz)return;
    rememberLease();
    clearQuote();
  });
  el('Minutes').addEventListener('input',()=>{
    rememberLease();
    clearQuote();
  });
  el('Search').onclick=async()=>{
    const {photo,video}=sources();
    if((!mdmz && !el('Guide').value) || !selected || busy || !ready || (!savedSource && (!photo || !video)))return;
    if(mdmz){
      if(![720,1080].includes(resolution()))return message('Feedback','Pilih resolusi 720p atau 1080p.',true);
    }
    if(photoMotion()==='fl2va' && (!Number.isSafeInteger(poseFrame()) ||
        (savedSource?.durationFromFrames && poseFrame()>=Math.round(videoDuration*24)))){
      el('PoseTime').focus();
      return message('Feedback','Isi waktu pose dalam durasi video. Gunakan 0 untuk frame pertama.',true);
    }
    const limit=100;
    if(photo?.size>20*1024**2 || video?.size>limit*1024**2)return message('Feedback','Foto maksimum 20 MB dan video maksimum '+limit+' MB.',true);
    if(!validMinutes(initialMinutes())){
      el('Lease').open=true;
      el('Minutes').focus();
      return message('Feedback','Gunakan menit bulat di atas nol, atau kosongkan untuk 60 menit.',true);
    }
    const previous=quote;
    clearQuote();const version=inputVersion;busy=true;renewingOffers=!!previous;controls();
    try{
      if(!savedSource){
        message('Feedback','Mengunggah dan menyiapkan referensi…');
        const form=new FormData();form.set('photo',photo);form.set('video',video);
        const receipt=await api('sources','POST',form);
        const current=sources();
        if(current.photo!==photo || current.video!==video || version!==inputVersion)return;
        rememberSource(receipt);
        useMeasuredDuration(receipt.duration);
        rememberLease();
        controls();
      }
      if(version!==inputVersion || !selected)return;
      const terms={...marketOptions,photoMotion:photoMotion(),...guideTerms(),includeAlternatives:true,sourceId:savedSource.id,maxMinutes:Number(initialMinutes())};
      message('Feedback',renewingOffers?'Memeriksa kembali penawaran di Vast.ai…':'Mencari GPU dengan referensi tersimpan…');
      const job=await api('quotes','POST',terms);
      if(version!==inputVersion || !selected)return;
      const target=job.photoTarget || job.spec;
      // The upload receipt keeps the original dimensions for other workflows.
      if(!mdmz && savedSource && target?.width && target?.height)
        rememberSource({...savedSource,width:target.width,height:target.height,native1080:target.native1080,
          photoWidth:target.photoWidth,photoHeight:target.photoHeight});
      if(job.state==='no_match'){
        showNoMatch(job);
        return;
      }
      if(job.state!=='quoted' || !job.offer || !job.choices?.length)
        throw Error('Data penawaran belum lengkap. Coba cari GPU lagi.');
      showQuote(job);
      // Only acknowledge a fresh response that survived the local safety checks.
      if(quote?.state==='quoted' && quote.id===job.id)showSearchResult(quote,previous);
    }catch(error){
      if(version===inputVersion){
        if(error.status===410)rememberSource(null);
        message('Feedback',error.status===429?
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
    if(!selected || !ready || !quote || busy || !picked)return;
    if(!eligible(quote) || !guideMatches(quote) || quote.sourceId!==savedSource?.id)return clearQuote();
    if(quote.maxMinutes!==Number(initialMinutes())){
      clearQuote();
      return message('Feedback','Waktu sewa berubah. Cari GPU lagi sebelum melanjutkan.',true);
    }
    if(quote.state!=='quoted' || quote.expires<=Date.now()){
      return showQuote({...quote,state:'expired'});
    }
    const id=quote.id,version=inputVersion;
    busy=checkingGpu=true;controls();message('Feedback','');
    generateStatus('Memeriksa referensi, penyimpanan, '+gpuName(quote.offer)+' dan tarif '+rate(quote.offer.hour)+'/jam…');
    try{
      const job=await api('jobs/'+encodeURIComponent(id)+'/generate','POST',{...marketOptions,
        photoMotion:photoMotion(),...guideTerms(),quoteVersion:quote.quoteVersion,refreshOnly:false,offerId:quote.offer.id});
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
        (marketJob(j)?' · '+rate(j.offer.hour)+'/jam':' · Perkiraan pada tarif penuh '+usd(j.estimatedRental));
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
        card.setAttribute('role','region');card.setAttribute('aria-label',usesMdmz(j)?'Sewa GPU MDMZ':'Sewa GPU Akatz');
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
      costs.textContent=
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
      notifyButton.hidden=true;message('NotifyState','Pengingat progres dan perpanjangan tampil saat Vanta terbuka.');return;
    }
    const registration=await navigator.serviceWorker.getRegistration('/');
    const existing=await registration?.pushManager.getSubscription();
    if(existing) await api('notifications/device','POST',existing.toJSON());
    notifyButton.textContent=existing?'Nonaktifkan notifikasi perangkat':'Aktifkan notifikasi perangkat';
    message('NotifyState',existing?'Notifikasi progres dan perpanjangan sewa aktif di perangkat ini.':
      'Aktifkan notifikasi untuk menerima progres saat tersisa 10 dan 5 menit serta setiap kali sewa diperpanjang.');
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
    const p=job.progress;
    if(job.state!=='render' || !(p?.stepMs>0) || !(p.max>p.value) || !p.segment ||
        job.alert?.kind==='offline' || job.alert?.kind==='progress' || !job.deadline)return '';
    const end=p.at+(p.max-p.value)*p.stepMs;
    const left=(end-Date.now())/60000;
    if(!(left>0))return 'Menunggu laporan langkah berikutnya.';
    if(autoLease(job))return 'Sekitar '+number(left)+' menit lagi untuk langkah di segmen '+p.segment+' ('+number(p.stepMs/1000)+' detik per langkah).';
    const margin=(job.deadline-end)/60000;
    const after=p.segment<p.segments?'segmen berikutnya, RIFE dan pengiriman':'RIFE dan pengiriman';
    return 'Sekitar '+number(left)+' menit lagi untuk langkah di segmen '+p.segment+' ('+number(p.stepMs/1000)+' detik per langkah). '+
      (margin>0?'Sisa sewa setelah itu sekitar '+number(margin)+' menit untuk '+after+'.':
       'Perkiraan sudah melewati batas sewa sebelum '+after+'.');
  }
  // A release ends the lease. Only a provider report replaces the time-based estimate.
  function rentalCost(job) {
    const {releasedAt,instance,charges,chargesAt,chargeStatus,estimatedRental}=job;
    if(releasedAt && !instance)
      return {cost:['Biaya sewa','Tanpa sewa'],bill:'Tidak ada mesin yang disewa.',note:''};
    const issue=chargeStatus==='denied'?'Vast.ai menolak akses ke tagihan.':
      chargeStatus==='unavailable'?'Tagihan tidak dapat dimuat. Coba lagi.':'';
    if(Number.isFinite(charges)){
      const amount=usd(charges);
      const update=chargesAt?' · Diperbarui '+when(chargesAt):'';
      const stale=issue || (chargeStatus==='pending'?'Belum ada pembaruan dari Vast.ai.':'');
      return {cost:[releasedAt?'Biaya sewa':'Biaya sejauh ini',amount],
        bill:amount+update+(stale?' · '+stale:''),
        note:stale?'Menampilkan tagihan terakhir dari Vast.ai.':''};
    }
    const bill=releasedAt?issue || 'Menunggu tagihan dari Vast.ai.':'Tersedia setelah GPU dilepas.';
    const estimated=Number.isFinite(estimatedRental) && job.state!=='unconfirmed';
    const cost=estimated?[releasedAt?'Estimasi biaya sewa':'Estimasi biaya saat ini',usd(estimatedRental)]:
      ['Biaya sewa','Belum tersedia'];
    const transfer=estimated && !hasFreeTransfer(job)?'Estimasi belum termasuk biaya transfer.':'';
    return {cost,bill,estimated,note:[releasedAt?bill:'',transfer].filter(Boolean).join(' ')};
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
  function usageRows(job,forecast) {
    const {resources:r,forecast:f}=job,rows=[];
    if(!marketJob(job) && f && !job.releasedAt){
      const basis={plan:'waktu tiap tahap',steps:'laju langkah H3',windows:'durasi segmen H3 yang selesai',rife:'laju RIFE',transfer:'laju unggahan'};
      const estimates=forecast || rows;
      estimates.push(['Perkiraan MP4 diterima',when(f.finishAt)+' · '+usd(f.total)+' total berdasarkan '+(basis[f.basis]||'progres terbaru')]);
      if(f.exceedsLease)estimates.push(['Perkiraan lewat batas',Math.ceil((f.finishAt-job.deadline)/60000)+' menit. Sewa tetap berakhir sesuai batas kecuali Anda memperpanjangnya.']);
    }
    for(const [key,label] of Object.entries({pose:'Pose',h3:'H3',decode:'Dekode',rife:'RIFE'})){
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
  function jobRows(job) {
    const timing=segmentTime(job);
    const last=job.lastRenderProgress;
    const {cost,bill,estimated}=rentalCost(job);
    return [...(job.releasedAt?[['Tagihan Vast.ai',bill]]:[]),
      ['GPU',gpuName(job.offer)],...offerRows(job.offer),['Instance',job.instance?'#'+job.instance:job.releasedAt?'Tidak ada':'Menunggu konfirmasi'],
      ...(job.offer.vramClass?[['Kelas VRAM',job.offer.vramClass+' GB']]:[]),
      ...(seconds(job.offer)>0 && Number.isFinite(totalCost(job.offer))?
        [['Estimasi awal',durationLabel(seconds(job.offer))+' · '+usd(totalCost(job.offer))+(hasFreeTransfer(job)?' · transfer gratis':' termasuk transfer')]]:[]),
      ...(marketJob(job)?[['Waktu sewa awal',job.maxMinutes+' menit']]:job.maxBudget!=null?[['Anggaran disetujui',usd(job.maxBudget)],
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
      ...Object.entries(job.phaseMs || {}).map(([stage,ms])=>[phaseName(job,stage)+' · aktual',
        ms<1000?'< 1 detik':durationLabel(Math.round(ms/1000))]),
      ...(estimated?[[cost[0],cost[1]+(hasFreeTransfer(job)?'':' · belum termasuk biaya transfer')]]:[]),
      ...(job.startup?.log?.length?[['Riwayat persiapan',job.startup.log.map(e=>stamp(e.at)+' · '+e.label).join('\n')]]:[]),
      ...preparationRows(job.startup?.preparation),
      ...(!job.releasedAt?[['Tagihan Vast.ai',bill]]:[]),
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
  // A new tab has no source receipt. Restore only the pair the owner requests,
  // never a quote, GPU selection or permission to spend.
  function offerSourceRecovery(job) {
    if(!job.sourceId || !(job.mediaExpires>Date.now()) || !matchesMarket(job) ||
        job.spec.eProfile==='e-no-caption-1')return;
    const anchor=job.spec.anchorFrame;
    if(usesFl2va(job) && !(Number.isSafeInteger(anchor) && anchor>=0 && anchor<job.spec.frames))return;
    const panel=elem('div'),reuse=elem('button','Pakai kembali foto dan video');
    panel.id='vastReuseSource';
    reuse.type='button';reuse.className='ghost-btn';
    panel.append(elem('p',[job.spec.photoName,job.spec.videoName,when(job.started)].filter(Boolean).join(' · ')),reuse);
    el('SavedSource').after(panel);
    const empty=()=>selected && ready && !quote && !savedSource && !sources().photo && !sources().video &&
      el('ReuseSource')===panel;
    reuse.onclick=async()=>{
      if(busy || !empty())return;
      const version=inputVersion;
      busy=true;controls();message('Feedback','Memeriksa referensi sebelumnya…');
      try{
        const record=await api('sources/'+encodeURIComponent(job.sourceId));
        if(version!==inputVersion || !empty())return;
        if(record?.id!==job.sourceId || !(record.expires>Date.now()) || !(record.duration>0))
          throw Error('Referensi tidak tersedia. Pilih foto dan video kembali.');
        rememberSource(record);
        useMeasuredDuration(record.duration);
        if(usesMdmz(job))restoreMdmz(job.spec);
        else el('Guide').value=usesNative(job)?'':usesSingle(job)?'single':usesFl2va(job)?'fl2va':usesMotionTrial(job)?'motion':
          usesShape(job)?'shape':usesPhotoMotion(job)?'photo':'original';
        // Round up to a millisecond inside the original 24 fps frame.
        if(usesFl2va(job))el('PoseTime').value=String(Math.ceil(anchor*1000/24)/1000);
        renderGuideHint();rememberLease();clearQuote();
        message('Feedback',usesNative(job)?'Referensi siap. Pilih panduan gerak.':'Referensi siap. Tekan Cari GPU untuk melihat tarif terbaru.');
      }catch(error){
        if(version===inputVersion && empty()){
          if(error.status===410)panel.remove();
          message('Feedback',error.message,true);
        }
      }finally{
        busy=false;controls();
      }
    };
    controls();
  }
  function displayLatest() {
    const focus=new URLSearchParams(location.search).get('decision');
    const inWorkflow=mdmz?selectedMdmz:isAkatz;
    const job=(focus && jobs.find(j=>j.id===focus && inWorkflow(j))) || jobs.find(inWorkflow);
    const refused=job?.priorRentalRefusal && job.state==='failed' && job.releasedAt && !job.instance;
    if(!refused)el('ReuseSource')?.remove();
    el('Task').hidden=!selected || !job;
    if(!selected || !job){el('Job').querySelector('video')?.pause();return;}
    const key=[job.id,job.state,job.startup?.at,job.startup?.checkedAt,JSON.stringify(job.startup?.preparation),job.alert?.kind,job.releaseAttempts,job.lastContact,job.resources?.at,job.forecast?.basis,job.instance,job.releasedAt,job.charges,job.chargeStatus,job.chargesAt,job.chargeCheckedAt,job.output?.url,job.error,job.deadline,job.leaseNotice?.reason,job.progress?.at,Math.floor(job.billedMs/60000)].join('|');
    if(lastCard===key)return;
    el('ReuseSource')?.remove();
    el('TaskTitle').textContent=(refused?'PERCOBAAN SEBELUMNYA · ':'VAST.AI · ')+workflow(job);
    const host=el('Job'),open=host.dataset.job===job.id && host.querySelector('details')?.open;
    const oldPlayer=host.dataset.job===job.id?host.querySelector('video'):null;
    const billingTitle=job.releasedAt && job.instance && Number.isFinite(job.charges)
      ?'Biaya sewa · '+usd(job.charges):'Komputasi dan biaya';
    // A later billing report must not detach an already playing MP4.
    if(oldPlayer && job.output && job.releasedAt && host.dataset.released==='yes' &&
        oldPlayer.getAttribute('src')===job.output.url){
      host.querySelector('summary').textContent=billingTitle;
      pairs(host.querySelector('dl'),jobRows(job));lastCard=key;return;
    }
    host.replaceChildren(elem('h3',refused?'GPU tidak disewa':stageLabel(job)),elem('p',gpuName(job.offer)+' · '+
      (job.spec.duration?number(job.spec.duration)+' detik · ':'')+when(job.started)));
    if(job.state==='boot')host.append(elem('p',marketJob(job)?'Vast.ai sedang menyiapkan mesin. Sewa sudah berjalan.':
      'Render belum dimulai. Estimasi biaya memakai tarif penuh sejak pemesanan. Tagihan aktual mengikuti Vast.ai.'));
    if(!marketJob(job) && !job.releasedAt && !job.output && job.billedMs>job.offer.minutes*60000 && canCancel(job))
      host.append(elem('p','Proses melewati estimasi awal. Batas pelepasan GPU '+when(job.deadline)+'.'));
    if(job.progress)host.append(elem('p',progressText(job)));
    const timing=segmentTime(job);
    if(timing)host.append(elem('p',timing));
    if(autoLease(job) && canCancel(job) && job.deadline){
      host.append(elem('p',job.leaseNotice?.kind==='blocked'?'Sewa belum bisa diperpanjang. '+job.leaseNotice.reason:
        'Periode sewa hingga '+when(job.deadline)+' · perpanjangan otomatis setiap 10 menit jika diperlukan.'));
    }else if(!autoLease(job) && job.extensions)host.append(elem('p','Perpanjangan disetujui hingga '+when(job.deadline)+'.'));
    if(job.alert)host.append(elem('strong',job.alert.title));
    if(refused){
      host.append(elem('p','Vast.ai menolak permintaan ini sebelum sewa dimulai. Rinciannya ada di Motion History.'));
      offerSourceRecovery(job);
    }else if(job.error)host.append(elem('p',job.error));
    const details=elem('details');details.open=Boolean(open);details.append(elem('summary',billingTitle));
    if(refused && job.error)details.append(elem('p',job.error));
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
      if(!found || (mdmz || usesMdmz(found)) && !(mdmz && selectedMdmz(found))){showQuote(null);return;}
      if(!quote && !sources().photo && !sources().video){
        if(!matchesMarket(found))
          return showQuote(null,'Ketentuan sewa berubah. Cari GPU lagi.');
        if(!savedSource && found.sourceId && found.mediaExpires>Date.now())
          rememberSource({id:found.sourceId,...(found.spec.native1080 || usesMdmz(found)?{native1080:found.spec.native1080,width:found.spec.width,height:found.spec.height,photoWidth:found.spec.photoWidth,photoHeight:found.spec.photoHeight}:{}),expires:found.mediaExpires,photoName:found.spec.photoName,videoName:found.spec.videoName});
        if(savedSource?.id!==found.sourceId || found.maxMinutes!==Number(initialMinutes()))
          return showQuote(null,'Waktu sewa atau referensi berubah. Cari GPU lagi.');
        useMeasuredDuration(found.spec.duration);
        if(mdmz && usesMdmz(found)){
          restoreMdmz(found.spec);
          rememberLease();
        }
        showQuote(found,found.notice || 'Pilih kembali kelas VRAM untuk melanjutkan.');
      }
    }).finally(()=>{pendingHistory=null;});
    return pendingHistory;
  }
  function select(value,isMdmz=false,isOptimized=false) {
    const changed=value && (mdmz!==isMdmz || optimized!==isOptimized);
    if(selected===value && !changed)return;
    selected=value;inputVersion++;
    if(changed){
      mdmz=isMdmz;
      optimized=isMdmz && isOptimized;
      renderGuideHint();
      rememberLease();
      clearQuote();
    }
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
  // Reconstruct the incident only when the owner opens a failed job.
  // Unobserved ports are never labelled successful or blamed for a crash.
  function diagnosis(job){
    const d=job.diagnostics;
    if(!d || !hasTrace(job) || !job.error)return null;
    const rows=[],edges=[],other=[],notes=[];
    const nodeName=n=>[n,d.plan?.[n] || (n===d.node && d.kind)].filter(Boolean).join(' · ');
    const path=([a,slot,b,port])=>a+'['+slot+'] → '+b+'.'+port;
    const dims=x=>x?.replaceAll('x',' × ');
    const shape=x=>x==='+'?'ada':x==='empty'?'kosong':x==='missing'?'tidak tersedia':x?dims(x):'belum tercatat';
    const measured=x=>x && /^\d/.test(x);
    const target=d.edges.find(e=>e[2]===d.node && e[3]===d.port);
    const issues=[];
    if(d.node)rows.push([d.terminal && d.message && d.reason!=='killed'?'Lokasi laporan':'Node teramati',nodeName(d.node)]);
    if(target)rows.push(['Sambungan ditolak',path(target)]);
    else if(d.port)rows.push(['Input',d.port]);
    if(d.message)rows.push(['Bukti',d.message]);
    if(d.expectedType)rows.push(['Tipe yang diminta',d.expectedType]);
    if(d.actualType)rows.push(['Tipe yang diterima',d.actualType]);
    if(d.operation)rows.push(['Operasi panduan',d.operation]);
    if(d.frame)rows.push(['Frame panduan',d.frame+' / '+job.spec.frames]);
    if(d.size)rows.push(['Lebar × tinggi',d.size.join(' × ')+' px']);
    if(d.location)rows.push(['Lokasi kode',d.location[0]+' · baris '+d.location[1]]);
    if(d.exception)rows.push(['Jenis error',d.exception]);
    if(d.code!=null)rows.push(['Kode keluar',d.code]);
    if(d.last)rows.push(['Terakhir selesai',nodeName(d.last)]);
    if(d.step)rows.push(['Progres teramati','Node '+d.step[0]+' · '+d.step[1]+'/'+d.step[2]]);
    rows.push(['Tahap',d.phase],['Catatan diterima',stamp(d.at)],
      ['Node selesai',d.finished.length+' dari '+d.nodeCount],['Sambungan terbaca',d.observed+' dari '+d.edgeCount]);
    for(const e of d.edges){
      const [src,,to,,sent,received,expected]=e;
      const mismatch=expected && measured(sent) && sent!==expected;
      const changed=measured(sent) && measured(received) && sent!==received;
      const empty=[sent,received].some(x=>x==='empty'||x==='missing');
      const row=[path(e),'Keluar '+shape(sent)+' · masuk '+shape(received)+
        (expected && (mismatch||changed)?' · target '+dims(expected):'')];
      if(mismatch||changed||empty){
        issues.push([(mismatch?'Ukuran keluaran berbeda':changed?'Ukuran berubah':'Data tidak tersedia'),row[0]+' · '+row[1]]);
      }
      if(to===d.node || src===d.node)edges.push(row);
      else other.push(row);
    }
    rows.push(...issues);
    if(!d.terminal)notes.push('Laporan akhir tidak diterima. Hanya posisi terakhir yang tersimpan.');
    if(issues.length)notes.push('Selisih yang terukur perlu dicocokkan dengan error pertama.');
    if(edges.length)notes.push('Nomor output dimulai dari 0. Ukuran gambar ditulis sebagai jumlah frame × tinggi × lebar × kanal.');
    const report=['Vanta · '+(usesMdmz(job)?mdmzName(job):'E Satu Segmen')+' · '+job.spec.revision,'Tugas '+String(job.id).slice(0,8),
      'GPU '+gpuName(job.offer)+' · '+(job.releasedAt?'sewa ditutup':'pelepasan belum dikonfirmasi'),
      job.spec.frames+' frame sumber · target '+job.spec.width+' × '+job.spec.height,
      new Date(d.at).toISOString(), ...notes,...[...rows,...usageRows(job,[]),...edges,...other].map(r=>r.join(' — ')),
      'Urutan selesai · '+(d.finished.join(' → ') || 'belum tercatat')];
    if(d.plan)report.push('Daftar node',...Object.keys(d.plan).map(nodeName));
    return {rows,edges,note:notes.join(' '),report:report.join('\n')};
  }


  // Detail data for the gallery only. Keep the Create view and the flat history API intact.
  function historyView(job){
    const issue=diagnosis(job);
    const {output:o,spec:s,offer,releasedAt}=job;
    const fps=o?.fps || 60;
    const duration=o?.frames>0?o.frames/fps:s.duration;
    const width=o?.width || s.width,height=o?.height || s.height;
    const video=[duration>0?number(duration)+' detik':'',width && height?width+' × '+height:'',fps+' FPS'].filter(Boolean);
    const elapsed=ms=>!Number.isFinite(ms)?'Belum tersedia':ms<1000?'< 1 detik':durationLabel(Math.round(ms/1000));
    const released=releasedAt && job.instance;
    const rejected=releasedAt && !job.instance;
    const {cost,bill,note}=rentalCost(job);
    const [tariff,...hardware]=offerRows(offer);
    const lease=[['Tagihan Vast.ai',bill],tariff,
      ['Durasi sewa',rejected?'Tidak ada sewa':elapsed(job.billedMs)],
      ['Pelepasan GPU',released?when(releasedAt):rejected?'Tidak ada sewa':'Belum dikonfirmasi']];
    if(seconds(offer)>0 && Number.isFinite(totalCost(offer)))lease.push(['Estimasi awal',
      durationLabel(seconds(offer))+' · '+usd(totalCost(offer))+(hasFreeTransfer(job)?' · transfer gratis':' termasuk transfer')]);
    if(marketJob(job))lease.push(['Durasi awal',job.maxMinutes+' menit']);
    else if(job.maxBudget!=null)lease.push(['Anggaran',usd(job.maxBudget)],['Batas sewa',durationLabel(Math.floor(job.rentalWindowMs/1000))+
      (job.hostDeadline?' · ketersediaan mesin':job.budgetDeadline?' · anggaran':' · waktu')]);
    if(autoLease(job))lease.push(['Perpanjangan otomatis',job.extensions?job.extensions+' kali × 10 menit':releasedAt?'Tidak digunakan':'Belum digunakan']);
    if(!releasedAt && job.deadline)lease.push([autoLease(job)?'Akhir periode sewa':'Batas pelepasan GPU',when(job.deadline)],
      ['Sisa waktu',number(Math.max(0,job.deadline-Date.now())/60000)+' menit']);
    if(job.alert?.kind==='release' && job.releaseAttempts)lease.push(['Upaya pelepasan gagal',String(job.releaseAttempts)]);
    const phases=Object.entries(job.phaseMs || {}).map(([name,ms])=>[phaseName(job,name),elapsed(ms)]);
    const files=[['Foto sumber',s.photoName],['Video referensi',s.videoName]];
    if(o?.bytes>0)files.push(['Ukuran MP4',number(o.bytes/1e6)+' MB']);
    if(o?.frames>0)files.push(['Jumlah frame',o.frames]);
    if(typeof o?.audio==='boolean')files.push(['Audio',o.audio?'Ada':'Tanpa audio']);
    const forecast=[],usage=usageRows(job,forecast);
    const timing=segmentTime(job),last=job.lastRenderProgress;
    if(timing)forecast.push(['Perkiraan waktu segmen',timing]);
    if(last)forecast.push(['Progres terakhir','Segmen '+last.segment+'/'+last.segments+
      (last.max?' · langkah '+last.value+'/'+last.max:'')+
      (last.stepMs>0?' · '+number(last.stepMs/1000)+' detik per langkah':'')+' · '+stamp(last.at)]);
    const machine=[['GPU',gpuName(offer)],...hardware,...(offer.machineId?[['ID mesin','#'+offer.machineId]]:[]),['ID sewa',job.instance?'#'+job.instance:rejected?'Tidak ada':'Menunggu konfirmasi']];
    if(offer.vramClass)machine.push(['Kelas VRAM',offer.vramClass+' GB']);
    if(job.lastContact)machine.push(['Kontak terakhir',when(job.lastContact)]);
    const startup=preparationRows(job.startup?.preparation);
    for(const e of job.startup?.log || [])startup.push([stamp(e.at),e.label]);
    return {
      gpu:released?'GPU dilepas':rejected?'GPU tidak disewa':job.state==='releasing'?'Menunggu pelepasan GPU':
        job.instance?'GPU disewa':'Menunggu GPU',
      video,hasOutput:!!o,cost,note,warning:job.alert?.message,
      time:o && job.deliveredMs>0?['Waktu proses',elapsed(job.deliveredMs)]:
        ['Durasi sewa',rejected?'Tanpa sewa':elapsed(job.billedMs)],
      forecast,groups:[
        ...(issue?[
          ['diagnosis','Diagnosis error',issue.rows,issue.note],
          ['ports','Sambungan node',issue.edges]
        ]:[]),
        ['lease','Biaya dan sewa',lease],
        ['phases','Waktu per tahap',phases],
        ['files',o?'Berkas sumber dan hasil':'Berkas sumber',files],
        ['usage','Penggunaan CPU dan GPU',usage,job.resources?'Persentase GPU dan jumlah vCPU menunjukkan pemakaian pada saat pengukuran terakhir.':''],
        ['machine','Spesifikasi mesin',machine],
        ['startup','Catatan persiapan',startup]
      ].filter(([, ,rows])=>rows.length)
    };
  }
  function historyItems(){
    return jobs.map(j=>({provider:'vast',taskId:j.id,workflow:workflow(j),
      ...(j.diagnostics && j.error && hasTrace(j)?{copyDiagnosis:()=>diagnosis(j)?.report}:{}),
      historyView:()=>historyView(j),canCheckBill:Boolean(j.releasedAt && j.instance),
      historyTitle:usesMdmz(j)?workflow(j):usesNative(j)?nativeTitle(j):usesSingle(j)?'E Satu Segmen · Akatz V1.5 (uji coba)':usesFl2va(j)?'E FL2VA · Akatz V1.5 (uji coba)':usesMotionTrial(j)?'Akatz V1.5 · E Gerak (uji coba)':
        usesShape(j)?'Akatz V1.5 · Gerak dan bentuk':usesPhotoMotion(j)?'Akatz V1.5 · Prioritaskan foto':currentMotion(j)?'Akatz V1.5 · E asli':null,startedAt:new Date(j.started).toISOString(),
      finishedAt:j.releasedAt?new Date(j.releasedAt).toISOString():null,runtimeMs:j.billedMs,
      status:j.state==='done'?'success':j.state==='failed'?'failed':'processing',statusDetail:j.alert?.title || stageLabel(j),
      live:!j.releasedAt && !['done','failed'].includes(j.state)?{
        stage:j.alert?.title || stageLabel(j),progress:j.progress,frames:currentMotion(j) && j.state==='rife',reportedAt:j.reportedAt || j.progress?.at || j.started
      }:null,error:j.error,video:j.spec.videoName,resultUrl:j.output?.url,canCancel:canCancel(j),
      details:[['Tahap',stageLabel(j)],['Foto',j.spec.photoName],['Video',j.spec.videoName],
        ['Keluaran',j.spec.width && j.spec.height && j.spec.duration?
          j.spec.width+' × '+j.spec.height+' · '+number(j.spec.duration)+' detik · 60 FPS':
          'Belum tersedia'],...jobRows(j)]}));
  }
  const report=error=>message('Feedback',error.message,true);
  let lastBillRead=0;
  document.addEventListener('visibilitychange',()=>{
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
    if(quote && quote.state!=='expired' && quote.expires<=Date.now())
      showQuote({...quote,state:'expired'});
  },5000);
  window.vantaVast={bindSources(reader){sources=reader;},get connected(){return connected;},status,select,mediaChanged,photoReady,videoReady,refresh,historyItems,watchHistory,cancel};
})();
