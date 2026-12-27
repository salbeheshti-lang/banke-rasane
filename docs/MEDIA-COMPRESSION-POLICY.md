# BankResaneh image and media optimization policy

## Image rules — mandatory

- Never resize, downscale, crop, rotate, or change the pixel width/height of an uploaded image.
- Never use lossy JPEG/WebP quality conversion for the image optimization feature.
- The Cloudflare browser path may recompress static PNG files by changing only the DEFLATE representation of the PNG IDAT stream. The decompressed scanline bytes must be byte-for-byte identical; IHDR dimensions and every non-IDAT chunk remain unchanged.
- The candidate is accepted only when the complete file is smaller and its recompressed stream successfully decompresses to exactly the same bytes.
- JPEG, WebP, GIF, APNG, AVIF, HEIC, TIFF, SVG and other formats are preserved byte-for-byte unless a separate lossless implementation is added and verified.
- If the browser lacks the required API, parsing/encoding fails, validation fails, or the candidate is not smaller, upload the original image. Do not block a valid upload because compression did not help.
- Profile avatars, report logos, gallery uploads, external imports and legacy desktop image paths must follow the same no-resize/no-lossy rule.

## Storage behavior

- Existing B2 objects are never rewritten by this feature.
- The D1 setting `media_optimization` is off by default and applies only to new uploads.
- When enabled, PNG lossless recompression is attempted. If it produces a smaller byte-identical pixel stream, that PNG is stored; otherwise the original source bytes are stored.
- Disabling the switch returns subsequent uploads to the normal source-byte path.
- PDFs, documents, backups and other non-image categories are unchanged.

## Video behavior

Video processing is separate from the image rule. The current pipeline remains H.264 MP4 with checks for dimensions/orientation, duration, frame count, frame-rate drift, audio presence/decode and aligned SSIM >= 0.96. Branded social clips continue to bypass a second lossy encode. The image policy does not claim that video encoding is lossless.

## Acceptance tests

1. Input and output image pixel dimensions must match exactly.
2. PNG decoded scanline bytes must match byte-for-byte.
3. No image path may call resize, downscale, crop, or lossy canvas/WebP encoding as part of this feature.
4. A candidate is stored only when it is smaller than the original and the lossless verification passes.
5. If any step cannot be verified or no size reduction occurs, the original is uploaded successfully.
6. Test iOS Safari, desktop Chromium, PWA and Electron clients.
7. Test a real isolated D1/B2 upload/read before considering any production release.

## Isolated preview

- Branch: `feat/media-compression-qa-preview-2026-12-26`
- PR: #354 (draft, unmerged).
- Dedicated Worker: `bankresaneh-media-compression-preview`
- Dedicated D1: `bankresaneh-media-preview-20261226`
- Dedicated B2 bucket name expected by the workflow: `bankresaneh-media-compression-preview`
- The preview deployment has not been run. Confirm the dedicated B2 bucket exists before deploying.
- Main and existing QA resources are not targeted.

Preview deployment trigger: the isolated media-compression preview is deployed only from the dedicated `media-preview` Wrangler environment after all CI checks pass. This does not deploy Main or the existing QA environment.


## Browser video-transcode diagnostics

- The browser FFmpeg pipeline retains a bounded tail of FFmpeg warning/error messages and surfaces it when encoding exits unsuccessfully.
- The requested clip duration is controlled by the explicit output `-t` value; audio/overlay shortest-stream flags are not used to truncate the clip.
