// Retired revisions may still appear in saved jobs, downloads and billing.
export const nativeProfile='alissonerdx-native-v1';
export const previousNative='akatz-alissonerdx-native.1+vast-rife60.1';
export const motionTransferRevision='akatz-alissonerdx-native.2+vast-rife60.1';
export const nativeRevision='akatz-alissonerdx-swap-v1.1-native.1+vast-rife60.1';
export const nativeRevisions=[previousNative,motionTransferRevision,nativeRevision];

// Preserve memory sampling for the smaller canvas without marking it as 1080p.
export const tracksMemory=s=>s?.native1080 || (nativeRevisions.includes(s?.revision) && s.nativeResolution===768);
export const retiredAlissonerdx=s=>s?.eProfile===nativeProfile || nativeRevisions.includes(s?.revision);
