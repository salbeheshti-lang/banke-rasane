// Shared auth helper for Next.js API routes.
//
// The BankResaneh session store lives in the Bun API service (port 3002)
// — it owns the `sessions` table. Rather than duplicate that logic in
// Next.js, we proxy the auth check through the Bun service's
// /api/auth/me endpoint, which reads the same `Authorization: Bearer
// <token>` header the SPA already sends.
//
// Usage:
//   import { requireUser, requirePermission, requirePermissionAny } from '@/lib/server-auth';
//   export async function POST(req: NextRequest) {
//     const user = await requireUser(req);
//     if (!user) return NextResponse.json({error:'Unauthorized'}, {status:401});
//     // OR, for permission-gated routes:
//     const admin = await requirePermission(req, 'manage_settings');
//     if (!admin) return NextResponse.json({error:'Forbidden'}, {status:403});
//     // OR, for routes accessible by EITHER of two permissions:
//     const editor = await requirePermissionAny(req, 'add_shows', 'edit_shows');
//     if (!editor) return NextResponse.json({error:'Forbidden'}, {status:403});
//     ...
//   }

import type { NextRequest } from 'next/server';
import { getCloudflareContext } from '@opennextjs/cloudflare';
import { authenticateCentralRequest, getCentralDatabase } from '@/lib/central-d1';

// On Cloudflare Workers, BANKRESANEH_API_BASE is a runtime binding (not
// available via process.env at build time). Read it from the Cloudflare
// request context when available; fall back to process.env for local dev
// and Electron. This mirrors the pattern used in api/[...path]/route.ts.
//
// IMPORTANT: this must be called per-request (not at module load) because
// getCloudflareContext() only works inside a request handler on Workers.
function normalizeApiBase(value: string): string {
  const clean = value.trim().replace(/\/+$/, '');
  if (!clean) return 'http://127.0.0.1:3002';
  // Render Blueprint service references expose the service host without a
  // scheme. Treat that public host as HTTPS; preserve explicit local/remote
  // URLs exactly as configured.
  return /^https?:\/\//i.test(clean) ? clean : `https://${clean}`;
}

function resolveApiBase(): string {
  try {
    const env = getCloudflareContext().env as { BANKRESANEH_API_BASE?: string };
    const v = env?.BANKRESANEH_API_BASE?.trim();
    if (v) return normalizeApiBase(v);
  } catch {
    // Not in Cloudflare Workers runtime — fall through to process.env.
  }
  const configured = process.env.BANKRESANEH_API_BASE?.trim();
  return configured ? normalizeApiBase(configured) : 'http://127.0.0.1:3002';
}

function resolveAllowedOrigins(): string {
  try {
    const env = getCloudflareContext().env as { BANKRESANEH_ALLOWED_API_ORIGINS?: string };
    if (env?.BANKRESANEH_ALLOWED_API_ORIGINS) return env.BANKRESANEH_ALLOWED_API_ORIGINS;
  } catch { /* not in Workers runtime */ }
  return process.env.BANKRESANEH_ALLOWED_API_ORIGINS || '';
}

/**
 * Compute the PUBLIC origin this request was addressed to.
 *
 * When the app is served behind a reverse proxy / preview gateway (Caddy,
 * Cloudflare, etc.), `req.nextUrl.origin` is the INTERNAL origin
 * (http://localhost:3000) while the browser talks to the public one
 * (https://…workers.dev, https://…space-z.ai, custom domains). The gateway
 * preserves the `Host` header and sends `X-Forwarded-Proto`, so the public
 * origin can be reconstructed reliably from those headers.
 */
export function getPublicRequestOrigin(req: NextRequest): string | null {
  try {
    const forwardedHost = (req.headers.get('x-forwarded-host') || '').split(',')[0].trim();
    const host = forwardedHost || (req.headers.get('host') || '').trim();
    if (!host || /[\s,]/.test(host)) return null;
    const proto = (req.headers.get('x-forwarded-proto') || req.nextUrl.protocol.replace(':', '') || 'http')
      .split(',')[0].trim().toLowerCase();
    if (!/^https?$/.test(proto)) return null;
    return new URL(`${proto}://${host}`).origin;
  } catch {
    return null;
  }
}

/**
 * The configured backend origin (BANKRESANEH_API_BASE). This is the origin
 * that owns the `sessions` table and issues every Bearer token. Always safe
 * to fetch from — used as the last-resort fallback so a mismatched client
 * preference can never turn a valid session into a phantom auth error.
 */
export function getConfiguredApiBase(): string {
  return resolveApiBase();
}

/**
 * Resolve the API origin selected by the client without turning this route
 * into an unrestricted server-side request proxy. The configured backend is
 * always allowed; additional production backends must be explicitly listed
 * in BANKRESANEH_ALLOWED_API_ORIGINS (comma-separated HTTPS origins).
 */
export function usesCentralD1ForRequest(req: NextRequest): boolean {
  const requestedApiBase = (req.headers.get('x-bankresaneh-api-base') || '').trim();
  const publicOrigin = getPublicRequestOrigin(req) || req.nextUrl.origin;
  const selectedApiBase = getApiBaseForRequest(req);
  return !Boolean(
    requestedApiBase && requestedApiBase !== publicOrigin &&
    selectedApiBase && selectedApiBase !== publicOrigin
  );
}

export function getApiBaseForRequest(req: NextRequest): string | null {
  // Resolve per-request so Cloudflare runtime bindings are available.
  const base = resolveApiBase();
  const configured = new URL(base);
  const requested = req.headers.get('x-bankresaneh-api-base');
  if (!requested) return configured.origin;

  let candidate: URL;
  try {
    candidate = new URL(requested);
  } catch {
    return null;
  }
  if (!['https:', 'http:'].includes(candidate.protocol) ||
      candidate.username || candidate.password || candidate.search || candidate.hash ||
      (candidate.pathname !== '/' && candidate.pathname !== '')) return null;

  // A same-origin value means the client is using the site's reverse proxy.
  // Use the server's configured API target to avoid recursively calling Next.
  if (candidate.origin === req.nextUrl.origin) return configured.origin;
  // The request may reach this host through a reverse proxy or preview
  // gateway (Host header preserved, X-Forwarded-Proto set). If the client's
  // selected origin equals the PUBLIC origin of this very request, the
  // client is simply using the same-origin proxy — resolve to the
  // configured backend. Without this, every proxy/gateway deployment
  // (preview hosts, custom domains) failed auth with 401 and kicked the
  // user back to the login screen on fetch-show-info / import-image /
  // export-pdf-file / translate / settings routes.
  const publicOrigin = getPublicRequestOrigin(req);
  if (publicOrigin && candidate.origin === publicOrigin) return configured.origin;
  if (candidate.origin === configured.origin) return configured.origin;

  // On Cloudflare, BANKRESANEH_ALLOWED_API_ORIGINS is also a runtime binding.
  const allowed = resolveAllowedOrigins()
    .split(',')
    .map(value => value.trim())
    .filter(Boolean)
    .flatMap(value => {
      try { return [new URL(value).origin]; } catch { return []; }
    });
  if (!allowed.includes(candidate.origin)) return null;
  const loopbackHost = candidate.hostname === 'localhost' ||
    candidate.hostname === '127.0.0.1' || candidate.hostname === '[::1]';
  // Permit plain HTTP only for loopback development/Electron APIs. Any
  // non-loopback custom backend must use HTTPS, even on self-hosted installs.
  if (process.env.NODE_ENV === 'production' && candidate.protocol !== 'https:' && !loopbackHost) return null;
  return candidate.origin;
}

function hasRolePermission(user: AuthUser, permission: string): boolean {
  // Manager is the senior operational role and retains full access. A manager
  // may restrict ordinary admin accounts through the API permissions array;
  // super-admin protection is absolute. Viewers remain read-only except for
  // explicitly granted report export.
  if (user.isSuperAdmin || user.role === 'manager') return true;
  if (user.role === 'admin') {
    return !Array.isArray(user.permissions) || user.permissions.includes(permission);
  }
  return user.role === 'viewer' && Array.isArray(user.permissions) && user.permissions.includes(permission);
}

export interface AuthUser {
  id: number;
  username: string;
  role: 'admin' | 'manager' | 'viewer';
  name: string;
  isSuperAdmin?: boolean;
  isActive?: boolean;
  mustChangePassword?: boolean;
  permissions?: string[];
}

/**
 * Validate the caller's session by proxying to the Bun API service.
 *
 * A timeout / network failure / 5xx from the auth backend is NOT evidence
 * that the user's token is invalid — free hosted API instances can need
 * longer than five seconds to wake (Render cold starts). Those cases return
 * kind:'unavailable' so routes can answer 503 "try again" instead of 401,
 * which previously force-logged users out mid-action (PDF, image import,
 * fetch-from-link) whenever the backend was slow.
 */
type UserResolution =
  | { kind: 'authenticated'; user: AuthUser }
  | { kind: 'unauthenticated'; reason: 'missing-bearer' | 'upstream-401' | 'upstream-403'; upstreamStatus?: number; apiHost?: string }
  | { kind: 'unavailable'; reason: string; upstreamStatus?: number; apiHost?: string };

async function resolveUser(req: NextRequest): Promise<UserResolution> {
  const auth = req.headers.get('Authorization') || '';
  if (!auth.startsWith('Bearer ')) return { kind: 'unauthenticated', reason: 'missing-bearer' };

  // Cloudflare's canonical session store is D1. A same-origin request (or
  // a stale/untrusted legacy server_url) must authenticate against D1 rather
  // than waking or depending on a separate API host. Only an explicitly
  // selected, allow-listed custom API origin keeps the legacy remote-server
  // path used by desktop/VPS mode.
  const explicitCustomBackend = !usesCentralD1ForRequest(req);
  const centralDb = await getCentralDatabase();
  if (centralDb && !explicitCustomBackend) {
    try {
      const centralUser = await authenticateCentralRequest(req);
      if (!centralUser) {
        return { kind: 'unauthenticated', reason: 'upstream-401', upstreamStatus: 401, apiHost: 'cloudflare-d1' };
      }
      const profile = await centralDb.prepare('SELECT name FROM users WHERE id = ? LIMIT 1')
        .bind(centralUser.id).first<{ name: string }>();
      return {
        kind: 'authenticated',
        user: {
          id: centralUser.id,
          username: centralUser.username,
          role: centralUser.role,
          name: String(profile?.name || ''),
          isSuperAdmin: centralUser.isSuperAdmin,
          permissions: centralUser.permissions,
        },
      };
    } catch (error) {
      console.warn('[auth-gate] Cloudflare D1 session lookup failed', {
        errorName: error instanceof Error ? error.name : 'UnknownError',
      });
      return { kind: 'unavailable', reason: 'central-d1-auth-unavailable', apiHost: 'cloudflare-d1' };
    }
  }

  const apiBase = getApiBaseForRequest(req) || getConfiguredApiBase();

  const startedAt = Date.now();
  let upstreamHost = 'unknown';
  try { upstreamHost = new URL(apiBase).host; } catch { /* keep safe fallback */ }

  try {
    const response = await fetch(`${apiBase}/api/auth/me`, {
      headers: { Authorization: auth },
      // Free hosted API instances can need longer than five seconds to wake.
      // A timeout/network/5xx failure is NOT evidence that the user's token is
      // invalid; keep it distinct from a genuine 401 so the UI won't log out.
      signal: AbortSignal.timeout(15_000),
      cache: 'no-store',
    });

    if (response.status === 401 || response.status === 403) {
      return { kind: 'unauthenticated', reason: response.status === 401 ? 'upstream-401' : 'upstream-403', upstreamStatus: response.status, apiHost: upstreamHost };
    }
    if (!response.ok) {
      console.warn('[auth-gate] auth backend returned an unavailable status', {
        upstreamHost, status: response.status, durationMs: Date.now() - startedAt,
      });
      return { kind: 'unavailable', reason: 'auth-backend-http-error', upstreamStatus: response.status };
    }

    const user = (await response.json()) as AuthUser;
    if (!user || typeof user.id !== 'number') {
      console.warn('[auth-gate] auth backend returned an invalid user payload', {
        upstreamHost, durationMs: Date.now() - startedAt,
      });
      return { kind: 'unavailable', reason: 'invalid-auth-payload' };
    }
    return { kind: 'authenticated', user };
  } catch (error) {
    // Never log the Authorization header or token.
    console.warn('[auth-gate] auth backend could not be reached', {
      upstreamHost,
      durationMs: Date.now() - startedAt,
      errorName: error instanceof Error ? error.name : 'UnknownError',
    });
    return { kind: 'unavailable', reason: 'auth-backend-unreachable' };
  }
}

export async function requireUser(req: NextRequest): Promise<AuthUser | null> {
  const result = await resolveUser(req);
  return result.kind === 'authenticated' ? result.user : null;
}

/**
 * Validate the caller's session AND require a specific permission.
 * Session role/permissions are final for the authenticated session; a legacy
 * mustChangePassword flag must never interrupt archive operations.
 */
export async function requirePermission(
  req: NextRequest,
  permission: string
): Promise<AuthUser | null> {
  const user = await requireUser(req);
  if (!user) return null;
  // Admin and manager have broad operational access; viewers remain
  // permission-scoped via the permissions array.
  if (hasRolePermission(user, permission)) return user;
  return null;
}

/**
 * Validate the caller's session AND require AT LEAST ONE of the listed
 * permissions. Useful for endpoints that can be reached by either of two
 * roles (e.g. translate is allowed for both add_shows and edit_shows).
 *
 * Returns the user object if they have ANY of the listed permissions, or
 * null otherwise.
 */
export async function requirePermissionAny(
  req: NextRequest,
  ...permissions: string[]
): Promise<AuthUser | null> {
  const user = await requireUser(req);
  if (!user) return null;
  if (permissions.some(permission => hasRolePermission(user, permission))) return user;
  return null;
}

// ---------------------------------------------------------------------------
// Gate helpers — return a discriminated result that lets the caller
// distinguish "unauthenticated" (401) from "authenticated but forbidden" (403)
// and from "auth backend temporarily unreachable" (503). Answering 401 for a
// mere backend outage made the client clear a perfectly valid session and
// force-log the user out mid-action.
//
// Each gate makes exactly ONE call to the Bun API service (no double-fetch).
// ---------------------------------------------------------------------------

export type AuthGate =
  | { ok: true; user: AuthUser }
  | { ok: false; status: 401; reason: 'unauthenticated'; debug?: string }
  | { ok: false; status: 403; reason: 'permission-denied'; debug?: string }
  | { ok: false; status: 503; reason: 'auth-service-unavailable'; debug?: string };

/**
 * Check authentication without requiring a role-specific permission.
 * Used for read-only archive exports that every signed-in role may download.
 */
export async function gateAuthenticated(req: NextRequest): Promise<AuthGate> {
  const resolution = await resolveUser(req);
  if (resolution.kind === 'unauthenticated') return { ok: false, status: 401, reason: 'unauthenticated', debug: `${resolution.reason};upstream=${resolution.upstreamStatus || 'none'};api=${resolution.apiHost || 'none'}` };
  if (resolution.kind === 'unavailable') return { ok: false, status: 503, reason: 'auth-service-unavailable', debug: `${resolution.reason};upstream=${resolution.upstreamStatus || 'none'};api=${resolution.apiHost || 'none'}` };
  return { ok: true, user: resolution.user };
}

/**
 * Check authentication + a single permission, returning a gate result that
 * distinguishes 401 (unauthenticated) from 403 (forbidden).
 */
export async function gatePermission(
  req: NextRequest,
  permission: string
): Promise<AuthGate> {
  const resolution = await resolveUser(req);
  if (resolution.kind === 'unauthenticated') return { ok: false, status: 401, reason: 'unauthenticated', debug: `${resolution.reason};upstream=${resolution.upstreamStatus || 'none'};api=${resolution.apiHost || 'none'}` };
  if (resolution.kind === 'unavailable') return { ok: false, status: 503, reason: 'auth-service-unavailable', debug: `${resolution.reason};upstream=${resolution.upstreamStatus || 'none'};api=${resolution.apiHost || 'none'}` };
  const user = resolution.user;
  if (hasRolePermission(user, permission)) return { ok: true, user };
  return { ok: false, status: 403, reason: 'permission-denied' };
}

/**
 * Check authentication + at-least-one of several permissions, returning a
 * gate result that distinguishes 401 (unauthenticated) from 403 (forbidden)
 * and from 503 (unavailable).
 */
export async function gatePermissionAny(
  req: NextRequest,
  ...permissions: string[]
): Promise<AuthGate> {
  const resolution = await resolveUser(req);
  if (resolution.kind === 'unauthenticated') return { ok: false, status: 401, reason: 'unauthenticated', debug: `${resolution.reason};upstream=${resolution.upstreamStatus || 'none'};api=${resolution.apiHost || 'none'}` };
  if (resolution.kind === 'unavailable') return { ok: false, status: 503, reason: 'auth-service-unavailable', debug: `${resolution.reason};upstream=${resolution.upstreamStatus || 'none'};api=${resolution.apiHost || 'none'}` };
  const user = resolution.user;
  if (permissions.some(permission => hasRolePermission(user, permission))) return { ok: true, user };
  return { ok: false, status: 403, reason: 'permission-denied' };
}
