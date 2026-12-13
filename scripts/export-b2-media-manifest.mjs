#!/usr/bin/env node
import { spawnSync } from 'node:child_process';
import { mkdir, writeFile } from 'node:fs/promises';
import { dirname, resolve } from 'node:path';

const root = process.cwd();
const output = resolve(process.argv[2] || 'tool-results/b2-media-manifest.json');
const cli = resolve(root,'node_modules','wrangler','bin','wrangler.js');
const sql = 'SELECT object_key, size_bytes, checksum_sha256, mime_type, media_type FROM media_objects WHERE deleted_at IS NULL ORDER BY object_key;';
const result = spawnSync(process.execPath,[cli,
  'd1','execute','bankresaneh-central','--remote','--json','--config',resolve(root,'wrangler.jsonc'),'--command',sql,
],{
  cwd:root,encoding:'utf8',shell:false,maxBuffer:16*1024*1024,
});
if (result.error) throw result.error;
if (result.status !== 0) {
  process.stderr.write(result.stderr || result.stdout || 'Wrangler D1 export failed\n');
  process.exit(result.status || 1);
}
let parsed;
try {
  const jsonStart = result.stdout.search(/[\\[{]/);\n  if (jsonStart < 0) throw new Error('No JSON payload in Wrangler output');\n  parsed = JSON.parse(result.stdout.slice(jsonStart));
} catch {
  throw new Error('Wrangler did not return valid JSON. No manifest file was written.');
}
const first = Array.isArray(parsed) ? parsed[0] : parsed;
const rows = Array.isArray(first?.results) ? first.results : Array.isArray(parsed) ? parsed : null;
if (!rows || rows.length === 0 || !rows.every(row =>
  typeof row.object_key === 'string' &&
  Number.isSafeInteger(Number(row.size_bytes)) &&
  /^[a-f0-9]{64}$/i.test(String(row.checksum_sha256 || '')) &&
  typeof row.mime_type === 'string' &&
  typeof row.media_type === 'string'
)) {
  throw new Error('D1 output did not match the expected non-empty media manifest schema. No manifest file was written.');
}
await mkdir(dirname(output),{recursive:true});
await writeFile(output,JSON.stringify(rows,null,2)+'\n',{mode:0o600});
process.stdout.write('Read-only Main D1 media manifest exported: '+rows.length+' objects\n');
process.stdout.write('Output: '+output+'\n');
