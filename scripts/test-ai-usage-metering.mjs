import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { recordCentralDeepSeekUsage, recordCentralWorkersAiAttempt, recordCentralWorkersAiUsage } from '../src/lib/central-ai-usage.ts';

const route = readFileSync(new URL('../src/app/api/central/v1/program-analysis/route.ts', import.meta.url), 'utf8');
const quotaRoute = readFileSync(new URL('../src/app/api/central/v1/ai-usage/route.ts', import.meta.url), 'utf8');
const smartAssistantRoute = readFileSync(new URL('../src/app/api/central/v1/smart-assistant/route.ts', import.meta.url), 'utf8');
const attemptMigration = readFileSync(new URL('../migrations/0019_ai_usage_attempts.sql', import.meta.url), 'utf8');
const providerTestRoute = readFileSync(new URL('../src/app/api/central/v1/settings/ai/test/route.ts', import.meta.url), 'utf8');
const page = readFileSync(new URL('../src/app/page.tsx', import.meta.url), 'utf8');
const migration = readFileSync(new URL('../migrations/0016_ai_usage_events.sql', import.meta.url), 'utf8');
const providerMigration = readFileSync(new URL('../migrations/0021_ai_provider_usage.sql', import.meta.url), 'utf8');

const writes = [];
const db = {
  prepare(sql) {
    return {
      bind(...args) {
        return { run: async () => writes.push({ sql, args }) };
      },
    };
  },
};
const actor = { id: 7, username: 'qa-admin', role: 'admin' };
await recordCentralDeepSeekUsage(db, actor, 'deepseek-flash', {
  prompt_tokens: 1000, completion_tokens: 500, total_tokens: 1500,
  prompt_cache_hit_tokens: 250, prompt_cache_miss_tokens: 750,
}, 'smart-assistant');
assert.equal(writes.length, 1);
assert.match(writes[0].sql, /provider/);
assert.match(writes[0].sql, /'deepseek'/);
assert.match(writes[0].args[0], /^\d{4}-\d{2}-\d{2}$/);
assert.equal(writes[0].args[5], 'deepseek-flash');
assert.equal(writes[0].args[6], 1000);
assert.equal(writes[0].args[7], 500);
assert.equal(writes[0].args[8], 1500);
assert.equal(writes[0].args[9], 1);
assert.ok(Math.abs(writes[0].args[10] - Math.floor(Date.now() / 1000)) <= 2);

writes.length = 0;
await recordCentralWorkersAiUsage(db, actor, '@cf/qwen/qwen3.8-27b', {
  prompt_tokens: 1000, completion_tokens: 1000, total_tokens: 2000,
}, 'decor-report-synthesis');
assert.equal(writes.length, 1);
assert.match(writes[0].sql, /INSERT INTO ai_usage_events/);
assert.equal(writes[0].args[1], 7);
assert.equal(writes[0].args[3], 'admin');
assert.equal(writes[0].args[6], 1000);
assert.equal(writes[0].args[7], 1000);
assert.equal(writes[0].args[9], 331.818);

await recordCentralWorkersAiUsage(db, actor, '@cf/qwen/qwen3.8-27b', null, 'unknown-usage');
assert.equal(writes.length, 2);
assert.equal(writes[1].args[9], null);
assert.equal(writes[1].args[10], 0);

await recordCentralWorkersAiUsage(db, actor, '@cf/qwen/qwen3.8-27b', {
  prompt_tokens: 1000, total_tokens: 1000,
}, 'partial-token-usage');
assert.equal(writes[2].args[9], null, 'a total-token-only response must not be presented as a zero-neuron inference');
assert.equal(writes[2].args[10], 0);

const attempts = [];
const attemptDb = {
  prepare(sql) {
    return { bind(...args) { return { run: async () => attempts.push({ sql, args }) }; } };
  },
};
await recordCentralWorkersAiAttempt(attemptDb, actor, '@cf/qwen/qwen3.8-27b', 'smart-assistant', 'failed', new Error('AI_QUOTA_EXCEEDED'));
assert.equal(attempts.length, 1);
assert.match(attempts[0].sql, /INSERT INTO ai_usage_attempts/);
assert.equal(attempts[0].args[6], 'failed');
assert.equal(attempts[0].args[8], 'AI_QUOTA_EXCEEDED');
await recordCentralWorkersAiAttempt(attemptDb, actor, '@cf/qwen/qwen3.8-27b', 'smart-assistant', 'success');
assert.equal(attempts[1].args[6], 'success');

assert.match(route, /recordCentralWorkersAiUsage/);
assert.match(route, /recordCentralWorkersAiAttempt/);
assert.ok(route.includes('used up') && route.includes('daily free allocation'), 'the exact Cloudflare daily free allocation error must be recognized');
assert.ok(route.includes('if (isWorkersAiQuotaError(error)) return false'), 'daily quota exhaustion must not be misclassified as ordinary rate limiting');
assert.match(route, /function assertWorkersAiResultSuccess/);
assert.ok((route.match(/assertWorkersAiResultSuccess\\(result\\)/g) || []).length >= 2,
  'Qwen vision and Qwen text must normalize non-throwing Workers AI quota envelopes before parsing or recording usage');
assert.ok(route.includes("AI_WORKERS_AI_QUOTA_EXCEEDED"),
  'a returned quota error must enter the shared-quota fallback path rather than be treated as an empty model response');

assert.match(smartAssistantRoute, /recordCentralWorkersAiUsage/);
assert.match(smartAssistantRoute, /recordCentralWorkersAiAttempt/);
assert.ok(quotaRoute.includes('FROM ai_usage_attempts WHERE day_utc = ?'));
assert.match(quotaRoute, /failedAttempts/);
assert.match(route, /'decor-image-review'/);
assert.match(route, /'decor-image-classification'/);
assert.match(route, /'decor-report-synthesis'/);
assert.match(route, /'decor-report-synthesis-fallback'/);
assert.match(providerTestRoute, /recordCentralWorkersAiUsage/);
assert.match(providerTestRoute, /'ai-provider-connection-test'/);
assert.match(quotaRoute, /user\.role !== 'manager' && user\.role !== 'admin'/);
assert.match(quotaRoute, /FROM ai_usage_events WHERE day_utc = \?/);
assert.match(quotaRoute, /remainingIsUpperBound/);
assert.match(quotaRoute, /provider = 'deepseek'/);
assert.match(quotaRoute, /deepSeekTotals/);
assert.match(smartAssistantRoute, /requestDeepSeekChatCompletion/);
assert.match(smartAssistantRoute, /AI_QUOTA_EXCEEDED/);
assert.match(route, /requestDeepSeekChatCompletion/);
assert.match(route, /AI_DEEPSEEK_QUOTA_EXCEEDED/);
assert.match(quotaRoute, /bankresaneh-provider-usage-only/);
assert.match(quotaRoute, /bankresaneh-provider-usage-only/, 'the endpoint must disclose its app-only measurement scope');
assert.match(migration, /CREATE TABLE IF NOT EXISTS ai_usage_events/);
assert.match(providerMigration, /ADD COLUMN provider TEXT NOT NULL DEFAULT 'cloudflare-workers-ai'/);
assert.match(migration, /idx_ai_usage_events_day/);
assert.match(migration, /CREATE TABLE IF NOT EXISTS ai_usage_meta/);
assert.match(attemptMigration, /CREATE TABLE IF NOT EXISTS ai_usage_attempts/);
assert.ok(attemptMigration.includes("outcome IN ('success', 'failed')"));
assert.match(quotaRoute, /trackingStartedAt/);
assert.match(quotaRoute, /estimatedRemainingFullAnalyses/);
assert.match(quotaRoute, /unmeteredCalls === 0/, 'full-analysis estimates must be hidden when some inference usage is unmetered');
assert.match(quotaRoute, /analysisAssumption/);
assert.match(page, /شروع ثبت/);
assert.match(page, /تعداد تحلیل کامل باقی‌مانده/);
assert.match(page, /SettingsAiQuotaTab/);
assert.match(page, /سهمیه روزانه مشترک هوش مصنوعی/);
assert.match(page, /currentUser\.role === 'manager' \|\| currentUser\.role === 'admin'/);

const failingDb = { prepare() { return { bind() { return { run: async () => { throw new Error('metering database unavailable'); } }; } }; } };
await assert.rejects(
  recordCentralWorkersAiUsage(failingDb, actor, '@cf/qwen/qwen3.8-27b', { prompt_tokens: 1, completion_tokens: 1 }, 'db-failure'),
  /metering database unavailable/,
  'successful AI results must not be silently returned when usage cannot be persisted',
);

console.log('Shared AI quota metering tests passed.');
