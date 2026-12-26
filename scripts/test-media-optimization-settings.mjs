import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';

const route = await readFile(new URL('../src/app/api/central/v1/settings/media-optimization/route.ts', import.meta.url), 'utf8');
assert.ok(route.includes("const SETTING_KEY = 'media_optimization'"), 'media optimization settings must use a stable D1 key');
assert.ok(route.includes("storagePolicy: 'optimized-only'"), 'the setting must permanently specify optimized-only storage');
assert.ok(route.includes("if (!user) return fail('احراز هویت لازم است', 401)"), 'all authenticated upload clients may read the non-sensitive processing flag');
assert.ok(route.includes("if (user.role !== 'manager' && !hasCentralPermission(user, 'manage_settings'))"), 'only managers or settings-authorized admins may change the setting');
assert.ok(route.includes("Object.keys(body).some(key => key !== 'enabled')"), 'only the on/off switch is writable; codec and quality defaults remain controlled');
assert.ok(route.includes("typeof body.enabled !== 'boolean'"), 'the setting must reject non-boolean toggle values');
assert.ok(route.includes("updated_by=excluded.updated_by") && route.includes('activity_log'), 'setting changes must be attributed and audited');
assert.ok(route.includes('enabled: false'), 'the new pipeline must remain off until the complete compression path is integrated and tested');
process.stdout.write('PASS: manager-only media optimization switch contract and optimized-only storage policy.\\n');
