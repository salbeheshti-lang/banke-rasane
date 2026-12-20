import { NextResponse } from 'next/server';
import { authenticateCentralRequest, getCentralDatabase } from '@/lib/central-d1';
import { decryptSocialToken, encryptSocialToken, getSocialEncryptionKey, socialTokenFingerprint } from '@/lib/central-social-crypto';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

type BoundStatement = { bind: (...values: unknown[]) => BoundStatement };
type BatchDb = { prepare: (sql: string) => BoundStatement; batch: (items: BoundStatement[]) => Promise<unknown> };

function fail(error: string, status: number) {
  return NextResponse.json({ error }, { status, headers: { 'Cache-Control': 'no-store, private' } });
}

export async function GET(request: Request) {
  const db = await getCentralDatabase();
  if (!db) return fail('Central D1 database is not configured', 503);
  const user = await authenticateCentralRequest(request);
  if (!user) return fail('Unauthorized', 401);

  const personalResult = await db.prepare(
    'SELECT platform, chat_id, is_primary, updated_at FROM social_bot_credentials WHERE user_id = ? ORDER BY platform',
  ).bind(user.id).all<{ platform: string; chat_id: string; is_primary: number; updated_at: number }>();

  let canPublishOfficial = user.role === 'manager';
  if (!canPublishOfficial) {
    const designation = await db.prepare(
      'SELECT 1 AS allowed FROM social_official_publishers WHERE user_id = ? LIMIT 1',
    ).bind(user.id).first<{ allowed: number }>();
    canPublishOfficial = Boolean(designation);
  }

  // Never expose the organisation's destination metadata to viewers or
  // admins who have not been designated by the manager.
  const primaryResult = canPublishOfficial
    ? await db.prepare(
        'SELECT platform, chat_id, user_id, updated_at FROM social_bot_credentials WHERE is_primary = 1 ORDER BY platform',
      ).all<{ platform: string; chat_id: string; user_id: number; updated_at: number }>()
    : { results: [] as Array<{ platform: string; chat_id: string; user_id: number; updated_at: number }> };

  let eligibleAdmins: Array<{ id: number; username: string; name: string }> = [];
  let officialPublishers: Array<{ id: number; username: string; name: string }> = [];
  let availableOfficialBots: Array<{ userId: number; username: string; name: string; platform: string; chatId: string; isPrimary: boolean }> = [];
  if (user.role === 'manager') {
    const [eligible, designated, savedBots] = await Promise.all([
      db.prepare("SELECT id, username, name FROM users WHERE role = 'admin' AND is_active = 1 ORDER BY id")
        .all<{ id: number; username: string; name: string }>(),
      db.prepare("SELECT u.id, u.username, u.name FROM social_official_publishers p JOIN users u ON u.id = p.user_id WHERE u.role = 'admin' ORDER BY u.id")
        .all<{ id: number; username: string; name: string }>(),
      db.prepare("SELECT c.user_id, u.username, u.name, c.platform, c.chat_id, c.is_primary FROM social_bot_credentials c JOIN users u ON u.id = c.user_id WHERE u.role IN ('manager','admin') AND u.is_active = 1 ORDER BY c.platform, u.id")
        .all<{ user_id: number; username: string; name: string; platform: string; chat_id: string; is_primary: number }>(),
    ]);
    eligibleAdmins = eligible.results || [];
    officialPublishers = designated.results || [];
    availableOfficialBots = (savedBots.results || []).map(row => ({
      userId: Number(row.user_id), username: row.username, name: row.name || '',
      platform: row.platform, chatId: row.chat_id, isPrimary: Number(row.is_primary) === 1,
    }));
  }

  return NextResponse.json({
    personal: (personalResult.results || []).map(row => ({
      platform: row.platform, chatId: row.chat_id, isPrimary: Boolean(row.is_primary), updatedAt: row.updated_at,
    })),
    primary: (primaryResult.results || []).map(row => ({
      platform: row.platform, chatId: row.chat_id, isPrimary: true, ownerUserId: row.user_id, updatedAt: row.updated_at,
    })),
    canDesignatePrimary: user.role === 'manager',
    canPublishOfficial,
    ...(user.role === 'manager' ? { eligibleAdmins, officialPublishers, availableOfficialBots } : {}),
  }, { headers: { 'Cache-Control': 'no-store, private' } });
}
function validToken(value: string) {
  return /^[0-9]+:[A-Za-z0-9_-]{20,}$/.test(value);
}
function apiBase(platform: string) {
  return platform === 'telegram' ? 'https://api.telegram.org' : 'https://tapi.bale.ai';
}
async function platformJson(url: string) {
  const response = await fetch(url, { signal: AbortSignal.timeout(15000) });
  return response.json() as Promise<Record<string, any>>;
}

export async function POST(request: Request) {
  const db = await getCentralDatabase();
  if (!db) return fail('Central D1 database is not configured', 503);
  const user = await authenticateCentralRequest(request);
  if (!user) return fail('Unauthorized', 401);

  let body: unknown;
  try { body = await request.json(); } catch { return fail('درخواست نامعتبر است', 400); }
  if (!body || typeof body !== 'object' || Array.isArray(body)) return fail('درخواست نامعتبر است', 400);
  const input = body as Record<string, unknown>;
  if (Object.keys(input).some(key => !['platform', 'token', 'chatId', 'isPrimary'].includes(key))) {
    return fail('فقط پلتفرم، توکن، شناسه کانال و وضعیت ربات اصلی پذیرفته می‌شود', 400);
  }
  const platform = String(input.platform || '');
  const token = String(input.token || '').trim();
  const chatId = String(input.chatId || '').trim();
  const requestPrimary = input.isPrimary === true;
  if (!['telegram', 'bale'].includes(platform) || !validToken(token) || !chatId || chatId.length > 200) {
    return fail('پلتفرم، توکن یا شناسه مقصد معتبر نیست', 400);
  }
  if (requestPrimary && user.role !== 'manager') return fail('فقط مدیر می‌تواند ربات اصلی سازمان را تعیین کند', 403);

  const key = await getSocialEncryptionKey();
  if (!key) return fail('کلید رمزگذاری پایدار توکن‌های انتشار روی Worker تنظیم نشده است', 503);
  // Older per-user credentials may predate token fingerprints. Backfill them
  // with the same stable encryption key before applying the duplicate-token
  // guard; a single legacy row must not prevent every other user from saving
  // their own bot configuration.
  const legacyRows = await db.prepare(
    "SELECT user_id, platform, token_ciphertext, token_iv, token_auth_tag FROM social_bot_credentials WHERE token_fingerprint = ''",
  ).all<{ user_id: number; platform: string; token_ciphertext: string; token_iv: string; token_auth_tag: string }>();
  const legacyFingerprints = new Map<string, string>();
  const legacyUpdates: BoundStatement[] = [];
  try {
    for (const row of legacyRows.results || []) {
      const legacyToken = await decryptSocialToken(row.token_ciphertext, row.token_iv, row.token_auth_tag, key);
      const legacyFingerprint = await socialTokenFingerprint(legacyToken);
      const ownerKey = String(row.user_id) + ':' + row.platform;
      const priorOwner = legacyFingerprints.get(legacyFingerprint);
      if (priorOwner && priorOwner !== ownerKey) {
        return fail('یک توکن قدیمی در بیش از یک حساب ثبت شده است؛ برای هر حساب باید ربات شخصی جداگانه ثبت شود', 409);
      }
      legacyFingerprints.set(legacyFingerprint, ownerKey);
      const existing = await db.prepare(
        'SELECT user_id, platform FROM social_bot_credentials WHERE token_fingerprint = ? AND NOT (user_id = ? AND platform = ?) LIMIT 1',
      ).bind(legacyFingerprint, row.user_id, row.platform).first();
      if (existing) {
        return fail('یک توکن قدیمی قبلاً به حساب دیگری اختصاص یافته است؛ برای این حساب از توکن ربات جداگانه استفاده کنید', 409);
      }
      legacyUpdates.push(db.prepare(
        "UPDATE social_bot_credentials SET token_fingerprint = ? WHERE user_id = ? AND platform = ? AND token_fingerprint = ''",
      ).bind(legacyFingerprint, row.user_id, row.platform));
    }
    if (legacyUpdates.length) await (db as unknown as BatchDb).batch(legacyUpdates);
  } catch {
    return fail('توکن‌های قدیمی با کلید رمزگذاری فعلی قابل بازیابی نیستند؛ برای حفظ امنیت، تنظیمات ذخیره نشد', 503);
  }

  const fingerprint = await socialTokenFingerprint(token);
  const duplicate = await db.prepare(
    'SELECT user_id, platform FROM social_bot_credentials WHERE token_fingerprint = ? AND NOT (user_id = ? AND platform = ?) LIMIT 1',
  ).bind(fingerprint, user.id, platform).first<{ user_id: number; platform: string }>();
  if (duplicate) return fail('این توکن قبلاً به حساب دیگری اختصاص یافته است', 403);

  try {
    const base = apiBase(platform);
    const me = await platformJson(base + '/bot' + token + '/getMe');
    if (!me.ok || !me.result?.id) return fail('توکن ربات معتبر نیست', 400);
    const chat = await platformJson(base + '/bot' + token + '/getChat?chat_id=' + encodeURIComponent(chatId));
    if (!chat.ok || chat.result?.type !== 'channel') {
      return fail('کانال پیدا نشد یا ربات به آن دسترسی ندارد؛ شناسه کانال را بررسی کنید و ربات را به کانال بیفزایید', 400);
    }
    const member = await platformJson(base + '/bot' + token + '/getChatMember?chat_id=' +
      encodeURIComponent(chatId) + '&user_id=' + encodeURIComponent(String(me.result.id)));
    if (!member.ok || !['administrator', 'creator'].includes(member.result?.status) || member.result?.can_post_messages === false) {
      return fail('ربات باید در کانال مقصد مدیر و دارای مجوز انتشار باشد', 400);
    }

    const verifiedChatId = String(chat.result.id || chatId);
    if (requestPrimary) {
      const personal = await db.prepare(
        'SELECT user_id FROM social_bot_credentials WHERE platform = ? AND is_primary = 0 AND chat_id = ? AND user_id != ? LIMIT 1',
      ).bind(platform, verifiedChatId, user.id).first();
      if (personal) return fail('این کانال قبلاً به‌عنوان مقصد شخصی کاربر دیگری ثبت شده است', 409);
    } else {
      const official = await db.prepare(
        'SELECT chat_id FROM social_bot_credentials WHERE platform = ? AND is_primary = 1 LIMIT 1',
      ).bind(platform).first<{ chat_id: string }>();
      if (official && String(official.chat_id) === verifiedChatId) {
        return fail('کانال رسمی سازمان را نمی‌توان به‌عنوان مقصد شخصی ثبت کرد', 403);
      }
    }

    const encrypted = await encryptSocialToken(token, key);
    const now = Math.floor(Date.now() / 1000);
    const batchDb = db as unknown as BatchDb;
    const statements: BoundStatement[] = [];
    if (requestPrimary) {
      statements.push(batchDb.prepare(
        'UPDATE social_bot_credentials SET is_primary = 0 WHERE platform = ? AND is_primary = 1',
      ).bind(platform));
    }
    statements.push(batchDb.prepare(`INSERT INTO social_bot_credentials
      (user_id, platform, chat_id, token_ciphertext, token_iv, token_auth_tag, token_fingerprint, is_primary, updated_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(user_id, platform) DO UPDATE SET chat_id=excluded.chat_id,
      token_ciphertext=excluded.token_ciphertext, token_iv=excluded.token_iv,
      token_auth_tag=excluded.token_auth_tag, token_fingerprint=excluded.token_fingerprint,
      is_primary=excluded.is_primary, updated_at=excluded.updated_at`).bind(
        user.id, platform, verifiedChatId, encrypted.ciphertext, encrypted.iv, encrypted.authTag, fingerprint, requestPrimary ? 1 : 0, now,
      ));
    statements.push(batchDb.prepare(
      "INSERT INTO activity_log (user_id, username, action, target_type, target_id, details, created_at) VALUES (?, ?, ?, 'social_bot', ?, ?, ?)",
    ).bind(user.id, user.username, requestPrimary ? 'set_official_social_bot' : 'save_personal_social_bot',
      platform, 'destination=' + verifiedChatId, now));
    await batchDb.batch(statements);
    return NextResponse.json({ success: true, platform, chatId: verifiedChatId, isPrimary: requestPrimary, tokenStoredEncrypted: true },
      { headers: { 'Cache-Control': 'no-store, private' } });
  } catch {
    return fail('بررسی دسترسی ربات یا ذخیره امن تنظیمات ناموفق بود', 502);
  }
}

export async function DELETE(request: Request) {
  const db = await getCentralDatabase();
  if (!db) return fail('Central D1 database is not configured', 503);
  const user = await authenticateCentralRequest(request);
  if (!user) return fail('Unauthorized', 401);
  const platform = new URL(request.url).searchParams.get('platform') || '';
  if (!['telegram', 'bale'].includes(platform)) return fail('پلتفرم نامعتبر است', 400);

  const existing = await db.prepare(
    'SELECT is_primary FROM social_bot_credentials WHERE user_id = ? AND platform = ?',
  ).bind(user.id, platform).first<{ is_primary: number }>();
  if (!existing) return NextResponse.json({ success: true });
  if (existing.is_primary === 1 && user.role !== 'manager') {
    return fail('فقط مدیر می‌تواند ربات اصلی سازمان را حذف کند', 403);
  }
  const now = Math.floor(Date.now() / 1000);
  const batchDb = db as unknown as BatchDb;
  await batchDb.batch([
    batchDb.prepare('DELETE FROM social_bot_credentials WHERE user_id = ? AND platform = ?').bind(user.id, platform),
    batchDb.prepare(
      "INSERT INTO activity_log (user_id, username, action, target_type, target_id, details, created_at) VALUES (?, ?, 'delete_social_bot', 'social_bot', ?, 'Removed own bot configuration', ?)",
    ).bind(user.id, user.username, platform, now),
  ]);
  return NextResponse.json({ success: true }, { headers: { 'Cache-Control': 'no-store, private' } });
}
