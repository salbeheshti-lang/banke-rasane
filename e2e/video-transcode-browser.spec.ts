import { test, expect } from '@playwright/test';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import ffmpegPath from 'ffmpeg-static';

test('browser FFmpeg normal and super modes preserve duration while super mode reduces output size', async ({ page }) => {
  test.setTimeout(360_000);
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
    const status = page.locator('[data-testid="video-status"]');
    const runAndDownload = async (button: string, destination: string) => {
      await page.locator(button).click();
      await expect.poll(async () => {
        const value = (await status.textContent()) || '';
        return value === 'success' || (value && value !== 'waiting' && value !== 'processing') ? value : null;
      }, { timeout: 180_000 }).not.toBeNull();
      await expect(status).toHaveText('success');
      const [download] = await Promise.all([
        page.waitForEvent('download'),
        page.locator('[data-testid="video-download"]').click(),
      ]);
      await download.saveAs(destination);
      expect(statSync(destination).size).toBeGreaterThan(1000);
    };

    await runAndDownload('[data-testid="convert-video"]', outputPath);
    const standardSize = statSync(outputPath).size;
    await runAndDownload('[data-testid="convert-video-super"]', join(workDir, 'super.mp4'));
    const superPath = join(workDir, 'super.mp4');
    const superSize = statSync(superPath).size;
    expect(superSize).toBeLessThan(standardSize);

    const probeStandard = spawnSync(ffmpegPath, ['-hide_banner', '-i', outputPath, '-f', 'null', '-'], { encoding: 'utf8' });
    const probeSuper = spawnSync(ffmpegPath, ['-hide_banner', '-i', superPath, '-f', 'null', '-'], { encoding: 'utf8' });
    expect(probeStandard.status, probeStandard.stderr || probeStandard.stdout).toBe(0);
    expect(probeSuper.status, probeSuper.stderr || probeSuper.stdout).toBe(0);
    const durationFromLog = (log: string) => {
      const match = log.match(/Duration:\\s*(\\d+):(\\d+):(\\d+(?:\\.\\d+)?)/);
      if (!match) throw new Error('FFmpeg duration metadata missing');
      return Number(match[1]) * 3600 + Number(match[2]) * 60 + Number(match[3]);
    };
    expect(Math.abs(durationFromLog(probeStandard.stderr) - durationFromLog(probeSuper.stderr))).toBeLessThan(0.05);
  } finally {
    rmSync(workDir, { recursive: true, force: true });
  }
});
