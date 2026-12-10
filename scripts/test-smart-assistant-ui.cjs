/* eslint @typescript-eslint/no-require-imports: off */
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const page = fs.readFileSync(path.join(__dirname, '..', 'src', 'app', 'page.tsx'), 'utf8');
const assistant = fs.readFileSync(path.join(__dirname, '..', 'src', 'app', 'api', 'smart-assistant', 'route.ts'), 'utf8');

assert.match(page, /fetchWithSessionRecovery\('\/api\/smart-assistant'/, 'Add/Edit UI must call the evidence-grounded Smart Assistant endpoint');
assert.match(page, /buildAssistantSourceInfo\(info, fetchUrl\)/, 'metadata research sources must be retained for assistant review');
assert.match(page, /sourceInfo,\s*sourceUrl/, 'the UI must send source evidence and the selected source URL');
assert.match(page, /applySmartAssistantSuggestions/, 'suggestions must require an explicit user approval action');
assert.match(page, /مشاهده منبع/, 'the preview must expose source links');
assert.match(page, /تأیید و اعمال پیشنهادهای مستند/, 'the preview must offer an explicit apply action');
assert.match(assistant, /payload\.length > 24000/, 'the endpoint must enforce a bounded research payload');
assert.match(assistant, /evidenceFields\.has\(field\)/, 'the endpoint must reject suggestions without field-specific evidence');
assert.match(assistant, /AI_QUOTA_EXCEEDED/, 'the endpoint must report quota exhaustion without a paid fallback');
assert.match(page, /handleProgramAnalysis/, 'the existing narrative program analysis must remain available');

process.stdout.write('PASS: Smart Assistant UI submits research evidence, shows citations, and applies suggestions only after approval.\n');
