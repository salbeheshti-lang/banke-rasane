# BankResaneh media optimization — Main implementation status

## Scope and safety
- Uses the existing Main Worker, central D1 and production B2 bucket; no separate database, bucket or storage namespace is created.
- The manager-controlled switch is OFF by default in code. The current Main D1 setting was found enabled during the 2027-01-02 read-only audit.
- Existing B2 objects are never rewritten by this upload-time optimizer.
- The current policy is best-effort optimization with original-file fallback; it does not yet guarantee that every uploaded object is transformed or smaller.

## Images
- Static PNG files first receive lossless DEFLATE recompression with decoded scanline bytes and pixel dimensions verified.
- If lossless PNG recompression does not reduce size, supported static raster formats (including JPEG, AVIF and non-animated GIF) may be converted to WebP when the browser supports decoding and encoding.
- Converted images preserve the exact decoded width and height and replace the input only when the output is valid and smaller.
- Existing WebP files are not re-encoded. Animated GIF/APNG/WebP/AVIF and JPEG files with non-default EXIF orientation are passed through unchanged to avoid losing animation or changing displayed dimensions/orientation.
- If the browser cannot decode/encode a supported source or cannot produce a smaller valid output, the original is passed through. This is not an optimized-only storage guarantee.
- No image resizing, cropping or rotation is performed.

## Video
- When optimization is enabled, browser FFmpeg converts accepted video to H.264 MP4 and validates dimensions, duration, decoded frame count, frame rate, audio presence/decode and SSIM.
- The optimization path currently supports input files up to 200 MiB and clips up to 60 seconds. Multi-pass verification can be slow, particularly for long clips.
- When the manager switch is OFF, the client now returns the original video immediately without metadata parsing, FFmpeg initialization or compression-only duration limits. This preserves the existing uncompressed upload behavior.
- Branded social clips are not encoded a second time.

## Covered upload paths in this iteration
- Central gallery/media upload, profile avatar and report-logo client uploads consult the same D1 switch.
- External image URL imports can be prepared through a transient read endpoint and optimized in the browser when the setting is enabled.
- Existing records and media objects are not modified.

## Remaining release gaps
1. The current original-file fallback means optimized-only permanent storage is not yet guaranteed.
2. Video optimization remains limited to 200 MiB and 60 seconds when enabled, and its multi-pass validation needs performance improvement.
3. Real iOS and long-clip performance still require benchmarking.
4. A real upload/read test must verify that the resulting object is readable from the same existing production B2 bucket and its metadata is registered in the same D1.

## Acceptance checks
1. Confirm the current manager switch state before testing.
2. Upload PNG and compare exact pixel dimensions and decoded pixel bytes; verify output is smaller when possible.
3. Upload static JPEG/AVIF/GIF and confirm WebP conversion when supported, with dimensions preserved.
4. Upload animated image formats and EXIF-rotated JPEG and confirm they remain visually intact.
5. Test video under the enabled-mode limits: verify duration, dimensions, frame count, audio and SSIM; record processing time.
6. With the switch OFF, confirm accepted videos and images bypass optimization and retain the prior upload behavior.
7. Verify the resulting object is readable from the same existing B2 bucket and metadata is registered in the same D1.
