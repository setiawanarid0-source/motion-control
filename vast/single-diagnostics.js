// Owner-only evidence from one traced E lease. Never store raw messages,
// prompts, tensors, paths, URLs or arbitrary fields supplied by a worker.
import {anyMdmz,optimizedMdmz} from './mdmz-469.js';
import {singleProfile, singleRevision, fullSingleRevision} from './single-e.js';

export const tracedE=job=>[singleRevision,fullSingleRevision].includes(job.spec?.revision) &&
  job.spec.eProfile===singleProfile && job.spec.h3Segments===1;

const tracedMdmz=job=>anyMdmz(job.spec) && job.spec.h3Segments===1;
const set=s=>new Set(s.split(/\s+/));
const kinds=set('BasicGuider CheckpointLoaderSimple CLIPTextEncode EmptyImage GetImageSize ImageCompositeMasked ImageInvert ImageScaleToTotalPixels PrimitiveFloat PrimitiveStringMultiline RegexReplace SAM3_Detect UnloadAllModels VantaMdmzVideo BasicScheduler CFGGuider CLIPLoader ImageBatch ImageCrop ImageFromBatch ImagePadForOutpaint ImageScale KSamplerSelect LTXVSeparateAVLatent LoadImage LoraLoader MathExpression|pysssss MiniMaxH3AddGuide MiniMaxH3ReferenceToVideo MiniMaxH3SigmaShift ModelAttentionBackend RandomNoise RepeatImageBatch SamplerCustomAdvanced StringConcatenate TextGenerate UNETLoader VAEDecode VAELoader VHS_LoadAudioUpload VantaEContext124 VantaEGuide VantaEPhoto VantaRifeEncode VantaStoreSegment');
const ports=set('case_insensitive ckpt_name color conditioning count destination dotall individual_masks mask megapixels multiline ref_images.ref_image_0 ref_videos.ref_video_0 ref_audios.ref_audio_0 refine_iterations regex_pattern replace resize_source resolution_steps source string text threshold value amount attention audio audio_vae av_latent batch_index batch_size bottom cfg clip clip_name crf crop custom_height custom_width delimiter denoise device duration expression feathering force_rate format frame_count frame_idx frame_load_cap frames guider height image image1 image2 images latent latent_image left length lora_name max_length model model_name mtp negative next_start noise noise_seed output_frames positive prompt ref_image_size ref_images.ref_image_1 ref_video_audios.ref_video_audio_1 ref_videos.ref_video_1 right sampler sampler_name samples sampling_mode scheduler segments select_every_nth shift_audio shift_video sigmas single_segment skip_first_frames start_frame start_time steps strength_clip strength_model string_a string_b thinking top type unet_name upscale_method use_default_template vae vae_name video weight_dtype width x y');
const types=set('INT FLOAT STRING COMBO BOOLEAN IMAGE MODEL VAE CLIP AUDIO NOISE LATENT CONDITIONING GUIDER SAMPLER SIGMAS MASK VANTA_PARTS');
const sources=set('mdmz_nodes.py nodes_minimax_h3.py nodes_sam3.py nodes_post_processing.py nodes_string.py nodes_mask.py workflow_inputs.py workflow_guide.py e_visual.py compact_nodes.py nodes.py execution.py nodes_custom_sampler.py nodes_minimax.py single_scene.py');
const exceptions=set('ImportError ModuleNotFoundError OSError MemoryError OutOfMemoryError TimeoutError FileNotFoundError PermissionError BrokenPipeError CalledProcessError RuntimeError ValueError TypeError KeyError AttributeError IndexError OverflowError AssertionError NotImplementedError ReadTimeout TimeoutExpired OpenCV');
const phases={
  startup:'Memulai ComfyUI',validation:'Validasi graf',run:'Eksekusi ComfyUI',input:'Pembacaan input',
  execute:'Eksekusi node',output:'Penyerahan output',between:'Antarnode',result:'Pemeriksaan MP4',transfer:'Pengiriman MP4'
};
const operations={
  tracker:'Memuat pelacak',photo:'Membaca foto',background:'Membentuk latar foto',decode:'Membaca frame',
  mask:'Membentuk mask',pose:'Melacak pose',layout:'Memeriksa susunan mask',numpy_view:'Membaca mask ke NumPy',
  segmentation:'Memisahkan subjek',camera:'Menghitung gerak kamera',composite:'Menyusun frame panduan',
  encode:'Menyimpan panduan',verify:'Memeriksa hasil panduan'
};
const reasons={
  validation:'ComfyUI menolak graf.',node_missing:'Kelas node tidak terpasang.',source_missing:'Node sumber tidak ditemukan.',
  slot_missing:'Nomor output tidak tersedia.',bad_linked_input:'Format sambungan tidak valid.',
  required_input_missing:'Input wajib tidak tersedia.',return_type_mismatch:'Tipe output tidak cocok dengan input.',
  invalid_input_type:'Tipe input salah.',invalid_dynamic_input:'Input dinamis ditolak.',dependency_cycle:'Sambungan membentuk siklus.',
  custom_validation_failed:'Pemeriksaan internal node menolak input.',
  cuda_oom:'Alokasi memori GPU gagal (CUDA out of memory).',cuda_log:'Log melaporkan memori GPU (VRAM) tidak cukup.',
  ram_kill:'Proses dihentikan dan penghitung kehabisan RAM naik.',ram:'Alokasi RAM gagal.',
  allocation:'Alokasi memori gagal. Jenis memori belum terkonfirmasi.',disk:'Ruang disk habis.',
  mask_layout:'Ukuran, kanal atau susunan baris mask tidak sesuai.',thread:'Pembuatan thread gagal.',
  tracker:'Pustaka atau model pelacak tidak sesuai.',video_person:'Subjek video tidak terbaca.',
  photo_person:'Subjek foto tidak terbaca.',photo:'Foto gagal dibaca.',background:'Latar foto tidak terbaca.',
  audio:'Audio panduan tidak sesuai.',video:'Video panduan tidak sesuai.',short_video:'Jumlah frame panduan tidak sesuai.',
  source:'Format media tidak terbaca.',codec:'Codec atau filter media gagal.',library:'Pustaka tidak tersedia.',
  abort:'Proses menerima SIGABRT.',segv:'Terjadi kesalahan akses memori (SIGSEGV).',
  killed:'Proses dihentikan paksa tanpa konfirmasi penyebab.',guide:'Pembuatan panduan terhenti.',
  segment:'Pembacaan atau penulisan segmen gagal.',frames:'Jumlah frame tidak sesuai.',
  encode:'Penyimpanan MP4 gagal.',no_output:'ComfyUI selesai tanpa MP4 yang dapat dibaca.',
  tensor:'Operasi tensor gagal karena ukuran tidak cocok.',cuda:'Eksekusi CUDA gagal.',gpu:'Konfigurasi GPU tidak sesuai.',
  file:'Berkas yang dibutuhkan tidak ditemukan.',permission:'Akses ditolak.',pipe:'Saluran data terputus.',
  timeout:'Batas waktu operasi terlewati.',interrupted:'ComfyUI melaporkan interupsi.',
  execution:'ComfyUI melaporkan eksekusi gagal.',exception:'Operasi terhenti. Lihat bukti terakhir.'
};

const bounded=(n,max=1e7,min=0)=>Number.isSafeInteger(n)&&n>=min&&n<=max;
const id=x=>typeof x==='string'&&/^(?:\d{1,8}|vast_part_0|e_context|e_photo_\d{1,8})$/.test(x)?x:null;
const label=(table,key)=>typeof key==='string'&&Object.hasOwn(table,key)?table[key]:null;
const pick=(list,key)=>list.has(key)?key:null;
const shape=x=>typeof x==='string' && /^(?:\+|empty|missing|\d{1,10}(?:x\d{1,10}){0,5})$/.test(x)?x:null;

function edge(row){
  if(!Array.isArray(row)||row.length!==7)return null;
  const [src,slot,to,port,sent,received,expected]=row;
  if(!id(src)||!id(to)||!bounded(slot,1024,-1)||!ports.has(port))return null;
  return [src,slot,to,port,shape(sent),shape(received),shape(expected)];
}

// Only counters and allowlisted terms are accepted. Never let diagnostics
// drive scheduling, progress, rental deadlines or retry decisions.
export function checkpoint(job,raw,at,terminal=false){
  if(!(tracedE(job)||tracedMdmz(job))||raw?.v!==1||!bounded(raw.seq)||!label(phases,raw.phase)||
     !bounded(raw.nodeCount,96,1)||!bounded(raw.edgeCount,192)||!bounded(raw.observed,raw.edgeCount)||
     !Array.isArray(raw.finished)||raw.finished.length>96||!Array.isArray(raw.edges)||raw.edges.length>192)return {};
  const prev=job.nodeTrace;
  if(prev && (prev.terminal||(!terminal && raw.seq<=prev.seq)))return {};
  const finished=[...new Set(raw.finished.map(id).filter(Boolean))];
  const edges=raw.edges.map(edge).filter(Boolean);
  const allowedKind=(node,kind)=>node==='469' && optimizedMdmz(job.spec) && kind==='VantaMdmz469'?kind:pick(kinds,kind);
  const item={seq:raw.seq,at,terminal,phase:label(phases,raw.phase),node:id(raw.node),kind:allowedKind(raw.node,raw.kind),
    last:id(raw.last),finished,edges,nodeCount:raw.nodeCount,edgeCount:raw.edgeCount,observed:raw.observed};
  if(terminal && raw.plan && typeof raw.plan==='object')
    item.plan=Object.fromEntries(Object.entries(raw.plan).slice(0,96).filter(([n,k])=>id(n)&&allowedKind(n,k)));
  const step=raw.step;
  if(Array.isArray(step)&&id(step[0])&&bounded(step[2],1e7,1)&&bounded(step[1],step[2]))item.step=step.slice(0,3);
  if(bounded(raw.frame,job.spec.frames,1))item.frame=raw.frame;
  if(bounded(raw.maskW,32768,1)&&bounded(raw.maskH,32768,1))item.size=[raw.maskW,raw.maskH];
  if(label(operations,raw.operation))item.operation=operations[raw.operation];
  if(label(reasons,raw.reason)){
    item.process=raw.process===true;
    item.reason=raw.reason;
    item.message=reasons[raw.reason];
    item.port=pick(ports,raw.port);
    item.expectedType=pick(types,raw.expectedType);
    item.actualType=pick(types,raw.actualType);
    if(exceptions.has(raw.exception))item.exception=raw.exception;
    if(bounded(raw.code,65535,-65535))item.code=raw.code;
  }
  if((sources.has(raw.source)||(optimizedMdmz(job.spec)&&raw.source==='mdmz_469.py'))&&bounded(raw.line,1e6,1))item.location=[raw.source,raw.line];
  return {nodeTrace:item};
}

export function failureSummary(t){
  if(!t?.message)return null;
  const where=[t.phase,t.node && 'node '+t.node,t.kind,t.operation,t.frame && 'frame '+t.frame].filter(Boolean);
  const link=t.port && t.edges.find(e=>e[2]===t.node && e[3]===t.port);
  if(t.port)where.push((link?link[0]+'['+link[1]+'] → ':'')+t.port);
  const code=t.code!=null?' (kode '+t.code+')':'';
  return (t.process?'Proses ComfyUI berhenti. ':'')+where.join(' · ')+code+'. '+t.message;
}

