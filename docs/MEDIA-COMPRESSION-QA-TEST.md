# QA test checklist — media optimization

1. Sign in to the existing isolated QA Worker.
2. Open Settings → Media compression and verify the default is Off.
3. Enable the switch as manager; verify an admin without `manage_settings` cannot change it.
4. Upload a static PNG and compare source/output pixel width, height and decoded pixels; confirm the B2 object is smaller when the DEFLATE candidate is smaller.
5. Upload JPEG, WebP and animated GIF; confirm original format, dimensions and animation are preserved and only one object is stored.
6. Upload a video with audio and a silent video; confirm output is MP4, smaller, same dimensions, duration, decoded frame count, frame rate and audio presence. Reject outputs failing SSIM >= 0.96.
7. Upload a branded social clip; confirm no second lossy encode is performed.
8. Test external image URL import, gallery file import, profile avatar and report logo.
9. Read every uploaded object back from B2 and verify its recorded SHA-256.
10. Disable the switch and verify new uploads return to the existing unoptimized path; existing media must remain unchanged.
11. Repeat in desktop Chromium, mobile Safari/PWA and Electron where available.
