// Nora-inspired Gallery viewer for VANTA History. Render-only: paid creation paths stay untouched.
(()=>{
  const element=id=>document.getElementById(id);
  const safeText=s=>String(s??'').replace(/[&<>"']/g,ch=>({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[ch]));
  const safeAsset=s=>{
    const source=typeof s==='string'?s.trim():'';
    if(!source)return null;
    try{const u=new URL(source,location.origin);return ['https:','http:'].includes(u.protocol)&&
      (u.origin===location.origin||u.protocol==='https:')?u.href:null;}catch{return null;}
  };
  const dateString=s=>{
    const n=Date.parse(s||'');
    return Number.isFinite(n)?new Date(n).toLocaleString('id-ID',{day:'numeric',month:'short',year:'numeric',hour:'2-digit',minute:'2-digit'}):'Waktu belum tersedia';
  };
  const statusName=s=>({
    success:'Berhasil',failed:'Gagal',running:'Memproses',processing:'Memproses',
    generating:'Memproses',queued:'Antrean',waiting:'Antrean',check_error:'Status belum tersedia',
    unavailable:'Status belum tersedia',finalizing:'Menyiapkan hasil',waiting_output:'Menunggu hasil'
  })[s]||'Memproses';
  const PAGE_SIZE=12;
  const pages={image:1,motion:1};
  const state={image:[],motion:[],modalProvider:null,modalId:null,mediaSignature:null,focus:null};
  const pageCount=p=>Math.max(1,Math.ceil(state[p].length/PAGE_SIZE));
  const visibleItems=p=>state[p].slice((pages[p]-1)*PAGE_SIZE,pages[p]*PAGE_SIZE);
  function pageNumbers(current,total){
    // Five compact slots keep mobile pagination on a single row.
    if(total<=5)return Array.from({length:total},(_,i)=>i+1);
    if(current<=3)return [1,2,3,'…',total];
    if(current>=total-2)return [1,'…',total-2,total-1,total];
    return [1,'…',current,'…',total];
  }
  function paginationHTML(p,count){
    const total=pageCount(p),page=pages[p];
    if(total<=1)return '';
    const first=(page-1)*PAGE_SIZE+1,last=Math.min(page*PAGE_SIZE,count);
    const go=(target,label,kind)=>'<button class="nora-page-btn '+kind+
      '" type="button" data-gallery-page="'+p+'" data-gallery-target="'+target+
      '" aria-label="'+label+'" '+(target===page?'disabled':'')+'>'+
      '<span class="nora-page-word">'+label+'</span>'+
      '<span class="nora-page-chevron" aria-hidden="true">'+(kind==='previous'?'‹':'›')+'</span></button>';
    const numbers=pageNumbers(page,total).map(n=>n==='…'
      ?'<span class="nora-page-ellipsis" aria-hidden="true">…</span>'
      :'<button class="nora-page-btn number'+(n===page?' active':'')+
        '" type="button" data-gallery-page="'+p+'" data-gallery-target="'+n+
        '" aria-label="Halaman '+n+'" '+(n===page?'aria-current="page" disabled':'')+'>'+n+'</button>').join('');
    return '<nav class="nora-gallery-pagination" aria-label="Navigasi halaman '+(p==='image'?'gambar':'video')+'">'+
      '<p class="nora-pagination-summary">Menampilkan '+first+'–'+last+' dari '+count+' hasil</p>'+
      '<div class="nora-pagination-controls">'+
      go(Math.max(1,page-1),'Sebelumnya','previous')+numbers+
      go(Math.min(total,page+1),'Berikutnya','next')+
      '</div><p class="nora-pagination-position">Halaman '+page+' dari '+total+'</p></nav>';
  }
  const rootOf=p=>element(p==='image'?'kieHistoryGrid':'motionGalleryGrid');
  const idOf=(p,t)=>String(p==='image'?t.id:t.taskId);
  const labelOf=(p,t)=>p==='image'?(t.modelName||'Model gambar'):(t.workflow||'Motion Control');
  const dateOf=(p,t)=>p==='image'?t.createdAt:t.startedAt;
  const completed=t=>t.status==='success'||t.status==='failed';
  const mediaOf=(p,t)=>{
    if(p==='image')return safeAsset(t.resultUrls?.[0]);
    return safeAsset(window.vantaMotionGallery?.videoUrl?.(t));
  };
  const posterOf=(p,t)=>{
    if(p==='image')return safeAsset(t.resultUrls?.[0]||t.references?.[0]);
    return safeAsset(window.vantaMotionGallery?.referenceUrl?.(t));
  };
  // Only cached Kie references require a device header. Keep result URLs and
  // motion posters on the browser's normal image path.
  const referencePath=/^\/api\/kie\/tasks\/[a-zA-Z0-9_-]{8,130}\/reference\/[01]$/;
  const imageSource=url=>{
    const {origin,pathname}=new URL(url);
    if(origin===location.origin&&referencePath.test(pathname))return 'data-kie-reference="'+safeText(pathname)+'"';
    return 'src="'+safeText(url)+'"';
  };
  const previews=new Map();
  async function readReference(path){
    const response=await fetch(path,{mode:'same-origin',credentials:'same-origin',redirect:'error',
      headers:{'X-Vanta-Device':getDeviceId(),Accept:'image/*, application/json'}});
    if(!response.ok)throw Error('Reference unavailable');
    const type=response.headers.get('content-type')||'';
    if(type.startsWith('application/json')){
      const url=safeAsset((await response.json()).url);
      if(!url?.startsWith('https://'))throw Error('Invalid reference URL');
      return url;
    }
    if(!type.startsWith('image/'))throw Error('Invalid reference type');
    return URL.createObjectURL(await response.blob());
  }
  async function showReference(img){
    const path=img.dataset.kieReference;
    if(!img.isConnected||!referencePath.test(path))return;
    // One download for the thumbnail and the open viewer, even while pending.
    if(!previews.has(path))previews.set(path,readReference(path));
    const pending=previews.get(path);
    try{
      const url=await pending;
      if(img.isConnected&&previews.get(path)===pending)img.src=url;
    }catch{
      if(previews.get(path)===pending)previews.delete(path);
      img.hidden=true;
    }
  }
  const lazyReferences=typeof IntersectionObserver==='function'?new IntersectionObserver(entries=>{
    for(const entry of entries)if(entry.isIntersecting){
      lazyReferences.unobserve(entry.target);
      void showReference(entry.target);
    }
  }):null;
  function refreshReferences(root){
    lazyReferences?.disconnect();
    const images=[...root.querySelectorAll('img[data-kie-reference]')];
    const visible=new Set(images.map(img=>img.dataset.kieReference));
    for(const [path,pending] of previews)if(!visible.has(path)){
      previews.delete(path);
      pending.then(url=>{if(url.startsWith('blob:'))URL.revokeObjectURL(url);},()=>{});
    }
    for(const img of images)if(lazyReferences)lazyReferences.observe(img);else void showReference(img);
  }
  const detailLine=(k,v)=>'<div><dt>'+safeText(k)+'</dt><dd>'+safeText(v??'—')+'</dd></div>';
  function timeText(t){
    if(typeof window.vantaMotionGallery?.elapsed==='function'){
      const ms=window.vantaMotionGallery.elapsed(t);
      return ms==null?'':window.vantaMotionGallery.formatDuration(ms);
    }
    return '';
  }
  function liveMarkup(live,detail=false){
    if(!live)return '';
    const {stage,progress,reportedAt}=live;
    const parts=[];
    if(progress?.segment)parts.push('Segmen '+progress.segment+'/'+progress.segments);
    if(progress?.unit==='bytes')parts.push(Math.floor(100*progress.value/progress.max)+'% terkirim');
    else if(progress?.max)parts.push((live.frames?'Frame ':'Langkah ')+progress.value+'/'+progress.max);
    const meter=progress?.max?'<progress aria-label="Progres tahap ini" value="'+safeText(progress.value)+'" max="'+safeText(progress.max)+'"></progress>':'';
    const stamp=reportedAt?new Date(reportedAt).toLocaleTimeString('id-ID',{hour:'2-digit',minute:'2-digit',second:'2-digit'}):'';
    return '<span class="vast-history-progress"><b>'+safeText(stage)+'</b>'+
      (parts.length?'<span>'+safeText(parts.join(' · '))+'</span>':'')+meter+
      (detail && stamp?'<small>Laporan terakhir '+safeText(stamp)+'</small>':'')+'</span>';
  }
  function updateLiveTiles(root,visible){
    const hosts=root.querySelectorAll('[data-vast-progress]');
    if(!hosts.length)return;
    const visibleJobs=new Map(visible.map(t=>[String(t.taskId),t.live]));
    for(const host of hosts){
      const markup=liveMarkup(visibleJobs.get(host.dataset.vastProgress));
      if(host.dataset.rendered!==markup){host.innerHTML=markup;host.dataset.rendered=markup;}
    }
  }
  function tileHTML(p,t){
    const id=idOf(p,t),isDone=t.status==='success',media=isDone?mediaOf(p,t):null;
    const poster=posterOf(p,t);
    // Cards NEVER load MP4 streams. Motion previews fetch media only after the
    // user opens the viewer; at most PAGE_SIZE photo posters can load at once.
    const image=p==='image'
      ? (poster?'<img loading="lazy" decoding="async" fetchpriority="low" alt="" '+imageSource(poster)+'>':'<span class="nora-gallery-placeholder">◇</span>')
      : (poster?'<img loading="lazy" decoding="async" fetchpriority="low" alt="" src="'+safeText(poster)+'">':
          '<span class="nora-gallery-placeholder nora-gallery-video-placeholder">▹</span>');
    const type=t.provider==='vast'?'Vast.ai':p==='image'?(t.mode==='edit'?'Edit Image':'Create Image'):(t.mode==='plus'?'Plus':'Standard');
    const title=t.historyTitle && t.video?t.video:labelOf(p,t);
    const subtitle=t.historyTitle?type+' · '+t.historyTitle:type;
    return '<article class="nora-gallery-tile">'+
      '<button class="nora-gallery-open" type="button" data-gallery-open="'+safeText(id)+'" data-gallery-provider="'+p+'" aria-label="Buka '+safeText(t.historyTitle?title+' · '+subtitle+' · '+statusName(t.status)+' · '+dateString(t.startedAt):labelOf(p,t))+'">'+
      '<div class="nora-gallery-thumb">'+image+
      '<span class="nora-gallery-chip '+safeText(t.status)+'">'+safeText(statusName(t.status))+'</span>'+
      (p==='motion'?'<span class="nora-gallery-play" aria-hidden="true">▶</span>':'')+'</div>'+
      '<div class="nora-gallery-caption"><strong title="'+safeText(labelOf(p,t))+'">'+safeText(title)+'</strong>'+
      (t.historyTitle?'<span>'+safeText(subtitle)+'</span>':'')+
      '<span>'+(t.historyTitle?'':safeText(type)+' · ')+safeText(dateString(dateOf(p,t)))+'</span>'+
      (t.live?'<span data-vast-progress="'+safeText(id)+'"></span>':'')+'</div></button></article>';
  }
  const signatures={image:'',motion:''};
  function refreshDurations(){
    const root=rootOf('motion');if(!root)return;
    const labels=root.querySelectorAll('[data-motion-duration]');
    if(!labels.length)return;
    const visible=new Map(visibleItems('motion').map(t=>[idOf('motion',t),t]));
    for(const target of labels){
      const item=visible.get(target.dataset.motionDuration);
      if(item)target.textContent=timeText(item);
    }
  }
  function render(p,items){
    if(!Array.isArray(items))return;
    const sorted=[...items].sort((a,b)=>(Date.parse(dateOf(p,b))||0)-(Date.parse(dateOf(p,a))||0));
    state[p]=sorted;
    pages[p]=Math.min(pages[p],pageCount(p));
    const root=rootOf(p);if(!root)return;
    const visible=visibleItems(p);
    // Exclude hidden pages from the DOM, including their image/video requests.
    // Polling can refresh statuses without reloading already visible thumbnails.
    const signature=JSON.stringify([pages[p],sorted.length,...visible.map(t=>
      [idOf(p,t),t.status,labelOf(p,t),t.provider==='vast'?[Boolean(t.live),t.video,t.startedAt]:t.statusDetail||'',t.providerProgress?.lastUpdatedAt||'',t.resultUrls?.[0]||t.resultUrl||'',Boolean(t.hasFrameDiagnostics),
       t.references?.[0]||'',t.error||'',t.finishedAt||''])]);
    if(signatures[p]!==signature){
      signatures[p]=signature;
      root.innerHTML=sorted.length?visible.map(t=>tileHTML(p,t)).join('')+
        paginationHTML(p,sorted.length):
        '<div class="nora-gallery-empty"><span aria-hidden="true">▧</span><strong>Belum ada hasil</strong>'+
        '<p>Hasil generasi akan muncul di galeri ini.</p></div>';
      root.querySelectorAll('img').forEach(img=>{img.addEventListener('error',()=>{img.hidden=true;});});
      if(p==='image')refreshReferences(root);
    }
    if(p==='motion')updateLiveTiles(root,visible);
    if(state.modalProvider===p&&state.modalId){
      if(!visible.some(t=>idOf(p,t)===state.modalId) && !(state.openedVast && current()))close();
      else drawModal();
    }
  }
  function current(){
    const listed=state[state.modalProvider]?.find(t=>idOf(state.modalProvider,t)===state.modalId);
    return listed || (state.openedVast && window.vantaVast?.historyItems().find(t=>String(t.taskId)===state.modalId));
  }
  function getIndex(){return state.modalProvider?
    visibleItems(state.modalProvider).findIndex(t=>idOf(state.modalProvider,t)===state.modalId):-1;}
  function actions(p,t){
    const all=[];
    if(t.provider==='vast'){
      const video=mediaOf(p,t);
      if(video)all.push('<a class="nora-action primary" href="'+safeText(video)+'?download=1" download>Unduh MP4</a>');
      const refreshLabel=t.canCheckBill?'Cek tagihan':'Perbarui status';
      if(t.copyDiagnosis)all.push('<button type="button" class="nora-action" data-nora-action="copy-diagnosis">Salin laporan error</button>');
      all.push('<button type="button" class="nora-action" data-nora-action="refresh">'+refreshLabel+'</button>');
      if(t.canCancel)all.push('<button type="button" class="nora-action danger" data-nora-action="cancel">Hentikan sewa</button>');
      return all.join('');
    }
    if(t.status==='success'&&mediaOf(p,t))all.push('<a class="nora-action primary" href="'+safeText(mediaOf(p,t))+'" target="_blank" rel="noopener noreferrer" download>Unduh</a>');
    if(p==='motion'&&t.status==='success'&&t.hasFrameDiagnostics){
      const url=safeAsset(window.vantaMotionGallery?.framesUrl?.(t));
      if(url)all.push('<a class="nora-action" href="'+safeText(url)+'" download>3 frame PNG</a>');
    }
    if(p==='image'&&t.prompt){
      all.push('<button type="button" class="nora-action" data-nora-action="edit">Edit</button>');
    }
    if(p==='motion'&&t.status==='success'&&mediaOf(p,t))
      all.push('<button type="button" class="nora-action" data-nora-action="references">Lihat referensi</button>');
    if(!completed(t))
      all.push('<button type="button" class="nora-action" data-nora-action="refresh">Refresh status</button>');
    if(p==='motion'&&t.status==='unavailable')
      all.push('<button type="button" class="nora-action" data-nora-action="recover">Pulihkan akun task</button>');
    if(t.status==='failed'){
      if(p==='motion')all.push('<button type="button" class="nora-action" data-nora-action="diagnose">Periksa penyebab</button>');
      all.push('<button type="button" class="nora-action" data-nora-action="retry">Buat lagi</button>');
    }
    if(completed(t))all.push('<button type="button" class="nora-action danger" data-nora-action="delete">Hapus</button>');
    return all.join('');
  }
  const historyIcons={
    diagnosis:'M12 3L2 21h20L12 3z M12 9v5m0 3v1',
    ports:'M3 3h6v6H3z M15 15h6v6h-6z M9 6h9v9',
    lease:'M3 7h17v13H3z M3 7V5l14-3v5 M20 12h-5v4h5',
    phases:'M21 12a9 9 0 1 1-18 0 9 9 0 1 1 18 0 M12 7v5l3 2',
    files:'M3 5h7l2 3h9v12H3z',
    usage:'M2 12h5l3-8 4 16 3-8h5',
    machine:'M5 5h14v14H5z M9 9h6v6H9z M9 2v3m6-3v3m-6 14v3m6-3v3M2 9h3m-3 6h3m14-6h3m-3 6h3',
    startup:'M8 3h12v18H5V3z M9 8h7m-7 4h7m-7 4h4',
    video:'M3 5h13v14H3z M16 10l5-3v10l-5-3'
  };
  const historyIcon=name=>'<svg aria-hidden="true" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round"><path d="'+historyIcons[name]+'"/></svg>';
  const historyRows=rows=>'<dl>'+rows.map(([key,value])=>detailLine(key,value)).join('')+'</dl>';
  const historyNote=note=>note?'<p class="vh-note">'+safeText(note)+'</p>':'';
  function historyMeta(h){
    const video='<p class="vh-video">'+historyIcon('video')+'<span>'+(h.hasOutput?'MP4':'Target')+'</span>'+
      h.video.map(value=>'<span>'+safeText(value)+'</span>').join('')+'</p>';
    return (h.warning?'<p class="vh-warning">'+safeText(h.warning)+'</p>':'')+video+
      '<div class="vh-summary">'+historyRows([h.time,h.cost])+historyNote(h.note)+'</div>'+
      (h.forecast.length?'<div class="vh-forecast">'+historyRows(h.forecast)+'</div>':'')+
      h.groups.map(([key,label,rows,note])=>
        '<details data-vh="'+key+'"><summary>'+historyIcon(key)+safeText(label)+'</summary>'+
        historyNote(note)+historyRows(rows)+'</details>').join('');
  }
  // Billing and worker updates can arrive while the user is reading a long section.
  // Keep disclosure state and keyboard focus local to this job.
  function drawHistory(t,h,chip){
    const viewer=element('noraGalleryViewer'),meta=element('noraViewerMeta'),status=element('noraViewerStatus');
    const same=state.historyId===t.taskId;
    viewer.classList.add('vast-view');
    status.setAttribute('role','status');
    const heading='<div class="vh-status">'+chip+'<span>'+safeText(h.gpu)+'</span><time datetime="'+
      safeText(t.startedAt)+'">'+safeText(dateString(t.startedAt))+'</time></div>'+liveMarkup(t.live,true);
    if(heading!==state.historyHeading)status.innerHTML=heading;
    state.historyHeading=heading;
    const markup=historyMeta(h);
    if(same && markup===state.historyMarkup)return;
    const open=same?Array.from(meta.querySelectorAll('details[open]'),d=>d.dataset.vh):[];
    const focus=same && meta.contains(document.activeElement)?document.activeElement.closest('details')?.dataset.vh:null;
    meta.innerHTML=markup;
    for(const section of meta.querySelectorAll('details')){
      section.open=(!same && section.dataset.vh==='diagnosis') || open.includes(section.dataset.vh);
      if(focus===section.dataset.vh)section.querySelector('summary').focus({preventScroll:true});
    }
    if(!same){
      meta.parentElement.scrollTop=0;
      viewer.querySelector('.nora-viewer-layout').scrollTop=0;
    }
    state.historyId=t.taskId;
    state.historyMarkup=markup;
  }
  function clearHistory(){
    if(state.historyId==null)return;
    state.historyId=state.historyMarkup=state.historyHeading=state.historyActions=null;
    element('noraGalleryViewer').classList.remove('vast-view');
    element('noraViewerStatus').removeAttribute('role');
  }
  function detailMeta(p,t){
    if(t.provider==='vast'){
      const rows=[['Workflow',labelOf(p,t)],['Dibuat',dateString(t.startedAt)],...t.details];
      return '<dl>'+rows.map(([key,value])=>detailLine(key,value)).join('')+'</dl>';
    }
    const details=[
      detailLine(p==='image'?'Model':'Workflow',labelOf(p,t)),
      detailLine('Akun',t.accountName||t.account||'—'),
      detailLine('Dibuat',dateString(dateOf(p,t))),
      detailLine(p==='image'?'Jenis':'Mode',p==='image'?(t.mode==='edit'?'Edit Image':'Create Image'):(t.mode==='plus'?'Plus':'Standard'))
    ];
    if(p==='image'&&t.creditsConsumed!=null)details.push(detailLine('Terpakai',String(t.creditsConsumed)+' kredit'));
    if(p==='image'&&t.status==='failed'&&t.failCode!=null)details.push(detailLine('Kode error',t.failCode));
    if(p==='motion'){
      const renderTime=t.status==='waiting_output'&&Number.isFinite(t.providerRuntimeSeconds)&&t.providerRuntimeSeconds>=0;
      details.push(detailLine(renderTime?'Durasi render':'Durasi',timeText(t)||'—'));
      details.push(detailLine('Video',t.video||'—'));
    }
    if(p==='motion'&&/^RIFE ·/.test(String(t.workflow))){
      const source=t.inputDiagnostics;
      if(source?.width&&source?.height)details.push(detailLine('Resolusi',source.width+' × '+source.height));
      if(!completed(t)&&t.providerProgress?.lastUpdatedAt)
        details.push(detailLine('Progres terakhir',dateString(t.providerProgress.lastUpdatedAt)));
    }
    return '<dl>'+details.join('')+'</dl>';
  }
  function setImageExpanded(enabled){
    const viewer=element('noraGalleryViewer');if(!viewer)return;
    const active=!!enabled&&state.modalProvider==='image'&&current()?.status==='success';
    if(active)viewer.classList.add('image-fullscreen');
    else viewer.classList.remove('image-fullscreen');
    const button=element('noraViewerMedia')?.querySelector('[data-nora-fullscreen]');
    if(button){
      button.setAttribute('aria-label',active?'Kembali ke galeri':'Lihat gambar layar penuh');
      button.setAttribute('aria-pressed',String(active));
      button.title=active?'Kembali ke galeri':'Layar penuh';
    }
  }
  function showModal(p,id){
    const item=state[p].find(t=>idOf(p,t)===String(id));if(!item)return;
    state.modalProvider=p;state.modalId=String(id);state.openedVast=item.provider==='vast';
    state.focus=document.activeElement;
    element('noraGalleryViewer').classList.remove('hidden');
    document.body.classList.add('modal-open');
    drawModal();
    element('noraViewerClose').focus({preventScroll:true});
  }
  function drawModal(){
    const p=state.modalProvider,t=current();if(!p||!t)return;
    const idx=getIndex(),count=visibleItems(p).length,media=mediaOf(p,t),poster=posterOf(p,t);
    const history=t.provider==='vast' && t.historyView?.();
    element('noraViewerContext').textContent=t.historyTitle?'VAST.AI · MOTION CONTROL':p==='image'?'KIE.AI · IMAGE GALLERY':t.provider==='vast'?'VAST.AI · MOTION GALLERY':'RUNNINGHUB · MOTION GALLERY';
    element('noraViewerTitle').textContent=t.historyTitle || labelOf(p,t);
    element('noraViewerCounter').textContent=idx>=0?(idx+1)+' / '+count:'';
    element('noraViewerPrev').disabled=idx<0||count<=1;
    element('noraViewerNext').disabled=idx<0||count<=1;
    const host=element('noraViewerMedia');
    const file=media||poster;
    const mediaSignature=JSON.stringify([p,idOf(p,t),file,Boolean(media),t.status==='success',t.status==='failed']);
    if(state.mediaSignature!==mediaSignature){
      setImageExpanded(false);
      state.mediaSignature=mediaSignature;
      if(file&&p==='image'){
        const picture='<img class="nora-viewer-image" alt="'+(media?'Hasil gambar':'Gambar referensi')+'" '+imageSource(file)+'>';
        host.innerHTML=t.status==='success'&&media
          ?'<div class="nora-viewer-photo">'+picture+
            '<button type="button" class="nora-image-fullscreen-trigger" data-nora-fullscreen aria-label="Lihat gambar layar penuh" aria-pressed="false" title="Layar penuh">'+
            '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">'+
            '<path d="M8 3H3v5M16 3h5v5M21 16v5h-5M3 16v5h5"/></svg></button></div>'
          :picture;
        const ref=host.querySelector('img[data-kie-reference]');
        if(ref)void showReference(ref);
      }
      else if(file&&p==='motion'&&media)host.innerHTML='<video class="nora-viewer-video" src="'+safeText(file)+'" controls playsinline preload="metadata"></video>';
      else if(file)host.innerHTML='<img class="nora-viewer-image" alt="Gambar referensi" src="'+safeText(file)+'">';
      else host.innerHTML='<div class="nora-viewer-media-empty"><span>◇</span><p>'+safeText(t.status==='failed'?'Generasi gagal':'Hasil belum tersedia')+'</p></div>';
    }
    const chip='<span class="nora-gallery-chip static '+safeText(t.status)+'">'+safeText(statusName(t.status))+'</span>';
    if(history)drawHistory(t,history,chip);
    else{
      clearHistory();
      element('noraViewerStatus').innerHTML=chip+liveMarkup(t.live,true);
      element('noraViewerMeta').innerHTML=detailMeta(p,t);
    }
    const actionMarkup=actions(p,t);
    if((history?state.historyActions:element('noraViewerActions').innerHTML)!==actionMarkup)
      element('noraViewerActions').innerHTML=actionMarkup;
    if(history)state.historyActions=actionMarkup;
    const hasPrompt=p==='image'&&!!t.prompt;
    element('noraViewerPromptBlock').hidden=!hasPrompt;
    element('noraViewerPrompt').textContent=hasPrompt?t.prompt:'';
    const error=t.error||t.diagnosis||(t.provider==='vast'?'':t.statusDetail)||'';
    element('noraViewerError').hidden=!error;
    element('noraViewerError').textContent=error;
  }
  function move(n){
    const index=getIndex(),list=state.modalProvider?visibleItems(state.modalProvider):[];if(index<0||!list.length)return;
    const next=(index+n+list.length)%list.length;
    state.modalId=idOf(state.modalProvider,list[next]);state.openedVast=list[next].provider==='vast';
    drawModal();
  }
  function close(){
    const modal=element('noraGalleryViewer');if(!modal||modal.classList.contains('hidden'))return;
    setImageExpanded(false);
    modal.classList.add('hidden');
    clearHistory();
    const video=element('noraViewerMedia')?.querySelector('video');if(video){video.pause();video.removeAttribute('src');video.load();}
    state.openedVast=false;state.modalProvider=null;state.modalId=null;state.mediaSignature=null;
    document.body.classList.remove('modal-open');
    if(state.focus?.isConnected)state.focus.focus({preventScroll:true});
  }
  async function action(kind,button){
    const provider=state.modalProvider,item=current();if(!item||!provider)return;
    if(kind==='copy-diagnosis' && item.copyDiagnosis){
      const report=item.copyDiagnosis();
      try{
        if(navigator.clipboard?.writeText)await navigator.clipboard.writeText(report);
        else{
          const box=document.createElement('textarea');
          box.value=report;
          button.parentElement.append(box);
          try{box.select();if(!document.execCommand('copy'))throw Error();}
          finally{box.remove();}
        }
        button.textContent='Tersalin';
        setTimeout(()=>{if(button.isConnected)button.textContent='Salin laporan error';},1400);
      }catch{window.prompt('Salin laporan error',report);}
      return;
    }
    const adapter=provider==='image'?window.vantaImageGallery:window.vantaMotionGallery;
    if(kind==='edit'){close();adapter?.reuse?.(item);return;}
    if(kind==='references'){close();adapter?.showReferences?.(item);return;}
    if(kind==='retry'){close();adapter?.retry?.(item);return;}
    if(kind==='refresh' || (kind==='cancel' && item.provider==='vast')){
      button.disabled=true;
      try{
        if(kind==='cancel')await window.vantaVast.cancel(item.taskId);
        else await adapter?.refresh?.(item);
      }catch(error){alert(error.message);}
      finally{button.disabled=false;}
      return;
    }
    if(kind==='recover'){
      button.disabled=true;
      try{await adapter?.recover?.(item);drawModal();}
      catch(e){alert(e.message||'Akun task belum dapat ditemukan.');}
      finally{button.disabled=false;}
      return;
    }
    if(kind==='diagnose'){button.disabled=true;try{await adapter?.diagnose?.(item);drawModal();}finally{button.disabled=false;}return;}
    if(kind==='delete'){
      if(!completed(item))return;
      if(!confirm('Hapus hasil ini dari History? Tindakan ini tidak dapat dibatalkan.'))return;
      button.disabled=true;
      try{await adapter?.remove?.(item);close();}catch(e){alert(e.message||'Tidak dapat menghapus History.');button.disabled=false;}
    }
  }
  const motion=element('motionGalleryGrid'),image=element('kieHistoryGrid');
  for(const root of [motion,image]){
    root?.addEventListener('click',e=>{
      const pageButton=e.target.closest('[data-gallery-page]');
      if(pageButton){
        const provider=pageButton.dataset.galleryPage;
        if(!['image','motion'].includes(provider))return;
        const target=Number(pageButton.dataset.galleryTarget);
        if(!Number.isInteger(target)||target<1||target>pageCount(provider)||target===pages[provider])return;
        pages[provider]=target;
        render(provider,state[provider]);
        root.scrollIntoView?.({behavior:'instant',block:'start'});
        return;
      }
      const btn=e.target.closest('[data-gallery-open]');
      if(!btn)return;showModal(btn.dataset.galleryProvider,btn.dataset.galleryOpen);
    });
  }
  element('noraViewerClose')?.addEventListener('click',close);
  element('noraGalleryViewer')?.querySelector('[data-nora-close]')?.addEventListener('click',close);
  element('noraViewerPrev')?.addEventListener('click',()=>move(-1));
  element('noraViewerNext')?.addEventListener('click',()=>move(1));
  element('noraViewerMedia')?.addEventListener('click',e=>{
    const trigger=e.target.closest('[data-nora-fullscreen]');
    if(!trigger||state.modalProvider!=='image')return;
    setImageExpanded(!element('noraGalleryViewer').classList.contains('image-fullscreen'));
  });
  element('noraViewerCopy')?.addEventListener('click',async()=>{
    const t=current();if(!t?.prompt)return;
    try{
      if(navigator.clipboard?.writeText)await navigator.clipboard.writeText(t.prompt);
      else{const input=document.createElement('textarea');input.value=t.prompt;document.body.appendChild(input);
        input.select();document.execCommand('copy');input.remove();}
      const b=element('noraViewerCopy');b.textContent='Tersalin';setTimeout(()=>{if(b.isConnected)b.textContent='Salin prompt';},1400);
    }catch{alert('Gagal menyalin prompt.');}
  });
  element('noraViewerActions')?.addEventListener('click',e=>{
    const b=e.target.closest('[data-nora-action]');if(b)action(b.dataset.noraAction,b);
  });
  document.addEventListener('keydown',e=>{
    if(!state.modalProvider)return;
    if(e.key==='Escape'){
      e.preventDefault();
      if(element('noraGalleryViewer').classList.contains('image-fullscreen'))setImageExpanded(false);
      else close();
      return;
    }
    if(element('noraGalleryViewer').classList.contains('image-fullscreen'))return;
    if(state.historyId!=null){
      if(e.key==='Tab'){
        const targets=element('noraGalleryViewer').querySelectorAll('button:not(:disabled):not([hidden] *),summary,a[href],video[controls]');
        const first=targets[0],last=targets[targets.length-1];
        if(e.shiftKey && e.target===first){e.preventDefault();last.focus();}
        if(!e.shiftKey && e.target===last){e.preventDefault();first.focus();}
      }
      if(e.target.tagName==='VIDEO')return;
    }
    if(e.key==='ArrowRight'){e.preventDefault();move(1);}
    if(e.key==='ArrowLeft'){e.preventDefault();move(-1);}
  });
  let touchX=null,touchY=null;
  element('noraViewerStage')?.addEventListener('touchstart',e=>{
    if(e.touches.length!==1)return;
    touchX=e.touches[0].clientX;touchY=e.touches[0].clientY;
  },{passive:true});
  element('noraViewerStage')?.addEventListener('touchend',e=>{
    if(touchX===null||e.changedTouches.length!==1)return;
    const dx=e.changedTouches[0].clientX-touchX,dy=e.changedTouches[0].clientY-touchY;
    touchX=null;
    if(Math.abs(dx)>65&&Math.abs(dx)>Math.abs(dy)*1.5)move(dx<0?1:-1);
  },{passive:true});
  window.vantaGallery={renderImage:items=>render('image',items),renderMotion:items=>render('motion',items),
    reset:provider=>{if(!['image','motion'].includes(provider))return;
      pages[provider]=1;signatures[provider]='';},
    refreshDurations,close,open:showModal};
  window.vantaImageGallery?.redraw?.();
  window.vantaMotionGallery?.redraw?.();
})();
