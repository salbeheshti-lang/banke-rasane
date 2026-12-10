import { createHash } from 'node:crypto';

const TABLES = Object.freeze([
  ['users', ['id']],
  ['shows', ['num']],
  ['custom_genres', ['id']],
  ['genre_files', ['genre_id']],
  ['user_suggestions', ['id']],
  ['activity_log', ['id']],
  ['show_revisions', ['id']],
  ['login_rate_limits', ['ip_hash']],
  ['translation_rate_buckets', ['user_id']],
  ['social_bot_credentials', ['user_id', 'platform']],
  ['social_official_publishers', ['user_id']],
  ['social_publish_rate_limits', ['user_id']],
  ['app_migrations', ['id']],
  ['seeded_shows', ['num']],
]);

function sha256(value) {
  return createHash('sha256').update(value).digest('hex');
}

function canonicalRow(row) {
  return Object.keys(row).sort().map((key) => {
    const value = row[key];
    if (Buffer.isBuffer(value) || value instanceof Uint8Array) {
      const bytes = Buffer.from(value);
      return [key, { type: 'blob', bytes: bytes.length, sha256: sha256(bytes) }];
    }
    return [key, value];
  });
}

/**
 * Build a data-free, deterministic manifest of the SQLite application tables.
 * Password hashes and encrypted credentials affect table digests but are
 * never returned. Sessions are intentionally omitted so users sign in again
 * after a controlled backend cutover.
 */
export function buildMigrationManifest(db, options = {}) {
  const tables = [];
  for (const [tableName, primaryKey] of TABLES) {
    const quotedTable = '"' + tableName.replaceAll('"', '""') + '"';
    const columns = db.prepare('PRAGMA table_info(' + quotedTable + ')').all();
    if (!columns.length) throw new Error('Migration manifest table is missing: ' + tableName);

    const actualPrimaryKey = columns.filter((column) => Number(column.pk) > 0)
      .sort((a, b) => Number(a.pk) - Number(b.pk)).map((column) => column.name);
    if (actualPrimaryKey.join('\0') !== primaryKey.join('\0')) {
      throw new Error('Migration manifest primary-key mismatch for ' + tableName);
    }

    const orderBy = primaryKey.map((column) => '"' + column.replaceAll('"', '""') + '"').join(', ');
    const rows = db.prepare('SELECT * FROM ' + quotedTable + ' ORDER BY ' + orderBy);
    const digest = createHash('sha256');
    let rowCount = 0;
    // Iterate one row at a time: the shows table may contain legacy image BLOBs
    // and must never be materialized as one large in-memory export.
    for (const row of rows.iterate()) {
      rowCount += 1;
      const serialized = JSON.stringify(canonicalRow(row));
      digest.update(String(Buffer.byteLength(serialized, 'utf8')) + ':');
      digest.update(serialized, 'utf8');
      digest.update('\\n');
    }
    tables.push({
      name: tableName,
      columns: columns.map((column) => ({ name: column.name, type: column.type, notNull: !!column.notnull, primaryKeyOrder: Number(column.pk) || 0 })),
      rowCount,
      sha256: digest.digest('hex'),
    });;
  }

  const digestPayload = tables.map((table) => ({
    name: table.name,
    columns: table.columns,
    rowCount: table.rowCount,
    sha256: table.sha256,
  }));
  return {
    format: 'bankresaneh-sqlite-manifest-v1',
    generatedAt: options.generatedAt || new Date().toISOString(),
    sessionPolicy: 'sessions-excluded-relogin-required',
    rawRowsIncluded: false,
    passwordHashesIncludedInDigestOnly: true,
    tables,
    manifestSha256: sha256(JSON.stringify(digestPayload)),
  };
}

export const MIGRATION_MANIFEST_TABLES = TABLES.map(([name]) => name);
