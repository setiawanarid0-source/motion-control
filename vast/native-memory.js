// Only the dense Alissonerdx graph packs a full-length guide AND a target.
export const nativeProfile='alissonerdx-native-v1';
export const previousNative='akatz-alissonerdx-native.1+vast-rife60.1';
export const nativeRevision='akatz-alissonerdx-native.2+vast-rife60.1';
export const nativeRevisions=[previousNative,nativeRevision];

// Preserve memory sampling for the smaller canvas without marking it as 1080p.
export const tracksMemory=s=>s?.native1080 || (s?.revision===nativeRevision && s.nativeResolution===768);

export function nativeRows(s){
  if(!nativeRevisions.includes(s?.revision))return 0;
  const {nativeWidth:w,nativeHeight:h,h3ModelFrames:f}=s;
  if(![w,h,f].every(x=>Number.isSafeInteger(x)&&x>0) || w%32 || h%32 || f%17!==5)return 0;
  return 2*(2+(f-5)/17*5)*(w/32)*(h/32);
}

// Necessary, never sufficient. Count just the two visual streams in the
// pinned Ref2VA checkpoint. BF16 residual, reassembled heads and one QKV
// group coexist. Excludes weights, reference image, text, audio and scratch.
export function nativeMinimumMB(s){
  const n=nativeRows(s);
  return Math.ceil(n*(5376+56*128+3*8*128)*2/2**20)+1024; // worker reserve
}

// A different listing or host in a failed class does not make more memory.
// Keep older revisions in history, but only apply failures from this revision.
export function failedNativeClass(spec,history){
  const rows=nativeRows(spec);
  let largest=0;
  if(spec.revision!==nativeRevision || !rows)return largest;
  for(const r of history){
    if(r.spec?.revision!==spec.revision || r.state!=='failed' || r.failure!=='vram' ||
       r.verified || r.offer?.gpuCount!==1 ||
       !Number.isSafeInteger(r.offer.vramClass))continue;
    const failed=nativeRows(r.spec);
    if(failed && failed<=rows)largest=Math.max(largest,r.offer.vramClass);
  }
  return largest;
}
