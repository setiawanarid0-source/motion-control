// Vast only. The approved Akatz weights, native sampler, generated history and
// final RIFE pass stay in Relay. The person in the driving clip never enters
// reference conditioning, a VAE image guide, or the sampler's initial latent.
const sdPose='https://huggingface.co/Comfy-Org/SDPose/resolve/acb43fbe8142b54d9ebd52b720b81dd4e14c8d81/';
const h3='https://huggingface.co/Comfy-Org/MiniMax-H3/resolve/4b53a35191437de05370da548e59aeabe2a5a09a/';
const pose='sdpose_wholebody_fp16.safetensors';
const detector='rt_detr_v4-x-hgnet_fp16.safetensors';
const patch='minimax_h3_fun_controlnet_union_2.0_pruned_int8_convrot.safetensors';
const asset=(base,path,bytes,sha256)=>({path,url:base+path,bytes,sha256});
export const motionAssets=[
  asset(sdPose,'checkpoints/'+pose,1916645792,'63d01f9a7494560693b24767f4469d59c9d3266b31ff0a253e74d1e611442721'),
  asset(sdPose,'diffusion_models/'+detector,123968978,'581f9af9bbabb664d1891cbccd823308b176ecd409146f954dfa39af3bec2476'),
  asset(h3,'model_patches/'+patch,4531220608,'890af58bb350f0c2f6c409b1c67ea8f4196654297d037769b72de1e6f504c612')
];
export const motionBytes=motionAssets.reduce((total,m)=>total+m.bytes,0);

export function bindPhotoMotion(g){
  const node=(class_type,inputs)=>({class_type,inputs});
  for (const k of ['sam','subject','first_frame','detect','select','track','mask','recover','expand_mask',
    'mask_preview','encode_source','edit_mask','video','save']) delete g[k];
  g.prepare.inputs.motion_analysis=true;
  g.dimensions.inputs.image=['prepare',2];
  g.pose_model=node('CheckpointLoaderSimple',{ckpt_name:pose});
  g.detector=node('UNETLoader',{unet_name:detector,weight_dtype:'default'});
  for(const [name,port] of [['driver',0],['portrait',2]]){
    const image=['prepare',port];
    g[name+'_box']=node('RTDETR_detect',{model:['detector',0],image,threshold:.35,class_name:'person',max_detections:1});
    g[name+'_pose']=node('SDPoseKeypointExtractor',{model:['pose_model',0],vae:['pose_model',2],
      image,bboxes:[name+'_box',0],batch_size:1});
  }
  g.motion=node('VantaMotionMap',{photo:['portrait_pose',0],poses:['driver_pose',0],
    analysis:['prepare',0],boxes:['driver_box',0]});
  // The only per-frame image leaving motion is a newly drawn keypoint map.
  // 18 frames of generated history shrink the target latent by 17 frames.
  // Use the target-only window, never window[5] (which includes the past).
  const w=g.window.inputs;
  delete w.mask;
  Object.assign(w,{source:['motion',0],anchor:['prepare',2],reference_history:true});
  g.motion_prompt=node('VantaMotionPrompt',{camera:['motion',1],window:['window',12]});
  const ref=g.reference_conditioning.inputs;
  delete ref['ref_videos.ref_video_0'];
  ref.prompt=['motion_prompt',0];
  g.control_patch=node('ModelPatchLoader',{name:patch});
  g.pose_control=node('MiniMaxH3FunControlNetApply',{model:['adapter',0],model_patch:['control_patch',0],
    vae:['video_vae',0],control_video:['window',0],strength:1,start_percent:0,end_percent:1});
  g.sampling_memory.inputs.model=['pose_control',0];
  g.schedule.inputs.model=['pose_control',0];
  g.guide.inputs.latent=['history',1];
  g.sampling_memory.inputs.latent=['history',1];
  g.sample.inputs.latent_image=['history',1];
  return g;
}
