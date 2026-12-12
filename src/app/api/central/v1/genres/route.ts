import { NextResponse } from 'next/server';
import { authenticateCentralRequest, getCentralDatabase, hasCentralPermission } from '@/lib/central-d1';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

const jsonError = (error: string, status: number) => NextResponse.json({ error }, { status, headers: { 'Cache-Control': 'no-store' } });
const nowSec = () => Math.floor(Date.now() / 1000);

function normalizeCatalogValue(value: unknown): string {
  return String(value || '').normalize('NFKC').toLowerCase()
    .replace(/[يى]/g, 'ی').replace(/ك/g, 'ک').replace(/[ۀة]/g, 'ه')
    .replace(/[\u064B-\u065F\u0670]/g, '').replace(/[\u200c\u200d\uFEFF]/g, ' ')
    .replace(/[^\p{L}\p{N}]+/gu, ' ').replace(/\s+/g, ' ').trim();
}

function rewriteGenreCategory(category: unknown, oldName: string, newName: string | null): string {
  const oldKey = normalizeCatalogValue(oldName);
  if (!oldKey) return String(category || '');
  const parts = String(category || '').split('|').map((part) => part.trim()).filter(Boolean);
  const next = newName === null
    ? parts.filter((part) => normalizeCatalogValue(part) !== oldKey)
    : parts.map((part) => normalizeCatalogValue(part) === oldKey ? newName : part);
  return next.join(' | ');
}

function normalizeAliases(value: unknown): string[] {
  return Array.isArray(value)
    ? [...new Set(value.filter((item): item is string => typeof item === 'string').map((item) => item.trim()).filter((item) => item && item.length <= 80))].slice(0, 20)
    : [];
}

export async function GET(request: Request) {
  const db = await getCentralDatabase();
  if (!db) return jsonError('Central D1 database is not configured', 503);
  const user = await authenticateCentralRequest(request);
  if (!user) return jsonError('Unauthorized', 401);
  const result = await db.prepare(
    'SELECT id, name_fa, name, color, description, aliases, is_active FROM custom_genres ORDER BY created_at, name_fa',
  ).all<Record<string, unknown>>();
  const genres = (result.results || []).map((row) => {
    let aliases: string[] = [];
    try { const parsed = JSON.parse(String(row.aliases || '[]')); if (Array.isArray(parsed)) aliases = parsed.filter((item): item is string => typeof item === 'string'); } catch {}
    return {
      id: String(row.id),
      nameFa: String(row.name_fa || ''),
      name: String(row.name || row.name_fa || ''),
      color: String(row.color || '#0d7c4a'),
      description: String(row.description || ''),
      isActive: Number(row.is_active) === 1,
      aliases,
    };
  });
  return NextResponse.json({ genres }, { headers: { 'Cache-Control': 'no-store' } });
}

export async function POST(request: Request) {
  const db = await getCentralDatabase();
  if (!db) return jsonError('Central D1 database is not configured', 503);
  const admin = await authenticateCentralRequest(request);
  if (!admin) return jsonError('Unauthorized', 401);
  if (!hasCentralPermission(admin, 'manage_genres')) return jsonError('فقط کاربران مجاز می‌توانند ژانر بسازند', 403);

  let body: Record<string, unknown>;
  try { const parsed = await request.json(); if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return jsonError('اطلاعات ژانر نامعتبر است', 400); body = parsed as Record<string, unknown>; }
  catch { return jsonError('اطلاعات ژانر نامعتبر است', 400); }
  const id = String(body.id || '').trim();
  const nameFa = String(body.nameFa || '').trim();
  const name = String(body.name || nameFa).trim();
  const color = String(body.color || '#0d7c4a').trim();
  const description = String(body.description || '').trim();
  const aliases = normalizeAliases(body.aliases);
  if (!id || id.length > 100 || !nameFa || nameFa.length > 80 || name.length > 80 ||
      !/^#[0-9a-fA-F]{6}$/.test(color) || description.length > 1000) return jsonError('اطلاعات ژانر معتبر نیست', 400);

  const now = nowSec();
  try {
    await db.prepare(
      'INSERT INTO custom_genres (id, name_fa, name, color, description, aliases, is_active, created_by, updated_by, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, 1, ?, ?, ?, ?)',
    ).bind(id, nameFa, name, color, description, JSON.stringify(aliases), admin.id, admin.id, now, now).run();
    await db.prepare(
      'INSERT INTO activity_log (user_id, username, action, target_type, target_id, details, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)',
    ).bind(admin.id, admin.username, 'create_genre', 'genre', id, 'Created custom genre "' + nameFa + '"', now).run();
    return NextResponse.json({ genre: { id, nameFa, name, color, description, aliases } }, { status: 201 });
  } catch (error) {
    if (/UNIQUE|constraint/i.test(String(error))) return jsonError('شناسه ژانر تکراری است', 409);
    console.error('[central-d1] create genre failed', error);
    return jsonError('ایجاد ژانر ناموفق بود', 503);
  }
}

export async function PUT(request: Request) {
  const db = await getCentralDatabase();
  if (!db) return jsonError('Central D1 database is not configured', 503);
  const admin = await authenticateCentralRequest(request);
  if (!admin) return jsonError('Unauthorized', 401);
  if (!hasCentralPermission(admin, 'manage_genres')) return jsonError('فقط کاربران مجاز می‌توانند ژانر ویرایش کنند', 403);
  const id = String(new URL(request.url).searchParams.get('id') || '').trim();
  if (!id) return jsonError('شناسه ژانر نامعتبر است', 400);

  let body: Record<string, unknown>;
  try { const parsed = await request.json(); if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return jsonError('اطلاعات ژانر نامعتبر است', 400); body = parsed as Record<string, unknown>; }
  catch { return jsonError('اطلاعات ژانر نامعتبر است', 400); }
  const nameFa = String(body.nameFa || '').trim();
  const name = String(body.name || nameFa).trim();
  const color = String(body.color || '#0d7c4a').trim();
  const description = String(body.description || '').trim();
  const aliases = normalizeAliases(body.aliases);
  if (!nameFa || nameFa.length > 80 || name.length > 80 || !/^#[0-9a-fA-F]{6}$/.test(color) || description.length > 1000) return jsonError('اطلاعات ژانر معتبر نیست', 400);

  const target = await db.prepare('SELECT name_fa, aliases FROM custom_genres WHERE id = ? LIMIT 1')
    .bind(id).first<{ name_fa: string; aliases: string }>();
  if (!target) return jsonError('ژانر یافت نشد', 404);
  const oldLabels = [target.name_fa];
  try { const parsed = JSON.parse(target.aliases || '[]'); if (Array.isArray(parsed)) oldLabels.push(...parsed.filter((item): item is string => typeof item === 'string')); } catch {}
  const uniqueOldLabels = [...new Set(oldLabels.map((item) => String(item || '').trim()).filter(Boolean))];
  const rows = await db.prepare('SELECT num, category FROM shows').all<{ num: number; category: string }>();
  let migratedCount = 0;
  for (const row of rows.results || []) {
    let nextCategory = row.category;
    for (const label of uniqueOldLabels) nextCategory = rewriteGenreCategory(nextCategory, label, nameFa);
    if (nextCategory !== row.category) {
      await db.prepare('UPDATE shows SET category = ? WHERE num = ?').bind(nextCategory, row.num).run();
      migratedCount++;
    }
  }
  const now = nowSec();
  await db.prepare(
    'UPDATE custom_genres SET name_fa = ?, name = ?, color = ?, description = ?, aliases = ?, is_active = 1, updated_by = ?, updated_at = ? WHERE id = ?',
  ).bind(nameFa, name, color, description, JSON.stringify(aliases), admin.id, now, id).run();
  await db.prepare(
    'INSERT INTO activity_log (user_id, username, action, target_type, target_id, details, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)',
  ).bind(admin.id, admin.username, 'update_genre', 'genre', id, 'Updated genre "' + nameFa + '"; migrated ' + migratedCount + ' shows', now).run();
  return NextResponse.json({ success: true, genre: { id, nameFa, name, color, description, aliases }, migratedCount });
}

export async function DELETE(request: Request) {
  const db = await getCentralDatabase();
  if (!db) return jsonError('Central D1 database is not configured', 503);
  const admin = await authenticateCentralRequest(request);
  if (!admin) return jsonError('Unauthorized', 401);
  if (!hasCentralPermission(admin, 'manage_genres')) return jsonError('فقط کاربران مجاز می‌توانند ژانر حذف کنند', 403);
  const id = String(new URL(request.url).searchParams.get('id') || '').trim();
  if (!id) return jsonError('شناسه ژانر نامعتبر است', 400);
  const target = await db.prepare('SELECT name_fa, aliases FROM custom_genres WHERE id = ? LIMIT 1')
    .bind(id).first<{ name_fa: string; aliases: string }>();
  if (!target) return jsonError('ژانر یافت نشد', 404);
  const oldLabels = [target.name_fa];
  try { const parsed = JSON.parse(target.aliases || '[]'); if (Array.isArray(parsed)) oldLabels.push(...parsed.filter((item): item is string => typeof item === 'string')); } catch {}
  const uniqueOldLabels = [...new Set(oldLabels.map((item) => String(item || '').trim()).filter(Boolean))];
  const rows = await db.prepare('SELECT num, category FROM shows').all<{ num: number; category: string }>();
  let clearedCount = 0;
  for (const row of rows.results || []) {
    let nextCategory = row.category;
    for (const label of uniqueOldLabels) nextCategory = rewriteGenreCategory(nextCategory, label, null);
    if (nextCategory !== row.category) {
      await db.prepare('UPDATE shows SET category = ? WHERE num = ?').bind(nextCategory, row.num).run();
      clearedCount++;
    }
  }
  if (id === 'decor') {
    const rows = await db.prepare('SELECT num FROM shows WHERE decor_included = 1').all<{ num: number }>();
    for (const row of rows.results || []) {
      await db.prepare('UPDATE shows SET decor_included = 0 WHERE num = ?').bind(row.num).run();
      clearedCount++;
    }
  }
  const now = nowSec();
  await db.prepare('UPDATE custom_genres SET is_active = 0, updated_by = ?, updated_at = ? WHERE id = ?')
    .bind(admin.id, now, id).run();
  await db.prepare(
    'INSERT INTO activity_log (user_id, username, action, target_type, target_id, details, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)',
  ).bind(admin.id, admin.username, 'delete_genre', 'genre', id, 'Deactivated genre "' + target.name_fa + '"; cleared ' + clearedCount + ' show categories', now).run();
  return NextResponse.json({ success: true, affectedShows: clearedCount });
}
