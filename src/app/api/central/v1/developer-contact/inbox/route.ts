import { NextResponse } from 'next/server';
import { authenticateCentralRequest, getCentralDatabase } from '@/lib/central-d1';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

function fail(error: string, status: number) {
  return NextResponse.json({ success: false, error }, { status, headers: { 'Cache-Control': 'no-store, private' } });
}

function canUseInbox(user: { role: string; username: string; isSuperAdmin: boolean }) {
  return user.role === 'viewer' || (user.isSuperAdmin && user.username.trim().toLowerCase() === 'admin');
}

export async function GET(request: Request) {
  const db = await getCentralDatabase();
  if (!db) return fail('پایگاه مرکزی در دسترس نیست', 503);
  const user = await authenticateCentralRequest(request);
  if (!user) return fail('برای مشاهده صندوق ابتدا وارد حساب شوید', 401);
  if (!canUseInbox(user)) return fail('این صندوق برای این حساب در دسترس نیست', 403);

  const url = new URL(request.url);
  if (url.searchParams.get('markRead') === '1') {
    await db.prepare(
      "UPDATE developer_contact_messages SET is_read = 1 WHERE user_id = ? AND direction = 'developer' AND is_read = 0",
    ).bind(user.id).run();
  }

  const [thread, rows, unread] = await Promise.all([
    db.prepare('SELECT id, updated_at FROM developer_contact_threads WHERE user_id = ? LIMIT 1')
      .bind(user.id).first<{ id: number; updated_at: number }>(),
    db.prepare(
      `SELECT id, direction, message_text, delivery_status, is_read, created_at
         FROM (
           SELECT id, direction, message_text, delivery_status, is_read, created_at
             FROM developer_contact_messages
            WHERE user_id = ?
            ORDER BY created_at DESC, id DESC
            LIMIT 100
         )
        ORDER BY created_at ASC, id ASC`,
    ).bind(user.id).all<{
      id: number; direction: 'user' | 'developer'; message_text: string;
      delivery_status: string; is_read: number; created_at: number;
    }>(),
    db.prepare(
      "SELECT COUNT(*) AS total FROM developer_contact_messages WHERE user_id = ? AND direction = 'developer' AND is_read = 0",
    ).bind(user.id).first<{ total: number }>(),
  ]);

  return NextResponse.json({
    success: true,
    threadId: thread?.id ?? null,
    unreadCount: Number(unread?.total || 0),
    messages: (rows.results || []).map(row => ({
      id: Number(row.id),
      direction: row.direction,
      text: row.message_text,
      status: row.delivery_status,
      read: row.is_read === 1,
      createdAt: Number(row.created_at),
    })),
  }, { headers: { 'Cache-Control': 'no-store, private' } });
}
