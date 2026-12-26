# BankResaneh media compression policy

## Non-negotiable storage rule

The permanent B2 object is the optimized output only. The original upload may exist transiently in the browser or request memory while conversion and validation run, but it must never be written to B2, D1 BLOB storage, a local archive, or a permanent fallback location. Temporary processing buffers are discarded after the optimized object is verified and registered.

Existing B2 objects are not rewritten by this feature. The switch applies to new image/video uploads only; PDFs, documents, backups and other non-media categories retain their existing upload path.

## Reversion switch

D1 key: `media_optimization`

- `enabled=false` is the safe initial default and preserves today's upload path until all compression routes and acceptance tests are complete.
- `enabled=true` opts new uploads into the optimized-only pipeline.
- Only the manager or an admin with `manage_settings` may read or change the switch.
- Every change is recorded in `activity_log`.
- Disabling the switch returns subsequent uploads to the current unoptimized path; it does not restore originals for already optimized objects.

## Required pipeline before enabling

1. Cover every production D1/B2 media ingress: multipart media, direct image import, profile avatar, report logo, and any video upload path.
2. Convert in a supported processing environment before the B2 PUT.
3. Validate output signature, decodability, dimensions, duration, frame rate, audio presence, and checksum.
4. Reject conversion output that fails validation; never silently upload the original while optimization is enabled.
5. Upload only the optimized bytes to B2, verify those exact bytes, and register only their MIME, size and SHA-256 in D1.
6. Delete transient input buffers and temporary FFmpeg files on both success and failure.
7. Test iOS Safari, desktop Chromium, PWA and Electron clients. Do not deploy or enable the switch until those tests pass.

## Quality constraints

- Images: preserve pixel dimensions and alpha; use a high-quality WebP encode. Animated GIF handling must preserve animation or be rejected while optimization is enabled; never flatten it silently.
- Video: do not use the existing 30-second social-clip profile for archive media. Preserve source dimensions, frame rate, rotation/orientation, and audio; use quality-based encoding and verify the resulting media. H.264 is the compatibility baseline unless HEVC is independently proven across supported clients.
- Lossy compression cannot guarantee bit-identical quality. Define and test measurable quality floors before enabling; never promise lossless output from a lossy codec.

## Current implementation boundary

The isolated QA-preview branch now connects the manager-controlled D1 switch to the browser processors and the covered media ingress routes. The switch remains off by default. The current processors enforce these measurable checks before upload:

- Images: decoded output, unchanged pixel dimensions, sampled PSNR of at least 40 dB, and preserved alpha values. Static JPG/PNG/WebP are supported; animated GIF/APNG/WebP and AVIF are rejected rather than flattened.
- Regular video uploads: complete source/output video decode, complete audio decode when an audio stream exists, unchanged decoded frame count, frame-rate drift no greater than 0.5%, unchanged dimensions/orientation, duration drift within the configured tolerance, preserved audio presence, and SSIM of at least 0.96. Output is H.264 MP4. Inputs above 200 MB are rejected.
- Social clips: the existing `transcodeAndBrandSocialVideo` pipeline already produces branded H.264 MP4 at its established output profile. The central uploader does not apply a second lossy encode to these preprocessed clips; the client requires the exact branded output filename, and the server checks the MP4 container signature, the `bankresaneh-social-v1` metadata marker, and SHA-256 before registration.
- Scope: only `images`, `videos`, and `social-videos` are covered. PDFs, documents, backups and other non-media categories are unchanged.
- Server: optimized MIME/container signatures and SHA-256 are checked before registration. Direct presigned B2 uploads are disabled while the switch is on. A rejected in-flight direct upload is deleted only after its reservation is verified as belonging to the caller.

These checks are quality gates, not a claim of lossless output. Audio fidelity itself is not scored. The browser/FFmpeg WASM path still requires live acceptance testing on iOS Safari, desktop Chromium, PWA and Electron before the switch is enabled in a real environment. The feature branch has not been merged or deployed to existing QA or Main.
