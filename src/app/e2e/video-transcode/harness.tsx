'use client';

import { useState } from 'react';
import { transcodeAndBrandSocialVideo } from '@/lib/video-transcode-client';

export default function BrowserVideoTranscodeHarness() {
  const [file, setFile] = useState<File | null>(null);
  const [status, setStatus] = useState('waiting');
  const [downloadUrl, setDownloadUrl] = useState('');
  const [downloadName, setDownloadName] = useState('');
  const [outputSize, setOutputSize] = useState(0);
  const [mode, setMode] = useState<'standard' | 'super'>('standard');

  const run = async (nextMode: 'standard' | 'super') => {
    if (!file) return;
    setMode(nextMode);
    setStatus('processing');
    setDownloadUrl('');
    try {
      const output = await transcodeAndBrandSocialVideo(file, 0, 1, undefined, nextMode);
      const url = URL.createObjectURL(output);
      setDownloadUrl(url);
      setDownloadName(output.name || 'bankresaneh-branded.mp4');
      setOutputSize(output.size);
      setStatus('success');
    } catch (error) {
      setStatus(error instanceof Error ? error.message : String(error));
    }
  };

  return (
    <main style={{ padding: 24, color: '#111', background: '#fff', minHeight: '100vh' }}>
      <h1>Browser video transcode acceptance</h1>
      <input data-testid="video-source" type="file" accept="video/*"
        onChange={event => setFile(event.target.files?.[0] || null)} />
      <button data-testid="convert-video" type="button" disabled={!file || status === 'processing'} onClick={() => run('standard')}>
        Convert standard MP4
      </button>
      <button data-testid="convert-video-super" type="button" disabled={!file || status === 'processing'} onClick={() => run('super')}>
        Convert super-compressed MP4
      </button>
      <output data-testid="video-mode">{mode}</output>
      <output data-testid="video-status">{status}</output>
      <output data-testid="video-output-size">{outputSize}</output>
      {downloadUrl && (
        <>
          <a data-testid="video-download" href={downloadUrl} download={downloadName}>Download MP4</a>
          <video data-testid="video-preview" src={downloadUrl} controls />
        </>
      )}
    </main>
  );
}
