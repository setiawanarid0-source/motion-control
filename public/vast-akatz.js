'use strict';
const el = id => document.getElementById(id);
const usd = value => new Intl.NumberFormat('id-ID',{style:'currency',currency:'USD',minimumFractionDigits:3,maximumFractionDigits:4}).format(value);
const number = value => new Intl.NumberFormat('id-ID',{maximumFractionDigits:1}).format(value);
const when = t => new Date(t).toLocaleString('id-ID',{day:'numeric',month:'short',hour:'2-digit',minute:'2-digit'});
const phase = {quoted:'Penawaran siap',expired:'Penawaran kedaluwarsa',renting:'Memesan GPU',reconcile:'Memeriksa status sewa',
  unconfirmed:'Memeriksa pemesanan yang belum terkonfirmasi',boot:'Menyalakan worker',setup:'Menyiapkan model dan referensi',render:'Merender Akatz E v3',rife:'Interpolasi RIFE',
  encode:'Menyimpan MP4 60 FPS',transfer:'Mengirim MP4 ke Vanta',returning:'Memeriksa salinan MP4',
  releasing:'Melepas GPU',done:'MP4 diterima · GPU dilepas',failed:'Gagal'};
let ready=false, busy=false, quote=null, dirty=false, inflight=false, active=false, version=0;
const jobNodes=new Map();
const elem=(tag,text)=>{const node=document.createElement(tag);if(text!=null)node.textContent=text;return node;};
function msg(id,message,error=false){const n=el(id);n.textContent=message;n.toggleAttribute('data-error',error);}
async function api(path, method='GET',body){
  const headers={'X-Vanta-Action':'vast'};
  const options={method,headers,credentials:'same-origin',cache:'no-store'};
  if(body instanceof FormData)options.body=body;
  else if(body){headers['Content-Type']='application/json';options.body=JSON.stringify(body);}
  const response=await fetch('/api/vast/'+path,options);
  const data=await response.json().catch(()=>({}));
  if(response.status===401 && data.error==='Silakan login ke VANTA terlebih dahulu.'){location.assign('/login.html?next=%2Fvast-akatz.html');throw Error('Masuk ke Vanta untuk melanjutkan.');}
  if(!response.ok)throw Error(data.error || 'Vanta tidak dapat menyelesaikan permintaan.');return data;
}
function controls(){
  el('search').disabled=!ready || busy;
  el('generate').disabled=!ready || busy || !quote || quote.state!=='quoted' || quote.expires<=Date.now();
  for(const id of ['photo','video','hour','minutes'])el(id).disabled=busy;
}
function pairs(list,rows){list.replaceChildren();for(const [k,v] of rows){list.append(elem('dt',k),elem('dd',v));}}
function offerRows(o){return [
  ['Tarif GPU + disk',usd(o.hour)+'/jam'],['Spesifikasi',number(o.vram)+' GB VRAM · '+number(o.ram)+' GB RAM · '+number(o.cores)+' vCPU'],
  ['Disk',o.disk+' GB'+(o.diskBW?' · '+number(o.diskBW)+' MB/detik':'')],['Lokasi',o.region || 'Tidak tersedia'],
  ['Transfer masuk / keluar',usd(o.ingress)+' / '+usd(o.egress)+' per GB'],
  ...(o.dlperf?[['Skor DLPerf',number(o.dlperf)]]:[])
];}
function showQuote(j) {
  quote=j;el('selected').hidden=!j;
  if(j){const o=j.offer;el('gpuName').textContent=o.name;
    pairs(el('specs'),[...offerRows(o),...(j.spec.photoName?[['Foto',j.spec.photoName],['Video',j.spec.videoName]]:[]),['Output',j.spec.width+' × '+j.spec.height+' · '+number(j.spec.duration)+' detik · 60 FPS'],
      ['Estimasi waktu','± '+o.minutes+' menit termasuk penyiapan'],['Estimasi total',usd(o.estimatedCost)+' termasuk perkiraan transfer'],
      ['Batas sewa',j.maxMinutes+' menit']]);
    el('quoteAge').textContent='Penawaran #'+o.id+' · berlaku hingga '+when(j.expires)+'. Estimasi awal memakai perkiraan kecepatan GPU dan unduhan model.';
    if(o.minutes>j.maxMinutes)el('quoteAge').textContent+=' Estimasi melewati batas sewa yang Anda pilih.';
  }
  controls();
}
async function status(){
  const s=await api('status');ready=s.configured && s.storage && s.origin;
  el('connection').hidden=s.configured && !s.canSaveKey;
  el('connection').open=!s.configured;
  el('connection').querySelector('summary').textContent=s.configured?'Akun Vast.ai terhubung':'Hubungkan Vast.ai';
  el('keyForm').hidden=!s.canSaveKey;
  if(!s.canSaveKey && !s.configured)el('keyHelp').textContent='Tambahkan VAST_API_KEY pada Variables layanan Vanta di Railway.';
  el('setupState').textContent=!s.storage || !s.origin?'Penyimpanan atau alamat pengiriman Vanta belum siap.':s.configured?'':'Hubungkan akun untuk melihat penawaran GPU.';
  controls();
}
el('keyForm').onsubmit=async e=>{e.preventDefault();const f=e.currentTarget;f.querySelector('button').disabled=true;
  try{await api('credential','POST',{key:el('key').value});el('key').value='';msg('keyMsg','Akun terhubung.');await status();}catch(e){msg('keyMsg',e.message,true);}
  finally{f.querySelector('button').disabled=false;}
};
for(const id of ['photo','video','hour','minutes'])el(id).oninput=()=>{dirty=true;version++;showQuote(null);msg('feedback','');};
el('search').onclick=async()=>{
  const photo=el('photo').files[0],video=el('video').files[0];
  if(!photo || !video)return msg('feedback','Pilih foto dan video referensi.',true);
  if(photo.size>20*1024**2 || video.size>100*1024**2)return msg('feedback','Foto maksimum 20 MB dan video maksimum 100 MB.',true);
  if(!el('minutes').reportValidity() || !el('hour').reportValidity())return;
  busy=true;dirty=true;version++;showQuote(null);msg('feedback','Mengunggah referensi dan mencari penawaran. GPU belum disewa.');
  const form=new FormData();form.set('photo',photo);form.set('video',video);form.set('maxHour',el('hour').value);form.set('maxMinutes',el('minutes').value);
  try{const j=await api('quotes','POST',form);showQuote(j);msg('feedback','GPU terpilih. Periksa biaya sebelum menekan Generate.');}
  catch(e){msg('feedback',e.message,true);}finally{busy=false;controls();}
};
el('generate').onclick=async()=>{
  if(!quote || busy || quote.expires<=Date.now())return;
  busy=true;controls();msg('feedback','Memeriksa kembali penawaran dan harga…');
  try{const j=await api('jobs/'+quote.id+'/generate','POST');showQuote(null);
    msg('feedback',j.error || 'Status tugas tersedia di Riwayat render.',Boolean(j.error));await historyList();}
  catch(e){msg('feedback',e.message,true);await historyList();}finally{busy=false;controls();}
};
function card(j) {
  const node=elem('article');node.className='job';
  node.append(elem('h3',phase[j.state] || j.state),elem('p',when(j.started || j.created)+' · '+j.offer.name+' · '+number(j.spec.duration)+' detik'));
  if(j.error)node.append(elem('p',j.error));
  const box=elem('details');box.append(elem('summary','Komputasi dan biaya'));const dl=elem('dl');
  pairs(dl,[...offerRows(j.offer),['Instance',j.instance?'#'+j.instance:'Menunggu konfirmasi'],
    ['Waktu sewa',number(j.billedMs/60000)+' menit'+(j.releasedAt?'':' sejauh ini')],
    ['Perkiraan sewa terpakai',usd(j.estimatedRental)+' sebelum transfer'],
    ['Tagihan tercatat Vast.ai',j.charges!=null?usd(j.charges)+' · diperbarui '+when(j.chargesAt):'Menunggu laporan Vast.ai'],
    ['Pelepasan GPU',j.releasedAt && j.instance?when(j.releasedAt):j.releasedAt?'Pemesanan ditolak':'Belum dikonfirmasi']]);
  box.append(dl);node.append(box);
  if(j.output){const o=j.output;node.append(elem('p',o.width+' × '+o.height+' · '+o.fps+' FPS · '+o.frames+' frame · '+number(o.bytes/1e6)+' MB · '+(o.audio?'dengan audio':'tanpa audio')));
    const player=elem('video');player.controls=true;player.preload='none';player.playsInline=true;player.src=o.url;node.append(player);
    const link=elem('a','Unduh MP4');link.href=o.url+'?download=1';link.className='download';node.append(link);
  }else if(j.started && !j.releasedAt && j.state!=='releasing'){
    const cancel=elem('button','Hentikan sewa');cancel.onclick=async()=>{
      if(!window.confirm('Hentikan render ini dan lepaskan GPU?'))return;
      cancel.disabled=true;try{await api('jobs/'+j.id+'/cancel','POST');await historyList();}catch(e){msg('feedback',e.message,true);cancel.disabled=false;}
    };node.append(cancel);
  }
  return node;
}
async function historyList(){
  if(inflight)return;inflight=true;const requestVersion=version;
  try{const {jobs}=await api('jobs');
    if(!dirty && !busy && !quote && requestVersion===version){
      const last=jobs.find(j=>j.state==='quoted' && j.expires>Date.now());if(last)showQuote(last);
    }
    const items=jobs.filter(j=>j.started);active=items.some(j=>!j.releasedAt);
    const container=el('jobs');const ids=new Set(items.map(j=>j.id));
    for(const [id,entry] of jobNodes)if(!ids.has(id)){entry.node.remove();jobNodes.delete(id);}
    let empty=container.querySelector('.empty');
    if(!items.length){if(!empty){empty=elem('p','Belum ada render Vast.ai.');empty.className='empty';container.append(empty);}return;}
    empty?.remove();
    for(const j of [...items].reverse()){
      const key=[j.state,j.instance,j.releasedAt,j.chargesAt,j.output?.bytes,j.error,Math.floor(j.billedMs/60000)].join('|');
      const old=jobNodes.get(j.id);if(old?.key===key)continue;
      const node=card(j);if(old){node.querySelector('details').open=old.node.querySelector('details').open;
        if(old.node.querySelector('video') && node.querySelector('video'))node.querySelector('video').replaceWith(old.node.querySelector('video'));
        old.node.replaceWith(node);}else container.prepend(node);jobNodes.set(j.id,{node,key});
    }
  }finally{inflight=false;}
}
function refresh(){return historyList().catch(e=>msg('feedback',e.message,true));}
el('refresh').onclick=refresh;
document.addEventListener('visibilitychange',()=>{if(!document.hidden)void refresh();});
setInterval(()=>{if(!document.hidden && active)void refresh();
  if(quote && quote.expires<=Date.now()){showQuote(null);msg('feedback','Penawaran kedaluwarsa. Cari GPU untuk memperbarui harga.');}},5000);
status().then(refresh).catch(e=>msg('feedback',e.message,true));
