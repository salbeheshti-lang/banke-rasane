// Desktop bridge — typed access to the Electron preload API (بانک رسانه).
//
// The bridge exists ONLY inside the packaged desktop (EXE) build, where
// electron/preload.js exposes a narrow contextBridge surface for the
// central-server settings. In the browser and hosted previews every helper
// below degrades gracefully to null / a no-op result, so callers never need
// to branch on the environment beyond an optional check.
//
// NOTE: the shipped desktop UX for this feature is the NATIVE settings
// window (منوی ویندوز ← اتصال به سرور مرکزی…, see electron/central-server.html).
// This typed module exists so the in-app web UI (settings «سرور» tab, login
// indicator) can adopt the same bridge later without new infrastructure —
// deliberately NOT wired into page.tsx in this patch to keep zero merge
// conflicts with the then-open PR #137 (which rewrites page.tsx/api.ts).

export interface CentralServerConfig {
  /** True when this installation is tied to a shared central API. */
  active: boolean;
  /** The central API origin (e.g. https://api.example.com), null in local mode. */
  url: string | null;
  /** The last central origin ever configured — used to revert stale state. */
  lastCentralUrl?: string | null;
  updatedAt?: string | null;
}

export interface CentralServerSaveResult {
  ok: boolean;
  active?: boolean;
  url?: string | null;
  lastCentralUrl?: string | null;
  requiresRestart?: boolean;
  error?: string;
}

export interface CentralServerTestResult {
  ok: boolean;
  status?: string;
  showsCount?: number | null;
  url?: string;
  error?: string;
}

interface DesktopBridgeApi {
  getCentralServerSync(): CentralServerConfig | null;
  getCentralServer(): Promise<{ ok: boolean } & CentralServerConfig>;
  setCentralServer(url: string): Promise<CentralServerSaveResult>;
  testCentralServer(url?: string): Promise<CentralServerTestResult>;
  checkForUpdates?(): Promise<{ ok?: boolean; started?: boolean; error?: string }>;
}

declare global {
  interface Window {
    bankresanehDesktop?: DesktopBridgeApi;
  }
}

export function getDesktopBridge(): DesktopBridgeApi | null {
  if (typeof window === 'undefined') return null;
  return window.bankresanehDesktop || null;
}

export function hasDesktopBridge(): boolean {
  return getDesktopBridge() !== null;
}

/**
 * Synchronous central-server read for the app bootstrap path. MUST be used
 * before the first auth probe so localStorage `server_url` can be repaired
 * in the same tick (a mismatched probe would validate the token against the
 * wrong backend). Returns null outside the desktop build.
 */
export function getCentralServerSync(): CentralServerConfig | null {
  const bridge = getDesktopBridge();
  if (!bridge || typeof bridge.getCentralServerSync !== 'function') return null;
  try {
    return bridge.getCentralServerSync();
  } catch {
    return null;
  }
}

export async function getCentralServerConfig(): Promise<CentralServerConfig | null> {
  const bridge = getDesktopBridge();
  if (!bridge) return null;
  try {
    const result = await bridge.getCentralServer();
    if (!result || result.ok === false) return null;
    return {
      active: !!result.active,
      url: result.url ?? null,
      lastCentralUrl: result.lastCentralUrl ?? null,
      updatedAt: result.updatedAt ?? null,
    };
  } catch {
    return null;
  }
}

export async function saveCentralServer(url: string): Promise<CentralServerSaveResult> {
  const bridge = getDesktopBridge();
  if (!bridge) return { ok: false, error: 'این قابلیت فقط در نسخهٔ دسکتاپ فعال است' };
  try {
    return await bridge.setCentralServer(url);
  } catch (error) {
    return { ok: false, error: error instanceof Error ? error.message : 'خطای نامشخص' };
  }
}

export async function testCentralServerFromMain(url?: string): Promise<CentralServerTestResult> {
  const bridge = getDesktopBridge();
  if (!bridge) return { ok: false, error: 'این قابلیت فقط در نسخهٔ دسکتاپ فعال است' };
  try {
    return await bridge.testCentralServer(url);
  } catch (error) {
    return { ok: false, error: error instanceof Error ? error.message : 'خطای نامشخص' };
  }
}
