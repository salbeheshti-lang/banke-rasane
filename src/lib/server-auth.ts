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
 * Resolve the API origin selected by the client without turning this route
 * into an unrestricted server-side request proxy. The configured backend is
 * always allowed; additional production backends must be explicitly listed
 * in BANKRESANEH_ALLOWED_API_ORIGINS (comma-separated HTTPS origins).
 */
/**
 * Build a same-origin URL and headers for an API request made by another
 * Next.js route. Using the same catch-all proxy as the browser keeps Cloudflare
 * and Render on the exact same runtime backend selection path.
 */
export function getSameOriginApiUrl(req: NextRequest, apiPath: string): string {
  const cleanPath = apiPath.replace(/^\\/+/, '');
  return new URL('/api/' + cleanPath, req.nextUrl.origin).toString();
}

export function getSameOriginApiHeaders(req: NextRequest): Headers {
  const headers = new Headers();
  const authorization = req.headers.get('Authorization');
  if (authorization) headers.set('Authorization', authorization);
  headers.set('X-BankResaneh-Api-Base', req.headers.get('x-bankresaneh-api-base') || req.nextUrl.origin);
  return headers;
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
 * Returns the user object on success, or null on any failure
 * (missing token, invalid token, expired session, suspended user,
 * API service down, etc.).
 */
type UserResolution =
  | { kind: 'authenticated'; user: AuthUser }
  | { kind: 'unauthenticated' }
  | { kind: 'unavailable'; reason: string; upstreamStatus?: number };

async function resolveUser(req: NextRequest): Promise<UserResolution> {
  const auth = req.headers.get('Authorization') || '';
  if (!auth.startsWith('Bearer ')) return { kind: 'unauthenticated' };

  const apiBase = getApiBaseForRequest(req);
  if (!apiBase) return { kind: 'unavailable', reason: 'api-origin-not-allowed' };

  const startedAt = Date.now();
  let upstreamHost = 'unknown';
  try { upstreamHost = new URL(apiBase).host; } catch { /* keep safe fallback */ }

  try {
    // Ask the same-origin API proxy used by the SPA to resolve the backend.
    // On Render, Cloudflare and packaged environments this avoids subtle
    // differences between process.env and runtime bindings in a route handler.
    const response = await fetch(getSameOriginApiUrl(req, 'auth/me'), {
      headers: getSameOriginApiHeaders(req),
      // Free hosted API instances can need longer than five seconds to wake.
      // A timeout/network/5xx failure is NOT evidence that the user's token is
      // invalid; keep it distinct from a genuine 401 so the UI won't log out.
      signal: AbortSignal.timeout(15_000),
      cache: 'no-store',
    });

    if (response.status === 401 || response.status === 403) {
      return { kind: 'unauthenticated' };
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
  if (!user) return null;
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
  if (!user) return null;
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
// distinguish "unauthenticated" (401) from "authenticated but forbidden" (403).
// This fixes the issue where requirePermission returns null for BOTH cases,
// causing some routes to respond 403 to unauthenticated callers.
//
// Each gate makes exactly ONE call to the Bun API service (no double-fetch).
// ---------------------------------------------------------------------------

export type AuthGate =
  | { ok: true; user: AuthUser }
  | { ok: false; status: 401; reason: 'unauthenticated' }
  | { ok: false; status: 403; reason: 'permission-denied' }
  | { ok: false; status: 503; reason: 'auth-service-unavailable' };

/**
 * Check authentication + a single permission, returning a gate result that
 * distinguishes 401 (unauthenticated) from 403 (forbidden).
 */
export async function gatePermission(
  req: NextRequest,
  permission: string
): Promise<AuthGate> {
  const resolution = await resolveUser(req);
  if (resolution.kind === 'unauthenticated') return { ok: false, status: 401, reason: 'unauthenticated' };
  if (resolution.kind === 'unavailable') return { ok: false, status: 503, reason: 'auth-service-unavailable' };
  const user = resolution.user;
  if (user.isSuperAdmin) return { ok: true, user };
  if (Array.isArray(user.permissions) && user.permissions.includes(permission)) {
    return { ok: true, user };
  }
  return { ok: false, status: 403, reason: 'permission-denied' };
}

/**
 * Check authentication + at-least-one of several permissions, returning a
 * gate result that distinguishes 401 (unauthenticated) from 403 (forbidden).
 */
export async function gatePermissionAny(
  req: NextRequest,
  ...permissions: string[]
): Promise<AuthGate> {
  const resolution = await resolveUser(req);
  if (resolution.kind === 'unauthenticated') return { ok: false, status: 401, reason: 'unauthenticated' };
  if (resolution.kind === 'unavailable') return { ok: false, status: 503, reason: 'auth-service-unavailable' };
  const user = resolution.user;
  if (user.isSuperAdmin) return { ok: true, user };
  if (Array.isArray(user.permissions)) {
    for (const p of permissions) {
      if (user.permissions.includes(p)) return { ok: true, user };
    }
  }
  return { ok: false, status: 403, reason: 'permission-denied' };
}
