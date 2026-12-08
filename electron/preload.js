/* eslint @typescript-eslint/no-require-imports: off */
// Preload bridge — بانک رسانه desktop.
//
// Exposes a minimal, explicitly-allow-listed API to the renderer through
// contextBridge, and — on the main application origin only — repairs the
// browser-side `server_url` BEFORE any page script (including React
// hydration) gets a chance to run.
//
// Security posture is unchanged: nodeIntegration stays off, the renderer is
// sandboxed, contextIsolation stays on. Only these four functions cross the
// boundary, and every one of them is a narrow central-server operation.

'use strict';

const { contextBridge, ipcRenderer } = require('electron');

contextBridge.exposeInMainWorld('bankresanehDesktop', {
  // Synchronous read (main-process file read, tiny) for bootstrap paths.
  getCentralServerSync: () => {
    try {
      return ipcRenderer.sendSync('central-server:get-sync');
    } catch {
      return null;
    }
  },
  getCentralServer: () => ipcRenderer.invoke('central-server:get'),
  setCentralServer: (url) => ipcRenderer.invoke('central-server:set', url),
  testCentralServer: (url) => ipcRenderer.invoke('central-server:test', url),
  chooseStorageDirectory: () => ipcRenderer.invoke('central-server:choose-storage'),
  setStorageRoot: (path) => ipcRenderer.invoke('central-server:set-storage', path),
});

// ── Boot-time server_url repair (main application origin only) ────────────
// Runs during preload — strictly before the Next.js bundle hydrates — so the
// first /api/auth/me probe and every archive request hit the intended
// backend:
//   • central mode active + localStorage lost/cleared  → re-apply the central
//     origin (the session token is invalidated, exactly like the SPA's own
//     setApiBase does on a server change);
//   • machine switched back to local + stale central URL still stored →
//     remove it so the app falls back to the local archive.
// Fully defensive: any failure degrades silently — the native settings
// window re-applies the selection on save anyway.
try {
  if (typeof window !== 'undefined' && typeof localStorage !== 'undefined' &&
      (window.location.protocol === 'http:' || window.location.protocol === 'https:')) {
    const config = ipcRenderer.sendSync('central-server:get-sync');
    const normalize = (value) => String(value || '').replace(/\/+$/, '');
    const stored = normalize(localStorage.getItem('server_url'));
    if (config && config.active && config.url) {
      const target = normalize(config.url);
      if (stored !== target) {
        localStorage.setItem('server_url', target);
        localStorage.removeItem('bankresaneh_token');
      }
    } else if (config && !config.active && config.lastCentralUrl) {
      const previous = normalize(config.lastCentralUrl);
      if (previous && stored === previous) {
        localStorage.removeItem('server_url');
        localStorage.removeItem('bankresaneh_token');
      }
    }
  }
} catch { /* never let the repair break page loading */ }
