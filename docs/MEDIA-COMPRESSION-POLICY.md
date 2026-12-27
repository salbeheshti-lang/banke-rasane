# BankResaneh media optimization policy

- Existing B2 objects are never rewritten by this feature.
- The D1 setting `media_optimization` is off by default and applies only to new uploads.
- When enabled, static PNG images are recompressed only through a lossless DEFLATE-stream operation. Decoded scanline bytes, image dimensions and non-IDAT chunks are verified before accepting a smaller candidate.
- JPEG, WebP, GIF, APNG, AVIF, HEIC, TIFF, SVG and other formats are preserved byte-for-byte until a separately verified lossless encoder exists. If optimization is unavailable, invalid, or not smaller, the source bytes are used as the single stored object; no duplicate original archive copy is retained.
- Image dimensions are never resized, cropped, or rotated by this feature.
- Archive video is converted to H.264 MP4 only when the optimizer validates dimensions, duration, frame count, frame-rate drift, audio presence/decode and aligned SSIM >= 0.96. A branded social clip is never encoded a second time.
- PDFs, documents, backups and existing B2 objects are not modified.
- Turning the manager switch off affects future uploads only.
- QA acceptance includes browser optimizer contracts, actual video quality checks, B2 upload/read and PWA/Electron browser coverage.
