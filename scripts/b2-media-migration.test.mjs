import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { run, validateManifest } from './b2-media-migration.mjs';

const key = 'media/images/123e4567-e89b-42d3-a456-426614174000.jpg';
const bytes = Buffer.from('source-image');
const digest = createHash('sha256').update(bytes).digest('hex');
const row = { object_key:key,size_bytes:bytes.length,checksum_sha256:digest,mime_type:'image/jpeg',media_type:'image' };

async function withFixture(t, initialDestination = null) {
  const root = await mkdtemp(path.join(os.tmpdir(),'b2-migration-test-'));
  const manifestPath = path.join(root,'manifest.json');
  await writeFile(manifestPath,JSON.stringify([row]));
  const previousFetch = globalThis.fetch;
  const previousEnv = { ...process.env };
  const objects = new Map([['bankresaneh-media-test/' + key,bytes]]);
  if (initialDestination) objects.set('bankresaneh-media-prod/' + key,initialDestination);
  const calls = [];
  globalThis.fetch = async (input,init={}) => {
    const url = new URL(input);
    const segments = url.pathname.split('/').filter(Boolean).map(decodeURIComponent);
    const bucket = segments.shift();
    const objectKey = segments.join('/');
    const method = init.method || 'GET';
    calls.push({ bucket,key:objectKey,method });
    const mapKey = bucket + '/' + objectKey;
    if (method === 'HEAD') {
      const existing = objects.get(mapKey);
      return existing ? new Response(null,{status:200,headers:{'content-length':String(existing.length),'content-type':'image/jpeg'}}) : new Response(null,{status:404});
    }
    if (method === 'GET') {
      const existing = objects.get(mapKey);
      return existing ? new Response(existing,{status:200,headers:{'content-type':'image/jpeg','x-amz-meta-category':objectKey.split('/')[1],'x-amz-meta-sha256':createHash('sha256').update(existing).digest('hex')}}) : new Response(null,{status:404});
    }
    if (method === 'PUT') {
      objects.set(mapKey,Buffer.from(init.body));
      return new Response(null,{status:200});
    }
    if (method === 'DELETE') return new Response(null,{status:204});
    return new Response(null,{status:405});
  };
  Object.assign(process.env,{
    B2_ENDPOINT:'https://s3.us-east-005.backblazeb2.com',
    B2_REGION:'us-east-005',
    B2_SOURCE_BUCKET:'bankresaneh-media-test',
    B2_SOURCE_KEY_ID:'source-test-key',
    B2_SOURCE_APPLICATION_KEY:'source-test-secret',
    B2_DESTINATION_BUCKET:'bankresaneh-media-prod',
    B2_DESTINATION_KEY_ID:'destination-test-key',
    B2_DESTINATION_APPLICATION_KEY:'destination-test-secret',
    B2_MIGRATION_CONFIRM:'',
    B2_MIGRATION_ALLOW_NON_ATOMIC_CREATE:'',
  });
  t.after(async () => {
    globalThis.fetch = previousFetch;
    for (const name of Object.keys(process.env)) if (!(name in previousEnv)) delete process.env[name];
    Object.assign(process.env,previousEnv);
    await rm(root,{recursive:true,force:true});
  });
  return { manifestPath,objects,calls };
}

test('validates manifest keys, checksums, sizes and duplicates', () => {
  assert.equal(validateManifest([row]).length,1);
  assert.throws(() => validateManifest([{...row,checksum_sha256:'bad'}]),/SHA-256/);
  assert.throws(() => validateManifest([{...row,object_key:'../outside'}]),/object_key/);
  assert.throws(() => validateManifest([row,row]),/Duplicate/);
});

test('dry-run merges a QA-only supplement manifest and never writes', async t => {
  const fixture = await withFixture(t);
  const secondKey = 'media/images/223e4567-e89b-42d3-a456-426614174001.jpg';
  const secondBytes = Buffer.from('qa-only-image');
  const secondRow = { object_key:secondKey,size_bytes:secondBytes.length,checksum_sha256:createHash('sha256').update(secondBytes).digest('hex'),mime_type:'image/jpeg',media_type:'image' };
  fixture.objects.set('bankresaneh-media-test/' + secondKey,secondBytes);
  const supplementPath = path.join(path.dirname(fixture.manifestPath),'qa-supplement.json');
  await writeFile(supplementPath,JSON.stringify([secondRow]));
  const report = await run({manifestPath:fixture.manifestPath,supplementManifestPaths:[supplementPath]});
  assert.equal(report.objects,2);
  assert.equal(report.wouldCopy,2);
  assert.equal(report.copied,0);
  assert.equal(fixture.calls.some(call => call.method === 'PUT' || call.method === 'DELETE'),false);
});

test('deduplicates an identical object referenced by Main and QA supplement manifests', async t => {
  const fixture = await withFixture(t);
  const supplementPath = path.join(path.dirname(fixture.manifestPath),'duplicate.json');
  await writeFile(supplementPath,JSON.stringify([row]));
  const report = await run({manifestPath:fixture.manifestPath,supplementManifestPaths:[supplementPath]});
  assert.equal(report.objects,1);
  assert.equal(report.deduplicatedManifestEntries,1);
  assert.equal(report.wouldCopy,1);
  assert.equal(report.copied,0);
  assert.equal(fixture.calls.some(call => call.method === 'PUT' || call.method === 'DELETE'),false);
});

test('rejects conflicting duplicate object keys across Main and QA manifests before B2 access', async t => {
  const fixture = await withFixture(t);
  const supplementPath = path.join(path.dirname(fixture.manifestPath),'conflict.json');
  await writeFile(supplementPath,JSON.stringify([{...row,size_bytes:row.size_bytes + 1}]));
  await assert.rejects(() => run({manifestPath:fixture.manifestPath,supplementManifestPaths:[supplementPath]}),/Conflicting duplicate object_key/);
  assert.equal(fixture.calls.length,0);
});

test('dry-run verifies source bytes and never writes or deletes', async t => {
  const fixture = await withFixture(t);
  const report = await run({manifestPath:fixture.manifestPath});
  assert.equal(report.mode,'dry-run');
  assert.equal(report.objects,1);
  assert.equal(report.wouldCopy,1);
  assert.equal(report.copied,0);
  assert.equal(fixture.calls.some(call => call.method === 'PUT' || call.method === 'DELETE'),false);
});

test('apply requires both explicit safety acknowledgements', async t => {
  const fixture = await withFixture(t);
  await assert.rejects(() => run({manifestPath:fixture.manifestPath,apply:true}),/Apply is gated/);
  assert.equal(fixture.calls.length,0);
});

test('apply copies only missing object and verifies destination bytes', async t => {
  const fixture = await withFixture(t);
  process.env.B2_MIGRATION_CONFIRM = 'copy-missing-only';
  process.env.B2_MIGRATION_ALLOW_NON_ATOMIC_CREATE = 'YES';
  const report = await run({manifestPath:fixture.manifestPath,apply:true});
  assert.equal(report.copied,1);
  assert.equal(report.verified,1);
  assert.deepEqual(fixture.objects.get('bankresaneh-media-prod/' + key),bytes);
  assert.equal(fixture.calls.filter(call => call.method === 'PUT').length,1);
  assert.equal(fixture.calls.some(call => call.method === 'DELETE'),false);
});

test('identical destination is skipped without overwrite', async t => {
  const fixture = await withFixture(t,bytes);
  const report = await run({manifestPath:fixture.manifestPath});
  assert.equal(report.alreadyIdentical,1);
  assert.equal(report.wouldCopy,0);
  assert.equal(fixture.calls.some(call => call.method === 'PUT'),false);
});

test('destination conflict aborts before any upload', async t => {
  const fixture = await withFixture(t,Buffer.from('different-object'));
  await assert.rejects(() => run({manifestPath:fixture.manifestPath}),/Destination bytes do not match/);
  assert.equal(fixture.calls.some(call => call.method === 'PUT'),false);
});


test('QA manifest exporter rejects missing option values before invoking Wrangler', () => {
  const exporter = fileURLToPath(new URL('./export-b2-media-manifest.mjs',import.meta.url));
  const result = spawnSync(process.execPath,[exporter,'--object-id'],{encoding:'utf8'});
  assert.notEqual(result.status,0);
  assert.match(result.stderr,/--object-id requires a value/);
});


test('manifest exporter validates show-number filters before invoking Wrangler', () => {
  const exporter = fileURLToPath(new URL('./export-b2-media-manifest.mjs',import.meta.url));
  const malformed = spawnSync(process.execPath,[exporter,'--show-nums','1303,abc'],{encoding:'utf8'});
  assert.notEqual(malformed.status,0);
  assert.match(malformed.stderr,/Invalid --show-nums list/);
  const conflicting = spawnSync(process.execPath,[exporter,'--object-id','123e4567-e89b-42d3-a456-426614174000','--show-nums','1303'],{encoding:'utf8'});
  assert.notEqual(conflicting.status,0);
  assert.match(conflicting.stderr,/Use only one of --object-id, --show-nums or --referenced-only/);
  const referencedConflict = spawnSync(process.execPath,[exporter,'--object-id','123e4567-e89b-42d3-a456-426614174000','--referenced-only'],{encoding:'utf8'});
  assert.notEqual(referencedConflict.status,0);
  assert.match(referencedConflict.stderr,/Use only one of --object-id, --show-nums or --referenced-only/);
});

test('migration CLI rejects a missing supplement path before reading credentials', () => {
  const script = fileURLToPath(new URL('./b2-media-migration.mjs',import.meta.url));
  const result = spawnSync(process.execPath,[script,'--manifest','unused.json','--supplement-manifest'],{encoding:'utf8'});
  assert.notEqual(result.status,0);
  assert.match(result.stderr,/--supplement-manifest requires a value/);
});
