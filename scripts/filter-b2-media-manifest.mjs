#!/usr/bin/env node
import { readFile, mkdir, writeFile } from 'node:fs/promises';
import { dirname, resolve } from 'node:path';

function parseArgs(argv) {
  const out = { source:null, destination:null, output:'tool-results/b2-media-qa-missing.json' };
  for (let i=0;i<argv.length;i++) {
    const flag=argv[i];
    if (!['--source','--destination','--output'].includes(flag)) throw new Error('Unknown argument: '+flag);
    const value=argv[++i];
    if (!value || value.startsWith('--')) throw new Error(flag+' requires a value');
    if (flag==='--source') out.source=value;
    else if (flag==='--destination') out.destination=value;
    else out.output=value;
  }
  if (!out.source || !out.destination) throw new Error('Pass --source and --destination manifests');
  return out;
}

function readRows(value,label) {
  if (!Array.isArray(value)) throw new Error(label+' manifest must be a JSON array');
  const seen=new Set();
  return value.map((row,index)=>{
    const object_key=String(row?.object_key||'');
    const size_bytes=Number(row?.size_bytes);
    const checksum_sha256=String(row?.checksum_sha256||'').toLowerCase();
    const mime_type=String(row?.mime_type||'').trim().toLowerCase();
    const media_type=String(row?.media_type||'').trim();
    if (!object_key || !Number.isSafeInteger(size_bytes) || size_bytes<=0 ||
        !/^[a-f0-9]{64}$/.test(checksum_sha256) || !mime_type || !media_type) {
      throw new Error(label+' manifest row '+index+' is invalid');
    }
    if (seen.has(object_key)) throw new Error(label+' manifest contains duplicate object_key: '+object_key);
    seen.add(object_key);
    return {object_key,size_bytes,checksum_sha256,mime_type,media_type};
  });
}

const args=parseArgs(process.argv.slice(2));
const source=readRows(JSON.parse(await readFile(resolve(args.source),'utf8')),'QA referenced');
const destination=readRows(JSON.parse(await readFile(resolve(args.destination),'utf8')),'Main');
const mainByKey=new Map(destination.map(row=>[row.object_key,row]));
const missing=[];
let identical=0;
for (const row of source) {
  const existing=mainByKey.get(row.object_key);
  if (!existing) { missing.push(row); continue; }
  const matches=existing.size_bytes===row.size_bytes &&
    existing.checksum_sha256===row.checksum_sha256 &&
    existing.mime_type===row.mime_type &&
    existing.media_type===row.media_type;
  if (!matches) throw new Error('QA/Main D1 manifest conflict for '+row.object_key+'; refusing to copy or overwrite');
  identical+=1;
}
const output=resolve(args.output);
await mkdir(dirname(output),{recursive:true});
await writeFile(output,JSON.stringify(missing,null,2)+'\n',{mode:0o600});
const bytes=missing.reduce((sum,row)=>sum+row.size_bytes,0);
process.stdout.write(JSON.stringify({
  sourceReferencedObjects:source.length,
  mainObjects:destination.length,
  alreadyPresentAndIdentical:identical,
  qaOnlyMissingObjects:missing.length,
  qaOnlyMissingBytes:bytes,
  output
},null,2)+'\n');
