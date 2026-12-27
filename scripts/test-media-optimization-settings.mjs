import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
const route = await readFile(new URL('../src/app/api/central/v1/settings/media-optimization/route.ts', import.meta.url), 'utf8');
assert.ok(route.includes("const SETTING_KEY = 'media_optimization'"));
assert.ok(route.includes('enabled: false'), 'compression must default OFF');
assert.ok(route.includes("if (user.role !== 'manager' && !hasCentralPermission(user, 'manage_settings'))"));
assert.ok(route.includes('updated_by=excluded.updated_by') && route.includes('activity_log'));
process.stdout.write('PASS: manager-only media switch and OFF default.\n');
