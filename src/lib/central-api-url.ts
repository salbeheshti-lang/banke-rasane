/**
 * Shared Cloudflare Worker API URL resolver for hosted preview and Electron.
 * Electron central mode is explicitly enabled by the native settings file;
 * no remote origin is inferred from stale localStorage values.
 */
type DesktopCentralConfig = {
  active?: boolean;
  mode?: string;
  url?: string | null;
};

function desktopCentralConfig(): DesktopCentralConfig | null {
  if (typeof window === 'undefined') return null;
  try {
    const bridge = (window as Window & {
      bankresanehDesktop?: { getCentralServerSync?: () => DesktopCentralConfig | null };
    }).bankresanehDesktop;
    return bridge?.getCentralServerSync?.() || null;
  } catch {
    return null;
  }
}

export function getDesktopCentralWorkerOrigin(): string | null {
  const config = desktopCentralConfig();
  if (!config?.active || config.mode !== 'cloudflare-worker' || !config.url) return null;
  try {
    const parsed = new URL(config.url);
    if (parsed.protocol !== 'https:' || parsed.username || parsed.password ||
        parsed.search || parsed.hash || (parsed.pathname !== '/' && parsed.pathname !== '')) return null;
    return parsed.origin;
  } catch {
    return null;
  }
}

export function isDesktopCentralWorkerEnabled(): boolean {
  return getDesktopCentralWorkerOrigin() !== null;
}

export function getCentralApiUrl(path: string): string {
  const cleanPath = path.replace(/^\\/+/, '');
  const origin = getDesktopCentralWorkerOrigin();
  const base = origin || (typeof window !== 'undefined' ? window.location.origin : '');
  return base + '/api/central/v1/' + cleanPath;
}
