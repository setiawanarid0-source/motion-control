import fs from 'node:fs';
import path from 'node:path';
import {createHash,randomUUID} from 'node:crypto';
import {bad} from './jobs.js';

export const scripts = ['worker.py','compact_nodes.py','e_visual.py','motion_nodes.py'];
const hash = bytes => createHash('sha256').update(bytes).digest('hex');
const current = name => fs.readFileSync(new URL('./'+name,import.meta.url),'utf8');

// The existing job directory is on the private volume and expires with the job.
// Only the digest joins job.json. Never persist the worker token or a provider key.
export function leaseRuntime(dir,buildManifest) {
  const file = j => path.join(dir,j.id,'lease-runtime.json');
  function read(j,digest) {
    const bytes=fs.readFileSync(file(j));
    if(hash(bytes)!==digest)throw Error('checksum');
    const data=JSON.parse(bytes);
    if(data.version!==1 || data.job!==j.id || !data.manifest?.graph ||
       !scripts.every(name=>typeof data.files?.[name]==='string' && data.files[name].length))
      throw Error('invalid runtime');
    return data;
  }
  function pin(j) {
    // Synchronous by design. No gap for another order or a changed offer
    // between the final concurrency check, this write and the renting record.
    const manifest=buildManifest(j);
    const target=file(j), tmp=target+'.'+randomUUID();
    try {
      const files=Object.fromEntries(scripts.map(name=>[name,current(name)]));
      const bytes=Buffer.from(JSON.stringify({version:1,job:j.id,manifest,files}));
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
    if(j.runtimeHash===undefined)return name ? current(name) : buildManifest(j);
    try {
      const data=read(j,j.runtimeHash);
      return name ? data.files[name] : data.manifest;
    } catch {
      throw bad('Vanta belum dapat membaca versi program yang tersimpan untuk tugas ini.',503);
    }
  }
  return {pin,get};
}
