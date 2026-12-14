// An Akatz image guide fixes a particular moment, including pose and camera.
// The only eligible pixels are from the uploaded photo. A different driver
// normally yields no extra guide. Never substitute their frame or a mask.
import {execFile} from 'node:child_process';
import {promisify} from 'node:util';
const run=promisify(execFile);
const side=96, size=side*side;
const thumbnail='scale=96:96:flags=area,format=gray';
const options={encoding:'buffer',timeout:180000,maxBuffer:(3593+1)*size};
const decode=['-v','error','-nostdin','-protocol_whitelist','file','-threads','2','-filter_threads','1','-i'];
const raw=['-threads:v','1','-f','rawvideo','-pix_fmt','gray','pipe:1'];

// Decode the same 24 Hz timeline as the worker once during the existing
// frame count. Descriptors never enter receipts, logs or manifests.
export async function inspectTimeline(path,photo){
  const {stdout:frames}=await run('ffmpeg',[...decode,path,'-map','0:v:0','-an','-vf',
    'setpts=PTS-STARTPTS,fps=fps=24:round=near:eof_action=round,'+thumbnail,'-frames:v','3593',...raw],options)
    .catch(()=>{throw Error('Gagal membaca frame video referensi pada 24 FPS.');});
  const count=frames.length/size;
  if(!Number.isInteger(count)||count<6||count>3592)throw Error('Perlu 6–3.592 frame video pada 24 FPS.');
  const {stdout:still}=await run('ffmpeg',[...decode,photo,'-frames:v','1','-vf',thumbnail,...raw],options)
    .catch(()=>{throw Error('Foto tidak dapat diperiksa untuk panduan E.');});
  return {frames:count,still,thumbnails:frames};
}

// A conservative near-duplicate check, not a face/pose estimator. Test every
// 8x8 region, not just a scene average that can hide motion around the eyes.
function difference(a,b){
  let total=0;
  for(let y=0;y<side;y+=8)for(let x=0;x<side;x+=8){
    let tile=0;
    for(let j=0;j<8;j++)for(let i=x+(y+j)*side,end=i+8;i<end;i++){
      const d=Math.abs(a[i]-b[i]);
      if(d>24)return Infinity;
      tile+=d;
    }
    if(tile>64*6)return Infinity;
    total+=tile;
  }
  return total/size;
}
export function matchedGuides({still,thumbnails},segments){
  if(still?.length!==size || !thumbnails)return [];
  let min=255,max=0;
  for(const value of still){min=Math.min(min,value);max=Math.max(max,value);}
  if(max-min<64)return [];
  const sample=i=>thumbnails.subarray(i*size,(i+1)*size);
  const result=[];
  for(const {start,frames} of segments){
    let best=Infinity,frame;
    // Only consider a return after visible motion. Exclude the start,
    // context, joins, padded tail and a stationary photo held for the clip.
    let moved=false;
    for(let i=start+1;i<start+frames-12;i++){
      const distance=difference(still,sample(i));
      if(distance===Infinity)moved=true;
      if(!moved||i<start+36||distance>3||distance>=best)continue;
      if(difference(still,sample(i-1))>4||difference(still,sample(i+1))>4)continue;
      best=distance;frame=i;
    }
    if(frame!==undefined)result.push(frame);
  }
  return result;
}
