import { randomInt } from 'node:crypto';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { fileURLToPath } from 'node:url';
import { prepareTurbo8Input } from '../h3-akatz-turbo8-adaptive.js';
import { TURBO8_ASSET, TURBO8_CALIBRATED_REVISION, turbo8GraphForInputs, turbo8PhotoIdentityNodes } from '../h3-akatz-turbo8.js';
import { AKATZ_ASSET } from '../h3-akatz-v3-motion.js';
import { withIntegratedRife60, INTEGRATED_RIFE_ID } from '../integrated-rife.js';

const run = promisify(execFile);
const faceScript = fileURLToPath(new URL('../scripts/akatz-expression-cues.py', import.meta.url));
const base = 'https://huggingface.co/Comfy-Org/MiniMax-H3/resolve/692fad86c2884d799044955bfdcd9a5bdccd98a9/';
const coreModels = [
  'diffusion_models/minimax_h3_ref2va_pruned_int8_convrot.safetensors',
  'text_encoders/qwen3vl_32b_minimax_h3_nvfp4_awq.safetensors',
  'vae/minimax_h3_video_vae_fp16.safetensors',
  'vae/minimax_h3_audio_vae_fp32.safetensors'
];
const hashes = [
  '9255f52b6677845ad238f20dfaafa94727053694127ab7f255c048f0f9365779',
  '35a88d51044231fe332301d7a62aa81e3f2cba62febeb446e2c1e3e0ef76f2c6',
  '7c1f131492e7eddacaac9069a61b81bdd39de5cc96561e677c5eab1cdce5e522',
  '8e505d95dd1561d47abd43d4238fd40d9bb1ae9e147ed0a4cba778d76ae4db48'
];
const adapters = [TURBO8_ASSET, AKATZ_ASSET].map(a => ({
  url: a.url, path: 'loras/' + a.url.split('/').at(-1), sha256: a.sha256, bytes: a.size
}));
const identityNodes = turbo8PhotoIdentityNodes();
const photoEncoderPath = 'text_encoders/' + identityNodes[85].inputs.clip_name;
const photoEncoder = {
  path:photoEncoderPath,
  url:'https://huggingface.co/Comfy-Org/Qwen3.5/resolve/a3f61d217d07c6936174625ce5d06e6079e9393e/' + photoEncoderPath,
  sha256:'4cc6a1543ad2061806da46f35f90cadb4801dcba246c44782cf42ec0feb6407c',
  bytes:7343591088
};
export const models = [...coreModels.map((path,i) => ({path, url: base + path, sha256: hashes[i]})), ...adapters, photoEncoder];
export const revision = TURBO8_CALIBRATED_REVISION + '+vast-rife60.2.photo-identity.1';
export const photoEncoderBytes = photoEncoder.bytes;

// A single description of the uploaded photo feeds every H3 window. Retain
// each window's original E v3 motion instructions, including its local times.
// Older saved sources and quotes contain their prompts as plain strings.
export function withPhotoIdentity(staged) {
  const graph = {...staged, ...structuredClone(identityNodes)};
  let windows = 0;
  for (const [id,node] of Object.entries(staged)) {
    if (node.class_type !== 'MiniMaxH3ReferenceToVideo') continue;
    windows++;
    const join = 'photo_prompt_' + id;
    const prompt = node.inputs.prompt;
    const motion = Array.isArray(prompt) && prompt[0] === join && prompt[1] === 0
      ? staged[join]?.inputs.string_b : prompt;
    if (typeof motion !== 'string' || !motion.trim() ||
        graph[30]?.class_type !== 'LoadImage' || graph[30].inputs.image !== 'photo.png' ||
        graph[31]?.inputs.image?.[0] !== '30' || node.inputs['ref_images.ref_image_1']?.[0] !== '31')
      throw Error('Panduan foto atau gerak E v3 tidak lengkap.');
    graph[join] = {class_type:'StringConcatenate',inputs:{string_a:['87',0],string_b:motion,delimiter:'\n\n'}};
    graph[id] = {...node, inputs:{...node.inputs, prompt:[join,0]}};
  }
  if (!windows) throw Error('Segmen H3 E v3 tidak ditemukan.');
  return graph;
}

export function nativeGraph(source) {
  const graph = withIntegratedRife60(turbo8GraphForInputs({
    source: {...source, akatzRecipe: 'turbo8-calibrated'}, imageName: 'photo.png', videoName: 'guide.mp4',
    localModels: true, characterLoraFile: adapters[1].path.slice(6), turboLoraFile: adapters[0].path.slice(6)
  }));
  const handoffId = 'vast_rife_memory';
  graph[handoffId] = {class_type: 'VantaReleaseH3Models', inputs: {images: graph[INTEGRATED_RIFE_ID].inputs.images}};
  graph[INTEGRATED_RIFE_ID].inputs.images = [handoffId, 0];
  const result = {};
  function visit(id) {
    if (result[id]) return;
    const node = graph[id];
    result[id] = node;
    // E v3 carries five pinned frames via conditioning. The newer native node also offers a masked-latent mode.
    if (node.class_type === 'MiniMaxH3MotionContext')
      Object.assign(node.inputs, {hold: 'pinned', geiru_drop: false, sound_release: 12});
    if (node.class_type === 'VHS_VideoCombine') {
      node.inputs.filename_prefix = 'Vanta-E3-60';
      node.inputs.save_metadata = false;
      delete node.inputs.no_preview;
    }
    if (node.class_type === 'VHS_LoadVideo') delete node.inputs.force_size;
    for (const [name, link] of Object.entries(node.inputs)) {
      if (!Array.isArray(link)) continue;
      const from = graph[link[0]];
      if (from?.class_type === 'MathExpression|pysssss' && /^\d+$/.test(from.inputs.expression)) {
        node.inputs[name] = Number(from.inputs.expression);
      } else visit(link[0]);
    }
  }
  visit('490');
  return withPhotoIdentity(result);
}

// Convert a staged E v3 graph (including reference pairs saved before this release).
// Keep each sampler, seed, context latent and crop. Only the image joins and output change.
export function compactGraph(staged, spec, smallGpu=false) {
  const graph=structuredClone(staged);
  const final=graph['490'], rife=graph[final.inputs.images[0]];
  const handoff=graph[rife.inputs.images[0]], segments=[];
  function collect([id]) {
    const {class_type,inputs}=graph[id];
    if(class_type==='ImageBatch'){
      collect(inputs.image1);collect(inputs.image2);
    }else if(class_type==='ImageCrop')segments.push(id);
    else throw Error('Susunan segmen E v3 tidak dikenali.');
  }
  collect(handoff.inputs.images);
  // Short legacy graphs loaded the whole guide once and sliced it at each window.
  const first=graph['1000'];
  for(const crop of segments.slice(1)){
    const id=String(Number(crop)-15),node=graph[id];
    if(node.class_type==='ImageFromBatch' && node.inputs.image[0]==='1000')
      graph[id]={class_type:'VHS_LoadVideo',inputs:{...first.inputs,skip_first_frames:node.inputs.batch_index,frame_load_cap:node.inputs.length}};
  }
  first.inputs.frame_load_cap ||= Math.min(spec.frames,124);
  // ComfyUI's ImageFromBatch clones its slice. If the first guide has already
  // been capped to that exact range, pass the loader's tensor through once.
  const guide=graph['1006'],ref=graph['1005']?.inputs?.['ref_videos.ref_video_1'];
  if(guide?.class_type==='ImageFromBatch' && guide.inputs.batch_index===0 &&
      guide.inputs.length===first.inputs.frame_load_cap && guide.inputs.image[0]==='1000' &&
      guide.inputs.image[1]===0 && ref?.[0]==='1006' && ref[1]===0)
    graph['1005'].inputs['ref_videos.ref_video_1']=['1000',0];
  let previous=null;
  for(const [index,crop] of segments.entries()){
    const id='vast_part_'+index;
    const loader=graph[String(Number(crop)-15)];
    if(loader?.class_type!=='VHS_LoadVideo')throw Error('Sumber segmen E v3 tidak dikenali.');
    // Crop and time slicing are independent. Crop is a view, ImageFromBatch
    // clones up to 124 full float32 frames. Slice only as the writer consumes them.
    const input=graph[crop].inputs.image;
    const slice=graph[input?.[0]],range={};
    if(slice?.class_type==='ImageFromBatch' && input[1]===0 &&
        graph[slice.inputs.image?.[0]]?.class_type==='VAEDecode' && slice.inputs.image[1]===0 &&
        Number.isSafeInteger(slice.inputs.batch_index) && slice.inputs.batch_index>=0 &&
        Number.isSafeInteger(slice.inputs.length) && slice.inputs.length>0){
      graph[crop].inputs.image=slice.inputs.image;
      range.start_frame=slice.inputs.batch_index;
      range.frame_count=slice.inputs.length;
    }
    if(previous)loader.inputs.skip_first_frames=[previous,1];
    const next=segments[index+1];
    graph[id]={class_type:'VantaStoreSegment',inputs:{images:[crop,0],...range,
      next_start:next?graph[String(Number(next)-15)].inputs.skip_first_frames:0,
      ...(previous?{previous:[previous,0]}:{})}};
    previous=id;
  }
  graph['490']={class_type:'VantaRifeEncode',inputs:{segments:[previous,0],frames:spec.frames,
    output_frames:spec.outputFrames,audio:Boolean(final.inputs.audio),crf:final.inputs.crf,model_name:rife.inputs.model_name,
    batch_size:smallGpu?1:rife.inputs.batch_size}};
  const keep={};
  function visit(id){
    if(keep[id])return;
    keep[id]=graph[id];
    for(const link of Object.values(graph[id].inputs))if(Array.isArray(link))visit(link[0]);
  }
  visit('490');
  return keep;
}

export async function prepareMedia(video, image) {
  const source = await prepareTurbo8Input(video, 'standard', image);
  try {
    let expressionCues = [];
    try {
      const result = await run(process.env.VANTA_FACE_PYTHON || '/opt/vanta-face/bin/python',
        [faceScript, source.file.path], {timeout: Math.min(120000, Math.max(8000, source.duration * 500)),
          maxBuffer: 1048576, env: {...process.env, OPENBLAS_NUM_THREADS: '1', OMP_NUM_THREADS: '1'}});
      expressionCues = result.stdout.trim().split(/\s+/).filter(v => /^(?:[0-9]|1[0-2])$/.test(v)).map(Number);
    } catch { /* The full-rate video always supplies the expression reference. */ }
    const spec = {frames: source.totalFrames, width: source.outputWidth, height: source.outputHeight, photoEncoderBytes,
      duration: source.totalFrames / 24, hasAudio: source.hasAudio, fps: 60,
      outputFrames: Math.floor(source.totalFrames * 5 / 2), cues: expressionCues.length};
    return {spec, graph: nativeGraph({...source, expressionCues, seed: randomInt(2 ** 32)}),
      photo: source.referenceFile.path, video: source.file.path, release: source.release};
  } catch (err) { await source.release(); throw err; }
}

export async function verifyOutput(file, spec) {
  const {stdout} = await run('ffprobe', ['-v','error','-protocol_whitelist','file','-f','mov','-count_packets','-show_streams','-show_format','-of','json',file],
    {timeout: 60000, maxBuffer: 262144});
  const info = JSON.parse(stdout);
  const v = info.streams.find(s => s.codec_type === 'video');
  const audio = info.streams.some(s => s.codec_type === 'audio');
  if (!info.format?.format_name?.split(',').includes('mp4') || v?.codec_name !== 'h264' ||
      v.avg_frame_rate !== '60/1' || v.r_frame_rate !== '60/1' ||
      v.width !== spec.width || v.height !== spec.height || Number(v.nb_frames) !== spec.outputFrames || Number(v.nb_read_packets) !== spec.outputFrames ||
      !Number.isFinite(Number(v.duration)) || Math.abs(Number(v.duration) - spec.duration) > .025 ||
      audio !== spec.hasAudio) throw Error('MP4 gagal pemeriksaan FPS, frame, durasi, ukuran, atau audio.');
  return {frames: Number(v.nb_frames), width: v.width, height: v.height, fps: 60, duration: Number(v.duration), audio};
}
