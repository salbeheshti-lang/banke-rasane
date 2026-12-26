// API client for BankResaneh API
import { optimizeCentralMediaFile } from '@/lib/media-optimization-client';
import { centralChangePassword, centralLogin, deriveCentralPasswordCredential } from '@/lib/central-auth-client';
import { getCentralApiUrl, getDesktopCentralWorkerOrigin, isDesktopCentralWorkerEnabled } from '@/lib/central-api-url';

const TOKEN_KEY = 'bankresaneh_token';
const USER_CACHE_KEY = 'bankresaneh_user';
const SERVER_URL_SOURCE_KEY = 'bankresaneh_server_url_source';

const CANONICAL_IMAGE_EXTENSIONS: Record<string, string> = {
  'image/jpeg': 'jpg', 'image/png': 'png', 'image/webp': 'webp', 'image/avif': 'avif',
};

async function normalizeImageFileForOptimization(file: File): Promise<File> {
  const declared = String(file.type || '').split(';')[0].trim().toLowerCase();
  const header = new Uint8Array(await file.slice(0, 32).arrayBuffer());
  let detected = declared === 'image/jpg' || declared === 'image/pjpeg' ? 'image/jpeg'
    : declared === 'image/x-png' ? 'image/png' : declared;
  if (header[0] === 0xff && header[1] === 0xd8) detected = 'image/jpeg';
  else if (header[0] === 0x89 && header[1] === 0x50 && header[2] === 0x4e && header[3] === 0x47) detected = 'image/png';
  else if (header[0] === 0x52 && header[1] === 0x49 && header[2] === 0x46 && header[8] === 0x57 &&
      String.fromCharCode(...header.slice(8, 12)) === 'WEBP') detected = 'image/webp';
  else if (header[0] === 0x66 && header[1] === 0x74 && header[2] === 0x79 && header[3] === 0x70 &&
      /^(?:avif|avis)$/.test(String.fromCharCode(...header.slice(8, 12)).toLowerCase())) detected = 'image/avif';
  const extension = CANONICAL_IMAGE_EXTENSIONS[detected];
  if (!extension) return file;
  const nextName = file.name.replace(/\.[^.]+$/, '') + '.' + extension;
  if (detected === declared && nextName === file.name) return file;
  return new File([file], nextName, { type: detected, lastModified: file.lastModified });
}


export function usesCentralApi(): boolean { return (isHostedPreview() && !getStoredApiBase()) || isDesktopCentralWorkerEnabled(); }
export function getApiFeatureUrl(legacyPath: string, centralPath: string): string {
  return getApiUrl(usesCentralApi() ? centralPath : legacyPath);
}

function isHostedPreview(): boolean {
  if (typeof window === 'undefined') return false;
  const hostname = window.location.hostname.toLowerCase();
  const isPreviewHost = hostname.endsWith('.workers.dev');
  return isPreviewHost && /bankresaneh-(?:visual-)?preview/i.test(hostname);
}

function configuredHostedApiBase(): string {
  return (process.env.NEXT_PUBLIC_BANKRESANEH_API_BASE || '').trim().replace(/\/+$/, '');
}

function defaultApiBase(): string {
  // Hosted Cloudflare preview must call its same-origin Worker API.
  if (isHostedPreview()) return typeof window !== 'undefined' ? window.location.origin : '';

  const configured = configuredHostedApiBase();
  if (configured) return configured;

  if (typeof window !== 'undefined') {
    const currentPort = window.location.port;
    const currentHost = window.location.hostname;
    if (currentPort === '81' || currentPort === '' || currentPort === '443' || currentHost.includes('space-z.ai')) return window.location.origin;
  }
  return 'http://127.0.0.1:3002';
}

function getStoredApiBase(): string | null {
  if (typeof window === 'undefined') return null;
  const custom = localStorage.getItem('server_url');
  if (!custom) return null;

  // Cloudflare is the canonical API host in central mode. Older browser builds
  // may have left a Render/VPS URL in server_url; that legacy value must not
  // silently switch the archive away from D1/B2. Only a URL explicitly saved
  // through the server settings UI in this build may override the Worker.
  // Electron is unaffected because isHostedPreview() is false there.
  if (isHostedPreview()) {
    if (localStorage.getItem(SERVER_URL_SOURCE_KEY) !== 'manual') return null;
    try {
      const saved = new URL(custom);
      const isRenderHost = saved.hostname === 'onrender.com' || saved.hostname.endsWith('.onrender.com');
      if (isRenderHost || saved.origin === window.location.origin ||
          (saved.hostname.endsWith('.workers.dev') && /bankresaneh-(?:visual-)?preview/i.test(saved.hostname))) {
        return null;
      }
    } catch {
      // Keep malformed values on the existing connection-error path.
    }
  }
  return custom;
}

export function getApiBase(): string {
  // Hosted Cloudflare previews use central D1 by default, but an explicitly
  // configured server URL remains selectable for a future VPS migration.
  return getDesktopCentralWorkerOrigin() || getStoredApiBase() || defaultApiBase();
}

export function getApiUrl(path: string, baseOverride?: string): string {
  const cleanPath = path.replace(/^\/+/, '');
  const stored = getStoredApiBase();
  const selected = (usesCentralApi() ? '' : (baseOverride ?? stored ?? '')).trim();
  const base = (selected || getApiBase()).replace(/\/+$/, '');
  // Only the Space-Z gateway uses XTransformPort.
  const isGatewayHost = typeof window !== 'undefined'
    && (window.location.port === '81' || window.location.hostname.includes('space-z.ai'));
  const isCurrentGateway = typeof window !== 'undefined' && isGatewayHost && base === window.location.origin;
  if (isCurrentGateway) {
    const separator = cleanPath.includes('?') ? '&' : '?';
    return base + '/' + cleanPath + separator + 'XTransformPort=3002';
  }
  return base + '/' + cleanPath;
}

export function setApiBase(url: string): void {
  if (typeof window === 'undefined') return;
  const cleaned = (url || '').trim().replace(/\/+$/, '');
  const previous = (localStorage.getItem('server_url') || defaultApiBase()).replace(/\/+$/, '');
  const next = cleaned || defaultApiBase();
  if (previous !== next) {
    localStorage.removeItem(TOKEN_KEY);
    localStorage.removeItem(USER_CACHE_KEY);
  }
  if (cleaned) {
    localStorage.setItem('server_url', cleaned);
    if (isHostedPreview()) localStorage.setItem(SERVER_URL_SOURCE_KEY, 'manual');
  } else {
    localStorage.removeItem('server_url');
    localStorage.removeItem(SERVER_URL_SOURCE_KEY);
  }
}

/** Last authenticated identity, used only to restore the UI during temporary
 * API outages. Protected API routes still validate the Bearer token and role. */
export function getCachedCurrentUser(): User | null {
  if (typeof window === 'undefined') return null;
  try {
    const value = JSON.parse(localStorage.getItem(USER_CACHE_KEY) || 'null');
    if (!value || typeof value.id !== 'number') return null;
    const role = value.role === 'editor' ? 'viewer' : value.role;
    if (!['admin', 'manager', 'viewer'].includes(role)) return null;
    const normalized = {
      ...value,
      role,
      permissions: value.role === 'editor'
        ? (Array.isArray(value.permissions) && value.permissions.includes('export_reports') ? ['export_reports'] : [])
        : value.permissions,
    };
    if (value.role === 'editor') localStorage.setItem(USER_CACHE_KEY, JSON.stringify(normalized));
    return normalized as User;
  } catch {
    return null;
  }
}

export function getApiBaseUrl(): string { return getApiBase(); }
export function getShowImageUrl(showNum: number, imageRevision?: string | number): string {
  const base = getApiUrl(usesCentralApi() ? 'api/central/v1/shows/' + showNum + '/image' : 'api/image/' + showNum);
  if (imageRevision === undefined || imageRevision === null || imageRevision === '') return base;
  return base + (base.includes('?') ? '&' : '?') + 'v=' + encodeURIComponent(String(imageRevision));
}

export interface User {
  id: number;
  username: string;
  role: 'admin' | 'manager' | 'viewer';
  name: string;
  jobTitle?: string;
  deputy?: string;
  avatar?: string;
  phone?: string;
  createdAt?: number;
  lastSeen?: number;
  online?: boolean;
  mustChangePassword?: boolean;
  isActive?: boolean;
  isSuperAdmin?: boolean;
  permissions?: string[];
}

// Exported so SPA code that calls Next.js API routes directly (e.g.
// /api/fetch-show-info, /api/translate) can attach the Bearer token too —
// those routes are permission-guarded server-side and returned 403 when the
// header was missing ("لینک عکس رو اضافه نمیکنه" bug).
export function authHeaders(): Record<string, string> {
  if (typeof window === 'undefined') return {};
  const token = localStorage.getItem(TOKEN_KEY);
  const headers: Record<string, string> = {};
  if (token) headers.Authorization = 'Bearer ' + token;
  // Next.js route handlers need the same selected API backend as direct API
  // calls so authentication does not silently fall back to the desktop host.
  try {
    headers['X-BankResaneh-Api-Base'] = new URL(getApiBase()).origin;
  } catch {
    // Invalid server URLs are rejected by getApiUrl before the request.
  }
  return headers;
}

// Centralized session-expiry handling. When any authenticated request
// receives a 401, we clear the stale token and emit a single debounced
// "session-expired" event so the UI can log out and show ONE toast instead
// of re-surfacing "احراز هویت لازم است" on every failed action.
let lastSessionExpiredAt = 0;

export function isAuthError(error: unknown): boolean {
  return error instanceof Error && (error as any).isAuthExpired === true;
}

/**
 * Centralized 401 handler for raw fetch() callers (the ones that bypass the
 * `request()` wrapper, e.g. fetch-show-info / import-image). Call this right
 * after a fetch resolves: it returns true when the response was a 401 (session
 * expired), in which case the caller MUST skip its own per-action toast — the
 * global handler already clears the token, fires a single debounced
 * session-expired event, and the app logs out once. This is what stops the
 * "احراز هویت لازم است" toast from popping up on every single action.
 *
 * Usage:
 *   const res = await fetch(url, { headers: authHeaders() });
 *   if (handleAuthFailure(res)) return;        // 401 handled globally
 *   const data = await res.json().catch(() => ({}));
 *   if (!res.ok) { showToast(data.error); return; }
 */
export function handleAuthFailure(res: Response): boolean {
  if (res.status !== 401 || typeof window === 'undefined') return false;
  localStorage.removeItem(TOKEN_KEY);
  localStorage.removeItem(USER_CACHE_KEY);
  const now = Date.now();
  if (now - lastSessionExpiredAt > 4000) {
    lastSessionExpiredAt = now;
    window.dispatchEvent(new CustomEvent('bankresaneh:session-expired'));
  }
  return true;
}

/**
 * A single feature endpoint can occasionally return 401 because it was routed
 * to a different API origin, hit a cold-starting backend, or raced a proxy
 * retry. Do not clear a healthy app session (and close the user's work) on
 * that response. Confirm the actual session against /api/auth/me first; only
 * a confirmed 401 from the session endpoint logs the user out.
 */
export async function confirmSessionExpiry(res: Response): Promise<boolean> {
  if (res.status !== 401 || typeof window === 'undefined') return false;
  const token = localStorage.getItem(TOKEN_KEY);
  if (!token) return handleAuthFailure(res);
  try {
    const sessionUrl = usesCentralApi() ? getCentralApiUrl('auth/me') : getApiUrl('api/auth/me');
    const sessionResponse = await fetch(sessionUrl, {
      headers: authHeaders(),
      cache: 'no-store',
      signal: AbortSignal.timeout(10_000),
    });
    if (sessionResponse.status === 401) return handleAuthFailure(sessionResponse);
    // A valid session, permission denial, or temporary auth-service failure
    // must not erase the user's work or close the current modal.
    return false;
  } catch {
    return false;
  }
}


/**
 * Retry one feature request when its route returns an isolated 401 but the
 * canonical session endpoint still confirms the current login. This handles
 * transient proxy/backend selection mismatches without bypassing auth:
 * expired sessions are still cleared by confirmSessionExpiry, and the retry
 * carries the same stored Bearer token plus the selected API origin.
 */
export async function fetchWithSessionRecovery(
  input: string | URL,
  init: RequestInit = {}
): Promise<Response> {
  const first = await fetch(input, init);
  if (first.status !== 401 || typeof window === 'undefined') return first;

  // A real session 401 logs out and clears the token. If /api/auth/me succeeds
  // (or is temporarily unavailable), preserve the session and retry once.
  if (await confirmSessionExpiry(first)) return first;
  const token = localStorage.getItem(TOKEN_KEY);
  if (!token) return first;

  // Reuse the caller's string/FormData body directly. These feature requests
  // use replayable JSON strings or FormData, avoiding a consumed Request stream.
  const headers = new Headers(init.headers);
  headers.set('Authorization', 'Bearer ' + token);
  try {
    headers.set('X-BankResaneh-Api-Base', new URL(getApiBase()).origin);
  } catch {
    // The request will retain its existing API routing headers.
  }
  return fetch(input, { ...init, headers });
}

async function request<T = any>(url: string, options: RequestInit = {}): Promise<T> {
  const res = await fetch(url, {
    ...options,
    headers: { 'Content-Type': 'application/json', ...authHeaders(), ...options.headers },
  });
  // 401 on a feature endpoint can be an isolated routing/cold-start hiccup.
  // Only log out when /api/auth/me independently confirms the session ended;
  // otherwise throw a regular error so the UI shows a retryable message and
  // the user's work stays intact.
  if (res.status === 401 && await confirmSessionExpiry(res)) {
    const err = new Error('نشست شما منقضی شده است') as Error & { isAuthExpired: boolean };
    err.isAuthExpired = true;
    throw err;
  }
  const data = await res.json().catch(() => ({}));
  if (!res.ok) {
    throw new Error(data.error || 'درخواست ناموفق بود (' + res.status + ')');
  }
  return data;
}

async function centralRequest<T = any>(path: string, options: RequestInit = {}): Promise<T> {
  const token = typeof window !== 'undefined' ? localStorage.getItem(TOKEN_KEY) : null;
  const headers = new Headers(options.headers || {});
  const isMultipart = typeof FormData !== 'undefined' && options.body instanceof FormData;
  if (!isMultipart && !headers.has('Content-Type')) headers.set('Content-Type', 'application/json');
  if (token && !headers.has('Authorization')) headers.set('Authorization', 'Bearer ' + token);
  const response = await fetch(getCentralApiUrl(path), {
    ...options,
    cache: 'no-store',
    headers,
  });
  if (response.status === 401 && await confirmSessionExpiry(response)) {
    const error = new Error('نشست شما منقضی شده است') as Error & { isAuthExpired: boolean };
    error.isAuthExpired = true;
    throw error;
  }
  const data = await response.json().catch(() => ({}));
  if (!response.ok) throw new Error(data.error || 'درخواست ناموفق بود (' + response.status + ')');
  return data;
}

export const api = {
  async login(username: string, password: string) {
    if (usesCentralApi()) return centralLogin(username, password);
    const data = await request<{ token: string; user: User }>(getApiUrl('api/auth/login'), {
      method: 'POST', body: JSON.stringify({ username, password }),
    });
    if (typeof window !== 'undefined') {
      localStorage.setItem(TOKEN_KEY, data.token);
      if (data.user) localStorage.setItem(USER_CACHE_KEY, JSON.stringify(data.user));
    }
    return data;
  },
  async logout() {
    if (usesCentralApi()) return api.logoutCentral();
    try { await request(getApiUrl('api/auth/logout'), { method: 'POST' }); } catch {}
    if (typeof window !== 'undefined') {
      localStorage.removeItem(TOKEN_KEY);
      localStorage.removeItem(USER_CACHE_KEY);
    }
  },
  // Central authentication is used by the Cloudflare QA preview; local and
  // explicitly selected VPS backends keep their existing login flow.
  async loginCentral(username: string, password: string) {
    return centralLogin(username, password);
  },
  async getCurrentUserCentral() {
    return centralRequest('/auth/me');
  },
  async logoutCentral() {
    try { await centralRequest('/auth/logout', { method: 'POST' }); } catch {}
    if (typeof window !== 'undefined') {
      localStorage.removeItem(TOKEN_KEY);
      localStorage.removeItem(USER_CACHE_KEY);
    }
  },
  async getShowsCentral(page = 1, limit = 500, filters: { q?: string; category?: string } = {}) {
    const params = new URLSearchParams({ page: String(page), limit: String(limit) });
    if (filters.q) params.set('q', filters.q);
    if (filters.category) params.set('category', filters.category);
    return centralRequest<{ shows: any[]; pagination: { page: number; limit: number; hasMore: boolean } }>('/shows?' + params.toString());
  },
  async getAllShowsCentral() {
    // Stay below D1/Worker response-size ceilings. Asking for 500 rows makes
    // the server fetch 501 to calculate hasMore; some D1 execution paths cap
    // the returned result at 500, which can hide the sentinel row and make
    // the client incorrectly stop after the first page.
    const pageSize = 400;
    const all = new Map<number, any>();
    let page = 1;
    let hasMore = true;

    while (hasMore) {
      if (page > 10_000) {
        throw new Error('تعداد صفحات آرشیو غیرعادی است؛ دریافت برای جلوگیری از حلقه بی‌نهایت متوقف شد.');
      }

      const params = new URLSearchParams({ page: String(page), limit: String(pageSize) });
      const result = await centralRequest<{
        shows: any[];
        pagination?: { page?: number; limit?: number; hasMore?: boolean };
      }>('/shows?' + params.toString());

      if (!result || !Array.isArray(result.shows)) {
        throw new Error('پاسخ سرور برای دریافت آرشیو معتبر نیست.');
      }

      for (const show of result.shows) {
        const num = Number(show?.num);
        if (Number.isSafeInteger(num) && num > 0) all.set(num, show);
      }

      // The row-count check is a defensive fallback for older Worker builds
      // that may omit pagination metadata. An exact full page triggers one
      // harmless final empty-page request rather than silently truncating data.
      hasMore = result.pagination?.hasMore === true || result.shows.length >= pageSize;
      if (hasMore && result.shows.length === 0) {
        throw new Error('صفحه‌بندی آرشیو ناسازگار است؛ دریافت برنامه‌ها کامل نشد.');
      }
      page += 1;
    }

    return Array.from(all.values());
  },
  async searchShowsCentral(query: string, page = 1, limit = 100) {
    const params = new URLSearchParams({ page: String(page), limit: String(limit), q: query });
    return centralRequest<{ shows: any[]; pagination: any }>('/shows?' + params.toString());
  },
  async getShowCentral(num: number) {
    return centralRequest<{ show: any }>('/shows/' + num);
  },
  async createShowCentral(show: any) {
    const result = await centralRequest<{ show?: any }>('/shows', { method: 'POST', body: JSON.stringify(show) });
    if (!result.show || typeof result.show !== 'object' || !Number.isSafeInteger(Number(result.show.num))) {
      throw new Error('پاسخ سرور پس از ثبت برنامه معتبر نیست؛ وضعیت آرشیو را دوباره بررسی کنید.');
    }
    return result.show;
  },
  async updateShowCentral(num: number, show: any) {
    const result = await centralRequest<{ show?: any }>('/shows/' + num, { method: 'PUT', body: JSON.stringify(show) });
    if (!result.show || typeof result.show !== 'object' || Number(result.show.num) !== num) {
      throw new Error('پاسخ سرور پس از ویرایش برنامه معتبر نیست؛ وضعیت آرشیو را دوباره بررسی کنید.');
    }
    return result.show;
  },
  async deleteShowCentral(num: number) {
    return centralRequest('/shows/' + num, { method: 'DELETE' });
  },
  async getShowHistoryCentral(num: number) {
    return centralRequest<{ revisions: any[] }>('/shows/' + num + '/history');
  },
  async restoreShowFieldCentral(num: number, revisionId: number, field: string) {
    return centralRequest<{ show: any; changed?: boolean }>('/shows/' + num + '/history', {
      method: 'POST',
      body: JSON.stringify({ revisionId, field }),
    });
  },
  async getSuggestionsSettingsCentral() {
    return centralRequest('/settings/suggestions');
  },
  async updateSuggestionsSettingsCentral(data: { enabled?: boolean; adminViewAllowed?: boolean }) {
    return centralRequest('/settings/suggestions', { method: 'POST', body: JSON.stringify(data) });
  },
  async submitSuggestionCentral(data: { message: string; category?: string }) {
    return centralRequest('/suggestions', { method: 'POST', body: JSON.stringify(data) });
  },
  async submitDeveloperContactCentral(message: string) {
    return centralRequest<{ success: boolean; threadId?: number }>('/developer-contact', { method: 'POST', body: JSON.stringify({ message }) });
  },
  async getDeveloperInboxCentral(markRead = false) {
    return centralRequest<{ success: boolean; threadId: number | null; unreadCount: number; messages: Array<{ id: number; direction: 'user' | 'developer'; text: string; status: string; read: boolean; createdAt: number }> }>(
      '/developer-contact/inbox' + (markRead ? '?markRead=1' : ''),
      { cache: 'no-store' },
    );
  },
  async getSuggestionsCentral(limit = 100) {
    return centralRequest<{ suggestions: any[] }>('/suggestions?limit=' + limit);
  },
  async updateSuggestionCentral(id: number, data: { status: string; adminNote?: string }) {
    return centralRequest('/suggestions?id=' + id, { method: 'PUT', body: JSON.stringify(data) });
  },
  async getGenresCentral() {
    return centralRequest<{ genres: any[] }>('/genres');
  },
  async createGenreCentral(genre: any) {
    return centralRequest('/genres', { method: 'POST', body: JSON.stringify(genre) });
  },
  async updateGenreCentral(id: string, genre: any) {
    return centralRequest('/genres?id=' + encodeURIComponent(id), { method: 'PUT', body: JSON.stringify(genre) });
  },
  async deleteGenreCentral(id: string) {
    return centralRequest('/genres?id=' + encodeURIComponent(id), { method: 'DELETE' });
  },
  async getActivityCentral(limit = 100) {
    return centralRequest<{ logs: any[] }>('/activity?limit=' + limit);
  },
  async getActivityPageCentral(filters: { page?: number; pageSize?: number; q?: string; action?: string; userId?: string; from?: string; to?: string } = {}) {
    const params = new URLSearchParams();
    Object.entries(filters).forEach(([key, value]) => {
      if (value !== undefined && value !== null && String(value).trim() !== '') params.set(key, String(value));
    });
    return centralRequest<{ logs: any[]; page: number; pageSize: number; hasMore: boolean; total?: number; totalPages?: number; users: any[]; actions: string[] }>('/activity?' + params.toString());
  },
  async trackAnalyticsCentral(action: string, targetType = 'show', targetId = '', details = '') {
    return centralRequest('/analytics/track', {
      method: 'POST', body: JSON.stringify({ action, targetType, targetId, details }),
    });
  },
  async getAnalyticsReportCentral(days = 30, range: { from?: string; to?: string } = {}) {
    const params = new URLSearchParams({ days: String(days) });
    if (range.from) params.set('from', range.from);
    if (range.to) params.set('to', range.to);
    return centralRequest<any>('/analytics/report?' + params.toString());
  },
  async translateFieldsCentral(fields: Record<string, string>) {
    return centralRequest<any>('/translate', { method: 'POST', body: JSON.stringify({ fields }) });
  },
  async analyzeProgramCentral(input: { current: Record<string, unknown>; sourceInfo?: Record<string, unknown>; sourceUrl?: string }) {
    return centralRequest<any>('/smart-assistant', { method: 'POST', body: JSON.stringify(input) });
  },
  async fetchShowInfoCentral(input: { url?: string; showName?: string; category?: string; isDecor?: boolean }) {
    return centralRequest<any>('/fetch-show-info', { method: 'POST', body: JSON.stringify(input) });
  },
  async analyzeProgramNarrativeCentral(input: { current: Record<string, unknown> }) {
    return centralRequest<any>('/program-analysis', { method: 'POST', body: JSON.stringify(input) });
  },
  async getSocialBotConfigCentral() {
    return centralRequest<any>('/social-bot/config');
  },
  async discoverSocialBotDestinationsCentral(platform: 'telegram' | 'bale', token: string) {
    return centralRequest<any>('/social-bot/discover', {
      method: 'POST', body: JSON.stringify({ platform, token }),
    });
  },
  async saveSocialBotConfigCentral(data: { platform: 'telegram' | 'bale'; token: string; chatId: string; isPrimary?: boolean }) {
    return centralRequest<any>('/social-bot/config', { method: 'POST', body: JSON.stringify(data) });
  },
  async deleteSocialBotConfigCentral(platform: 'telegram' | 'bale') {
    return centralRequest('/social-bot/config?platform=' + encodeURIComponent(platform), { method: 'DELETE' });
  },
  async designateOfficialPublishersCentral(userIds: number[]) {
    return centralRequest('/social-bot/official-publishers', {
      method: 'PUT', body: JSON.stringify({ userIds }),
    });
  },
  async publishSocialCentral(input: { platform: 'telegram' | 'bale'; destination: 'official' | 'personal'; showNums: number[] }) {
    return centralRequest<any>('/social-bot/publish', { method: 'POST', body: JSON.stringify(input) });
  },
  async prepareCentralMediaFile(file: File) {
    const optimization = await api.getMediaOptimizationSettingsCentral();
    const enabled = optimization?.enabled === true;
    const sourceFile = enabled && (file.type.startsWith('image/') || file.type === 'application/octet-stream')
      ? await normalizeImageFileForOptimization(file)
      : file;
    return optimizeCentralMediaFile(sourceFile, enabled);
  },
  async importCentralImageFile(file: File, attribution?: Record<string, unknown>) {
    const storedFile = await api.prepareCentralMediaFile(file);
    const form = new FormData();
    form.set('file', storedFile, storedFile.name);
    if (attribution) form.set('attribution', JSON.stringify(attribution));
    return centralRequest<any>('/media/import-image', { method: 'POST', body: form });
  },
  async importCentralImageFromUrl(url: string, attribution?: Record<string, unknown>) {
    const settings = await api.getMediaOptimizationSettingsCentral();
    if (settings?.enabled !== true) {
      return centralRequest<any>('/media/import-image', { method: 'POST', body: JSON.stringify({ url, attribution }) });
    }
    const response = await fetchWithSessionRecovery(getCentralApiUrl('media/import-image'), {
      method: 'POST', cache: 'no-store',
      headers: { 'Content-Type': 'application/json', ...authHeaders() },
      body: JSON.stringify({ url, prepareOnly: true }),
    });
    if (await confirmSessionExpiry(response)) throw new Error('نشست شما منقضی شده است');
    if (!response.ok) {
      const failure = await response.json().catch(() => ({}));
      throw new Error(failure.error || 'دریافت تصویر برای فشرده‌سازی ناموفق بود');
    }
    const blob = await response.blob();
    if ((!blob.type.startsWith('image/') && blob.type !== 'application/octet-stream') || blob.size < 1) throw new Error('پاسخ تصویر منبع معتبر نیست');
    const ext = blob.type === 'image/png' ? 'png' : blob.type === 'image/webp' ? 'webp' : blob.type === 'image/gif' ? 'gif' : blob.type === 'image/avif' ? 'avif' : 'jpg';
    const rawSourceFile = new File([blob], 'imported-source.' + ext, { type: blob.type });
    const sourceFile = settings?.enabled === true ? await normalizeImageFileForOptimization(rawSourceFile) : rawSourceFile;
    if (!sourceFile.type.startsWith('image/')) throw new Error('دادهٔ دریافتی تصویر واقعی نیست یا نوع فایل قابل تشخیص نیست');
    const storedFile = await api.prepareCentralMediaFile(sourceFile);
    const form = new FormData();
    form.set('file', storedFile, storedFile.name);
    if (attribution) form.set('attribution', JSON.stringify(attribution));
    return centralRequest<any>('/media/import-image', { method: 'POST', body: form });
  },
  async getReportSettingsCentral() {
    return centralRequest<any>('/settings/report');
  },
  async getMediaOptimizationSettingsCentral() {
    return centralRequest<any>('/settings/media-optimization');
  },
  async updateMediaOptimizationSettingsCentral(enabled: boolean) {
    return centralRequest<any>('/settings/media-optimization', {
      method: 'POST', body: JSON.stringify({ enabled }),
    });
  },
  async updateReportSettingsCentral(data: { title?: string; subtitle?: string; organization?: string; reportText?: string }) {
    return centralRequest<any>('/settings/report', { method: 'POST', body: JSON.stringify(data) });
  },
  async getPermissionsCentral() {
    return centralRequest<{ permissions: string[] }>('/permissions');
  },
  async getCentralHealth() {
    return fetch(getCentralApiUrl('health'), { cache: 'no-store' }).then(async (response) => {
      const data = await response.json().catch(() => ({}));
      if (!response.ok) throw new Error(data.error || 'مرکز داده در دسترس نیست');
      return data;
    });
  },
  async getProfileCentral() {
    return centralRequest('/profile');
  },
  async updateProfileCentral(data: { username?: string; name?: string; jobTitle?: string; deputy?: string; avatar?: string; phone?: string }) {
    return centralRequest('/profile', { method: 'PUT', body: JSON.stringify(data) });
  },
  async changePasswordCentral(oldPassword: string, newPassword: string) {
    return centralChangePassword(oldPassword, newPassword);
  },
  async getUsersCentral() {
    return centralRequest<{ users: any[] }>('/users');
  },
  async getFavoritesCentral() {
    return centralRequest<{ favorites: number[] }>('/favorites');
  },
  async addFavoriteCentral(showNum: number) {
    return centralRequest('/favorites', { method: 'POST', body: JSON.stringify({ showNum }) });
  },
  async removeFavoriteCentral(showNum: number) {
    return centralRequest('/favorites?showNum=' + encodeURIComponent(String(showNum)), { method: 'DELETE' });
  },
  async createUserCentral(data: { username: string; password: string; role?: string; name?: string; jobTitle?: string; deputy?: string; phone: string }) {
    const { password, ...profile } = data;
    const credential = await deriveCentralPasswordCredential(password);
    return centralRequest('/users', { method: 'POST', body: JSON.stringify({ ...profile, ...credential }) });
  },
  async updateUserCentral(id: number, data: Record<string, any>) {
    const payload = { ...data };
    if (typeof payload.newPassword === 'string') {
      const credential = await deriveCentralPasswordCredential(payload.newPassword);
      delete payload.newPassword;
      Object.assign(payload, credential);
    }
    return centralRequest('/users/' + id, { method: 'PUT', body: JSON.stringify(payload) });
  },
  async deleteUserCentral(id: number) {
    return centralRequest('/users/' + id, { method: 'DELETE' });
  },
  async getAllShows() {
    if (usesCentralApi()) return api.getAllShowsCentral();
    const all: any[] = [];
    let page = 1;
    let totalPages = 1;
    do {
      const result = await request<{ shows: any[]; pagination?: { totalPages?: number } }>(
        getApiUrl('api/shows?page=' + page + '&limit=500')
      );
      all.push(...(Array.isArray(result.shows) ? result.shows : []));
      totalPages = Math.max(1, Number(result.pagination?.totalPages) || 1);
      page += 1;
      if (page > 10000) throw new Error('تعداد صفحات آرشیو غیرعادی است');
    } while (page <= totalPages);
    return all;
  },
  async searchShows(params: { query?: string; category?: string; page?: number; limit?: number }) {
    if (usesCentralApi()) {
      const query = new URLSearchParams();
      if (params.query) query.set('q', params.query);
      if (params.category) query.set('category', params.category);
      query.set('page', String(Math.max(1, params.page || 1)));
      query.set('limit', String(Math.min(100, Math.max(1, params.limit || 30))));
      return centralRequest('/shows?' + query.toString());
    }
    const query = new URLSearchParams();
    if (params.query) query.set('q', params.query);
    if (params.category) query.set('category', params.category);
    query.set('page', String(Math.max(1, params.page || 1)));
    query.set('limit', String(Math.min(100, Math.max(1, params.limit || 30))));
    return request<{
      shows: unknown[];
      pagination: { page: number; limit: number; total: number; totalPages: number };
      query: string;
    }>(getApiUrl('api/shows/search?' + query.toString()));
  },
  async saveShow(show: any) { return usesCentralApi() ? api.createShowCentral(show) : request(getApiUrl('api/shows'), { method: 'POST', body: JSON.stringify(show) }); },
  async updateShow(show: any) {
    if (usesCentralApi()) return api.updateShowCentral(Number(show.num), show);
    return request(getApiUrl('api/shows/' + encodeURIComponent(show.num)), { method: 'PUT', body: JSON.stringify(show) });
  },
  async getShowHistory(num: number) {
    if (usesCentralApi()) return api.getShowHistoryCentral(num);
    return request<{ revisions: Array<{ id: number; showNum: number; username: string; createdAt: number; changedFields: string[]; before: Record<string, any>; after: Record<string, any> }> }>(
      getApiUrl('api/shows/' + encodeURIComponent(num) + '/history')
    );
  },
  async restoreShowField(num: number, revisionId: number, field: string) {
    if (usesCentralApi()) return api.restoreShowFieldCentral(num, revisionId, field);
    return request<{ show: any }>(getApiUrl('api/shows/' + encodeURIComponent(num) + '/history'), {
      method: 'POST', body: JSON.stringify({ revisionId, field }),
    });
  },
  async deleteShow(num: number) { return usesCentralApi() ? api.deleteShowCentral(num) : request(getApiUrl('api/shows?num=' + encodeURIComponent(num)), { method: 'DELETE' }); },
  async fetchImage(data: { num: number; imdb?: string; wikipedia?: string; name?: string }) {
    return request(getApiUrl('api/fetch-image'), { method: 'POST', body: JSON.stringify(data) });
  },
  async getProfile() { return usesCentralApi() ? centralRequest<User>('/profile') : request<User>(getApiUrl('api/profile')); },
  async updateProfile(data: Partial<User>) {
    if (usesCentralApi()) { const result = await api.updateProfileCentral(data); return (result as any).user as User; }
    return request<User>(getApiUrl('api/profile'), { method: 'PUT', body: JSON.stringify(data) });
  },
  async changePassword(oldPassword: string, newPassword: string) {
    if (usesCentralApi()) return api.changePasswordCentral(oldPassword, newPassword);
    const data = await request<{ success: boolean; token?: string; user?: User }>(
      getApiUrl('api/auth/change-password'),
      { method: 'PUT', body: JSON.stringify({ oldPassword, newPassword }) }
    );
    // The API now rotates the session and returns a fresh token. Persist it
    // immediately so subsequent requests use the new token instead of the
    // now-invalidated old one (which was the root cause of the 401
    // "Unauthorized" errors the user saw after changing password).
    if (data?.token && typeof window !== 'undefined') {
      localStorage.setItem(TOKEN_KEY, data.token);
    }
    return data;
  },
  async getCustomGenres() {
    if (usesCentralApi()) return api.getGenresCentral();
    return request<{ genres: Array<{ id: string; nameFa: string; name?: string; color: string; description: string; aliases?: string[]; isActive?: boolean }> }>(getApiUrl('api/genres'));
  },
  async createCustomGenre(genre: { id: string; nameFa: string; name?: string; color: string; description: string; aliases?: string[] }) {
    if (usesCentralApi()) return api.createGenreCentral(genre);
    return request<{ genre: typeof genre }>(getApiUrl('api/genres'), { method: 'POST', body: JSON.stringify(genre) });
  },
  async updateCustomGenre(genre: { id: string; nameFa: string; name?: string; color: string; description: string; aliases?: string[] }) {
    if (usesCentralApi()) return api.updateGenreCentral(genre.id, genre);
    return request<{ genre: typeof genre; migratedCount?: number }>(getApiUrl('api/genres?id=' + encodeURIComponent(genre.id)), { method: 'PUT', body: JSON.stringify(genre) });
  },
  async deleteCustomGenre(id: string) {
    if (usesCentralApi()) return api.deleteGenreCentral(id);
    return request<{ success: boolean; affectedShows?: number }>(getApiUrl('api/genres?id=' + encodeURIComponent(id)), { method: 'DELETE' });
  },

  async getGenreFileInfo(genreId: string) {
    const id = encodeURIComponent(genreId);
    if (usesCentralApi()) {
      return centralRequest<{ name: string; type: string; size: number; updatedAt: number }>('/genres/' + id + '/file');
    }
    return request<{ name: string; type: string; size: number; updatedAt: number }>(getApiUrl('api/genres/' + id + '/file'));
  },
  async uploadGenreFile(genreId: string, file: File) {
    const id = encodeURIComponent(genreId);
    const form = new FormData();
    form.append('file', file);
    if (usesCentralApi()) {
      return centralRequest<{ success: boolean; id?: string; size?: number }>('/genres/' + id + '/file', {
        method: 'POST',
        body: form,
      });
    }
    const response = await fetch(getApiUrl('api/genres/' + id + '/file'), {
      method: 'POST',
      headers: authHeaders(),
      body: form,
    });
    const data = await response.json().catch(() => ({}));
    if (!response.ok) throw new Error(data.error || 'بارگذاری فایل ناموفق بود');
    return data;
  },
  async downloadGenreFile(genreId: string) {
    const id = encodeURIComponent(genreId);
    const url = usesCentralApi()
      ? getCentralApiUrl('genres/' + id + '/file?download=1')
      : getApiUrl('api/genres/' + id + '/file?download=1');
    const response = await fetch(url, { headers: authHeaders(), cache: 'no-store' });
    if (!response.ok) {
      const data = await response.json().catch(() => ({}));
      throw new Error(data.error || 'دریافت فایل ناموفق بود');
    }
    const disposition = response.headers.get('Content-Disposition') || '';
    const encodedName = disposition.match(/filename\*=UTF-8''([^;]+)/i)?.[1];
    let filename = 'genre-attachment';
    if (encodedName) {
      try { filename = decodeURIComponent(encodedName); } catch { filename = encodedName; }
    }
    return { blob: await response.blob(), filename };
  },
  async deleteGenreFile(genreId: string) {
    const id = encodeURIComponent(genreId);
    if (usesCentralApi()) return centralRequest<{ success: boolean }>('/genres/' + id + '/file', { method: 'DELETE' });
    return request<{ success: boolean }>(getApiUrl('api/genres/' + id + '/file'), { method: 'DELETE' });
  },
  async getUsers() { const data = usesCentralApi() ? await api.getUsersCentral() : await request<{ users: User[] }>(getApiUrl('api/users'), { cache: 'no-store' }); return data.users || []; },
  async getFavorites() {
    const data = usesCentralApi()
      ? await api.getFavoritesCentral()
      : await request<{ favorites: number[] }>(getApiUrl('api/central/v1/favorites'), { cache: 'no-store' });
    return data.favorites || [];
  },
  async addFavorite(showNum: number) {
    if (usesCentralApi()) return api.addFavoriteCentral(showNum);
    return request(getApiUrl('api/central/v1/favorites'), { method: 'POST', body: JSON.stringify({ showNum }) });
  },
  async removeFavorite(showNum: number) {
    if (usesCentralApi()) return api.removeFavoriteCentral(showNum);
    return request(getApiUrl('api/central/v1/favorites?showNum=' + encodeURIComponent(String(showNum))), { method: 'DELETE' });
  },
  async getCurrentUser(signal?: AbortSignal): Promise<User | null> {
    if (typeof window === 'undefined' || !localStorage.getItem(TOKEN_KEY)) return null;
    if (usesCentralApi()) {
      try {
        const response = await fetch(getCentralApiUrl('auth/me'), { headers: authHeaders(), cache: 'no-store', signal });
        if (!response.ok) { if (response.status === 401) handleAuthFailure(response); return null; }
        const user = await response.json() as User;
        localStorage.setItem(USER_CACHE_KEY, JSON.stringify(user));
        return user;
      } catch { return null; }
    }
    try {
      const response = await fetch(getApiUrl('api/auth/me'), {
        headers: { 'Content-Type': 'application/json', ...authHeaders() },
        signal,
      });
      if (!response.ok) {
        // Only a canonical /auth/me 401 invalidates the session. A 5xx,
        // timeout, sleeping API, or network error must not log the user out.
        if (response.status === 401) handleAuthFailure(response);
        return null;
      }
      const user = await response.json() as User;
      if (typeof window !== 'undefined' && user) {
        localStorage.setItem(USER_CACHE_KEY, JSON.stringify(user));
      }
      return user;
    } catch {
      // Preserve the token and cached identity through temporary outages.
      return null;
    }
  },
  async updateUser(id: number, data: any) { return usesCentralApi() ? api.updateUserCentral(id, data) : request(getApiUrl('api/users?id=' + encodeURIComponent(id)), { method: 'PUT', body: JSON.stringify(data) }); },
  async deleteUser(id: number) { return usesCentralApi() ? api.deleteUserCentral(id) : request(getApiUrl('api/users?id=' + encodeURIComponent(id)), { method: 'DELETE' }); },
  async createUser(data: any) { return usesCentralApi() ? api.createUserCentral(data) : request(getApiUrl('api/users'), { method: 'POST', body: JSON.stringify(data) }); },
  async submitSuggestion(data: { message: string; category?: string }) {
    if (usesCentralApi()) return api.submitSuggestionCentral(data);
    return request<{ success: boolean; id: number; message: string }>(getApiUrl('api/suggestions'), { method: 'POST', body: JSON.stringify(data) });
  },
  async submitDeveloperContact(message: string) {
    if (usesCentralApi()) return api.submitDeveloperContactCentral(message);
    return request<{ success: boolean }>(getApiUrl('api/central/v1/developer-contact'), { method: 'POST', body: JSON.stringify({ message }) });
  },
  async getDeveloperInbox(markRead = false) {
    if (usesCentralApi()) return api.getDeveloperInboxCentral(markRead);
    return { success: true, threadId: null, unreadCount: 0, messages: [] as Array<{ id: number; direction: 'user' | 'developer'; text: string; status: string; read: boolean; createdAt: number }> };
  },
  async getSuggestions(limit = 100) {
    if (usesCentralApi()) return api.getSuggestionsCentral(limit);
    return request<{ suggestions: Array<{ id: number; userId: number; username: string; message: string; category: string; status: string; adminNote: string; createdAt: number; updatedAt: number }> }>(getApiUrl('api/suggestions?limit=' + limit));
  },
  async updateSuggestion(id: number, data: { status: string; adminNote?: string }) {
    if (usesCentralApi()) return api.updateSuggestionCentral(id, data);
    return request<{ success: boolean }>(getApiUrl('api/suggestions?id=' + encodeURIComponent(id)), { method: 'PUT', body: JSON.stringify(data) });
  },
  async getSuggestionsSettings() {
    if (usesCentralApi()) return api.getSuggestionsSettingsCentral();
    return request<{ enabled: boolean; adminViewAllowed?: boolean; canViewInbox?: boolean; updatedAt?: string }>(getApiUrl('api/settings/suggestions'));
  },
  async updateSuggestionsSettings(data: { enabled?: boolean; adminViewAllowed?: boolean }) {
    if (usesCentralApi()) return api.updateSuggestionsSettingsCentral(data);
    return request<{ ok: boolean; settings: { enabled: boolean; adminViewAllowed: boolean; updatedAt: string } }>(
      getApiUrl('api/settings/suggestions'),
      { method: 'POST', body: JSON.stringify(data) },
    );
  },
  async getActivity(limit?: number) {
    if (usesCentralApi()) { const data = await api.getActivityCentral(limit || 100); return data.logs || []; }
    const url = getApiUrl('api/activity') + (limit ? '?limit=' + limit : '');
    const data = await request<{ logs: any[] }>(url, { cache: 'no-store' });
    return data.logs || [];
  },
  async getActivityPage(filters: { page?: number; pageSize?: number; q?: string; action?: string; userId?: string; from?: string; to?: string } = {}) {
    if (!usesCentralApi()) {
      const data = await api.getActivity(filters.pageSize || 200);
      const q = (filters.q || '').toLocaleLowerCase();
      const filtered = data.filter((log: any) => {
        const matchesQuery = !q || [log.userName, log.user_name, log.username, log.action, log.details, log.targetType, log.target_type, log.targetId, log.target_id].some(value => String(value ?? '').toLocaleLowerCase().includes(q));
        const matchesAction = !filters.action || log.action === filters.action;
        const matchesUser = !filters.userId || String(log.userId ?? log.user_id ?? '') === filters.userId;
        return matchesQuery && matchesAction && matchesUser;
      });
      const page = filters.page || 1;
      const pageSize = filters.pageSize || 50;
      const totalPages = Math.max(1, Math.ceil(filtered.length / pageSize));
      return { logs: filtered.slice((page - 1) * pageSize, page * pageSize), page, pageSize, total: filtered.length, totalPages, hasMore: page < totalPages, users: [], actions: [...new Set(filtered.map((log: any) => String(log.action || '')))].filter(Boolean) };
    }
    return api.getActivityPageCentral(filters);
  },
  async trackAnalytics(action: string, targetType = 'show', targetId = '', details = '') {
    if (usesCentralApi()) { try { await api.trackAnalyticsCentral(action, targetType, targetId, details); } catch {} return; }
    try {
      await request(getApiUrl('api/analytics/track'), {
        method: 'POST', body: JSON.stringify({ action, targetType, targetId, details }),
      });
    } catch { /* non-critical — analytics should never block UX */ }
  },
  async getAnalyticsReport(days = 30, range: { from?: string; to?: string } = {}) {
    if (usesCentralApi()) return api.getAnalyticsReportCentral(days, range);
    const params = new URLSearchParams({ days: String(days) });
    if (range.from) params.set('from', range.from);
    if (range.to) params.set('to', range.to);
    return request<any>(getApiUrl('api/analytics/report?' + params.toString()));
  },
  async uploadCentralMedia(file: File, category: 'social-videos' | 'videos' | 'images' = 'social-videos') {
    if (!usesCentralApi()) throw new Error('بارگذاری مرکزی رسانه در این سرور فعال نیست');
    // Keep the browser on the same origin. Uploading directly to the
    // presigned B2 URL depends on bucket CORS and was surfacing as "Failed to fetch".
    if (category === 'social-videos' && (file.type !== 'video/mp4' || file.name !== 'bankresaneh-social.mp4')) {
      throw new Error('کلیپ اجتماعی باید خروجی نهایی مسیر تبدیل و برندینگ بانک رسانه باشد.');
    }
    const storedFile = category === 'social-videos' ? file : await api.prepareCentralMediaFile(file);
    const form = new FormData();
    form.set('file', storedFile, storedFile.name);
    form.set('category', category);
    return centralRequest<{ success: boolean; id: string; mediaUrl: string; mimeType: string; size: number; sha256: string }>('/media', {
      method: 'POST',
      body: form,
    });
  },
};
