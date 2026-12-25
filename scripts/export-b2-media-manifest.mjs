#!/usr/bin/env node
import { spawnSync } from 'node:child_process';
import { mkdir, writeFile } from 'node:fs/promises';
import { dirname, resolve } from 'node:path';

function parseArgs(argv) {
  const args = { database:'bankresaneh-central', output:'tool-results/b2-media-manifest.json', env:null, objectId:null, showNums:[], referencedOnly:false };
  for (let i=0;i<argv.length;i++) {
    const flag = argv[i];
    if (flag === '--referenced-only') { args.referencedOnly = true; continue; }
    if (['--database','--env','--output','--object-id','--show-nums'].includes(flag)) {
      const value = argv[i + 1];
      if (!value || value.startsWith('--')) throw new Error(flag + ' requires a value');
      i += 1;
      if (flag === '--database') args.database = value;
      else if (flag === '--env') args.env = value;
      else if (flag === '--output') args.output = value;
      else if (flag === '--object-id') args.objectId = value;
      else if (flag === '--show-nums') args.showNums = value.split(',').map(part => part.trim());
    }
    else if (flag === '--help') args.help = true;
    else throw new Error('Unknown argument: ' + flag);
  }
  if (!/^[a-z][a-z0-9-]{2,62}$/.test(args.database)) throw new Error('Invalid D1 database name');
  if (args.env && !/^[a-z][a-z0-9-]{0,30}$/.test(args.env)) throw new Error('Invalid Wrangler environment');
  if (args.objectId && !/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(args.objectId)) {
    throw new Error('Invalid media object UUID');
  }
  if (args.showNums.length) {
    if (args.showNums.length > 50 || args.showNums.some(value => !/^\d{1,10}$/.test(value) || Number(value) < 1 || !Number.isSafeInteger(Number(value)))) {
      throw new Error('Invalid --show-nums list; use 1–50 comma-separated positive show numbers');
    }
    args.showNums = [...new Set(args.showNums.map(Number))];
  }
  if ((args.objectId && args.showNums.length) || (args.referencedOnly && (args.objectId || args.showNums.length))) throw new Error('Use only one of --object-id, --show-nums or --referenced-only');
  return args;
}

const args = parseArgs(process.argv.slice(2));
if (args.help) {
  process.stdout.write('Usage: node scripts/export-b2-media-manifest.mjs [--database NAME] [--env NAME] [--object-id UUID | --show-nums 1303,1304 | --referenced-only] [--output FILE]\n');
  process.exit(0);
}
const root = process.cwd();
const output = resolve(root,args.output);
const cli = resolve(root,'node_modules','wrangler','bin','wrangler.js');
let filter = args.objectId ? " AND id = '" + args.objectId + "'" : '';
if (args.referencedOnly) {
  filter += ` AND (show_num IS NOT NULL OR id IN (
    SELECT substr(j.value,12) FROM shows s JOIN json_each(s.images) j WHERE j.value LIKE '/api/media/%'
    UNION
    SELECT substr(j.value,12) FROM shows s JOIN json_each(s.program_images) j WHERE j.value LIKE '/api/media/%'
    UNION
    SELECT substr(avatar,12) FROM users WHERE avatar LIKE '/api/media/%'
    UNION
    SELECT media_id FROM genre_files WHERE media_id <> ''
    UNION
    SELECT media_id FROM media_attributions
  ))`;
}
if (args.showNums.length) {
  const nums = args.showNums.join(',');
  filter += ` AND id IN (
    SELECT substr(j.value,12) FROM shows s JOIN json_each(s.images) j
      WHERE s.num IN (${nums}) AND j.value LIKE '/api/media/%'
    UNION
    SELECT substr(j.value,12) FROM shows s JOIN json_each(s.program_images) j
      WHERE s.num IN (${nums}) AND j.value LIKE '/api/media/%'
  )`;
}
const sql = 'SELECT DISTINCT object_key, size_bytes, checksum_sha256, mime_type, media_type FROM media_objects WHERE deleted_at IS NULL' + filter + ' ORDER BY object_key;';
const command = [
  'd1','execute',args.database,'--remote','--json',
  '--config',resolve(root,'wrangler.jsonc'),
];
if (args.env) command.push('--env',args.env);
command.push('--command',sql);
const result = spawnSync(process.execPath,[cli,...command],{
  cwd:root,encoding:'utf8',shell:false,maxBuffer:16*1024*1024,
});
if (result.error) throw result.error;
if (result.status !== 0) {
  process.stderr.write(result.stderr || result.stdout || 'Wrangler D1 export failed\n');
  process.exit(result.status || 1);
}
let parsed;
try {
  const jsonStart = result.stdout.search(/[\[{]/);
  if (jsonStart < 0) throw new Error('No JSON payload in Wrangler output');
  parsed = JSON.parse(result.stdout.slice(jsonStart));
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
if (args.objectId && rows.length !== 1) {
  throw new Error('Expected exactly one active media object for --object-id; got ' + rows.length + '. No manifest file was written.');
}
await mkdir(dirname(output),{recursive:true});
await writeFile(output,JSON.stringify(rows,null,2)+'\n',{mode:0o600});
process.stdout.write('Read-only D1 media manifest exported: '+rows.length+' objects from '+args.database+(args.env?' ('+args.env+')':'')+'\n');
process.stdout.write('Output: '+output+'\n');
