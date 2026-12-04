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

// On Cloudflare Workers, BANKRESANEH_API_BASE is a runtime binding (not
// available via process.env at build time). Read it from the Cloudflare
// request context when available; fall back to process.env for local dev
// and Electron. This mirrors the pattern used in api/[...path]/route.ts.
//
// IMPORTANT: this must be called per-request (not at module load) because
// getCloudflareContext() only works inside a request handler on Workers.
function resolveApiBase(): string {
  try {
    const env = getCloudflareContext().env as { BANKRESANEH_API_BASE?: string };
    const v = env?.BANKRESANEH_API_BASE?.trim();
    if (v) return v;
  } catch {
    // Not in Cloudflare Workers runtime — fall through to process.env.
  }
  return process.env.BANKRESANEH_API_BASE || 'http://127.0.0.1:3002';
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
 * (https://something.space-z.ai, https://…workers.dev, …). The gateway
 * preserves the `Host` header and sends `X-Forwarded-Proto`, so the public
 * origin can be reconstructed reliably from those headers.
 */
function getPublicRequestOrigin(req: NextRequest): string | null {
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

export interface AuthUser {
  id: number;
  username: string;
  role: 'admin' | 'editor' | 'viewer';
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
  | { kind: 'unauthenticated'; reason: 'missing-bearer' | 'upstream-401' | 'upstream-403' }
  | { kind: 'unavailable'; reason: 'auth-backend-unreachable' | 'auth-backend-http-error' | 'invalid-auth-payload'; upstreamStatus?: number };

async function resolveUser(req: NextRequest): Promise<UserResolution> {
  const auth = req.headers.get('Authorization') || '';
  if (!auth.startsWith('Bearer ')) return { kind: 'unauthenticated', reason: 'missing-bearer' };
  // Session validity is a property of (token, configured backend) — the
  // backend that owns the `sessions` table — never of the client-selected
  // origin. A disallowed/stale X-BankResaneh-Api-Base previously produced
  // phantom auth failures (PDF export 503, import 403, forced logout);
  // fall back to the configured backend instead.
  const apiBase = getApiBaseForRequest(req) || getConfiguredApiBase();
  try {
    const r = await fetch(`${apiBase}/api/auth/me`, {
      headers: { Authorization: auth },
      // Long enough for cold-starting free-tier API hosts; a slow backend
      // must degrade to 503, never to a phantom 401 logout.
      signal: AbortSignal.timeout(15_000),
      cache: 'no-store',
    });
    if (r.status === 401 || r.status === 403) {
      return { kind: 'unauthenticated', reason: r.status === 401 ? 'upstream-401' : 'upstream-403' };
    }
    if (!r.ok) {
      return { kind: 'unavailable', reason: 'auth-backend-http-error', upstreamStatus: r.status };
    }
    const u = (await r.json()) as AuthUser;
    if (!u || typeof u.id !== 'number') {
      return { kind: 'unavailable', reason: 'invalid-auth-payload' };
    }
    return { kind: 'authenticated', user: u };
  } catch {
    return { kind: 'unavailable', reason: 'auth-backend-unreachable' };
  }
}

export async function requireUser(req: NextRequest): Promise<AuthUser | null> {
  const resolution = await resolveUser(req);
  return resolution.kind === 'authenticated' ? resolution.user : null;
}

/**
 * Validate the caller's session AND require a specific permission.
 * Returns the user object if they have the permission, or null otherwise.
 *
 * Permissions are checked via the Bun API service's /api/permissions endpoint
 * shape — we rely on the `permissions` array already present in the /api/auth/me
 * response (the Bun service populates it via getUserPermissions()).
 */
export async function requirePermission(
  req: NextRequest,
  permission: string
): Promise<AuthUser | null> {
  const user = await requireUser(req);
  if (!user || user.mustChangePassword) return null;
  // Super admin has all permissions.
  if (user.isSuperAdmin) return user;
  // Otherwise, check the permissions array.
  if (Array.isArray(user.permissions) && user.permissions.includes(permission)) {
    return user;
  }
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
  if (!user || user.mustChangePassword) return null;
  // Super admin has all permissions.
  if (user.isSuperAdmin) return user;
  // Otherwise, check if they have ANY of the listed permissions.
  if (Array.isArray(user.permissions)) {
    for (const p of permissions) {
      if (user.permissions.includes(p)) return user;
    }
  }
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
  | { ok: false; status: 401; reason: 'unauthenticated' }
  | { ok: false; status: 403; reason: 'password-change-required' | 'permission-denied' }
  | { ok: false; status: 503; reason: 'auth-service-unavailable' };

/**
 * Check authentication + a single permission, returning a gate result that
 * distinguishes 401 (unauthenticated), 403 (forbidden) and 503 (unavailable).
 */
export async function gatePermission(
  req: NextRequest,
  permission: string
): Promise<AuthGate> {
  const resolution = await resolveUser(req);
  if (resolution.kind === 'unauthenticated') return { ok: false, status: 401, reason: 'unauthenticated' };
  if (resolution.kind === 'unavailable') return { ok: false, status: 503, reason: 'auth-service-unavailable' };
  const user = resolution.user;
  if (user.mustChangePassword) return { ok: false, status: 403, reason: 'password-change-required' };
  if (user.isSuperAdmin) return { ok: true, user };
  if (Array.isArray(user.permissions) && user.permissions.includes(permission)) {
    return { ok: true, user };
  }
  return { ok: false, status: 403, reason: 'permission-denied' };
}

/**
 * Check authentication + at-least-one of several permissions, returning a
 * gate result that distinguishes 401 (unauthenticated), 403 (forbidden) and
 * 503 (unavailable).
 */
export async function gatePermissionAny(
  req: NextRequest,
  ...permissions: string[]
): Promise<AuthGate> {
  const resolution = await resolveUser(req);
  if (resolution.kind === 'unauthenticated') return { ok: false, status: 401, reason: 'unauthenticated' };
  if (resolution.kind === 'unavailable') return { ok: false, status: 503, reason: 'auth-service-unavailable' };
  const user = resolution.user;
  if (user.mustChangePassword) return { ok: false, status: 403, reason: 'password-change-required' };
  if (user.isSuperAdmin) return { ok: true, user };
  if (Array.isArray(user.permissions)) {
    for (const p of permissions) {
      if (user.permissions.includes(p)) return { ok: true, user };
    }
  }
  return { ok: false, status: 403, reason: 'permission-denied' };
}
