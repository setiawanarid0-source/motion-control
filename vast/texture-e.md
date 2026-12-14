# Vanta Motion Control on Vast.ai

## Evidence and scope

The 10 December 2026 Turbo8 texture E recipe (#135, 4970111b) is the baseline for the direct motion route. The owner accepted the face and motion in one short result and reported progressive texture loss. The longer Relay test was a different workflow with different inputs. Neither that run nor the pose-only CPU tests establish how direct E will perform on a new pair.

Keep originalEGraph and its regression digests intact. Older rentals retain the graph and model family they leased. New quotes are compiled from immutable media. Each stored graph and all relevant dimensions, counts and links are checked against a fresh plan before offer search, order and worker delivery.

## What reaches the sampler

- Node 30 supplies the photo. Nodes 85–87 describe it once. Every ReferenceToVideo receives that description and a visual reference from 32 or 31. The centered guide at 1008 still uses the photo on the first frame.
- The driver is decoded once on the same 24 Hz clock as upload inspection. VantaEWindow supplies RGB and synchronized reference audio, preserving the driver framing. No pose detector, masks or ControlNet enter this path.
- Each 124-frame sampler uses the original Ref2VA, Turbo8, Akatz V1.5, 6/3 shifts, eight steps, CFG 1 and er_sde. A continuation starts 119 frames later. MotionContext pins five frames from the previous latent. The continuation audio guide starts after that context. Silent inputs omit the audio links.
- A full window needs no duplicate 125th frame. A short last window repeats its final frame only up to 124 for H3. VantaStoreSegment cuts the filler and overlap from the output. The sampling budget still counts 124 per window.
- RIFE receives the native crop. The existing encoder uses source audio and writes 60 FPS without spatial enhancement. The longest output side is capped at 1920. Very long photo ratios are fitted inside that canvas. The reference image may be resampled for H3 conditioning.

## Timed photo guides

[Akatz character swap tool](https://github.com/akatz-labs/h3-character-swap-tool/tree/e4a764e053424c9156325fa8d9eb3957ff27c59c) distinguishes timeline guides from picture references. This route adapts that distinction to two inputs. The automatic matching rule is specific to Vanta. It uses no paid editing service.

A second AddGuide may use only the uploaded photo at a near-identical return after movement. The test compares small luminance tiles at three consecutive timestamps, checks aspect ratio and excludes joins, the first 36 frames of a segment and the last 12. At most one extra guide per window is connected after the original conditioning, never in place of context or reference video. This conservative visual comparison cannot verify identity or expression. Most different-subject pairs will skip it. No texture gain has been established. Inspect guideFrames in the job specification to tell whether a guide actually ran.

## Regression checks

Run node --test scripts/test-vast-studio.mjs and npm run check. The runtime CPU check exercises the actual decode and seam split without model weights. Keep the time/cost preference tests, transfer checks, bills and rental limits separate from visual changes. A passed graph check does not establish visual quality, peak VRAM or completion time.

For a separately approved visual comparison, hold the media and seeds fixed. Review native H3 and RIFE at the start, during smiles and blinks, before and after each join, and at the end. Judge face, body, outfit, texture, movement and camera separately. Record the active revision and guide indices with each result.
