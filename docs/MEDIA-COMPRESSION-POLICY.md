# BankResaneh media optimization — Main preview first iteration

## Scope and safety
- Introduced on a branch based on Main and intended for the existing Main Preview Worker.
- Uses the existing central D1 and existing B2 binding. No new database, bucket, Worker or storage namespace.
- Manager switch is OFF by default. Existing B2 objects are never rewritten.
- Do not enable for production use until the limitations below are resolved and a real upload/read test is completed.

## Images
- Current browser implementation performs lossless DEFLATE recompression for static PNG only.
- It preserves pixel width/height and verifies decoded pixel bytes are identical.
- JPEG, WebP, GIF/APNG, AVIF, HEIC, TIFF, SVG and other formats are passed through unchanged.
- If PNG optimization does not reduce bytes or cannot be verified, the original is passed through. This is best-effort compression, not an optimized-only storage guarantee.
- No image resizing, cropping or rotation is performed.

## Video
- Browser FFmpeg creates H.264 MP4 and checks dimensions, duration, decoded frame count, frame rate, audio presence/decode and aligned SSIM.
- Current browser input ceiling is 200 MiB, a known limitation before broad release.
- Branded social clips are not encoded a second time.
- Real iOS and long-clip performance still require benchmarking; multi-pass verification can be slow.

## Covered upload paths in this first iteration
- Central gallery/media upload, profile avatar and report logo client uploads consult the same D1 switch.
- External image URL imports can be prepared through a transient read endpoint and optimized in the browser when the setting is enabled.
- Existing records and media objects are not modified.

## Acceptance checks
1. Confirm switch is OFF on Main Preview before testing.
2. Upload PNG and compare exact pixel dimensions and decoded pixel bytes; verify output is smaller when possible.
3. Upload JPEG/WebP and confirm unchanged behavior in this iteration.
4. Test video under 200 MiB: verify duration, dimensions, frame count, audio and SSIM; record processing time.
5. Verify the resulting object is readable from the same existing B2 bucket and metadata is registered in the same existing D1.
6. This iteration does not satisfy optimized-only permanent storage or unrestricted file-size requirements.
