// A separate offer, graph and runtime. Never rewrite an existing MDMZ job.
// Build from a fresh #266 plan so its geometry, prompt and delivery rules stay identical.
import {mdmzProfile,mdmzRevision,mdmzQuote,mdmzDelivery,mdmzSpec} from './mdmz.js';

export const optimizedProfile='mdmz-469-v1';
export const optimizedRevision='mdmz-h3-469-v1+vast-rife60.1';
export const optimizedMdmz=spec=>spec?.revision===optimizedRevision && spec.eProfile===optimizedProfile;
export const currentMdmz=spec=>optimizedMdmz(spec) ||
  (spec?.revision===mdmzRevision && spec.eProfile===mdmzProfile);
export const anyMdmz=spec=>optimizedMdmz(spec) || mdmzSpec(spec);
const sampler='VantaMdmz469';

export function optimizedQuote(staged,resolution,manualPrompt){
  const {graph,spec}=mdmzQuote(staged,resolution,manualPrompt);
  if(graph[469].class_type!=='SamplerCustomAdvanced')throw Error('Sampler dasar MDMZ tidak sesuai.');
  return {spec:{...spec,eProfile:optimizedProfile,revision:optimizedRevision},
    graph:{...graph,469:{...graph[469],class_type:sampler}}};
}

export function optimizedDelivery(graph,spec,smallGpu=false){
  if(!optimizedMdmz(spec) || graph?.[469]?.class_type!==sampler)
    throw Object.assign(Error('Versi MDMZ Optimasi tidak cocok dengan node 469.'),{status:409});
  // Revalidate every port and parameter, including the original five sampler inputs.
  const checked=mdmzDelivery({...graph,469:{...graph[469],class_type:'SamplerCustomAdvanced'}},
    {...spec,eProfile:mdmzProfile,revision:mdmzRevision},smallGpu);
  return {...checked,469:{...checked[469],class_type:sampler}};
}
