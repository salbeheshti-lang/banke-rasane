import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

const route = readFileSync('src/app/api/central/v1/decor-ai-analysis/route.ts', 'utf8');
const page = readFileSync('src/app/page.tsx', 'utf8');
const shows = readFileSync('src/lib/central-shows.ts', 'utf8');
const d1 = readFileSync('src/lib/central-d1.ts', 'utf8');
const migrations = readFileSync('migrations/0023_decor_qwen_rate_limits.sql', 'utf8');

assert.ok(route.includes("const MODEL = '@cf/qwen/qwen3.8-27b'"), 'independent endpoint must call Qwen');
assert.ok(route.includes('decor_qwen_rate_limits'), 'Qwen must use its own rate-limit table');
assert.ok(route.includes("'decor-qwen-independent'"), 'Qwen usage must have its own usage purpose');
assert.ok(!/fetch\s*\(/.test(route), 'independent Qwen endpoint must not perform web requests');
assert.ok(!/getAiProviderKey|requestExternalAiJson|firecrawl_search|TAVILY_API_KEY|SERPER_API_KEY/.test(route), 'independent Qwen endpoint must not use search-provider integrations');
assert.ok(route.includes('contextEvidence: true'), 'Qwen proposals must be marked as form-context evidence');
assert.ok(route.includes('evidenceIsGrounded'), 'Qwen proposals must pass evidence validation');
assert.ok(page.includes("'/api/central/v1/decor-ai-analysis'"), 'form must call the independent Qwen endpoint');
assert.ok(page.includes("onClick={handleIndependentQwenDecorAnalysis}"), 'Qwen must have its own action');
assert.ok(!page.includes('handleProgramAnalysis'), 'the old coupled web-plus-AI action must be removed from the form');
assert.ok(shows.includes("'space_type', 'color_mood'"), 'D1 serialization must include the new decor dimensions');
assert.ok(d1.includes('spaceType: fa(row.space_type || \'\')'), 'D1 response must map space_type');
assert.ok(d1.includes('colorMood: fa(row.color_mood || \'\')'), 'D1 response must map color_mood');
assert.ok(migrations.includes('CREATE TABLE IF NOT EXISTS decor_qwen_rate_limits'), 'Qwen rate limits must be migrated independently');

console.log('Independent Qwen decor path and structured form guardrails passed.');
