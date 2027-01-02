const usd=value=>'US$'+Number(value).toLocaleString('id-ID',{minimumFractionDigits:2,maximumFractionDigits:4});
const clock=time=>new Date(time).toLocaleTimeString('id-ID',{hour:'2-digit',minute:'2-digit'});
self.addEventListener('push',event=>{
  if(!event.data)return;
  const d=event.data.json();
  if(!d.jobId || Date.now()>=d.deadline || Date.now()>=d.expiresAt)return;
  if(d.warning || d.lease){
    event.waitUntil(self.registration.showNotification('Vanta · '+d.title,{
      body:(d.instance?'GPU #'+d.instance+'. ':'')+d.message,tag:(d.lease?'vast-lease-':'vast-warning-')+d.jobId,
      requireInteraction:!d.lease || d.lease==='blocked',renotify:true,data:d
    }));
    return;
  }
  const progress=(d.progress?.segment?' · segmen '+d.progress.segment+'/'+d.progress.segments:'')+
    (d.progress?.unit==='bytes'?' · '+Math.floor(100*d.progress.value/d.progress.max)+'% terkirim':d.progress?.max?' · langkah '+d.progress.value+'/'+d.progress.max:'');
  event.waitUntil(self.registration.showNotification(d.transfer?'Vanta · MP4 belum selesai dikirim':'Vanta · Lanjutkan render?',{
    body:d.stage+progress+'. Batas '+clock(d.deadline)+'. Tambah '+d.minutes+' menit ≈ '+usd(d.extra)+
      ' biaya sewa. Estimasi total jika dipakai penuh '+usd(d.total)+'.',
    tag:'vast-decision-'+d.jobId,renotify:true,requireInteraction:true,data:d,
    actions:[{action:'extend',title:'Tambah '+d.minutes+' menit'},{action:'stop',title:'Berhenti'}]
  }));
});
self.addEventListener('notificationclick',event=>{
  const d=event.notification.data;
  event.notification.close();
  event.waitUntil((async()=>{
    if(!d.lease && !d.warning && ['extend','stop'].includes(event.action) && Date.now()<d.deadline){
      try {
        const result=await fetch('/api/vast/jobs/'+encodeURIComponent(d.jobId)+'/decision',{
          method:'POST',credentials:'same-origin',headers:{'Content-Type':'application/json','X-Vanta-Action':'vast'},
          body:JSON.stringify({action:event.action,deadline:d.deadline})});
        if(result.ok){
          await self.registration.showNotification('Vanta · '+(event.action==='extend'?'Sewa diperpanjang':'Pelepasan GPU diminta'),
            {tag:'vast-decision-'+d.jobId,data:d});
          for(const page of await self.clients.matchAll({type:'window',includeUncontrolled:true}))
            page.postMessage({type:'vast-decision'});
          return;
        }
      } catch { /* Open Vanta to see the current decision when offline or signed out. */ }
    }
    const workflow=d.workflow==='vastMdmz469'?'vastMdmz469':d.workflow==='vastMdmz'?'vastMdmz':'vastAkatzE3';
    const url=new URL('/?workflow='+workflow+'&decision='+encodeURIComponent(d.jobId),self.location.origin);
    await self.clients.openWindow(url.href);
  })());
});
