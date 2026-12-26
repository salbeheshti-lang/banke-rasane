# BankResaneh media compression policy

## Non-negotiable storage rule

The permanent B2 object is the optimized output only. The original upload may exist transiently in the browser or request memory while conversion and validation run, but it must never be written to B2, D1 BLOB storage, a local archive, or a permanent fallback location. Temporary processing buffers are discarded after the optimized object is verified and registered.

Existing B2 objects are not rewritten by this feature. The switch applies to new uploads only.

## Reversion switch

D1 key: `media_optimization`

- `enabled=false` is the safe initial default and preserves today's upload path.
- `enabled=true` opts new image/video uploads into the optimized-only pipeline.
- Authenticated upload clients may read the non-sensitive flag; only the manager or an admin with `manage_settings` may change it.
- Every change is recorded in `activity_log`.
- Disabling the switch returns subsequent uploads to the current unoptimized path; it does not restore originals for already optimized objects.

## Scope and required ingress coverage

The switch covers only `images`, `videos`, and `social-videos`:
1. Central multipart media uploads.
2. External image URL imports and uploaded gallery images.
3. Profile avatars.
4. Shared report logos.
5. Regular video uploads and the already-branded social-video output.

PDFs, documents, genre attachments, database backups and other non-media categories retain their existing upload path and bytes. The feature must not reject or rewrite these categories.

When enabled, direct presigned B2 upload reservations for the covered media categories are blocked. If the setting is enabled after a direct-upload reservation was created, completion verifies reservation ownership, deletes the transient B2 object, removes the reservation and rejects registration.

## Processing and validation

1. Convert in a supported browser processing environment before the permanent B2 PUT.
2. Validate actual output signatures, decodability, dimensions, duration, frame rate, audio presence, and checksum.
3. Reject conversion output that fails validation; never silently upload the original while optimization is enabled.
4. Upload only optimized bytes to B2, verify those exact bytes, and register only their MIME, size and SHA-256 in D1.
5. Delete transient input buffers and temporary FFmpeg files on both success and failure.
6. Social clips already produced by the official branded H.264 pipeline bypass a second lossy encode and must carry the `bankresaneh-social-v1` marker.
7. Test iOS Safari, desktop Chromium, PWA and Electron clients. Do not enable the switch in production until acceptance tests pass.

## Quality constraints

- Images: static JPG, PNG and WebP are converted to WebP with unchanged pixel dimensions, preserved alpha, and sampled PSNR of at least 40 dB.
- Animated GIF, APNG and animated WebP, plus AVIF, are preserved byte-for-byte as explicit compatibility exceptions. They are signature-checked at the server and are not flattened or re-encoded. This avoids breaking animation or browser-specific AVIF decoding; these exception formats are not claimed as compressed.
- Other unsupported image formats fail with a clear validation message before any permanent upload.
- Video: inputs above 200 MB are rejected by the browser processor. Output is H.264 MP4; source/output video and audio streams are decoded for validation. Frame count and audio presence must match, average frame-rate drift must remain within 0.5%, dimensions/orientation and duration must be preserved, and aligned SSIM must be at least 0.96.
- Audio fidelity itself is not scored; the pipeline verifies audio presence and successful decoding.
- Lossy compression cannot guarantee bit-identical quality. Never promise lossless output from a lossy codec.

## Current implementation boundary

The manager-controlled switch, browser processors, central upload gates and contract tests are implemented on the feature branch. Animated GIF/APNG/WebP and AVIF compatibility exceptions preserve original bytes; static supported images and eligible videos are optimized. The switch remains off by default. This is not permission to deploy or enable the feature: final CI, live browser acceptance and a real isolated-B2 upload/read/checksum test must pass first.
