#!/usr/bin/env bun
/**
 * QA-only, read-only historical programme-structure audit.
 * This script never issues INSERT/UPDATE/DELETE/PRAGMA writes to D1.
 */
import { mkdir, writeFile } from 'node:fs/promises';
import { inferProgramStructure } from '../src/lib/program-structure';

const ACCOUNT_ID = '128caa74c4d03e4cf84cd0d2b3f07bbf';
const DATABASE_ID = 'aba67e74-fc32-4d6c-b24e-d63df652d733';
const DATABASE_NAME = 'bankresaneh-central-qa';
const API = `https://api.cloudflare.com/client/v4/accounts/${ACCOUNT_ID}/d1/database/${DATABASE_ID}/query`;
const token = process.env.CLOUDFLARE_API_TOKEN || '';
if (!token) throw new Error('CLOUDFLARE_API_TOKEN is required.');
if (process.env.BACKFILL_TARGET && process.env.BACKFILL_TARGET !== 'qa') {
  throw new Error('Refusing to run: BACKFILL_TARGET must be qa.');
}
const args = Object.fromEntries(process.argv.slice(2).map((arg) => {
  const [key, ...rest] = arg.replace(/^--/, '').split('=');
  return [key, rest.join('=') || 'true'];
}));
const numericArg = (value: unknown, fallback: number) => {
  const parsed = Number(value);
  return Number.isFinite(parsed) ? parsed : fallback;
};
const limit = Math.max(1, Math.min(500, Math.floor(numericArg(args.limit, 100))));
const afterNum = Math.max(0, Math.floor(numericArg(args['after-num'], 0)));
const pauseMs = Math.max(250, Math.min(5000, Number(args.pause || 450)));
const omdbKey = process.env.OMDB_API_KEY || 'thewdb';

type Show = { num:number; name:string; format:string; imdb:string; wikipedia:string };
type Evidence = { source:string; url:string; type:string; genres:string; exact:boolean };
const normalize = (s:string) => String(s || '').normalize('NFKC').toLocaleLowerCase()
  .replace(/[’'"`]/g, '').replace(/[–—_]/g, ' ')
  .replace(/[^\p{L}\p{N}]+/gu, ' ').replace(/\s+/g, ' ').trim();
const sleep = (ms:number) => new Promise(resolve => setTimeout(resolve, ms));
async function d1(sql:string) {
  // All SQL in this audit is a fixed SELECT statement; no user-supplied SQL.
  const response = await fetch(API, {
    method:'POST',
    headers:{ Authorization:`Bearer ${token}`, 'Content-Type':'application/json' },
    body:JSON.stringify({ sql }),
  });
  if (!response.ok) throw new Error(`QA D1 query failed: HTTP ${response.status} ${(await response.text()).slice(0,500)}`);
  const body:any = await response.json();
  if (!body.success || body.errors?.length) throw new Error('QA D1 query error: '+JSON.stringify(body.errors));
  return body.result?.[0]?.results || [];
}
async function json(url:string) {
  const response = await fetch(url, { headers:{'User-Agent':'BankResaneh-QA-Structure-Audit/1.0 (read-only; contact@bankrasaneh.ir)','Accept':'application/json'} });
  if (!response.ok) return null;
  try { return await response.json(); } catch { return null; }
}
async function omdb(title:string):Promise<Evidence|null> {
  const data:any = await json('https://www.omdbapi.com/?'+new URLSearchParams({t:title,apikey:omdbKey,plot:'short'}));
  if (!data || data.Response !== 'True' || normalize(data.Title) !== normalize(title)) return null;
  return {source:'OMDb exact title',url:String(data.imdbID ? `https://www.imdb.com/title/${data.imdbID}/` : `https://www.omdbapi.com/?t=${encodeURIComponent(title)}`),type:data.Type==='N/A'?'':String(data.Type||''),genres:data.Genre==='N/A'?'':String(data.Genre||''),exact:true};
}
async function tvmaze(title:string):Promise<Evidence|null> {
  const data:any = await json('https://api.tvmaze.com/search/shows?q='+encodeURIComponent(title));
  if (!Array.isArray(data)) return null;
  const exact = data.find((item:any)=>normalize(item?.show?.name)===normalize(title));
  if (!exact?.show) return null;
  const show=exact.show;
  return {source:'TVmaze exact title',url:String(show.url||''),type:String(show.type||''),genres:Array.isArray(show.genres)?show.genres.join(', '):'',exact:true};
}
function stripMarkup(s:string) {
  return String(s||'').replace(/<ref\b[^>]*>[\s\S]*?<\/ref>/gi,' ')
    .replace(/<[^>]+>/g,' ').replace(/\[\[([^\]|]+)\|([^\]]+)\]\]/g,'$2')
    .replace(/\[\[([^\]]+)\]\]/g,'$1').replace(/\{\{[^{}]*\}\}/g,' ')
    .replace(/'{2,}/g,'').replace(/\s+/g,' ').trim();
}
function wikiInfoboxType(wikitext:string) {
  for (let start=wikitext.indexOf('{{'); start>=0; start=wikitext.indexOf('{{',start+2)) {
    let depth=1, cursor=start+2, segment=cursor; const params:string[]=[];
    while(cursor<wikitext.length) {
      if(wikitext.startsWith('{{',cursor)){depth++;cursor+=2;continue;}
      if(wikitext.startsWith('}}',cursor)){depth--;if(depth===0){params.push(wikitext.slice(segment,cursor));break;}cursor+=2;continue;}
      if(wikitext[cursor]==='|'&&depth===1){params.push(wikitext.slice(segment,cursor));segment=cursor+1;}
      cursor++;
    }
    if(!params.length || !/^infobox(?:\s|$)/i.test(params.shift()!.trim())) continue;
    for(const param of params){
      const eq=param.indexOf('='); if(eq<0) continue;
      const key=param.slice(0,eq).replace(/<!--([\s\S]*?)-->/g,'').trim();
      if(!/^(?:type|show\s*type|programme\s*type|program\s*type|genre|kind|format|formats|programme\s*format|program\s*format|broadcast\s*format)$/i.test(key)) continue;
      const value=stripMarkup(param.slice(eq+1)); if(value) return value.slice(0,400);
    }
  }
  return '';
}
async function wikipedia(title:string):Promise<Evidence|null> {
  const search:any=await json('https://en.wikipedia.org/w/api.php?'+new URLSearchParams({action:'query',list:'search',srsearch:`"${title}"`,srlimit:'5',format:'json'}));
  const results=search?.query?.search;
  if(!Array.isArray(results)) return null;
  const exact=results.find((item:any)=>normalize(item?.title)===normalize(title));
  if(!exact) return null;
  const page:any=await json('https://en.wikipedia.org/w/api.php?'+new URLSearchParams({action:'query',prop:'revisions',rvprop:'content',rvslots:'main',titles:exact.title,format:'json',formatversion:'2'}));
  const p=Array.isArray(page?.query?.pages)?page.query.pages[0]:Object.values(page?.query?.pages||{})[0] as any;
  const rev=p?.revisions?.[0];
  const text=rev?.slots?.main?.content || rev?.slots?.main?.['*'] || rev?.['*'] || '';
  const type=wikiInfoboxType(String(text));
  if(!type) return null;
  return {source:'Wikipedia exact article + infobox',url:'https://en.wikipedia.org/wiki/'+encodeURIComponent(String(exact.title).replace(/ /g,'_')),type,genres:'',exact:true};
}
const csvCell=(v:unknown)=>'"'+String(v??'').replace(/"/g,'""')+'"';
const rows:Show[] = await d1(`SELECT num,name,format,imdb,wikipedia FROM shows WHERE num > ${afterNum} ORDER BY num LIMIT ${limit}`);
const report:any[]=[];
let checked=0, proposed=0, ambiguous=0, unmatched=0, alreadyFilled=0;
for(const show of rows) {
  checked++;
  if(String(show.format||'').trim()){alreadyFilled++;continue;}
  const evidences:Evidence[]=[];
  for(const lookup of [()=>omdb(show.name),()=>tvmaze(show.name),()=>wikipedia(show.name)]) {
    try { const evidence=await lookup(); if(evidence) evidences.push(evidence); } catch { /* a failed public source is not evidence */ }
    await sleep(pauseMs);
  }
  const inferred=inferProgramStructure({
    imdbContentType:evidences.find(e=>e.source.startsWith('OMDb'))?.type,
    imdbGenres:evidences.find(e=>e.source.startsWith('OMDb'))?.genres,
    tvmazeType:evidences.find(e=>e.source.startsWith('TVmaze'))?.type,
    tvmazeGenres:evidences.find(e=>e.source.startsWith('TVmaze'))?.genres,
    wikipediaType:evidences.find(e=>e.source.startsWith('Wikipedia'))?.type,
  });
  const distinct=[...new Set(evidences.map(e=>inferProgramStructure({
    imdbContentType:e.source.startsWith('OMDb')?e.type:undefined,
    imdbGenres:e.source.startsWith('OMDb')?e.genres:undefined,
    tvmazeType:e.source.startsWith('TVmaze')?e.type:undefined,
    tvmazeGenres:e.source.startsWith('TVmaze')?e.genres:undefined,
    wikipediaType:e.source.startsWith('Wikipedia')?e.type:undefined,
  })?.label).filter(Boolean))];
  const conflict=distinct.length>1;
  let status='بدون نتیجه';
  let confidence='';
  let proposedFormat='';
  if(inferred && !conflict && evidences.length) {
    proposedFormat=inferred.label;
    confidence=evidences.length>=2?'زیاد':'متوسط';
    status='پیشنهاد قابل بررسی';
    proposed++;
  } else if(conflict) { status='تعارض منابع'; ambiguous++; }
  else if(evidences.length) { status='منبع یافت شد، نوع نامشخص'; ambiguous++; }
  else { unmatched++; }
  report.push({
    num:show.num,name:show.name,existing_format:show.format||'',proposed_format:proposedFormat,
    confidence,status,evidence:evidences.map(e=>`${e.source}: type=${e.type}; genres=${e.genres}`).join(' | '),
    sources:evidences.map(e=>e.url).join(' | '),
  });
  if(checked%10===0) console.log(`Checked ${checked}/${rows.length}; proposals ${proposed}; ambiguous ${ambiguous}; unmatched ${unmatched}`);
}
await mkdir('artifacts',{recursive:true});
const columns=['num','name','existing_format','proposed_format','confidence','status','evidence','sources'];
const csv=[columns.map(csvCell).join(','),...report.map(row=>columns.map(col=>csvCell(row[col])).join(','))].join('\n')+'\n';
const stamp=new Date().toISOString().replace(/[:.]/g,'-');
const csvPath=`artifacts/qa-program-structure-dry-run-${stamp}.csv`;
const jsonPath=`artifacts/qa-program-structure-dry-run-${stamp}.json`;
await writeFile(csvPath,'\uFEFF'+csv,'utf8');
const summary={target:DATABASE_NAME,databaseId:DATABASE_ID,readOnly:true,checked,proposed,ambiguous,unmatched,alreadyFilled,afterNum,limit,generatedAt:new Date().toISOString(),csvPath};
await writeFile(jsonPath,JSON.stringify({summary,rows:report},null,2),'utf8');
console.log(JSON.stringify(summary,null,2));
