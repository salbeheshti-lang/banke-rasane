const TABLES = [
  'users','shows','custom_genres','genre_files','user_suggestions','activity_log',
  'show_revisions','social_bot_credentials','social_official_publishers','social_publish_permissions','app_migrations','seeded_shows'
];
const CHUNK_SIZE = 25;
const MAX_CHUNKS_PER_INVOCATION = 10;
const encoder = new TextEncoder();

function json(data, status = 200) {
  return new Response(JSON.stringify(data), { status, headers: { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' } });
}
function hex(bytes) { return [...new Uint8Array(bytes)].map(v => v.toString(16).padStart(2,'0')).join(''); }
async function sha256(value) { return hex(await crypto.subtle.digest('SHA-256', typeof value === 'string' ? encoder.encode(value) : value)); }
function quote(name) {
  if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(name)) throw new Error('Unsafe SQL identifier');
  return '"' + name + '"';
}
function decodeValue(value) {
  if (value && typeof value === 'object' && typeof value.__bankresaneh_blob_base64 === 'string') {
    const raw = atob(value.__bankresaneh_blob_base64);
    return Uint8Array.from(raw, c => c.charCodeAt(0));
  }
  return value;
}
function makeMediaStatement(db, item) {
  const cols = ['id','object_key','media_type','mime_type','size_bytes','checksum_sha256','created_by','created_at','deleted_at','show_num'];
  const values = cols.map(key => item[key] ?? null);
  const sql = 'INSERT INTO media_objects (' + cols.map(quote).join(',') + ') VALUES (' + cols.map(()=>'?').join(',') + ') ON CONFLICT(id) DO UPDATE SET ' +
    cols.filter(k=>k!=='id').map(k=>quote(k)+'=excluded.'+quote(k)).join(',');
  return db.prepare(sql).bind(...values);
}
function upsertStatements(db, table, columns, primaryKey, rows) {
  const names = columns.map(c => c.name);
  const updates = names.filter(n=>!primaryKey.includes(n));
  const conflictAction = updates.length ? 'DO UPDATE SET ' + updates.map(n=>quote(n)+'=excluded.'+quote(n)).join(',') : 'DO NOTHING';
  const sql = 'INSERT INTO ' + quote(table) + ' (' + names.map(quote).join(',') + ') VALUES (' + names.map(()=>'?').join(',') + ') ON CONFLICT (' +
    primaryKey.map(quote).join(',') + ') ' + conflictAction;
  const prepared = db.prepare(sql);
  return rows.map(row => prepared.bind(...names.map(name => decodeValue(row[name] ?? null))));
}
async function sourceGet(env, path) {
  const base = String(env.BANKRESANEH_API_BASE || '').replace(/\/$/,'');
  if (!base.startsWith('https://')) throw new Error('Source API base must use HTTPS');
  const response = await fetch(base + path, { headers: { 'x-bankresaneh-migration-secret': env.MIGRATION_SECRET, 'accept': 'application/json' }, redirect: 'follow' });
  const body = await response.json().catch(()=>({}));
  if (!response.ok) throw new Error('Source API returned HTTP ' + response.status + ': ' + String(body.error || 'unknown error'));
  return body;
}
async function importMediaManifest(db, mediaFiles) {
  const items = (Array.isArray(mediaFiles) ? mediaFiles : []).map(file => ({
    id: file.id,
    object_key: 'media/' + file.category + '/' + file.fileName,
    media_type: file.category === 'images' ? 'image' : file.category === 'videos' ? 'video' : file.category,
    mime_type: file.mime,
    size_bytes: Number(file.size || 0),
    checksum_sha256: file.sha256 || '',
    created_by: 0,
    created_at: Math.floor(Number(file.modifiedAt || 0) / 1000),
    deleted_at: null,
    show_num: null,
  })).filter(item => item.id && item.object_key && item.mime_type);
  for (let i=0;i<items.length;i+=50) {
    await db.batch(items.slice(i,i+50).map(item=>makeMediaStatement(db,item)));
  }
  return items.length;
}
async function runMigration(env) {
  const db = env.BANKRESANEH_DB;
  const source = await sourceGet(env, '/api/internal/migration/manifest');
  const manifest = source.manifest;
  if (!manifest || manifest.format !== 'bankresaneh-sqlite-manifest-v1' || !Array.isArray(manifest.tables)) {
    throw new Error('Source migration manifest format is invalid');
  }
  const byName = new Map(manifest.tables.map(t=>[t.name,t]));
  if (TABLES.some(name=>!byName.has(name)) || manifest.tables.some(t=>!TABLES.includes(t.name))) {
    throw new Error('Source table allowlist does not match this importer');
  }
  const migrationId = 'qa-' + manifest.manifestSha256;
  const prior = await db.prepare('SELECT status, source_manifest_sha256 FROM central_migration_runs WHERE migration_id=?').bind(migrationId).first();
  if (prior?.status === 'verified') return { status:'verified', migrationId, alreadyVerified:true };
  if (!prior) {
    for (const table of [...TABLES,'media_objects']) {
      const row = await db.prepare('SELECT COUNT(*) AS count FROM ' + quote(table)).first();
      if (Number(row?.count || 0) !== 0) throw new Error('Refusing to import over non-empty QA table: ' + table);
    }
    await db.prepare('INSERT INTO central_migration_runs (migration_id,source_name,source_counts_json,source_manifest_sha256,status,created_at,updated_at) VALUES (?,?,?,?,?,?,?)')
      .bind(migrationId,'Render QA SQLite',JSON.stringify(Object.fromEntries(manifest.tables.map(t=>[t.name,t.rowCount]))),manifest.manifestSha256,'prepared',Math.floor(Date.now()/1000),Math.floor(Date.now()/1000)).run();
  } else if (prior.source_manifest_sha256 !== manifest.manifestSha256) {
    throw new Error('Migration ID exists with a different source manifest');
  }
  await db.prepare("UPDATE central_migration_runs SET status='importing',updated_at=? WHERE migration_id=?").bind(Math.floor(Date.now()/1000),migrationId).run();
  const importedMediaManifestCount = await importMediaManifest(db, source.mediaFiles || []);
  const completedResult = await db.prepare('SELECT table_name,chunk_number,row_count,sha256 FROM central_migration_chunks WHERE migration_id=?')
    .bind(migrationId).all();
  const completedChunks = new Map(completedResult.results.map(row => [row.table_name + ':' + Number(row.chunk_number), row]));
  let processedChunks = 0;
  for (const table of TABLES) {
    const sourceTable = byName.get(table);
    const targetInfo = await db.prepare('PRAGMA table_info(' + quote(table) + ')').all();
    const targetColumns = new Set(targetInfo.results.map(c=>c.name));
    const targetPk = targetInfo.results.filter(c=>Number(c.pk)>0).sort((a,b)=>Number(a.pk)-Number(b.pk)).map(c=>c.name);
    const sourcePk = sourceTable.columns.filter(c=>c.primaryKeyOrder>0).sort((a,b)=>a.primaryKeyOrder-b.primaryKeyOrder).map(c=>c.name);
    if (targetPk.join('|') !== sourcePk.join('|')) throw new Error('Primary key mismatch in D1 table ' + table);
    let imported = 0;
    for (let offset=0,chunkNo=0; offset<sourceTable.rowCount; offset+=CHUNK_SIZE,chunkNo++) {
      const completedChunk = completedChunks.get(table + ':' + chunkNo);
      if (completedChunk) {
        imported += Number(completedChunk.row_count);
        continue;
      }
      const payload = await sourceGet(env, '/api/internal/migration/table?table=' + encodeURIComponent(table) + '&offset=' + offset + '&limit=' + CHUNK_SIZE);
      const chunk = payload.chunk;
      if (!chunk || chunk.tableName !== table || chunk.offset !== offset || !Array.isArray(chunk.rows) || !Array.isArray(chunk.columns)) {
        throw new Error('Invalid source chunk for ' + table + ' at offset ' + offset);
      }
      const payloadHash = await sha256(JSON.stringify({ rows:chunk.rows, mediaObjects:chunk.mediaObjects || [] }));
      if (payloadHash !== chunk.payloadSha256) throw new Error('Payload checksum mismatch in ' + table + ' chunk ' + chunkNo);
      const missing = chunk.columns.filter(c=>!targetColumns.has(c.name)).map(c=>c.name);
      if (missing.length) throw new Error('D1 schema is missing columns in ' + table + ': ' + missing.join(', '));
      const statements = upsertStatements(db,table,chunk.columns,sourcePk,chunk.rows);
      for (const media of (chunk.mediaObjects || [])) statements.push(makeMediaStatement(db,media));
      statements.push(db.prepare('INSERT INTO central_migration_chunks (migration_id,table_name,chunk_number,row_count,sha256,applied_at) VALUES (?,?,?,?,?,?)')
        .bind(migrationId,table,chunkNo,chunk.rows.length,payloadHash,Math.floor(Date.now()/1000)));
      if (statements.length) await db.batch(statements);
      completedChunks.set(table + ':' + chunkNo, { row_count: chunk.rows.length, sha256: payloadHash });
      imported += chunk.rows.length;
      processedChunks++;
      if (processedChunks >= MAX_CHUNKS_PER_INVOCATION) {
        return {
          status:'importing',
          migrationId,
          processedChunksThisInvocation:processedChunks,
          completedChunks:completedChunks.size,
          nextTable:table,
          nextChunk:chunkNo + 1,
          message:'Safe partial progress saved; call /run again to continue.'
        };
      }
    }
    const countRow = await db.prepare('SELECT COUNT(*) AS count FROM ' + quote(table)).first();
    if (Number(countRow?.count || 0) !== Number(sourceTable.rowCount)) {
      throw new Error('Row count mismatch for ' + table + ': source=' + sourceTable.rowCount + ', D1=' + countRow?.count);
    }
  }
  const finalSource = await sourceGet(env, '/api/internal/migration/manifest');
  if (finalSource.manifest?.manifestSha256 !== manifest.manifestSha256) {
    throw new Error('Source SQLite changed during transfer; QA D1 is not marked verified');
  }
  const counts = {};
  for (const table of TABLES) {
    const row = await db.prepare('SELECT COUNT(*) AS count FROM ' + quote(table)).first();
    counts[table] = Number(row?.count || 0);
    if (counts[table] !== Number(byName.get(table).rowCount)) throw new Error('Final count mismatch for ' + table);
  }
  await db.prepare("UPDATE central_migration_runs SET status='verified',updated_at=? WHERE migration_id=?")
    .bind(Math.floor(Date.now()/1000),migrationId).run();
  return { status:'verified', migrationId, sourceManifestSha256:manifest.manifestSha256, counts, importedMediaManifestCount };
}

export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    if (!env.MIGRATION_SECRET || request.headers.get('x-bankresaneh-migration-secret') !== env.MIGRATION_SECRET) {
      return json({ error:'Unauthorized' }, 401);
    }
    if (request.method === 'GET' && url.pathname === '/status') {
      const runs = await env.BANKRESANEH_DB.prepare('SELECT migration_id,source_name,status,created_at,updated_at FROM central_migration_runs ORDER BY created_at DESC LIMIT 10').all();
      return json({ runs:runs.results });
    }
    if (request.method === 'POST' && url.pathname === '/run') {
      try { return json(await runMigration(env)); }
      catch (error) {
        return json({ error:'Migration stopped safely', detail:String(error?.message || error) }, 500);
      }
    }
    return json({ error:'Not found' },404);
  },
  async scheduled(controller, env, ctx) {
    ctx.waitUntil(runMigration(env).catch(error => {
      console.error('[d1-migration-qa] stopped safely:', String(error?.message || error));
    }));
  }
};
