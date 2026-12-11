import { NextResponse } from 'next/server';
import { authenticateCentralRequest, getCentralDatabase } from '@/lib/central-d1';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

function fail(error: string, status: number) {
  return NextResponse.json({ error }, { status, headers: { 'Cache-Control': 'no-store, private' } });
}

export async function GET(request: Request) {
  const db = await getCentralDatabase();
  if (!db) return fail('Central D1 database is not configured', 503);
  const user = await authenticateCentralRequest(request);
  if (!user) return fail('Unauthorized', 401);

  const own = await db.prepare(
    'SELECT platform, chat_id, is_primary, updated_at FROM social_bot_credentials WHERE user_id = ? ORDER BY platform',
  ).bind(user.id).all<{ platform: string; chat_id: string; is_primary: number; updated_at: number }>();

  const designated = user.role === 'admin'
    ? await db.prepare('SELECT 1 AS allowed FROM social_official_publishers WHERE user_id = ? LIMIT 1')
        .bind(user.id).first<{ allowed: number }>()
    : null;
  const canPublishOfficial = user.role === 'manager' || !!designated;
  const result: Record<string, unknown> = {
    personal: (own.results || []).map(row => ({
      platform: row.platform,
      chatId: row.chat_id,
      isPrimary: !!row.is_primary,
      updatedAt: row.updated_at,
    })),
    canDesignatePrimary: user.role === 'manager',
    canPublishOfficial,
  };

  if (user.role === 'manager') {
    const [publishers, admins] = await Promise.all([
      db.prepare(
        "SELECT u.id, u.username, u.name FROM social_official_publishers p JOIN users u ON u.id = p.user_id WHERE u.role = 'admin' ORDER BY u.id",
      ).all<{ id: number; username: string; name: string }>(),
      db.prepare(
        "SELECT id, username, name FROM users WHERE role = 'admin' AND is_active = 1 ORDER BY id",
      ).all<{ id: number; username: string; name: string }>(),
    ]);
    result.officialPublishers = publishers.results || [];
    result.eligibleAdmins = admins.results || [];
  }

  if (canPublishOfficial) {
    const primary = await db.prepare(
      'SELECT platform, chat_id, user_id FROM social_bot_credentials WHERE is_primary = 1 ORDER BY platform',
    ).all<{ platform: string; chat_id: string; user_id: number }>();
    result.primary = (primary.results || []).map(row => ({
      platform: row.platform,
      chatId: row.chat_id,
      ownerUserId: row.user_id,
    }));
  }

  return NextResponse.json(result, { headers: { 'Cache-Control': 'no-store, private' } });
}
