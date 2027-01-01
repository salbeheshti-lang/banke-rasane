import { NextResponse } from 'next/server';
import { authenticateCentralRequest, getCentralDatabase } from '@/lib/central-d1';
import { decryptSocialToken, encryptSocialToken, getSocialEncryptionKey, socialTokenFingerprint } from '@/lib/central-social-crypto';
import { ensureSocialPublishPermissions } from '@/lib/social-publish-permissions';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

type BoundStatement = { bind: (...values: unknown[]) => BoundStatement };
type BatchDb = { prepare: (sql: string) => BoundStatement; batch: (items: BoundStatement[]) => Promise<unknown> };

function fail(error: string, status: number) {
  return NextResponse.json({ error }, { status, headers: { 'Cache-Control': 'no-store, private' } });
}

async function readSocialBotSettingsLocked(db: any): Promise<boolean> {
  const row = await db.prepare(
    "SELECT setting_json FROM app_settings WHERE setting_key = 'social_bot_config_locked' LIMIT 1",
  ).first() as { setting_json?: string } | null;
  try { return JSON.parse(String(row?.setting_json || '{}')).locked === true; } catch { return false; }
}

async function writeSocialBotSettingsLocked(db: any, locked: boolean, userId: number): Promise<void> {
  const now = Math.floor(Date.now() / 1000);
  await db.prepare(`INSERT INTO app_settings (setting_key, setting_json, updated_by, updated_at)
    VALUES ('social_bot_config_locked', ?, ?, ?)
    ON CONFLICT(setting_key) DO UPDATE SET setting_json=excluded.setting_json,
    updated_by=excluded.updated_by, updated_at=excluded.updated_at`)
    .bind(JSON.stringify({ locked }), userId, now).run();
}

export async function GET(request: Request) {
  const db = await getCentralDatabase();
  if (!db) return fail('Central D1 database is not configured', 503);
  const user = await authenticateCentralRequest(request);
  if (!user) return fail('Unauthorized', 401);

  await ensureSocialPublishPermissions(db);
  const settingsLocked = await readSocialBotSettingsLocked(db);
  const personalResult = await db.prepare(
    'SELECT platform, chat_id, is_primary, updated_at FROM social_bot_credentials WHERE user_id = ? ORDER BY platform',
  ).bind(user.id).all<{ platform: string; chat_id: string; is_primary: number; updated_at: number }>();

  const grantResult = user.isSuperAdmin
    ? { results: [{ destination: 'personal' }, { destination: 'official' }] as Array<{ destination: string }> }
    : await db.prepare(
        'SELECT destination FROM social_publish_permissions WHERE user_id = ?',
      ).bind(user.id).all<{ destination: string }>();
  const destinations = new Set((grantResult.results || []).map(row => row.destination));
  // Personal publishing is always scoped to the caller's own credential in POST;
  // users do not need an owner-issued grant to publish to their own channel.
  const canPublishPersonal = true;
  const canPublishOfficial = user.isSuperAdmin || destinations.has('official');

  // Organisation channel metadata is returned only to the owner or a user
  // explicitly granted official-channel publishing permission.
  const primaryResult = canPublishOfficial
    ? await db.prepare(
        'SELECT platform, chat_id, updated_by AS user_id, updated_at FROM social_official_bot_credentials ORDER BY platform',
      ).all<{ platform: string; chat_id: string; user_id: number; updated_at: number }>()
    : { results: [] as Array<{ platform: string; chat_id: string; user_id: number; updated_at: number }> };

  let eligibleUsers: Array<{ id: number; username: string; name: string; role: string }> = [];
  let publisherPermissions: Array<{ userId: number; destinations: string[] }> = [];
  if (user.isSuperAdmin) {
    const [eligible, grants] = await Promise.all([
      db.prepare("SELECT id, username, name, role FROM users WHERE is_active = 1 AND is_super_admin = 0 AND role = 'admin' ORDER BY id")
        .all<{ id: number; username: string; name: string; role: string }>(),
      db.prepare('SELECT user_id, destination FROM social_publish_permissions ORDER BY user_id, destination')
        .all<{ user_id: number; destination: string }>(),
    ]);
    eligibleUsers = eligible.results || [];
    const byUser = new Map<number, string[]>();
    for (const grant of grants.results || []) {
      const current = byUser.get(Number(grant.user_id)) || [];
      current.push(grant.destination);
      byUser.set(Number(grant.user_id), current);
    }
    publisherPermissions = [...byUser.entries()].map(([userId, allowed]) => ({ userId, destinations: allowed }));
  }

  return NextResponse.json({
    personal: (personalResult.results || []).map(row => ({
      platform: row.platform, chatId: row.chat_id, isPrimary: Boolean(row.is_primary), updatedAt: row.updated_at,
    })),
    primary: (primaryResult.results || []).map(row => ({
      platform: row.platform, chatId: row.chat_id, isPrimary: true, ownerUserId: row.user_id, updatedAt: row.updated_at,
    })),
    canDesignatePrimary: user.isSuperAdmin,
    canManagePublishPermissions: user.isSuperAdmin,
    canPublishPersonal,
    canPublishOfficial,
    settingsLocked,
    ...(user.isSuperAdmin ? { eligibleUsers, publisherPermissions } : {}),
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
  await ensureSocialPublishPermissions(db);

  let body: unknown;
  try { body = await request.json(); } catch { return fail('درخواست نامعتبر است', 400); }
  if (!body || typeof body !== 'object' || Array.isArray(body)) return fail('درخواست نامعتبر است', 400);
  const input = body as Record<string, unknown>;
  if (Object.keys(input).some(key => !['platform', 'token', 'chatId', 'isPrimary', 'destination', 'lockSettings'].includes(key))) {
    return fail('فقط پلتفرم، توکن، شناسه کانال، وضعیت ربات اصلی یا قفل تنظیمات پذیرفته می‌شود', 400);
  }
  if (Object.prototype.hasOwnProperty.call(input, 'lockSettings')) {
    if (Object.keys(input).length !== 1 || typeof input.lockSettings !== 'boolean') return fail('درخواست قفل تنظیمات نامعتبر است', 400);
    if (!user.isSuperAdmin) return fail('فقط مدیر می‌تواند قفل تغییر تنظیمات ربات را تغییر دهد', 403);
    await writeSocialBotSettingsLocked(db, input.lockSettings, user.id);
    return NextResponse.json({ success: true, settingsLocked: input.lockSettings }, { headers: { 'Cache-Control': 'no-store, private' } });
  }
  const settingsLocked = await readSocialBotSettingsLocked(db);
  if (settingsLocked && !user.isSuperAdmin) return fail('تغییر تنظیمات ربات‌ها توسط مدیر قفل شده است', 423);
  const platform = String(input.platform || '');
  let token = String(input.token || '').trim();
  const chatId = String(input.chatId || '').trim();
  const requestPrimary = input.isPrimary === true;
  const destination = input.destination === 'official' ? 'official' : 'personal';

  // Official organisation credentials are stored independently from the owner's
  // personal bot. Only the original owner can create or replace this credential.
  if (destination === 'official') {
    if (!user.isSuperAdmin) return fail('فقط مالک اصلی سامانه می‌تواند توکن ربات رسمی سازمان را ثبت کند', 403);
    if (!['telegram', 'bale'].includes(platform) || (token && !validToken(token)) || !chatId || chatId.length > 200) {
      return fail('توکن رسمی یا شناسه کانال معتبر نیست', 400);
    }
    const key = await getSocialEncryptionKey();
    if (!key) return fail('کلید رمزگذاری پایدار توکن‌های انتشار روی Worker تنظیم نشده است', 503);
    // An empty official-token field means: reuse this owner's saved personal
    // bot for the manually entered organisation destination. Credentials are
    // decrypted only server-side and remain separate encrypted records.
    if (!token) {
      const personal = await db.prepare(
        'SELECT token_ciphertext, token_iv, token_auth_tag, token_fingerprint FROM social_bot_credentials WHERE user_id = ? AND platform = ? LIMIT 1',
      ).bind(user.id, platform).first<{ token_ciphertext: string; token_iv: string; token_auth_tag: string; token_fingerprint: string }>();
      if (!personal) return fail('برای استفاده از توکن مشترک، ابتدا ربات شخصی همین حساب را ذخیره کنید یا توکن رسمی را وارد کنید', 400);
      try {
        token = await decryptSocialToken(personal.token_ciphertext, personal.token_iv, personal.token_auth_tag, key);
        const fingerprint = await socialTokenFingerprint(token);
        if (personal.token_fingerprint && fingerprint !== personal.token_fingerprint) throw new Error('stored_token_fingerprint_mismatch');
        if (!personal.token_fingerprint) {
          await db.prepare('UPDATE social_bot_credentials SET token_fingerprint = ? WHERE user_id = ? AND platform = ? AND token_fingerprint = ?')
            .bind(fingerprint, user.id, platform, '').run();
        }
      } catch {
        return fail('بازیابی امن توکن شخصی برای مقصد رسمی ناموفق بود؛ توکن را دوباره وارد کنید', 500);
      }
    }
    if (!validToken(token)) return fail('توکن ربات رسمی معتبر نیست', 400);
    try {
      const base = apiBase(platform);
      const me = await platformJson(base + '/bot' + token + '/getMe');
      if (!me.ok || !me.result?.id) return fail('توکن ربات رسمی معتبر نیست', 400);
      const chat = await platformJson(base + '/bot' + token + '/getChat?chat_id=' + encodeURIComponent(chatId));
      if (!chat.ok || chat.result?.type !== 'channel') return fail('کانال رسمی پیدا نشد یا ربات به آن دسترسی ندارد', 400);
      const member = await platformJson(base + '/bot' + token + '/getChatMember?chat_id=' + encodeURIComponent(chatId) + '&user_id=' + encodeURIComponent(String(me.result.id)));
      if (!member.ok || !['administrator', 'creator'].includes(member.result?.status) || member.result?.can_post_messages === false) {
        return fail('ربات رسمی باید در کانال مقصد مدیر و دارای مجوز انتشار باشد', 400);
      }
      // The same bot may serve the owner's personal channel and the organisation channel.
      // Isolation is enforced by destination chat IDs and the publish route, not by banning token reuse.
      const fingerprint = await socialTokenFingerprint(token);
      const encrypted = await encryptSocialToken(token, key);
      const now = Math.floor(Date.now() / 1000);
      await db.prepare(`INSERT INTO social_official_bot_credentials
        (platform, chat_id, token_ciphertext, token_iv, token_auth_tag, token_fingerprint, updated_by, updated_at)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(platform) DO UPDATE SET chat_id=excluded.chat_id, token_ciphertext=excluded.token_ciphertext,
        token_iv=excluded.token_iv, token_auth_tag=excluded.token_auth_tag, token_fingerprint=excluded.token_fingerprint,
        updated_by=excluded.updated_by, updated_at=excluded.updated_at`)
        .bind(platform, String(chat.result.id || chatId), encrypted.ciphertext, encrypted.iv, encrypted.authTag, fingerprint, user.id, now).run();
      await db.prepare("INSERT INTO activity_log (user_id, username, action, target_type, target_id, details, created_at) VALUES (?, ?, 'save_official_social_bot', 'social_bot', ?, ?, ?)")
        .bind(user.id, user.username, platform, 'destination=' + String(chat.result.id || chatId), now).run();
      return NextResponse.json({ success: true, platform, chatId: String(chat.result.id || chatId), destination: 'official', tokenStoredEncrypted: true },
        { headers: { 'Cache-Control': 'no-store, private' } });
    } catch {
      return fail('بررسی دسترسی ربات رسمی یا ذخیره امن تنظیمات ناموفق بود', 502);
    }
  }
  if (!['telegram', 'bale'].includes(platform) || (token && !validToken(token)) || !chatId || chatId.length > 200) {
    return fail('پلتفرم، توکن یا شناسه مقصد معتبر نیست', 400);
  }
  if (requestPrimary && !user.isSuperAdmin) return fail('فقط مالک اصلی سامانه می‌تواند ربات اصلی سازمان را تعیین کند', 403);

  const key = await getSocialEncryptionKey();
  if (!key) return fail('کلید رمزگذاری پایدار توکن‌های انتشار روی Worker تنظیم نشده است', 503);
  // Reuse a caller's existing encrypted credential when they only change
  // their channel ID or the owner designates that same bot as the official one.
  // The token is decrypted and verified only server-side; it is never sent to the browser.
  if (!token) {
    const existing = await db.prepare(
      'SELECT token_ciphertext, token_iv, token_auth_tag, token_fingerprint FROM social_bot_credentials WHERE user_id = ? AND platform = ? LIMIT 1',
    ).bind(user.id, platform).first<{ token_ciphertext: string; token_iv: string; token_auth_tag: string; token_fingerprint: string }>();
    if (!existing) return fail('برای ثبت نخستین ربات، توکن شخصی همان حساب را وارد کنید', 400);
    try {
      token = await decryptSocialToken(existing.token_ciphertext, existing.token_iv, existing.token_auth_tag, key);
      if (!token) throw new Error('stored_token_empty');
      const actualFingerprint = await socialTokenFingerprint(token);
      if (existing.token_fingerprint && actualFingerprint !== existing.token_fingerprint) throw new Error('stored_token_fingerprint_mismatch');
      if (!existing.token_fingerprint) {
        await db.prepare('UPDATE social_bot_credentials SET token_fingerprint = ? WHERE user_id = ? AND platform = ? AND token_fingerprint = ?')
          .bind(actualFingerprint, user.id, platform, '').run();
      }
    } catch {
      return fail('بازیابی امن توکن ذخیره‌شده ناموفق بود؛ برای ادامه توکن همان ربات را دوباره وارد کنید', 500);
    }
  }

  const fingerprint = await socialTokenFingerprint(token);
  // A bot token is a reusable credential, not an exclusive account resource.
  // Destination authorization is enforced independently by the destination chat ID and grants.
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
      // The official destination lives in its own table. Check it here as well as
      // the legacy primary row so no user can register the official channel as personal.
      const official = await db.prepare(
        'SELECT chat_id FROM social_official_bot_credentials WHERE platform = ? LIMIT 1',
      ).bind(platform).first<{ chat_id: string }>();
      if (official && String(official.chat_id) === verifiedChatId) {
        return fail('کانال رسمی سازمان فقط از مسیر انتشار رسمی قابل استفاده است', 403);
      }
      const legacyOfficial = await db.prepare(
        'SELECT chat_id FROM social_bot_credentials WHERE platform = ? AND is_primary = 1 LIMIT 1',
      ).bind(platform).first<{ chat_id: string }>();
      if (legacyOfficial && String(legacyOfficial.chat_id) === verifiedChatId) {
        return fail('کانال رسمی سازمان فقط از مسیر انتشار رسمی قابل استفاده است', 403);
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
  const settingsLocked = await readSocialBotSettingsLocked(db);
  if (settingsLocked && !user.isSuperAdmin) return fail('تغییر تنظیمات ربات‌ها توسط مدیر قفل شده است', 423);
  const platform = new URL(request.url).searchParams.get('platform') || '';
  if (!['telegram', 'bale'].includes(platform)) return fail('پلتفرم نامعتبر است', 400);

  const existing = await db.prepare(
    'SELECT is_primary FROM social_bot_credentials WHERE user_id = ? AND platform = ?',
  ).bind(user.id, platform).first<{ is_primary: number }>();
  if (!existing) return NextResponse.json({ success: true });
  if (existing.is_primary === 1 && !user.isSuperAdmin) {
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
