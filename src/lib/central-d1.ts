import { getCloudflareContext } from '@opennextjs/cloudflare';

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

export type CentralUser = {
  id: number;
  username: string;
  role: 'manager' | 'admin' | 'viewer';
};

export async function getCentralDatabase(): Promise<D1Database | null> {
  try {
    const context = getCloudflareContext();
    return (context.env as CentralEnv).BANKRESANEH_DB ?? null;
  } catch {
    return null;
  }
}

export async function authenticateCentralRequest(request: Request): Promise<CentralUser | null> {
  const authorization = request.headers.get('authorization') || '';
  if (!authorization.startsWith('Bearer ')) return null;
  const token = authorization.slice(7).trim();
  if (!token || token.length > 512) return null;

  const db = await getCentralDatabase();
  if (!db) return null;

  const now = Math.floor(Date.now() / 1000);
  const row = await db.prepare(
    `SELECT u.id, u.username, u.role, u.is_active, u.is_super_admin
       FROM sessions s
       JOIN users u ON u.id = s.user_id
      WHERE s.token = ? AND s.expires > ?
      LIMIT 1`,
  ).bind(token, now).first<{
    id: number;
    username: string;
    role: string;
    is_active: number;
    is_super_admin: number;
  }>();

  if (!row || row.is_active !== 1) return null;
  // The legacy API treats the super-admin flag as the authoritative manager
  // marker. Preserve that rule in D1 even when the stored role is "admin".
  const role = row.is_super_admin === 1
    ? 'manager'
    : row.role === 'editor' ? 'viewer' : row.role;
  if (!['manager', 'admin', 'viewer'].includes(role)) return null;

  return { id: Number(row.id), username: row.username, role: role as CentralUser['role'] };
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
  const logoIndex = Number(row.program_logo_index);
  return {
    num: Number(row.num),
    name: fa(row.name),
    category: fa(row.category),
    source: fa(row.source),
    size: fa(row.size),
    viewers: fa(row.viewers),
    style: fa(row.style),
    effects: fa(row.effects),
    layout: fa(row.layout),
    elements: fa(row.elements),
    materials: fa(row.materials),
    colors: fa(row.colors),
    lighting: fa(row.lighting),
    summary: fa(row.summary),
    descriptionFa: fa(row.descriptionFa),
    format: fa(row.format || ''),
    operationalCapacity: fa(row.operational_capacity || ''),
    programAnalysis: fa(row.program_analysis || ''),
    youtube: row.youtube || '',
    imdb: row.imdb || '',
    wikipedia: row.wikipedia || '',
    socialPost: fa(row.socialPost || ''),
    country: fa(row.country || ''),
    images,
    programImages,
    videos,
    tags,
    programLogo: Number.isInteger(logoIndex) && logoIndex >= 0 ? (images[logoIndex] || '') : '',
    decorIncluded: row.decor_included == null ? undefined : Boolean(row.decor_included),
    isFilm: Boolean(row.is_film),
    imageSource: row.image_source || '',
    imageUpdatedAt: Number(row.image_updated_at || 0),
  };
}
