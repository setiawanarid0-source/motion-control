# Akatz V1.5 Motion Control with H3 Relay

The immutable comparison fixture comes from the original [Akatz video release](https://huggingface.co/akatz-ai/MiniMax-H3-Character-Swap-LoRA/blob/96ea3407b230b6f7df71c58c70e31df96bd7e533/examples/H3-Character-Swap-Relay-V2.api.json). Its SHA-256 matches the [Relay toolkit](https://github.com/akatz-ai/h3-relay/blob/160187b67370312146795c2e383a98ec0570a074/example_workflows/toolkit/H3-Character-Swap.api.json). The accompanying upstream license is preserved. Workers install the pinned Relay node pack from its repository. Model weights stay upstream until a user starts an authorized job.

## Photo-led input for new Vast quotes

`relay.js` reconstructs the saved graph before any rental. It keeps the V1.5 adapter, Turbo8 sampler, 24 FPS timeline, original audio and 18-frame continuation. `photo-motion.js` removes the SAM edit path, source VAE and full-video reference. A pose analysis failure never selects a legacy graph. Running leases retain their initial manifest. Old quotes require a new GPU search using the stored inputs.

The active `motion1080.1` revision generates a 1080-line frame directly in H3 at 24 FPS. Portrait and landscape output follow the aspect ratio up to a 1920-pixel long edge. Wider compositions fit inside that canvas. The original reference and target each have their own 32-pixel grid. Only joint coordinates are projected to the output. Reference conditioning keeps the native H3 down-only match policy. The first window has no first-frame guide and no resized anchor. Later windows use their own generated history. New quotes re-probe old staged inputs once and keep the original media expiry.

The photo supplies the only appearance image in every window. Its oriented pixels get temporary edge padding to the H3 grid. The worker analyzes a separate copy of the driving clip at up to 1024 pixels along the long edge. RT-DETR selects one person per frame. SDPose supplies joint and face coordinates. For best results use one visible performer in a continuous shot.

`motion_nodes.py` fits visible limb lengths to the portrait once for the shot. It carries hand and head motion, eyelid and lip apertures, local expression changes and eye direction cues into a skeleton on a blank canvas. Robust background tracks estimate camera movement. The geometry and a short camera instruction per window carry this movement to H3. Low confidence and occlusion can limit these estimates. A single image cannot specify hidden anatomy.

The native H3 Fun ControlNet Union 2.0 patch takes only the target window of pose maps. The longer conditioning length includes 17 preceding context frames for continuation. Relay removes those 17 from the sampled latent. The one shared boundary frame is discarded on assembly. Previous appearance comes from generated history. RIFE runs on the assembled sequence with the original 60 FPS settings. The encoder discards only grid padding. The new output has even sides and H.264 4:2:0. Previous photo-grid leases preserve their own alignment.

## GPU selection

Search broad free-transfer inventory, including shorter availability. Partition full pages within a request budget. Expose partial results, the number excluded by memory and the gain relative to the previous VRAM formula on the same grid. The first eligible profile is a provisional 24 GB per card with normal offload and the upstream 17 GiB sampling workspace. Sample device usage per phase. A comparable out-of-memory failure on the same host is a reason to skip that configuration until superseded by a successful run.

Compare time through verified delivery and cost through release, including disk. Score eligible offers using the duration targets. At 15 seconds, an extra cent must save at least two minutes. Keep the cheapest and quickest alternatives visible. A suggested change of limits only fills the form. A fresh search and separate explicit rental action are required.

## Verification

Pinned SDPose and ControlNet files are verified on download. Cost and memory for an unmeasured GPU are projections. Motion samples are kept separate from SAM timings. The CPU checks cover the graph, rasterizer, camera, expression timing, temporal shapes, raw pixels, delivery, and GPU eligibility. A render is still required to judge appearance, facial acting, camera accuracy, and actual resource use.
