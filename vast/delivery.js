import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createHash, randomUUID } from 'node:crypto';
import { pipeline } from 'node:stream/promises';
import { Transform } from 'node:stream';
import { bad, RETENTION } from './jobs.js';

const limit=4*1024**3;
const digestPattern=/^[a-f0-9]{64}$/;
async function matches(stream,size,sha) {
  let count=0;
  const hash=createHash('sha256');
  for await(const chunk of stream){
    count+=chunk.length;
    if(count>size)return false;
    hash.update(chunk);
  }
  return count===size && hash.digest('hex')===sha;
}
export async function confirmed(results,j) {
  const size=(j.pendingProof || j.verified)?.bytes;
  if(!size || !await results.exists(j,{size,sha256:j.sha256}))return false;
  const obj=await results.open(j);
  return !!obj?.body && await matches(obj.body,size,j.sha256);
}

function space(folder,size) {
  const {bavail,bsize}=fs.statfsSync(folder);
  return bavail*bsize>size+32*1024**2;
}
// Use the same 12 Mb/s at 1080p planning basis as the transfer estimate.
// The receiver still checks the real MP4 size on each write.
export function canReceiveOutput(dir,spec) {
  const size=Math.ceil(spec.outputFrames/60*1500000*spec.width*spec.height/(1080*1920));
  return size>0 && size<=limit && (space(dir,size) || space(os.tmpdir(),size));
}
function interval(req) {
  const sha=req.get('x-content-sha256'), length=Number(req.get('content-length'));
  if(!digestPattern.test(sha))throw bad('Checksum MP4 wajib diisi.');
  if(!Number.isSafeInteger(length)||length<=0||length>limit)throw bad('Ukuran MP4 tidak valid.',413);
  if(!req.get('content-range'))return {sha,start:0,length,total:length};
  const match=/^bytes (\d+)-(\d+)\/(\d+)$/.exec(req.get('content-range'));
  const [start,end,total]=(match || []).slice(1).map(Number);
  if(!match || ![start,end,total].every(Number.isSafeInteger) || end-start+1!==length ||
      end>=total || total>limit || !digestPattern.test(req.get('x-part-sha256')))
    throw bad('Rentang MP4 tidak valid.',400);
  return {sha,start,length,total,part:req.get('x-part-sha256')};
}

// A checkpoint only advances after the file was flushed. A lost request can
// overwrite its unacknowledged tail without discarding any confirmed bytes.
export function createDelivery({dir,jobs,results,verify,updateLease}) {
  const locks=new Set(),archives=new Set();
  const location=j=>j.upload.durable?path.join(dir,j.id,'delivery.mp4'):
    path.join(os.tmpdir(),'vanta-e3-'+j.upload.tmp+'.mp4');
  function receipt(j){
    if(j.verified)return {received:true,sha256:j.sha256,bytes:j.verified.bytes};
    const haveFile=j.upload && fs.existsSync(location(j));
    return {received:false,offset:haveFile?j.upload.offset:0,sha256:j.upload?.sha || null};
  }
  async function reset(j) {
    const file=location(j);
    await fs.promises.rm(file,{force:true});
    jobs.save(j,{upload:null,progress:null});
  }
  function seal(j,localCopy){
    jobs.save(j,{state:j.releasedAt?'done':'releasing',verified:j.pendingProof,pendingProof:null,
      error:null,localCopy,receiptUntil:Date.now()+600000,progress:null});
    if(!j.releasedAt)updateLease(j);
  }
  async function archive(j) {
    if(archives.has(j.id) || !j.upload || (!j.localCopy && !j.pendingProof))return;
    archives.add(j.id);
    const file=location(j);
    try {
      const proof=j.pendingProof || j.verified;
      if(fs.existsSync(file))await results.mirror(j,{sourceFile:file,sha256:j.sha256,size:proof.bytes,repair:!!j.repairCopy});
      if(!await confirmed(results,j)){
        jobs.save(j,{repairCopy:true});
        throw Error('readback');
      }
      if(!j.verified)seal(j,false);
      jobs.save(j,{localCopy:false,upload:null,archiveRetry:null,repairCopy:null});
      await fs.promises.rm(file,{force:true});
    } catch {
      if(j.upload)jobs.save(j,{archiveRetry:Date.now()+60000});
    } finally {archives.delete(j.id);}
  }
  async function finish(j) {
    const {total,sha,durable}=j.upload, file=location(j);
    if(!j.pendingProof){
      let proof;
      if(!await matches(fs.createReadStream(file),total,sha)){
        await reset(j);
        throw bad('Checksum MP4 tidak sesuai.',422);
      }
      try {proof=await verify(file,j.spec);}
      catch(e){await reset(j);throw bad(e.message,422);}
      jobs.save(j,{...(!j.releasedAt && j.state!=='releasing'?{state:'returning'}:{}),
        pendingProof:{...proof,bytes:total},sha256:sha,finishedAt:new Date().toISOString()});
    }
    // A verified, fsynced copy on the mounted volume is immediately playable.
    // The GPU need not wait on the secondary bucket during an outage.
    const attempt=archive(j);
    if(durable){
      let timer;
      try {await Promise.race([attempt,new Promise(resolve=>{timer=setTimeout(resolve,1200);})]);}
      finally {clearTimeout(timer);}
      if(!j.verified && j.pendingProof)seal(j,true);
    }else await attempt;
  }
  async function receive(req,res) {
    const j=req.vastJob;
    const {sha,start,length,total,part}=interval(req);
    if(j.verified && j.sha256===sha && j.verified.bytes===total)return res.json(receipt(j));
    if(j.verified || j.releasedAt || j.state==='releasing' || Date.now()>=j.deadline)throw bad('Sewa sudah ditutup.',410);
    if(locks.has(j.id) || archives.has(j.id))throw bad('Transfer sebelumnya masih diproses.',409);
    locks.add(j.id);
    try {
      if((j.upload && (j.upload.sha!==sha || j.upload.total!==total)) || (j.sha256 && j.sha256!==sha))
        throw bad('MP4 percobaan ulang berbeda.',409);
      if(j.upload && !fs.existsSync(location(j))){
        // A replacement container may have lost /tmp after verification but
        // before the bucket confirmed it. The receipt already advertises 0.
        // Only the same MP4 may restart, and it must pass verification again.
        if(start!==0)throw bad('Periksa posisi pengiriman MP4.',409);
        jobs.save(j,{upload:null,pendingProof:null,progress:null,archiveRetry:null,finishedAt:null});
      }
      if(!part && j.pendingProof && j.upload) {
        await finish(j);
        return res.status(j.verified?200:503).json(receipt(j));
      }
      if(start!==(j.upload?.offset || 0))throw bad('Periksa posisi pengiriman MP4.',409);
      if(!j.upload){
        const durable=space(dir,total);
        if(!durable && !space(os.tmpdir(),total))throw bad('Ruang penyimpanan MP4 tidak cukup.',507);
        jobs.save(j,{state:'transfer',upload:{sha,total,offset:0,durable,tmp:durable?null:randomUUID()},receiptHash:j.tokenHash});
      }
      const file=location(j), hash=createHash('sha256');
      let count=0;
      const check=new Transform({transform(chunk,_enc,cb){
        count+=chunk.length;hash.update(chunk);
        cb(count>length?bad('Bagian MP4 terlalu panjang.',413):null,chunk);
      }});
      if(!space(path.dirname(file),length))throw bad('Ruang penyimpanan MP4 tidak cukup.',507);
      await pipeline(req,check,fs.createWriteStream(file,{flags:start?'r+':'w',mode:0o600,start,flush:true}));
      if(count!==length || hash.digest('hex')!==(part || sha)){
        if(!start)await reset(j);
        throw bad('Checksum bagian MP4 tidak sesuai.',422);
      }
      const offset=start+length;
      jobs.save(j,{upload:{...j.upload,offset},progress:{unit:'bytes',value:offset,max:total,at:Date.now()},lastWorker:Date.now()});
      if(offset===total)await finish(j);
      res.status(j.verified?200:202).json(receipt(j));
    } finally {locks.delete(j.id);}
  }
  async function recover(j) {
    const u=j.upload;
    if(!u || locks.has(j.id) || archives.has(j.id))return;
    locks.add(j.id);
    try {
      if((j.finishedAt && Date.now()>=Date.parse(j.finishedAt)+RETENTION) || (j.releasedAt && u.offset<u.total)){
        await reset(j);return;
      }
      if(u.offset!==u.total || Date.now()<j.archiveRetry)return;
      if(j.pendingProof && !j.verified && u.durable && fs.existsSync(location(j))){
        if(await matches(fs.createReadStream(location(j)),u.total,u.sha))seal(j,true);
      }
      if(j.localCopy || j.pendingProof)await archive(j);
      else if(!j.verified)await finish(j);
    } finally {locks.delete(j.id);}
  }
  function local(j){
    if(!j.localCopy || !j.upload || Date.now()>=Date.parse(j.finishedAt)+RETENTION)return null;
    const file=location(j);
    return fs.existsSync(file)?path.resolve(file):null;
  }
  return {receive,receipt,recover,local};
}
