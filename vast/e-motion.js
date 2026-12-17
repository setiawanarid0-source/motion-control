// Opt-in E Gerak. Staged media, original E and both earlier trials keep
// their existing compiler, manifest and validation rules.
import {isDeepStrictEqual as equal} from 'node:util';
import {texturePlan,textureQuote,shapeMotionProfile,visualProfile} from './original-e.js';
import {connected,invalid} from './texture-e.js';
import {samModel} from './relay.js';

export const motionTrialProfile='e-motion-trial-1';

export function motionQuote(staged){
  // Start with a fresh, validated original quote, including its visual pass.
  // Reuse the shape path for all video edges, including overlap and padding.
  const base=textureQuote(staged);
  const {graph}=textureQuote(base,shapeMotionProfile);
  const prompt=graph[87].inputs, suffix=' Visible photo appearance: ';
  if(base.spec.visualProfile!==visualProfile || graph[87].class_type!=='StringConcatenate' ||
      !equal(prompt.string_b,['86',0]) || prompt.delimiter!=='' || !prompt.string_a.endsWith(suffix))
    throw invalid();
  // Keep the performance and photo instructions. Omit only the automatically
  // generated still description. The actual image inputs remain on every H3.
  prompt.string_a=prompt.string_a.slice(0,-suffix.length);
  prompt.string_b='';
  connected(graph,true);
  if(graph[85] || graph[86] || !graph.e_sam)throw invalid();
  return {graph,spec:{...base.spec,eProfile:motionTrialProfile,
    motionBytes:samModel.bytes,photoEncoderBytes:0}};
}

export function motionDelivery(graph,spec,smallGpu=false){
  // Rebuild independently from the media dimensions before rent and serve.
  // Never accept a client graph or a profile switch on an existing quote.
  const expected=motionQuote(texturePlan(spec));
  if(spec.samBytes!=null || Object.entries(expected.spec).some(([key,value])=>!equal(spec[key],value)) ||
      !equal(graph,expected.graph))throw invalid();
  if(smallGpu)expected.graph[490].inputs.batch_size=1;
  return expected.graph;
}
