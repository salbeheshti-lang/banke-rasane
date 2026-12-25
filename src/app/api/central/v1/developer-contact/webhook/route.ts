import { NextResponse } from 'next/server';
import { getCloudflareContext } from '@opennextjs/cloudflare';
import { getCentralDatabase } from '@/lib/central-d1';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

type WebhookEnv = {
  DEVELOPER_TELEGRAM_WEBHOOK_SECRET?: string;
  DEVELOPER_TELEGRAM_BOT_TOKEN?: string;
  DEVELOPER_TELEGRAM_CHAT_ID?: string;
};

function constantTimeEqual(left: string, right: string): boolean {
  const a = new TextEncoder().encode(left);
  const b = new TextEncoder().encode(right);
  let diff = a.length ^ b.length;
  const length = Math.max(a.length, b.length);
  for (let i = 0; i < length; i++) diff |= (a[i] || 0) ^ (b[i] || 0);
  return diff === 0;
}

function reply(status = 200) {
  return NextResponse.json({ ok: status === 200 }, { status, headers: { 'Cache-Control': 'no-store' } });
}

async function resolveWebhookSecret(token: string, configuredSecret?: string): Promise<string> {
  const configured = String(configuredSecret || '').trim();
  if (/^[A-Za-z0-9_-]{32,256}$/.test(configured)) return configured;
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(token));
  return Array.from(new Uint8Array(digest), byte => byte.toString(16).padStart(2, '0')).join('');
}

export async function POST(request: Request) {
  let env: WebhookEnv;
  try {
    env = getCloudflareContext().env as WebhookEnv;
  } catch {
    return reply(503);
  }
  const botToken = String(env.DEVELOPER_TELEGRAM_BOT_TOKEN || '').trim();
  const configuredChatId = String(env.DEVELOPER_TELEGRAM_CHAT_ID || '').trim();
  if (!/^\d{5,}:[A-Za-z0-9_-]{20,}$/.test(botToken) || !/^-?\d{5,}$/.test(configuredChatId)) return reply(503);
  const expectedSecret = await resolveWebhookSecret(botToken, env.DEVELOPER_TELEGRAM_WEBHOOK_SECRET);
  const receivedSecret = request.headers.get('x-telegram-bot-api-secret-token') || '';
  if (!constantTimeEqual(receivedSecret, expectedSecret)) return reply(403);

  const length = Number(request.headers.get('content-length') || 0);
  if (length > 64_000) return reply(413);
  let update: any;
  try {
    update = await request.json();
  } catch {
    return reply(400);
  }

  const updateId = Number(update?.update_id);
  const message = update?.message;
  const chat = message?.chat;
  const sender = message?.from;
  const replyToId = Number(message?.reply_to_message?.message_id);
  const text = String(message?.text || message?.caption || '').trim();
  const chatId = String(chat?.id ?? '');
  // This integration intentionally accepts replies only from the configured private developer chat.
  if (!Number.isSafeInteger(updateId) || chat?.type !== 'private' || chatId !== configuredChatId ||
      String(sender?.id ?? '') !== configuredChatId || sender?.is_bot === true ||
      !Number.isSafeInteger(replyToId) || !text || text.length > 4000) return reply();

  const db = await getCentralDatabase();
  if (!db) return reply(503);
  const original = await db.prepare(
    `SELECT id, thread_id, user_id
       FROM developer_contact_messages
      WHERE direction = 'user' AND delivery_status = 'sent'
        AND telegram_chat_id = ? AND telegram_message_id = ?
      LIMIT 1`,
  ).bind(chatId, replyToId).first<{ id: number; thread_id: number; user_id: number }>();
  if (!original) return reply();

  const now = Math.floor(Date.now() / 1000);
  await db.prepare(
    `INSERT OR IGNORE INTO developer_contact_messages
      (thread_id, user_id, direction, message_text, telegram_chat_id, reply_to_telegram_message_id,
       telegram_update_id, delivery_status, is_read, created_at)
     VALUES (?, ?, 'developer', ?, ?, ?, ?, 'received', 0, ?)`,
  ).bind(original.thread_id, original.user_id, text, chatId, replyToId, updateId, now).run();
  await db.prepare('UPDATE developer_contact_threads SET updated_at = ? WHERE id = ?')
    .bind(now, original.thread_id).run();
  return reply();
}
