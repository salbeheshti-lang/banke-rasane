import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { recordCentralAiAttempt, recordCentralProviderUsage, recordCentralWorkersAiUsage } from '../src/lib/central-ai-usage.ts';

const route = readFileSync(new URL('../src/app/api/central/v1/program-analysis/route.ts', import.meta.url), 'utf8');
const quotaRoute = readFileSync(new URL('../src/app/api/central/v1/ai-usage/route.ts', import.meta.url), 'utf8');
const providerTestRoute = readFileSync(new URL('../src/app/api/central/v1/settings/ai/test/route.ts', import.meta.url), 'utf8');
const page = readFileSync(new URL('../src/app/page.tsx', import.meta.url), 'utf8');
const researchProviders = readFileSync(new URL('../src/lib/research-provider-orchestrator.ts', import.meta.url), 'utf8');
const migration = readFileSync(new URL('../migrations/0016_ai_usage_events.sql', import.meta.url), 'utf8');
const providerMigration = readFileSync(new URL('../migrations/0021_ai_provider_usage.sql', import.meta.url), 'utf8');
const attemptMigration = readFileSync(new URL('../migrations/0026_ai_provider_usage_and_attempts.sql', import.meta.url), 'utf8');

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

await recordCentralProviderUsage(db, actor, 'gemini', 'gemini-2.5-flash', {
  promptTokenCount: 120, candidatesTokenCount: 80, totalTokenCount: 200,
}, 'program-text-optimization');
assert.equal(writes[3].args[0], 'gemini');
assert.equal(writes[3].args[6], 'gemini-2.5-flash');
assert.equal(writes[3].args[7], 120);
assert.equal(writes[3].args[8], 80);
assert.equal(writes[3].args[9], 200);
assert.match(writes[3].sql, /estimated_neurons, usage_available, created_at\)\s*VALUES \(\?, \?, \?, \?, \?, \?, \?, \?, \?, \?, NULL, \?, \?\)/, 'external provider rows must store NULL for Cloudflare neurons');
assert.equal(writes[3].args[10], 1);

await recordCentralAiAttempt(db, actor, 'cloudflare-workers-ai', '@cf/meta/llama-3.3-70b-instruct-fp8-fast',
  'program-text-optimization', 'failed', 'AI_WORKERS_AI_QUOTA_EXCEEDED', 429);
assert.match(writes[4].sql, /INSERT INTO ai_usage_attempts/);
assert.equal(writes[4].args[4], 'cloudflare-workers-ai');
assert.equal(writes[4].args[7], 'failed');
assert.equal(writes[4].args[8], 429);
assert.equal(writes[4].args[9], 'AI_WORKERS_AI_QUOTA_EXCEEDED');

assert.match(route, /recordCentralWorkersAiUsage/);
assert.match(route, /recordCentralProviderUsage/, 'Gemini, OpenAI, Qwen and DeepSeek décor analysis calls must be counted separately');
assert.match(providerTestRoute, /recordCentralProviderUsage/, 'external provider connection tests are counted as app usage');
assert.match(route, /'decor-image-review'/);
assert.match(route, /'decor-image-classification'/);
assert.match(route, /'decor-report-synthesis'/);
assert.match(route, /'decor-report-synthesis-fallback'/);
assert.match(providerTestRoute, /recordCentralWorkersAiUsage/);
assert.match(providerTestRoute, /'ai-provider-connection-test'/);
assert.match(quotaRoute, /user\.role !== 'manager' && user\.role !== 'admin'/);
assert.match(quotaRoute, /FROM ai_usage_events WHERE day_utc = \?/);
assert.match(quotaRoute, /remainingIsUpperBound/);
assert.match(quotaRoute, /bankresaneh-provider-usage-only/, 'the endpoint must disclose its app-only measurement scope');
assert.match(migration, /CREATE TABLE IF NOT EXISTS ai_usage_events/);
assert.match(migration, /idx_ai_usage_events_day/);
assert.match(migration, /CREATE TABLE IF NOT EXISTS ai_usage_meta/);
assert.match(providerMigration, /ADD COLUMN provider TEXT NOT NULL DEFAULT 'cloudflare-workers-ai'/);
assert.match(attemptMigration, /ALTER TABLE ai_usage_attempts\s+ADD COLUMN provider TEXT NOT NULL DEFAULT 'cloudflare-workers-ai'/);
assert.match(quotaRoute, /trackingStartedAt/);
assert.match(quotaRoute, /estimatedRemainingFullAnalyses/);
assert.match(quotaRoute, /provider = 'cloudflare-workers-ai'/, 'external provider token usage must never be counted as Cloudflare neurons');
assert.match(quotaRoute, /getTavilyUsageSnapshot/);
assert.match(quotaRoute, /id: 'gemini'/);
assert.match(quotaRoute, /id: 'openai'/);
assert.match(quotaRoute, /id: 'serper'/);
assert.match(quotaRoute, /id: 'firecrawl'/);
assert.match(quotaRoute, /api\.firecrawl\.dev\/v2\/team\/credit-usage/);
assert.match(quotaRoute, /credit-usage\/historical/);
assert.match(researchProviders, /const tavilyKey = readKey\(env, \['TAVILY_SEARCH_API_KEY', 'TAVILY_API_KEY'\]\)/, 'general Tavily text research must use the dedicated search key before the image key');
assert.match(researchProviders, /readKey\(env, \['TAVILY_SEARCH_API_KEY', 'TAVILY_API_KEY'\]\)/, 'general Tavily text research must meter the dedicated search key before the image key');
assert.match(researchProviders, /readKey\(env, \['TAVILY_DECOR_API_KEY'\]\)/, 'decor text usage must remain on its own Tavily key');
assert.match(researchProviders, /readKey\(env, \['TAVILY_DECOR_IMAGE_API_KEY', 'TAVILY_API_KEY'\]\)/, 'Tavily image usage must remain on its image key');
assert.match(researchProviders, /keySources:/, 'Tavily usage must disclose which separate key is actually active');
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
