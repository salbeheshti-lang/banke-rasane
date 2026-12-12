import { test, expect } from '@playwright/test';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import ffmpegPath from 'ffmpeg-static';

test('browser FFmpeg produces a playable branded MP4 using the official logo assets', async ({ page }) => {
  test.setTimeout(240_000);
  if (!ffmpegPath) throw new Error('ffmpeg-static did not provide a platform binary.');

  const workDir = mkdtempSync(join(tmpdir(), 'bankresaneh-browser-transcode-'));
  const inputPath = join(workDir, 'source.mp4');
  const outputPath = join(workDir, 'branded.mp4');
  try {
    const generated = spawnSync(ffmpegPath, [
      '-hide_banner', '-loglevel', 'error',
      '-f', 'lavfi', '-i', 'testsrc=size=320x240:rate=15',
      '-f', 'lavfi', '-i', 'sine=frequency=440:sample_rate=44100',
      '-t', '1',
      '-c:v', 'libx264', '-preset', 'ultrafast', '-pix_fmt', 'yuv420p',
      '-c:a', 'aac', '-b:a', '64k', '-movflags', '+faststart',
      inputPath,
    ], { encoding: 'utf8' });
    expect(generated.status, generated.stderr || generated.stdout).toBe(0);

    await page.goto('/e2e/video-transcode');
    await page.locator('[data-testid="video-source"]').setInputFiles(inputPath);
    await page.locator('[data-testid="convert-video"]').click();
    const status = page.locator('[data-testid="video-status"]');
    await expect.poll(async () => {
      const value = (await status.textContent()) || '';
      return value === 'success' || (value && value !== 'waiting' && value !== 'processing') ? value : null;
    }, { timeout: 180_000 }).not.toBeNull();
    await expect(status).toHaveText('success');
    await expect(page.locator('[data-testid="video-output-size"]')).not.toHaveText('0');

    const [download] = await Promise.all([
      page.waitForEvent('download'),
      page.locator('[data-testid="video-download"]').click(),
    ]);
    await download.saveAs(outputPath);
    expect(statSync(outputPath).size).toBeGreaterThan(1000);

    const probe = spawnSync(ffmpegPath, ['-hide_banner', '-v', 'error', '-i', outputPath, '-f', 'null', '-'], { encoding: 'utf8' });
    expect(probe.status, probe.stderr || probe.stdout).toBe(0);
  } finally {
    rmSync(workDir, { recursive: true, force: true });
  }
});
