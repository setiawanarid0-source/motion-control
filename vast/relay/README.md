# Akatz V1.5 Motion Control with H3 Relay

The immutable comparison fixture comes from the original [Akatz video release](https://huggingface.co/akatz-ai/MiniMax-H3-Character-Swap-LoRA/blob/96ea3407b230b6f7df71c58c70e31df96bd7e533/examples/H3-Character-Swap-Relay-V2.api.json). Its SHA-256 matches the [Relay toolkit](https://github.com/akatz-ai/h3-relay/blob/160187b67370312146795c2e383a98ec0570a074/example_workflows/toolkit/H3-Character-Swap.api.json). The accompanying upstream license is preserved. Workers install the pinned Relay node pack from its repository. Model weights stay upstream until a user starts an authorized job.

## Photo-led input for new Vast quotes

`relay.js` reconstructs the saved graph before any rental. It keeps the V1.5 adapter, Turbo8 sampler, 24 FPS timeline, original audio and 18-frame continuation. `photo-motion.js` removes the SAM edit path, source VAE and full-video reference. A pose analysis failure never selects a legacy graph. Running leases retain their initial manifest. Old quotes require a new GPU search using the stored inputs.

The photo supplies the only appearance image in every window. Its oriented pixels get temporary edge padding to the H3 grid. The worker analyzes a separate copy of the driving clip at up to 1024 pixels along the long edge. RT-DETR selects one person per frame. SDPose supplies joint and face coordinates. For best results use one visible performer in a continuous shot.

`motion_nodes.py` fits visible limb lengths to the portrait once for the shot. It carries hand and head motion, eyelid and lip apertures, local expression changes and eye direction cues into a skeleton on a blank canvas. Robust background tracks estimate camera movement. The geometry and a short camera instruction per window carry this movement to H3. Low confidence and occlusion can limit these estimates. A single image cannot specify hidden anatomy.

The native H3 Fun ControlNet Union 2.0 patch takes only the target window of pose maps. The longer conditioning length includes 17 preceding context frames for continuation. Relay removes those 17 from the sampled latent. The one shared boundary frame is discarded on assembly. Previous appearance comes from generated history. RIFE runs on the assembled sequence with the original 60 FPS settings. The encoder discards only grid padding. Odd dimensions use H.264 4:4:4 and can limit player compatibility.

## Verification

Pinned SDPose and ControlNet files are verified on download. Cost and memory for an unmeasured GPU are projections. Motion samples are kept separate from SAM timings. The CPU checks cover the graph, rasterizer, camera, expression timing, temporal shapes, raw pixels, delivery, and GPU eligibility. A render is still required to judge appearance, facial acting, camera accuracy, and actual resource use.
