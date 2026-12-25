import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

const read = (path) => readFileSync(new URL('../' + path, import.meta.url), 'utf8');
const sendRoute = read('src/app/api/central/v1/developer-contact/route.ts');
const inboxRoute = read('src/app/api/central/v1/developer-contact/inbox/route.ts');
const webhookRoute = read('src/app/api/central/v1/developer-contact/webhook/route.ts');
const migration = read('migrations/0029_developer_contact_inbox.sql');
const clientApi = read('src/lib/api.ts');
const signature = read('src/components/brand/DeveloperSignature.tsx');
const page = read('src/app/page.tsx');

assert.match(migration, /user_id INTEGER NOT NULL UNIQUE/);
assert.match(migration, /telegram_update_id INTEGER UNIQUE/);
assert.match(migration, /direction TEXT NOT NULL CHECK \(direction IN \('user', 'developer'\)\)/);
assert.match(migration, /idx_developer_contact_telegram_message/);

assert.match(sendRoute, /user\.role === 'viewer' \|\| \(user\.isSuperAdmin && user\.username\.trim\(\)\.toLowerCase\(\) === 'admin'\)/);
assert.match(sendRoute, /INSERT INTO developer_contact_messages/);
assert.match(sendRoute, /telegram_message_id = \?/);
assert.match(sendRoute, /reply_markup: \{ force_reply: true, input_field_placeholder:/, 'Telegram must open the reply input on the notification message');
assert.match(sendRoute, /delivery_status = 'failed'/);
assert.match(sendRoute, /developer_contact_sent/);

assert.match(webhookRoute, /x-telegram-bot-api-secret-token/);
assert.match(webhookRoute, /constantTimeEqual/);
assert.match(webhookRoute, /chat\?\.type !== 'private'/);
assert.match(webhookRoute, /String\(sender\?\.id \?\? ''\) !== configuredChatId/);
assert.match(webhookRoute, /reply_to_message\?\.message_id/);
assert.match(webhookRoute, /INSERT OR IGNORE INTO developer_contact_messages/);
assert.match(webhookRoute, /telegram_chat_id = \? AND telegram_message_id = \?/);

assert.match(inboxRoute, /WHERE user_id = \?/);
assert.match(inboxRoute, /markRead.*=== '1'/);
assert.match(inboxRoute, /direction = 'developer' AND is_read = 0/);
assert.match(inboxRoute, /canUseInbox/);
assert.match(inboxRoute, /user\.role === 'viewer' \|\| \(user\.isSuperAdmin && user\.username\.trim\(\)\.toLowerCase\(\) === 'admin'\)/);

assert.match(clientApi, /getDeveloperInboxCentral/);
assert.match(clientApi, /getDeveloperInbox\(markRead = false\)/);
assert.match(signature, /window\.setInterval/);
assert.match(signature, /open \? 15000 : 30000/);
assert.match(signature, /unreadCount > 0/);
assert.match(signature, /api\.getDeveloperInbox\(markRead\)/);
assert.match(page, /currentUser\.role === 'viewer' \|\| \(currentUser\.isSuperAdmin && currentUser\.username\.trim\(\)\.toLowerCase\(\) === 'admin'\)/);

assert.match(sendRoute, /DEVELOPER_TELEGRAM_BOT_TOKEN/);
assert.match(webhookRoute, /DEVELOPER_TELEGRAM_WEBHOOK_SECRET/);
assert.match(webhookRoute, /DEVELOPER_TELEGRAM_BOT_TOKEN/);
assert.match(webhookRoute, /resolveWebhookSecret/);
assert.ok(webhookRoute.includes('const expectedSecret = await resolveWebhookSecret(botToken, env.DEVELOPER_TELEGRAM_WEBHOOK_SECRET)'), 'Webhook must validate the configured or derived secret');
assert.match(webhookRoute, /DEVELOPER_TELEGRAM_CHAT_ID/);
assert.match(webhookRoute, /x-telegram-bot-api-secret-token/);
console.log('Developer-contact inbox guardrails passed: @admin and viewers only; Main registers its Telegram webhook and validates the configured or derived secret.');
