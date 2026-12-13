# Akatz Character Swap V1.5 with H3 Relay

The API prompt is the original [Akatz video release](https://huggingface.co/akatz-ai/MiniMax-H3-Character-Swap-LoRA/blob/96ea3407b230b6f7df71c58c70e31df96bd7e533/examples/H3-Character-Swap-Relay-V2.api.json). Its SHA-256 matches the [Relay toolkit](https://github.com/akatz-ai/h3-relay/blob/160187b67370312146795c2e383a98ec0570a074/example_workflows/toolkit/H3-Character-Swap.api.json). The accompanying upstream license is preserved. Workers install the pinned Relay node pack from its repository. Model weights stay upstream until a user starts an authorized job.

## Photo-sized delivery

New Vast quotes use the photo dimensions after EXIF orientation. The upstream API JSON stays byte-identical as a comparison fixture. Vanta binds input filenames and changes the preparation, reference connection, sampling workspace reservation and append storage. The graph still uses the official V1.5 adapter, sampler, thresholds, 64 px mask expansion, adaptive window plan, 18 frames of context, and source audio. The largest person on the first frame is tracked. A single continuous shot works best.

The original 1 MP source preparation is replaced by VantaPhotoRelaySource. It aligns the motion guide proportionally inside the photo frame, with black padding for incompatible ratios, and extends the photo edges to a 32-pixel grid. The model can still resample its internal motion and text encoder inputs. VantaAppendRelay writes each retained frame once to a file-backed tensor and keeps the exact prior window state. The encoder removes only the temporary border after RIFE. Odd dimensions use H.264 4:4:4 and may have limited device playback. No output scaling or second generation pass. ComfyUI targets delivery node 490 and skips the stock file and mask preview.

Resource filters are uncalibrated planning estimates. Each GPU must fit the peak window. CPU RAM accounts for masks and decoding. Disk accounts for two mapped float32 timelines. Ranking uses estimated completion cost within the selected limits. Unsupported offers are rejected again before rent. The new recipe has separate performance history. Legacy jobs keep the original delivery revision.

Tests cover graph binding, raw pixels, file-backed timeline, clips, memory and pricing guards, and MP4 dimensions. No GPU benchmark or visual verification is implied.
