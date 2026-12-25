import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { spawnSync } from 'node:child_process';

const script=resolve('scripts/filter-b2-media-manifest.mjs');
const digestA='a'.repeat(64), digestB='b'.repeat(64);
const row=(key,hash=digestA)=>({object_key:key,size_bytes:100,checksum_sha256:hash,mime_type:'image/jpeg',media_type:'images'});

test('filter keeps only QA references missing from Main and preserves checksum metadata',async()=>{
 const dir=await mkdtemp(join(tmpdir(),'b2-manifest-filter-'));
 try{
  const source=join(dir,'qa.json'),destination=join(dir,'main.json'),output=join(dir,'missing.json');
  await writeFile(source,JSON.stringify([row('media/images/shared.jpg'),row('media/images/qa-only.jpg',digestB)]));
  await writeFile(destination,JSON.stringify([row('media/images/shared.jpg')]));
  const run=spawnSync(process.execPath,[script,'--source',source,'--destination',destination,'--output',output],{encoding:'utf8'});
  assert.equal(run.status,0,run.stderr);
  assert.deepEqual(JSON.parse(await readFile(output,'utf8')),[row('media/images/qa-only.jpg',digestB)]);
  const report=JSON.parse(run.stdout);
  assert.equal(report.alreadyPresentAndIdentical,1);
  assert.equal(report.qaOnlyMissingObjects,1);
  assert.equal(report.qaOnlyMissingBytes,100);
 } finally { await rm(dir,{recursive:true,force:true}); }
});

test('filter aborts on an object-key checksum or metadata conflict',async()=>{
 const dir=await mkdtemp(join(tmpdir(),'b2-manifest-conflict-'));
 try{
  const source=join(dir,'qa.json'),destination=join(dir,'main.json'),output=join(dir,'missing.json');
  await writeFile(source,JSON.stringify([row('media/images/shared.jpg',digestB)]));
  await writeFile(destination,JSON.stringify([row('media/images/shared.jpg',digestA)]));
  const run=spawnSync(process.execPath,[script,'--source',source,'--destination',destination,'--output',output],{encoding:'utf8'});
  assert.notEqual(run.status,0);
  assert.match(run.stderr,/manifest conflict/);
 } finally { await rm(dir,{recursive:true,force:true}); }
});

test('QA manifest exporter supports active references beyond programme galleries',async()=>{
 const exporter=await readFile(resolve('scripts/export-b2-media-manifest.mjs'),'utf8');
 assert.match(exporter,/--referenced-only/);
 assert.match(exporter,/FROM users WHERE avatar LIKE/);
 assert.match(exporter,/FROM genre_files WHERE media_id/);
 assert.match(exporter,/FROM media_attributions/);
});
