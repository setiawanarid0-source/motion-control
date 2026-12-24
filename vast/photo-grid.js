import {nativeRevision,nativeMinimumMB} from './native-memory.js';
import {gpuMinimum,fitsGpuQuote} from './gpu-market.js';

// Photo sizes are post-EXIF. Only the temporary H3 border is disposable.
export function photoLayout(width,height){
  if(![width,height].every(n=>Number.isSafeInteger(n)&&n>=64&&n<=8192)||width*height>32_000_000)
    throw Error('Foto perlu berukuran 64–8192 piksel per sisi dan maksimal 32 MP. Ukuran tidak diubah.');
  const nativeWidth=Math.ceil(width/32)*32,nativeHeight=Math.ceil(height/32)*32;
  return {width,height,nativeWidth,nativeHeight,padLeft:Math.floor((nativeWidth-width)/2),
    padTop:Math.floor((nativeHeight-height)/2),pixelFormat:(width%2||height%2)?'yuv444p':'yuv420p'};
}

// Compose directly on a 1080-line canvas. Snap near-16:9 camera sizes
// (e.g. 768x1366) to full HD. Other ratios fit without stretching the subject.
export function motionLayout(photoWidth,photoHeight){
  photoLayout(photoWidth,photoHeight); // enforce the original input limits too
  const aspect=Math.max(photoWidth,photoHeight)/Math.min(photoWidth,photoHeight);
  const long=Math.min(1920,2*Math.round(540*aspect));
  const layout=photoWidth>photoHeight?photoLayout(long,1080):photoLayout(1080,long);
  return {...layout,photoWidth,photoHeight,native1080:true};
}

// Planning estimates, not hardware guarantees. H3 uses one card even on
// two-card listings. Photo motion replaces the old reference with pose maps.
// Scale the 17 GiB reference workspace by target and reference token areas
// at the largest active window, not by the number of windows in the clip.
export function photoRequirements(spec){
  const {nativeWidth:w,nativeHeight:h,frames,peakFrames}=spec;
  const pixels=w*h,mp=pixels/1e6,step=Math.min(1,peakFrames/124);
  const motion=!!spec.motionBytes;
  if(spec.classMarket===true){
    // Direct E stores a single RGB8 driver at its fitted size plus one
    // cropped float32 RGB output spool. RIFE streams to the encoder.
    // Keep the Akatz model/runtime reserve and the market floor. Size a
    // long clip once so search, recheck and rent all price the same disk.
    const {width,height,driverWidth,driverHeight}=spec;
    // A read-only inventory check has no clip. Actual jobs validate all
    // dimensions against the saved Akatz graph before querying the market.
    if(!spec.directE || ![width,height,driverWidth,driverHeight,frames]
      .every(n=>Number.isSafeInteger(n) && n>0))return {...gpuMinimum};
    // Original E streams a compressed, padded MP4 through VHS. Preserve
    // the RGB8 reserve for the source content. Its alignment border is
    // never stored as a raw driver on disk.
    const guide=spec.originalE && [spec.driverContentWidth,spec.driverContentHeight].every(n=>Number.isSafeInteger(n)&&n>0)
      ?spec.driverContentWidth*spec.driverContentHeight*3:driverWidth*driverHeight*3;
    const output=width*height*12;
    const diskGB=74+Math.ceil(((guide+output)*frames+
      (spec.motionBytes||0)+(spec.inputBytes||0))/1e9);
    const req={...gpuMinimum,diskGB:Math.max(gpuMinimum.diskGB,diskGB)};
    if(spec.revision===nativeRevision){
      req.vramMB=Math.max(req.vramMB,nativeMinimumMB(spec));
      req.vramGiB=Math.ceil(req.vramMB/1024);
    }
    return req;
  }
  if(spec.native1080){
    // Use Relay's normal offload policy. The sampler workspace is a placement
    // hint, not an observed GPU peak. H3 and RIFE execute sequentially.
    const activationGiB=17;
    const rgb=pixels*12, analysis=1024*1024*12;
    // Only the current window and decode scratch must be resident. Guide,
    // pose maps and the assembled timeline are backed by files on disk.
    const ramGiB=32+Math.ceil((rgb*Math.max(peakFrames*3,48)+analysis*peakFrames)/2**30);
    const diskGB=Math.max(100,74+Math.ceil(((2*rgb+analysis)*frames+
      (spec.motionBytes||0)+(spec.inputBytes||0))/1e9));
    return {activationGiB,ramGiB,diskGB,vramMB:23500,vramGiB:24,provisional:true};
  }
  // No full RGB video tokens remain in photo motion. Reallocate up to
  // 2 GiB of the old video allowance to the ControlNet stream/prefetch.
  // Never go below the original 17 GiB activation floor or 24 GiB card.
  const oldWindowGiB=17*(mp+1)*step/2;
  const activationGiB=Math.max(17,Math.ceil(oldWindowGiB-(motion?2*step:0)));
  // Leave room for resident layers, CUDA and RIFE. A short high-resolution
  // window still needs spatial decode buffers even at low frame counts.
  const vramGiB=Math.max(24,activationGiB+(motion?7:5),Math.ceil(12+mp*4));
  // Nominal 24/32/48/80/96 GB cards expose slightly less usable memory.
  const vramMB=Math.ceil(vramGiB*1024*0.97);
  // The guide and assembled float32 frames are file-backed. Allow headroom
  // for mask recovery, decoder batches and the unchanged RIFE batch size.
  const rgb=pixels*12;
  const ramGiB=32+Math.ceil((pixels*frames*4*4+rgb*Math.max(peakFrames*3,48))/2**30);
  // Two float32 spools plus model files, runtime, and MP4 staging.
  const analysisBytes=motion?Math.min(pixels,1024*1024)*12*frames:0;
  const diskGB=Math.max(100,74+Math.ceil((rgb*frames*2+analysisBytes+
    (spec.motionBytes??spec.samBytes??0)+(spec.inputBytes||0))/1e9));
  return {activationGiB,vramGiB,vramMB,ramGiB,diskGB};
}
export function fitsPhotoHardware(offer,spec){
  if(spec.classMarket===true)return fitsGpuQuote(offer,photoRequirements(spec));
  if(!spec.photoGrid)return true;
  const req=photoRequirements(spec);
  return !!offer && Number.isFinite(offer.vram)&&offer.vram*1024>=req.vramMB &&
    Number.isFinite(offer.ram)&&offer.ram>=req.ramGiB &&
    Number.isFinite(offer.disk)&&offer.disk>=req.diskGB;
}
