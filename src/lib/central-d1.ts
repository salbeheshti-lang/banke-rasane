import { getCloudflareContext } from '@opennextjs/cloudflare';
import { cleanReportCategory } from './report-category';

type D1Statement = {
  bind: (...values: unknown[]) => D1Statement;
  first: <T = Record<string, unknown>>() => Promise<T | null>;
  all: <T = Record<string, unknown>>() => Promise<{ results?: T[] }>;
  run: () => Promise<unknown>;
};

type D1Database = {
  prepare: (sql: string) => D1Statement;
};

type CentralEnv = { BANKRESANEH_DB?: D1Database };

export const CENTRAL_PERMISSION_KEYS = [
  'manage_users', 'create_admins', 'suspend_users', 'add_shows', 'edit_shows',
  'delete_shows', 'manage_genres', 'manage_settings', 'manage_ai_models', 'view_activity',
  'view_user_phone', 'view_user_details', 'export_reports',
] as const;

export type CentralPermission = typeof CENTRAL_PERMISSION_KEYS[number];

export type CentralUser = {
  id: number;
  username: string;
  role: 'manager' | 'admin' | 'viewer';
  permissions: CentralPermission[];
  isSuperAdmin: boolean;
};

export function parseCentralPermissions(value: unknown, role: CentralUser['role']): CentralPermission[] {
  if (role === 'manager') return [...CENTRAL_PERMISSION_KEYS];
  if (role === 'viewer') return ['export_reports'];
  const stored = Array.isArray(value)
    ? value.join(',')
    : typeof value === 'string' ? value.trim() : '';
  if (stored === 'NONE') return [];
  if (stored) {
    return stored.split(',').map((item) => item.trim())
      .filter((item): item is CentralPermission => CENTRAL_PERMISSION_KEYS.includes(item as CentralPermission));
  }
  return CENTRAL_PERMISSION_KEYS.filter((permission) => !['view_user_phone', 'view_user_details', 'manage_ai_models'].includes(permission));
}

export function hasCentralPermission(user: CentralUser, permission: CentralPermission): boolean {
  return user.permissions.includes(permission);
}

export async function getCentralDatabase(): Promise<D1Database | null> {
  try {
    const context = getCloudflareContext();
    return (context.env as CentralEnv).BANKRESANEH_DB ?? null;
  } catch {
    return null;
  }
}

export async function hashCentralSessionToken(token: string): Promise<string> {
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(token));
  return [...new Uint8Array(digest)].map((value) => value.toString(16).padStart(2, '0')).join('');
}

export async function authenticateCentralRequest(request: Request): Promise<CentralUser | null> {
  const authorization = request.headers.get('authorization') || '';
  if (!authorization.startsWith('Bearer ')) return null;
  const token = authorization.slice(7).trim();
  if (!token || token.length > 512) return null;

  const db = await getCentralDatabase();
  if (!db) return null;
  const tokenHash = await hashCentralSessionToken(token);

  const now = Math.floor(Date.now() / 1000);
  const row = await db.prepare(
    `SELECT u.id, u.username, u.role, u.is_active, u.is_super_admin, u.permissions
       FROM sessions s
       JOIN users u ON u.id = s.user_id
      WHERE s.token = ? AND s.expires > ?
      LIMIT 1`,
  ).bind(tokenHash, now).first<{
    id: number;
    username: string;
    role: string;
    is_active: number;
    is_super_admin: number;
    permissions: string;
  }>();

  if (!row || row.is_active !== 1) return null;
  const isSuperAdmin = row.is_super_admin === 1;
  const role = isSuperAdmin ? 'manager' : row.role === 'editor' ? 'viewer' : row.role;
  if (!['manager', 'admin', 'viewer'].includes(role)) return null;
  const normalizedRole = role as CentralUser['role'];

  return {
    id: Number(row.id),
    username: row.username,
    role: normalizedRole,
    permissions: parseCentralPermissions(row.permissions, normalizedRole),
    isSuperAdmin,
  };
}

function parseJsonArray(value: unknown): unknown[] {
  if (Array.isArray(value)) return value;
  if (typeof value !== 'string' || !value) return [];
  try {
    const parsed = JSON.parse(value);
    return Array.isArray(parsed) ? parsed : [];
  } catch {
    return [];
  }
}

function normalizePersianPluralSpacing(value: unknown): unknown {
  if (typeof value !== 'string') return value;
  return value.replace(/([\u0600-\u06FF]{2,})\s*ها(?=$|[\s،؛,.!?؟:)\]])/g, '$1\u200cها');
}

export function centralRowToShow(row: Record<string, unknown>) {
  const fa = normalizePersianPluralSpacing;
  const images = parseJsonArray(row.images);
  const programImages = parseJsonArray(row.program_images);
  const videos = parseJsonArray(row.videos);
  const tags = parseJsonArray(row.tags).map(fa);
  const topicTags = parseJsonArray(row.topic_tags).map(fa);
  const purposeTags = parseJsonArray(row.purpose_tags).map(fa);
  const featureTags = parseJsonArray(row.feature_tags).map(fa);
  const decorSources = parseJsonArray(row.decor_sources)
    .filter((item: unknown): item is Record<string, unknown> => !!item && typeof item === 'object' && !Array.isArray(item))
    .map(item => ({
      title: String(item.title || ''),
      url: String(item.url || ''),
      sourceType: String(item.sourceType || ''),
      seasonLabel: String(item.seasonLabel || ''),
    }))
    .filter(item => item.url);
  let keyCredits: any = { cast: [], directors: [], hosts: [] };
  try { const parsed = JSON.parse(String(row.key_credits || '{}')); if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) keyCredits = parsed; } catch {}
  const cleanCredits = (items: unknown) => Array.isArray(items) ? items.map(fa).filter(Boolean) : [];
  keyCredits = { cast: cleanCredits(keyCredits.cast), directors: cleanCredits(keyCredits.directors), hosts: cleanCredits(keyCredits.hosts) };
  const logoIndex = Number(row.program_logo_index);
  return {
    num: Number(row.num),
    name: fa(row.name),
    category: cleanReportCategory(fa(row.category)),
    source: fa(row.source),
    size: fa(row.size),
    viewers: fa(row.viewers),
    spaceType: fa(row.space_type || ''),
    style: fa(row.style),
    colorMood: fa(row.color_mood || ''),
    effects: fa(row.effects),
    layout: fa(row.layout),
    elements: fa(row.elements),
    materials: fa(row.materials),
    colors: fa(row.colors),
    lighting: fa(row.lighting),
    summary: fa(row.summary),
    decorSummary: fa(row.decor_summary || ''),
    decorDescription: fa(row.decor_description || ''),
    decorSources,
    descriptionFa: fa(row.descriptionFa),
    format: fa(row.format || ''),
    releaseYear: fa(row.release_year || ''),
    runtime: fa(row.runtime || ''),
    broadcastStatus: fa(row.broadcast_status || ''),
    keyCredits,
    operationalCapacity: fa(row.operational_capacity || ''),
    programAnalysis: fa(row.program_analysis || ''),
    youtube: row.youtube || '',
    imdb: row.imdb || '',
    wikipedia: row.wikipedia || '',
    socialPost: fa(row.socialPost || ''),
    country: fa(row.country || ''),
    images,
    programImages,
    coverImageReference: String(row.cover_image || ''),
    videos,
    tags,
    topicTags,
    purposeTags,
    featureTags,
    programLogo: Number.isInteger(logoIndex) && logoIndex >= 0 ? (images[logoIndex] || '') : '',
    decorIncluded: row.decor_included == null ? undefined : Boolean(row.decor_included),
    isFilm: Boolean(row.is_film),
    imageSource: row.image_source || '',
    imageUpdatedAt: Number(row.image_updated_at || 0),
  };
}
