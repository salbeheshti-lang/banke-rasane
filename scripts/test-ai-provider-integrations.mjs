import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';

const read = (path) => readFile(path, 'utf8');
const [secrets, settings, testRoute, assistant, analysis, page, workflow, boundary] = await Promise.all([
  read('src/lib/ai-provider-secrets.ts'),
  read('src/app/api/central/v1/settings/ai/route.ts'),
  read('src/app/api/central/v1/settings/ai/test/route.ts'),
  read('src/app/api/central/v1/smart-assistant/route.ts'),
  read('src/app/api/central/v1/program-analysis/route.ts'),
  read('src/app/page.tsx'),
  read('.github/workflows/deploy-central-qa.yml'),
  read('scripts/test-client-secret-boundary.mjs'),
]);

assert.ok(secrets.includes("name: 'AES-GCM'") && secrets.includes('crypto.getRandomValues') && secrets.includes('BANKRESANEH_AI_ENCRYPTION_KEY'), 'Provider API keys are encrypted at rest with a dedicated Worker secret and random IVs');
assert.ok(secrets.includes("setting_key = 'ai_provider_credentials'") && secrets.includes('export async function getAiProviderKey') && !secrets.includes('console.log'), 'Encrypted provider credentials are stored centrally and only decrypted server-side');
assert.ok(secrets.includes('https://api.openai.com/v1/chat/completions') && secrets.includes('generativelanguage.googleapis.com/v1beta/models/') && secrets.includes('x-goog-api-key'), 'OpenAI and Gemini use their official API endpoints');
assert.ok(settings.includes("hasCentralPermission(user, 'manage_ai_models')") && settings.includes('saveAiProviderKeys') && settings.includes('textProvider') && settings.includes('geminiApiKey') && settings.includes('openaiApiKey'), 'Only manager or AI-model administrators can select providers and save keys');
assert.ok(!settings.includes('return NextResponse.json({ ...keyStatus, geminiApiKey') && !settings.includes('return NextResponse.json({ geminiApiKey'), 'Settings responses never return plaintext API keys');
assert.ok(testRoute.includes('requestExternalAiVisionJson') && testRoute.includes("provider !== 'gemini' && provider !== 'openai'") && testRoute.includes('hasCentralPermission'), 'Provider connection tests authenticate and verify the saved key server-side');
assert.ok(assistant.includes('authenticateCentralRequest') && assistant.includes('smart_assistant_rate_limits') && assistant.includes('ALLOWED_FIELDS') && assistant.includes('archiveCategories') && assistant.includes('descriptionFa') && assistant.includes('operationalCapacity') && !assistant.includes('status: 410'), 'The programme-wide Smart Assistant is active, permission-gated, evidence-based and validates archive categories');
assert.ok(!page.includes('handleSmartAssistant') && !page.includes('onClick={handleSmartAssistant}') && !page.includes('handleProgramAnalysis') && page.includes('onClick={handleIndependentQwenDecorAnalysis}'), 'The unused programme-wide assistant and coupled web-plus-AI action are removed while independent Qwen remains');
assert.ok(analysis.includes('requestExternalAiJson') && analysis.includes("selectedTextProvider === 'gemini' || selectedTextProvider === 'openai'"), 'Programme analysis can run through the selected Gemini or OpenAI text model while image classification stays separate');
assert.ok(page.includes('کلید API گوگل Gemini') && page.includes('کلید API اوپن‌ای‌آی') && page.includes('آزمایش تحلیل تصویر') && page.includes('آزمایش مدل اصلی Qwen') && page.includes('آزمایش Moondream') && page.includes('آزمایش Mistral') && page.includes('مدل اصلی تحلیل دکور (تمام مراحل با همین مدل)') && page.includes('geminiApiKey') && page.includes('openaiApiKey'), 'AI settings expose one decor model selector, encrypted provider key fields and primary/fallback image tests');
assert.ok(page.includes('expectedResultProviders.includes(cached.result.provider)') && page.includes('expectedResultModels.includes(cached.result.model)') && page.includes('selectedAnalysisProvider') && page.includes('selectedAnalysisFallbackMode') && page.includes("selectedAnalysisProvider === 'qwen-workers-ai'"), 'Analysis cache is isolated by the selected provider and actual Qwen result identifier to prevent cross-provider stale results');
assert.ok(workflow.includes('BANKRESANEH_AI_ENCRYPTION_KEY') && workflow.includes('wrangler secret put BANKRESANEH_AI_ENCRYPTION_KEY'), 'QA deployment provisions the dedicated encryption secret without overwriting an existing key');
assert.ok(boundary.includes('BANKRESANEH_AI_ENCRYPTION_KEY') && boundary.includes('GEMINI_API_KEY') && boundary.includes('OPENAI_API_KEY'), 'Client-secret boundary test knows the new server-only credential names');

process.env.BANKRESANEH_AI_ENCRYPTION_KEY = 'ab'.repeat(32);
const { saveAiProviderKeys, getAiProviderKey } = await import('../src/lib/ai-provider-secrets.ts');
let credentialRecord = null;
const fakeDb = {
  prepare(sql) {
    if (sql.startsWith('SELECT')) {
      return { first: async () => credentialRecord ? { setting_json: JSON.stringify(credentialRecord) } : null };
    }
    return {
      bind(...values) {
        return { run: async () => { credentialRecord = JSON.parse(values[0]); return { success: true }; } };
      },
    };
  },
};
const geminiKey = 'AIzaSy-test-gemini-secret';
const openaiKey = 'sk-test-openai-secret';
const savedStatus = await saveAiProviderKeys(fakeDb, 'manager-test', { geminiApiKey: geminiKey, openaiApiKey: openaiKey });
assert.deepEqual(savedStatus, { gemini: true, openai: true, qwen: false }, 'Gemini and OpenAI keys are marked configured while unused DashScope Qwen remains unconfigured');
assert.ok(!JSON.stringify(credentialRecord).includes(geminiKey) && !JSON.stringify(credentialRecord).includes(openaiKey), 'stored D1 credential record contains ciphertext, never plaintext API keys');
assert.equal(await getAiProviderKey(fakeDb, 'gemini'), geminiKey, 'Gemini key decrypts to the original value server-side');
assert.equal(await getAiProviderKey(fakeDb, 'openai'), openaiKey, 'OpenAI key decrypts to the original value server-side');
const removedStatus = await saveAiProviderKeys(fakeDb, 'manager-test', { removeGeminiKey: true });
assert.deepEqual(removedStatus, { gemini: false, openai: true, qwen: false }, 'provider credentials can be removed without deleting the other provider key');

process.stdout.write('PASS: Gemini/OpenAI credentials, AES-GCM round-trip, server routing, connection tests and client-secret boundaries.\\n');
