import {readFileSync} from 'node:fs';
import {unlink} from 'node:fs/promises';
import {texturePlan} from './vast/texture-e.js';
import {directESource,directEGraphForInputs,DIRECT_REVISION,DIRECT_RELEASE_ID,prepareDirectEInput} from './h3-akatz-direct-e.js';
import {turbo8TemporalPlan} from './h3-akatz-turbo8.js';
import {runningHubWorkflowContent} from './runninghub-workflow-content.js';
const template=JSON.parse(readFileSync(new URL('./workflows/h3-akatz-turbo8-template.json',import.meta.url)));
const binding=template.nodes.find(n=>n.id===200&&n.type==='WidgetToString');
const schema={WidgetToString:{inputs:binding.inputs,outputs:binding.outputs,defaults:binding.widgets_values_named,
  widgetOrder:Object.keys(binding.widgets_values_named)}};

// A manual import of a partial VHS widget object can shift the first
// window's length into skip_first_frames. Supply the editor's native order
// and preview fields. The live filename link still wins on later windows.
function videoWidgets(node){
  const w=node.widgets_values_named;
  return {video:w.video??'None',force_rate:w.force_rate,force_size:w.force_size,
    custom_width:w.custom_width,custom_height:w.custom_height,
    frame_load_cap:w.frame_load_cap,skip_first_frames:w.skip_first_frames,
    select_every_nth:w.select_every_nth,format:w.format,'choose video to upload':'image',
    videopreview:{hidden:false,paused:false,params:{}}};
}

export function directEPreset({frames=360,width=1080,height=1920}={}){
  return directESource(texturePlan({frames:Number(frames),photoWidth:Number(width),photoHeight:Number(height),
    sourceWidth:Number(width),sourceHeight:Number(height),hasAudio:true}));
}
export function directECanvas({source=directESource(),imageName='UPLOAD_PHOTO.png',videoName='UPLOAD_VIDEO_24FPS.mp4',...models}){
  const graph=directEGraphForInputs({source,imageName,videoName,...models});
  // Single file picker in Canvas, including when the operator replaces a file.
  // The Vanta submission uses the literal uploaded filename on every loader.
  const canvas=structuredClone(graph),s=source.direct.spec,{segments}=turbo8TemporalPlan(source);
  for(const [id,n] of Object.entries(canvas)){
    const field=n.class_type==='VHS_LoadAudioUpload'?'audio':n.class_type==='VHS_LoadVideo'&&id!=='1000'?'video':null;
    if(field){
      canvas[200]??={class_type:'WidgetToString',inputs:{...binding.widgets_values_named,any_input:['1000',0]}};
      n.inputs[field]=['200',0];
    }
  }
  const editor=JSON.parse(runningHubWorkflowContent(canvas,schema));
  for(const node of editor.nodes){
    if(node.type==='VHS_LoadVideo')node.widgets_values=node.widgets_values_named=videoWidgets(node);
  }
  const names={30:'01 · Foto karakter',1000:'02 · Video gerak · 24 FPS',200:'Nama video untuk semua segmen',
    35:'Acuan tubuh dari foto',36:'Ukuran acuan tubuh',85:'Model deskripsi foto',86:'Baca foto karakter',87:'Deskripsi foto otomatis',490:'MP4 · 60 FPS',493:'MP4 asli untuk arsip',
    496:'Arsip MP4',5108:'Tiga frame PNG',[DIRECT_RELEASE_ID]:'Lepas model H3 · VRAM sebelum dan sesudah',760060:'RIFE · 24 → 60 FPS · skala 1'};
  const byId=new Map(editor.nodes.map(n=>[n.id,n]));
  const drawn=new Set();
  let y=0;
  function group(title,ids,color,columns=6){
    const nodes=ids.filter(id=>byId.has(id)&&!drawn.has(id)).map(id=>byId.get(id));
    if(!nodes.length)return;
    const height=510*Math.ceil(nodes.length/columns);
    editor.groups.push({title,bounding:[-30,y-95,440*Math.min(nodes.length,columns)+10,height+75],color,font_size:26,flags:{}});
    nodes.forEach((n,index)=>{
      drawn.add(n.id);
      n.pos=[index%columns*440,y+Math.floor(index/columns)*510];
      n.size=[392,Math.min(452,Math.max(306,60+n.inputs.length*20))];
      if([30,1000,490,493].includes(n.id))n.size[1]=440;
      if(names[n.id])n.title=names[n.id];
    });
    y+=height+160;
  }
  group('VANTA   /   Tekstur E     •     '+s.frames+' frame @24     •     '+s.width+' × '+s.height+'     •     '+(s.hasAudio?'audio':'tanpa audio'),
    [30,1000,200,50],'#277765');
  group('Model dan foto   /   Turbo8 · Akatz V1.5',[1,2,3,4,6,7,8,9,40,41,31,32,33,34,35,36,85,86,87],'#405f8d');
  for(const [i,seg] of segments.entries()){
    const ids=[0,1,2,3,4,17,5,7,8,16,9,10,11,12,13,18,14,15].map(k=>seg.base+k);
    ids.splice(9,0,700000+i);
    group('H3   /   '+(i+1)+' dari '+segments.length+'     •     frame '+(seg.start+1)+'–'+(seg.start+seg.frames),
      ids,i%2?'#385b73':'#475687');
  }
  const remaining=editor.nodes.filter(n=>!drawn.has(n.id)).map(n=>n.id);
  group('Gabung segmen dan interpolasi',[...remaining.filter(id=>canvas[id].class_type==='ImageBatch'&&(id<5100||id>5108)),Number(DIRECT_RELEASE_ID),760060,490,493,494,496],'#277765');
  group('Diagnostik   /   awal, tengah, akhir',remaining,'#635387');
  editor.extra.ds={scale:.68,offset:[70,130]};
  editor.extra.vanta_export={revision:DIRECT_REVISION,source_revision:s.revision,frames:s.frames,output_frames:s.outputFrames,
    ...(source.torsoInput?{torso_input:source.torsoInput}:{}),
    has_audio:s.hasAudio,photo:[s.photoWidth,s.photoHeight],driver:[s.driverWidth,s.driverHeight],output:[s.width,s.height],
    fps:24,output_fps:60,guide_frames:s.guideFrames,segments,body_reference:source.bodyReference??{active:false,reason:'template'},
    visual_acceptance:'pending_owner_test'};
  return {editor,graph};
}

export function installDirectECanvas({app,upload,getPersistentAccounts,isRunningHubWebKey,runningHubWeb,getModels,imageMax,videoMax}){
  app.post('/api/workflows/minimaxH3Akatz/direct-e60',upload.fields([
    {name:'referenceImage',maxCount:1},{name:'videoReference',maxCount:1}]),async(req,res)=>{
    const image=req.files?.referenceImage?.[0],video=req.files?.videoReference?.[0];
    let source,stage='media';
    res.set('Cache-Control','no-store');
    try{
      const action=req.body?.action;
      if(!/^[a-zA-Z0-9_-]{20,128}$/.test(req.headers['x-vanta-device']||'')||!['save','download','resume'].includes(action))return res.status(400).json({error:'Permintaan Canvas tidak valid.'});
      const resumeId=action==='resume'?String(req.body.canvasId||'').trim():undefined;
      if(action==='resume'&&(image||video||!/^\d{10,25}$/.test(resumeId)))
        return res.status(400).json({error:'Masukkan ID template RunningHub tanpa mengunggah media.'});
      const {deviceId,accounts}=getPersistentAccounts(req);
      if(!deviceId)return res.status(400).json({error:'Muat ulang Vanta untuk menyimpan Canvas.'});
      if(!!image!==!!video)return res.status(400).json({error:'Pilih foto dan video agar Canvas sesuai referensi.'});
      if(image&&(!/^image\/(jpeg|png|webp)$/i.test(image.mimetype)||image.size>imageMax||video.size>videoMax||
        !/^video\/(mp4|quicktime|webm|x-matroska)$/i.test(video.mimetype)))
        return res.status(400).json({error:'Gunakan JPG, PNG atau WebP hingga 20 MB dan video hingga 100 MB.'});
      const candidates=accounts.filter(a=>isRunningHubWebKey(a.key));
      const account=req.body.accountId==='auto'&&candidates.length===1?candidates[0]:candidates.find(a=>a.id===req.body.accountId);
      if(action!=='download'&&!account)return res.status(400).json({error:'Pilih satu akun RunningHub aktif untuk menyimpan Canvas.'});
      const models=getModels();
      if(!models.characterLoraFile||!models.turboLoraFile)return res.status(503).json({error:'Kedua LoRA RunningHub harus tersedia di Vanta sebelum ekspor.'});
      // Only the isolated Canvas save can opt in. Downloads are templates,
      // and the regular generation path never enables this trial.
      const torsoTrial=action==='save'&&process.env.VANTA_RH_E60_TORSO_TEST==='1';
      source=image?await prepareDirectEInput(video,'standard',image,{torsoTrial}):directESource();
      const {frames,outputFrames,hasAudio}=source.direct.spec;
      stage='graph';
      let built=directECanvas({source,...models});
      const bodyActive=Boolean(source.bodyReference?.active);
      res.set('X-Vanta-Body-Reference',bodyActive?'active':image?'full-photo':'template');
      if(action==='download'){
        res.attachment('VANTA-Akatz-E60-RunningHub-'+frames+'f.json');
        return res.json(built.editor);
      }
      // Sending references requires an explicit Save with both files selected.
      // Imports never call submit() or reuse the provider's task workspace.
      if(image){
        stage='upload';
        const imageName=await runningHubWeb.upload(account.key,source.referenceFile);
        const videoName=await runningHubWeb.upload(account.key,source.file);
        built=directECanvas({source,...models,imageName,videoName});
      }
      const name='VANTA E60 · '+frames+'f'+(source.torsoInput?' · Uji tubuh':bodyActive?' · Acuan tubuh':image?'':' · Template');
      stage='save';
      const saved=await runningHubWeb.saveCanvas(account.key,{editor:built.editor,prompt:image?built.graph:{},name,resumeId});
      res.json({...saved,name,frames,outputFrames,hasAudio,account:account.name,bodyActive});
    }catch(error){
      const reason={media:'Periksa foto dan video. Gunakan video 0,25 hingga 149,66 detik yang dapat dibaca.',
        graph:'Graf tidak sesuai dengan versi node RunningHub yang didukung.',
        upload:'Unggahan referensi gagal. Periksa sesi akun RunningHub.',
        save:'Penyimpanan belum terkonfirmasi. Periksa daftar workflow RunningHub sebelum mencoba lagi.'};
      res.status(422).json({error:error.canvasMessage||reason[stage]+' Generate tidak dijalankan.'});
    }finally{
      await Promise.allSettled([source?.release?.(),...[image,video].filter(Boolean).map(x=>unlink(x.path))]);
    }
  });
}
