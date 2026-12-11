import assert from 'node:assert/strict';
import { readdir, readFile } from 'node:fs/promises';
import { join } from 'node:path';

const roots = ['src/app', 'src/components', 'src/lib/api.ts'];
const forbidden = [
  'B2_APPLICATION_KEY',
  'B2_KEY_ID',
  'BANKRESANEH_AUTH_PEPPER',
  'CLOUDFLARE_AI_API_TOKEN',
  'DEEPSEEK_API_KEY',
  'BANKRESANEH_SOCIAL_ENCRYPTION_KEY',
  'BANKRESANEH_ADMIN_PASSWORD',
  'PREVIEW_ADMIN_PASSWORD',
];
const files = [];
async function walk(path) {
  const entries = await readdir(path, { withFileTypes: true });
  for (const entry of entries) {
    const full = join(path, entry.name);
    if (entry.isDirectory()) {
      if (full.replaceAll('\\\\', '/').startsWith('src/app/api/')) continue;
      await walk(full);
    } else if (/\\.(?:ts|tsx|js|jsx)$/.test(entry.name)) {
      if (full.replaceAll('\\\\', '/').startsWith('src/app/api/')) continue;
      files.push(full);
    }
  }
}
for (const root of roots) {
  try {
    const stat = await readdir(root);
    if (root.endsWith('.ts')) files.push(root);
    else await walk(root);
  } catch (error) {
    if (error?.code !== 'ENOTDIR' && error?.code !== 'ENOENT') throw error;
  }
}
const violations = [];
for (const file of [...new Set(files)]) {
  const source = await readFile(file, 'utf8');
  for (const name of forbidden) if (source.includes(name)) violations.push({ file, name });
}
assert.deepEqual(violations, [], 'permanent server secrets must never be referenced by client-facing modules');
process.stdout.write('PASS: client-facing modules contain no permanent API keys, auth peppers, or admin passwords.\\n');
