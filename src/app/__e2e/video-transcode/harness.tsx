'use client';

import { useState } from 'react';
import { transcodeAndBrandSocialVideo } from '@/lib/video-transcode-client';

export default function BrowserVideoTranscodeHarness() {
  const [file, setFile] = useState<File | null>(null);
  const [status, setStatus] = useState('waiting');
  const [downloadUrl, setDownloadUrl] = useState('');
  const [downloadName, setDownloadName] = useState('');
  const [outputSize, setOutputSize] = useState(0);

  const run = async () => {
    if (!file) return;
    setStatus('processing');
    setDownloadUrl('');
    try {
      const output = await transcodeAndBrandSocialVideo(file, { durationSeconds: 1 });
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
      <input
        data-testid="video-source"
        type="file"
        accept="video/*"
        onChange={event => setFile(event.target.files?.[0] || null)}
      />
      <button data-testid="convert-video" type="button" disabled={!file || status === 'processing'} onClick={run}>
        Convert MP4
      </button>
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
