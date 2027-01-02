import fs from 'node:fs';
import path from 'node:path';
import {createHash,randomUUID} from 'node:crypto';
import {bad} from './jobs.js';

import {optimizedMdmz,anyMdmz} from './mdmz-469.js';
import {sceneVersion} from './single-e.js';
import {fl2vaMotion} from './fl2va.js';

const core = ['worker.py','compact_nodes.py','e_visual.py','motion_nodes.py'];
export const scripts = [...core,'mdmz_nodes.py','mdmz_469.py','workflow_inputs.py','workflow_guide.py','single_scene.py','fl2va_guide.py','h3-reference-color.py'];
// The runtime of an active lease must still open after a release adds scripts.
function required(manifest,version){
  const names=[...core];
  // Version 1 leases continue to serve exactly the files frozen at rent.
  if(version===2 && (manifest.spec?.originalE || manifest.spec?.eProfile==='e-fl2va-1'))names.push('workflow_inputs.py');
  if(optimizedMdmz(manifest.spec))names.push('mdmz_469.py');
  if(anyMdmz(manifest.spec))names.push('mdmz_nodes.py','workflow_inputs.py');
  if(manifest.spec?.sceneGuide===sceneVersion)names.push('workflow_guide.py','single_scene.py');
  if(manifest.spec?.motionGuide===fl2vaMotion)names.push('workflow_guide.py','fl2va_guide.py');
  if(manifest.photo?.convertToSrgb)names.push('h3-reference-color.py');
  return names;
}
const hash = bytes => createHash('sha256').update(bytes).digest('hex');
const current = name => fs.readFileSync(new URL((name==='h3-reference-color.py'?'../scripts/':'./')+name,import.meta.url),'utf8');

// The existing job directory is on the private volume and expires with the job.
// Only the digest joins job.json. Never persist the worker token or a provider key.
export function leaseRuntime(dir,buildManifest) {
  const file = j => path.join(dir,j.id,'lease-runtime.json');
  function read(j,digest) {
    const bytes=fs.readFileSync(file(j));
    if(hash(bytes)!==digest)throw Error('checksum');
    const data=JSON.parse(bytes);
    if(![1,2].includes(data.version) || data.job!==j.id || !data.manifest?.graph ||
       !required(data.manifest,data.version).every(name=>typeof data.files?.[name]==='string' && data.files[name].length))
      throw Error('invalid runtime');
    return data;
  }
  function pin(j) {
    // Synchronous by design. No gap for another order or a changed offer
    // between the final concurrency check, this write and the renting record.
    const manifest=buildManifest(j);
    const target=file(j), tmp=target+'.'+randomUUID();
    try {
      const files=Object.fromEntries(required(manifest,2).map(name=>[name,current(name)]));
      const bytes=Buffer.from(JSON.stringify({version:2,job:j.id,manifest,files}));
      const digest=hash(bytes);
      fs.writeFileSync(tmp,bytes,{mode:0o600,flag:'wx',flush:true});
      fs.renameSync(tmp,target);
      read(j,digest);
      return digest;
    } catch {
      try{fs.rmSync(tmp,{force:true});}catch{}
      throw bad('GPU belum disewa. Vanta tidak dapat menyimpan versi program untuk tugas ini.',503);
    }
  }
  function get(j,name) {
    if(name!==undefined && !scripts.includes(name))throw bad('Berkas tidak tersedia.',404);
    // Only leases started before runtime pinning lack this field. A damaged
    // pin must never switch an active job to another release.
    if(j.runtimeHash===undefined){
      if(name && !core.includes(name))throw bad('Berkas tidak tersedia.',404);
      return name ? current(name) : buildManifest(j);
    }
    let data;
    try {
      data=read(j,j.runtimeHash);
    } catch {
      throw bad('Vanta belum dapat membaca versi program yang tersimpan untuk tugas ini.',503);
    }
    if(name && !required(data.manifest,data.version).includes(name))throw bad('Berkas tidak tersedia.',404);
    return name ? data.files[name] : data.manifest;
  }
  return {pin,get};
}
